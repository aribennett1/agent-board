#!/usr/bin/env python3
"""Split the provider spend of one window (by step time) into where it lands in the turn model.

Read-only (snapshot). Re-implements agent-board src/turn-costs.ts pickInvocation (LEAD 10 min, TAIL 2 min, GAP 30 min) at step level:
each provider step in [--from, --to) goes to
  in_window_turn    a turn (bot_turns row) that started inside the window
  earlier_turn      a turn that started before the window (its cost is reported with that earlier turn)
  later_turn        a turn that started after the window (LEAD: steps up to 10 min before a turn's first ab call)
  session_unassigned  a bot session (conversation with ab calls) but no turn within the LEAD/TAIL/GAP rules
  no_ab_conversation  a conversation that never ran ab (no bot identity at all)
Also: on-demand vs included split, so window totals reconcile with the billing counter.

Usage: window_split.py --from 2026-12-29T19:50:25.078Z --to 2026-12-29T20:50:36.034Z
"""
import os
import sqlite3
import sys
from bisect import bisect_right
from collections import defaultdict
from datetime import datetime, timezone
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


LEAD, TAIL, GAP = 600, 120, 1800


FRM, TO = arg('--from', '2026-12-29T19:50:25.078Z'), arg('--to', '2026-12-29T20:50:36.034Z')
db = connect(snapshot=True)
f0, t0 = ts(FRM), ts(TO)
lo = datetime.fromtimestamp(f0 - GAP - LEAD - 86400, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')
hi = datetime.fromtimestamp(t0 + GAP + LEAD, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')
calls = defaultdict(list)
for s, inv, at in db.execute("select session_id, invocation_id, occurred_at from events where source='ab_cli' and occurred_at >= ? and occurred_at < ? "
                             "and session_id is not null and invocation_id is not null and bot is not null", (lo, hi)):
    calls[s].append((ts(at), inv))
for v in calls.values():
    v.sort()
start = {}
for s, inv, st in db.execute("select session_id, invocation_id, min(started_at) from bot_turns where session_id is not null group by 1,2"):
    start[(s, inv)] = ts(st)


def pick(cl, t):
    """Return the run id a step at time `t` belongs to among the sorted (time, run id) calls `cl` (turn-costs.ts rules), or None.

    No-example: this module runs read-only queries on the live telemetry DB when imported.
    """
    times = [c[0] for c in cl]
    i = bisect_right(times, t)
    prev = cl[i - 1] if i > 0 else None
    nxt = cl[i] if i < len(cl) else None
    if prev and nxt and prev[1] == nxt[1] and nxt[0] - prev[0] <= GAP:
        return prev[1]
    if prev and t - prev[0] <= TAIL:
        return prev[1]
    if nxt and nxt[0] - t <= LEAD:
        return nxt[1]
    return None


out = defaultdict(lambda: [0, 0.0])
typ = defaultdict(float)
for c, at, cents, ut in db.execute("select conversation_id, occurred_at, coalesce(charged_cents,0), usage_type from provider_usage_events "
                                   "where occurred_at > ? and occurred_at <= ?", (FRM, TO)):
    typ[ut] += cents
    cl = calls.get(c)
    if not cl:
        k = 'no_ab_conversation'
    else:
        inv = pick(cl, ts(at))
        if inv is None:
            k = 'session_unassigned'
        else:
            st = start.get((c, inv))
            k = 'session_unassigned' if st is None else ('earlier_turn' if st < f0 else ('later_turn' if st > t0 else 'in_window_turn'))
    out[k][0] += 1
    out[k][1] += cents
tot = sum(v[1] for v in out.values())
print(f'window ({FRM}, {TO}]: steps {sum(v[0] for v in out.values())}, ${tot/100:.2f} charged; by usage_type: ' +
      ', '.join(f'{k} ${v/100:.2f}' for k, v in typ.items()))
for k, (n, c) in sorted(out.items(), key=lambda x: -x[1][1]):
    print(f'  {k}\t{n} steps\t${c/100:.2f}\t{c/tot:.1%}')
