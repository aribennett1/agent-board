#!/usr/bin/env python3
"""Spend tied to specific ab operations, via the provider step that issued each call (temporal correlation, not exact).

Read-only. Provider usage rows carry no tool or call id, so a call is tied to the ISSUING step: the last model step in the
same conversation (exact join on CURSOR_CONVERSATION_ID = conversation_id) that started at or before the call, at most
--max-lag seconds earlier. Several calls issued by one step share its cost equally. This is the marginal step that would
not have run without the call (lower bound). Two further measures:
  - recovery: after a rejected call (exit != 0), every step until the next successful call of the same command in the
    same run id (upper bound on the failure's cost; the steps may do other useful things too);
  - carry: tokens a call's output (metrics.returned_bytes / 4) adds to every later step of the conversation until the
    prompt shrinks by >30% (compaction) or the conversation ends, at the cache-read price, plus once at the input price.
Categories (one call can be in several): discovery (help, --help, rules, schema), rejected, identical_retrieval
(same_output_as_prev), repeat_retrieval (same command + args earlier in the session, read commands), parent_routing
(main-session calls of handoff/answer/say/work/open/raise/context in a main conversation).

Usage: step_ops.py [--from ISO] [--to ISO] [--max-lag 120] [--examples N]
"""
import json
import os
import sqlite3
import sys
from bisect import bisect_right
from collections import defaultdict
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


FRM = arg('--from', '2026-12-29T05:00')
TO = arg('--to', '2026-12-29T21:51')
MAXLAG = float(arg('--max-lag', '120'))
NEX = int(arg('--examples', '0'))
CR, INP = 0.5e-6 * 100, 2e-6 * 100  # cents per token (fit_prices.py)
READS = {'ab.context', 'ab.brief', 'ab.decisions', 'ab.show', 'ab.open', 'ab.activity', 'ab.reviews', 'ab.rules', 'ab.help',
         'ab.--help', 'ab.schema', 'ab.read', 'ab.auth', 'ab.work', 'ab.review-status'}
DISC = {'ab.help', 'ab.--help', 'ab.rules', 'ab.schema'}

from datetime import datetime


db = connect()
names = bot_names(db)
steps = defaultdict(list)
for c, at, i, cr, cw, cents in db.execute(
        "select conversation_id, occurred_at, coalesce(input_tokens,0), coalesce(cache_read_tokens,0), coalesce(cache_write_tokens,0), "
        "coalesce(charged_cents,0) from provider_usage_events where occurred_at >= ? and occurred_at < ? order by occurred_at", (FRM, TO)):
    steps[c].append((ts(at), i + cr + cw, cents))
calls = []
for sess, at, kind, outcome, inv, bot, meta, metrics in db.execute(
        "select session_id, occurred_at, kind, outcome, invocation_id, bot, meta, metrics from events where source='ab_cli' and bot is not null "
        "and session_id is not null and kind != 'turn.started' and occurred_at >= ? and occurred_at < ? order by occurred_at", (FRM, TO)):
    m = json.loads(meta or '{}')
    mt = json.loads(metrics or '{}')
    shape = json.dumps(m.get('args_shape') or [])
    calls.append(dict(sess=sess, t=ts(at), at=at, kind=kind, ok=outcome == 'ok', outcome=outcome, inv=inv, bot=bot,
                      same=bool(m.get('same_output_as_prev')), rep=bool(m.get('prev_same_uid')), help='--help' in shape,
                      gap=mt.get('prev_same_gap_ms'), rb=mt.get('returned_bytes') or mt.get('stdout_bytes') or 0, main=sess in names))

# Issuing step per call.
issuer = {}
per_step = defaultdict(int)
for idx, c in enumerate(calls):
    st = steps.get(c['sess'])
    if not st:
        continue
    times = [s[0] for s in st]
    j = bisect_right(times, c['t']) - 1
    if j >= 0 and c['t'] - times[j] <= MAXLAG:
        issuer[idx] = j
        per_step[(c['sess'], j)] += 1


def share(idx):
    """Return the cents of the step that issued call `idx`, split equally among the calls that step issued (0 when none found).

    No-example: this module runs read-only queries on the live telemetry DB when imported.
    """
    if idx not in issuer:
        return 0.0
    c = calls[idx]
    j = issuer[idx]
    return steps[c['sess']][j][2] / per_step[(c['sess'], j)]


def carry(idx):
    """Return cents for call `idx` output (bytes/4 tokens): once at the input price, then at the cache-read price on every later step until the prompt shrinks by over 30%.

    No-example: this module runs read-only queries on the live telemetry DB when imported.
    """
    c = calls[idx]
    st = steps.get(c['sess'])
    tok = c['rb'] / 4
    if not st or not tok:
        return 0.0
    times = [s[0] for s in st]
    j = bisect_right(times, c['t'])
    n, prev = 0, None
    for s in st[j:]:
        if prev is not None and s[1] < 0.7 * prev:
            break
        n += 1
        prev = s[1]
    return tok * INP + tok * CR * max(n - 1, 0)


cat = defaultdict(lambda: defaultdict(float))
examples = defaultdict(list)
mapped = sum(1 for i in range(len(calls)) if i in issuer)


def add(name, idx, extra=0.0):
    """Add call `idx` to category `name` (by bot and main/sub session) with its issuing-step share and `extra` cents; keeps examples when asked.

    No-example: this module runs read-only queries on the live telemetry DB when imported.
    """
    c = calls[idx]
    k = (name, c['bot'], 'main' if c['main'] else 'sub')
    cat[k]['calls'] += 1
    cat[k]['step_c'] += share(idx)
    cat[k]['carry_c'] += extra
    if NEX and len(examples[name]) < NEX:
        examples[name].append((c['at'], c['bot'], c['kind'], c['outcome'], round(share(idx), 2)))


by_inv = defaultdict(list)
for i, c in enumerate(calls):
    by_inv[(c['sess'], c['inv'])].append(i)

recovery = {}
for key, idxs in by_inv.items():
    for pos, i in enumerate(idxs):
        c = calls[i]
        if c['ok'] or c['kind'] == 'ab.ask':
            continue
        nxt = next((k for k in idxs[pos + 1:] if calls[k]['kind'] == c['kind'] and calls[k]['ok']), None)
        st = steps.get(c['sess'], [])
        end_t = calls[nxt]['t'] if nxt is not None else c['t']
        recovery[i] = (sum(s[2] for s in st if c['t'] < s[0] <= end_t), nxt is not None)

for i, c in enumerate(calls):
    if c['kind'] in DISC or c['help']:
        add('discovery', i, carry(i))
    if not c['ok'] and c['kind'] != 'ab.ask':
        add('rejected', i, recovery.get(i, (0, False))[0])
    if c['same'] and c['kind'] in READS:
        add('identical_retrieval', i, carry(i))
    if c['rep'] and c['kind'] in ('ab.decisions', 'ab.brief', 'ab.context') and (c['gap'] or 1e12) <= 30 * 60_000:
        add('repeat_decision_brief_context_30min', i, carry(i))
    if c['main'] and c['kind'] in ('ab.handoff', 'ab.answer', 'ab.say', 'ab.work', 'ab.open', 'ab.raise', 'ab.context', 'ab.reply', 'ab.idea', 'ab.brief'):
        add('main_session_coordination', i, 0.0)
    add('ALL_CALLS', i, 0.0)

tot = sum(s[2] for st in steps.values() for s in st)
print(f'window {FRM}..{TO}: provider steps {sum(len(v) for v in steps.values())} ${tot/100:.2f}; bot ab calls {len(calls)}, '
      f'with an issuing step <= {MAXLAG:.0f}s earlier: {mapped} ({mapped/len(calls):.0%})')
print('\ncategory\tbot\tsession\tcalls\tissuing_step_usd(lower)\textra_usd (carry or recovery)')
rollup = defaultdict(lambda: [0, 0.0, 0.0])
for (name, bot, sk), v in sorted(cat.items(), key=lambda x: (x[0][0], -x[1]['step_c'])):
    print(f'{name}\t{bot}\t{sk}\t{int(v["calls"])}\t{v["step_c"]/100:.2f}\t{v["carry_c"]/100:.2f}')
    r = rollup[name]
    r[0] += v['calls']; r[1] += v['step_c']; r[2] += v['carry_c']
print('\nROLLUP category\tcalls\tissuing_step_usd\textra_usd\tshare_of_window_spend(step)')
for name, (n, s, e) in rollup.items():
    print(f'{name}\t{int(n)}\t{s/100:.2f}\t{e/100:.2f}\t{s/tot:.2%}')
rec_ok = sum(1 for v in recovery.values() if v[1])
print(f'\nrejected calls {len(recovery)}, recovered by a later successful same command in the same run: {rec_ok}')
if NEX:
    for k, v in examples.items():
        print(k, v)
