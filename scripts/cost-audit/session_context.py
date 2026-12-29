#!/usr/bin/env python3
"""Context consumption per provider conversation (one conversation = one bot main session or one subagent).

Read-only. For a window (default Dec 29 ET up to the last ingested usage row) prints per conversation kind and bot:
steps, cost, prompt size (input + cache_read + cache_write) min / median / p90 / max, and how much of the cost is the
"floor" (the smallest prompt the conversation ever sent, paid again on every step at the cache-read price).
Also: main-session prompt floor per hour (does a long-lived main session carry growing baggage?).

Usage: session_context.py [--from ISO] [--to ISO] [--top N]
"""
import json
import os
import sqlite3
import statistics
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


frm = arg('--from', '2026-12-29T05:00')
to = arg('--to', '2026-12-29T21:51')
top = int(arg('--top', '25'))
CR = 0.5e-6 * 100  # cents per cache-read token (fit_prices.py)


db = connect()
names = bot_names(db)
owner = dict(db.execute("select session_id, bot from (select session_id, bot, count(*) n from events where source='ab_cli' and occurred_at >= ? "
                        "and session_id is not null and bot is not null group by 1,2 order by n) group by session_id", (frm,)).fetchall())
conv = {}
for c, t, i, cr, cw, o, cents in db.execute(
        "select conversation_id, occurred_at, coalesce(input_tokens,0), coalesce(cache_read_tokens,0), coalesce(cache_write_tokens,0), "
        "coalesce(output_tokens,0), coalesce(charged_cents,0) from provider_usage_events where occurred_at >= ? and occurred_at < ? order by occurred_at",
        (frm, to)):
    conv.setdefault(c or '', []).append((t, i + cr + cw, cents, i, cr, cw, o))


def kind(c):
    """Classify conversation id `c`: returns (kind, bot) with kind main (a bot UUID), subagent (sand-subagent-*) or other.

    No-example: this module runs read-only queries on the live telemetry DB when imported.
    """
    if c in names:
        return 'main', names[c]
    if c.startswith('sand-subagent'):
        return 'subagent', owner.get(c, '?')
    return 'other', owner.get(c, '?')


agg = {}
rows = []
for c, steps in conv.items():
    k, b = kind(c)
    ctx = [s[1] for s in steps]
    cents = sum(s[2] for s in steps)
    floor = min(ctx)
    floor_c = floor * CR * len(steps)
    rows.append((cents, k, b, c[:22], len(steps), floor, int(statistics.median(ctx)), max(ctx), floor_c, steps[0][0], steps[-1][0]))
    a = agg.setdefault((k, b), [0, 0, 0.0, 0.0, []])
    a[0] += 1; a[1] += len(steps); a[2] += cents; a[3] += floor_c; a[4].extend(ctx)

tot = sum(r[0] for r in rows)
print(f'window {frm} .. {to}: {len(rows)} conversations, {sum(r[4] for r in rows)} steps, ${tot/100:.2f}')
print('\nkind\tbot\tconvs\tsteps\tusd\tshare\tmedian_ctx\tp90_ctx\tfloor_usd(min prompt x steps)')
for (k, b), (n, st, c, fc, ctx) in sorted(agg.items(), key=lambda x: -x[1][2]):
    ctx.sort()
    print(f'{k}\t{b}\t{n}\t{st}\t{c/100:.2f}\t{c/tot:.1%}\t{ctx[len(ctx)//2]}\t{ctx[int(len(ctx)*.9)]}\t{fc/100:.2f}')
print(f'\nTop {top} conversations by cost')
print('usd\tkind\tbot\tconv\tsteps\tmin_ctx\tmed_ctx\tmax_ctx\tfloor_usd\tfirst\tlast')
for r in sorted(rows, reverse=True)[:top]:
    print(f'{r[0]/100:.2f}\t{r[1]}\t{r[2]}\t{r[3]}\t{r[4]}\t{r[5]}\t{r[6]}\t{r[7]}\t{r[8]/100:.2f}\t{r[9][11:19]}\t{r[10][11:19]}')

print('\nMain sessions: smallest prompt per UTC hour (resident context a fresh turn starts from)')
for c, steps in conv.items():
    k, b = kind(c)
    if k != 'main':
        continue
    by_h = {}
    for s in steps:
        by_h.setdefault(s[0][:13], []).append(s[1])
    print(b, ' '.join(f'{h[11:13]}h:{min(v)//1000}k/{len(v)}' for h, v in sorted(by_h.items())))
