#!/usr/bin/env python3
"""Savings arithmetic for the report's proposals, from observed tokens and fitted prices. Read-only (snapshot + live, same rows).

Each block prints its inputs so the number can be checked. Window default = Dec 29 ET up to the last ingested usage row.
  P1  automated (webhook-triggered) main-session turns re-priced at measured fresh-run economics
  P2  CLI discovery calls beyond the first of each command per conversation (issuing steps + carry of their output)
  P3  Dec 23-25 main-session prompts vs Dec 29's (what the large-context period cost; guardrail value)
  P4  coverage: provider spend in conversations with no ab call at all, and steps in bot sessions no turn carries
Usage: proposals.py [--from ISO] [--to ISO]
"""
import json
import os
import sqlite3
import statistics
import sys
from bisect import bisect_right
from collections import defaultdict
from datetime import datetime
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


FRM, TO = arg('--from', '2026-12-29T05:00'), arg('--to', '2026-12-29T21:51')
CR, INP, OUT = 0.5e-4, 2e-4, 6e-4  # cents per token
db = connect(snapshot=True)
mains = list(bot_names(db))

# ---- P1
print('== P1 automated main-session turns -> fresh task-scoped runs')
fresh = db.execute("select count(distinct conversation_id), count(*), sum(charged_cents), avg(coalesce(input_tokens,0)+coalesce(cache_read_tokens,0)+coalesce(cache_write_tokens,0)) "
                   "from provider_usage_events where conversation_id in (select session_id from events where source='wake' and kind='session.run_linked')").fetchone()
print(f'measured fresh routed Planner runs: {fresh[0]} runs, {fresh[1]} steps, ${fresh[2]/100:.2f}, {fresh[2]/fresh[1]:.2f} c/step, mean prompt {fresh[3]:,.0f}')
sub = db.execute("select sum(cost_cents), sum(inference_steps) from turn_attribution where session_kind='subagent' and bot='Engineer' "
                 "and started_at >= ? and started_at < ?", (FRM, TO)).fetchone()
sub_cps = sub[0] / sub[1]
print(f'Engineer subagents same window: {sub[1]} steps, {sub_cps:.2f} c/step (used as the conservative fresh-run price for Engineer work)')
# per-run fixed overhead of a fresh context: discovery + first brief/context reads, measured on subagents (issuing steps of their first 3 ab calls)
over = []
for sess, inv in db.execute("select b.session_id, b.invocation_id from turn_attribution a join bot_turns b on b.id=a.turn_id where a.session_kind='subagent' "
                            "and a.started_at >= ? and a.started_at < ?", (FRM, TO)):
    calls = db.execute("select occurred_at from events where source='ab_cli' and session_id=? and invocation_id=? and kind!='turn.started' order by occurred_at limit 3",
                       (sess, inv)).fetchall()
    if not calls:
        continue
    last = calls[-1][0]
    c = db.execute("select coalesce(sum(charged_cents),0) from provider_usage_events where conversation_id=? and occurred_at <= ? "
                   "and occurred_at >= (select min(occurred_at) from provider_usage_events where conversation_id=?)", (sess, last, sess)).fetchone()[0]
    over.append(c)
ovh = statistics.median(over)
print(f'fresh-context start-up overhead (steps up to the 3rd ab call), median of {len(over)} subagent turns: {ovh:.1f} c')
rows = db.execute("select a.bot, count(*), sum(a.inference_steps), sum(a.cost_cents), sum(c.output_tokens) from turn_attribution a join bot_turn_costs c using(turn_id) "
                  "where a.session_kind='main' and a.trigger_source='webhook' and a.started_at >= ? and a.started_at < ? group by 1", (FRM, TO)).fetchall()
tot_a = tot_cf = 0
for bot, n, st, cost, out in rows:
    cf = st * sub_cps + n * ovh
    tot_a += cost
    tot_cf += cf
    print(f'  {bot}: {n} webhook main turns, {st} steps, actual ${cost/100:.2f}; counterfactual {st} x {sub_cps:.2f}c + {n} x {ovh:.1f}c = ${cf/100:.2f}; saving ${(cost-cf)/100:.2f}')
print(f'  ALL bots: actual ${tot_a/100:.2f}, counterfactual ${tot_cf/100:.2f}, saving ${(tot_a-tot_cf)/100:.2f} per day (window)')

# ---- P2
print('\n== P2 repeated CLI discovery per conversation')
steps = defaultdict(list)
for c, at, i, cr, cw, cents in db.execute("select conversation_id, occurred_at, coalesce(input_tokens,0), coalesce(cache_read_tokens,0), coalesce(cache_write_tokens,0), "
                                          "coalesce(charged_cents,0) from provider_usage_events where occurred_at >= ? and occurred_at < ? order by occurred_at", (FRM, TO)):
    steps[c].append((ts(at), i + cr + cw, cents))
seen = set()
first = [0, 0.0, 0.0]
later = [0, 0.0, 0.0]
per_step = defaultdict(int)
calls = db.execute("select session_id, occurred_at, kind, coalesce(json_extract(metrics,'$.stdout_bytes'),0), meta from events where source='ab_cli' and bot is not null "
                   "and occurred_at >= ? and occurred_at < ? and kind != 'turn.started' order by occurred_at", (FRM, TO)).fetchall()
iss = {}
for idx, (s, at, k, b, m) in enumerate(calls):
    st = steps.get(s, [])
    times = [x[0] for x in st]
    j = bisect_right(times, ts(at)) - 1
    if j >= 0 and ts(at) - times[j] <= 120:
        iss[idx] = j
        per_step[(s, j)] += 1
for idx, (s, at, k, b, m) in enumerate(calls):
    shape = json.dumps((json.loads(m or '{}').get('args_shape')) or [])
    if not (k in ('ab.help', 'ab.--help', 'ab.rules', 'ab.schema') or '--help' in shape):
        continue
    st = steps.get(s, [])
    share = st[iss[idx]][2] / per_step[(s, iss[idx])] if idx in iss else 0
    times = [x[0] for x in st]
    j = bisect_right(times, ts(at))
    n, prev = 0, None
    for x in st[j:]:
        if prev is not None and x[1] < 0.7 * prev:
            break
        n += 1
        prev = x[1]
    tok = b / 4
    carry = tok * INP + tok * CR * max(n - 1, 0)
    key = (s, 'disc')  # any discovery call after the first one in the conversation counts as "later"
    bucket = later if key in seen else first
    seen.add(key)
    bucket[0] += 1; bucket[1] += share; bucket[2] += carry
print(f'first discovery call per conversation: {first[0]} calls, issuing ${first[1]/100:.2f}, carry ${first[2]/100:.2f}')
print(f'later discovery calls in the same conversation: {later[0]} calls, issuing ${later[1]/100:.2f}, carry ${later[2]/100:.2f}')

# ---- P3
print('\n== P3 main-session prompt size: Dec 23-25 ET vs Dec 29 ET')
ph = ','.join('?' * len(mains))
big = db.execute(f"select count(*), sum(charged_cents), sum(coalesce(output_tokens,0)), avg(coalesce(input_tokens,0)+coalesce(cache_read_tokens,0)+coalesce(cache_write_tokens,0)) "
                 f"from provider_usage_events where occurred_at >= '2026-12-23T05:00' and occurred_at < '2026-12-26T05:00' and conversation_id in ({ph})", mains).fetchone()
now = db.execute(f"select avg(coalesce(input_tokens,0)+coalesce(cache_read_tokens,0)+coalesce(cache_write_tokens,0)), sum(charged_cents)/count(*) from provider_usage_events "
                 f"where occurred_at >= ? and occurred_at < ? and conversation_id in ({ph})", (FRM, TO, *mains)).fetchone()
cf = big[0] * now[0] * CR + big[2] * OUT
print(f'Dec 23-25 main sessions: {big[0]} steps, ${big[1]/100:.2f}, mean prompt {big[3]:,.0f}; Dec 29 mean prompt {now[0]:,.0f} ({now[1]:.2f} c/step)')
print(f'same steps at the Dec 29 prompt (cache read) + their output: ${cf/100:.2f}; excess paid ${(big[1]-cf)/100:.2f} over 3 days')

# ---- P4
print('\n== P4 attribution coverage')
from datetime import timedelta
day_before = (datetime.fromisoformat(FRM.replace('Z', '+00:00')) - timedelta(days=1)).strftime('%Y-%m-%dT%H:%M')  # ISO 'T' form: datetime() output would not compare
ab_sess = {r[0] for r in db.execute("select distinct session_id from events where source='ab_cli' and session_id is not null and occurred_at >= ?", (day_before,))}
tot = sum(x[2] for v in steps.values() for x in v)
no_ab = sum(x[2] for c, v in steps.items() if c not in ab_sess for x in v)
carried = db.execute("select sum(cost_cents) from turn_attribution where started_at >= ? and started_at < ?", (FRM, TO)).fetchone()[0]
print(f'window spend ${tot/100:.2f}; in conversations that never ran ab (with or without a bot set): ${no_ab/100:.2f} ({no_ab/tot:.1%}); turns started in window carry ${carried/100:.2f} ({carried/tot:.1%})')
