#!/usr/bin/env python3
"""Lint loops on card pre-flight: `ab build <kind> ... --check` and `ab raise --check` attempts per card id until one passes.

Read-only. Groups bot ab_cli events by (bot, --id value from args_shape) in the window, counts failed and passing checks,
and ties each failed check to its issuing provider step (same rule as step_ops.py: last step in the conversation at most
120 s before the call; cost shared by calls of that step). Prints attempts distribution and the step cost of failed checks.

Usage: check_loops.py [--from ISO] [--to ISO]
"""
import json
import sqlite3
import sys
from bisect import bisect_right
from collections import defaultdict
from datetime import datetime
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


FRM, TO = arg('--from', '2026-12-29T05:00'), arg('--to', '2026-12-29T21:51')
db = connect()
steps = defaultdict(list)
for c, at, cents in db.execute("select conversation_id, occurred_at, coalesce(charged_cents,0) from provider_usage_events "
                               "where occurred_at >= ? and occurred_at < ? order by occurred_at", (FRM, TO)):
    steps[c].append((ts(at), cents))
rows = db.execute("select session_id, occurred_at, kind, outcome, bot, meta from events where source='ab_cli' and bot is not null "
                  "and kind in ('ab.build','ab.raise') and occurred_at >= ? and occurred_at < ? order by occurred_at", (FRM, TO)).fetchall()
issued = defaultdict(int)
calls = []
for sess, at, kind, outcome, bot, meta in rows:
    shape = (json.loads(meta or '{}').get('args_shape') or [])
    if '--check' not in shape:
        continue
    cid = shape[shape.index('--id') + 1] if '--id' in shape and shape.index('--id') + 1 < len(shape) else None
    st = steps.get(sess, [])
    j = bisect_right([s[0] for s in st], ts(at)) - 1
    key = (sess, j) if j >= 0 and ts(at) - st[j][0] <= 120 else None
    if key:
        issued[key] += 1
    calls.append((bot, kind, cid, outcome, key))
per = defaultdict(lambda: [0, 0, 0.0])
for bot, kind, cid, outcome, key in calls:
    p = per[(bot, kind, cid)]
    cost = steps[key[0]][key[1]][1] / issued[key] if key else 0
    if outcome == 'ok':
        p[1] += 1
    else:
        p[0] += 1
        p[2] += cost
print(f'{len(calls)} --check calls, {len(per)} (bot, command, card id) groups')
dist = defaultdict(int)
tot_fail = tot_c = 0
for (bot, kind, cid), (f, ok, c) in per.items():
    dist[(bot, f, 'passed' if ok else 'never passed')] += 1
    tot_fail += f
    tot_c += c
for k in sorted(dist):
    print(k, dist[k])
print(f'failed checks {tot_fail}, issuing-step cost of failed checks ${tot_c/100:.2f}')
worst = sorted(per.items(), key=lambda x: -x[1][0])[:8]
for (bot, kind, cid), (f, ok, c) in worst:
    print(f'  {bot} {kind} {cid}: {f} failed, {ok} passed, ${c/100:.2f}')
