#!/usr/bin/env python3
"""Cost of refused Claude Code launches (claude_code.blocked, claude_code.env_preflight blocked) in the bot sessions that tried them.

Read-only. Each refusal carries session_id (CURSOR_CONVERSATION_ID). Issuing step = last provider step in that conversation
at most 120 s before the refusal (marginal, lower bound). Recovery = steps from the refusal until the next claude_code.start
in the same conversation (capped at 15 min; upper bound, those steps may also do the fix itself, e.g. commit the changes).

Usage: failed_launches.py [--from ISO] [--to ISO]
"""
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
from datetime import timedelta
TO_PLUS = (datetime.fromisoformat(TO.replace('Z', '+00:00')) + timedelta(minutes=20)).strftime('%Y-%m-%dT%H:%M')
for c, at, cents in db.execute("select conversation_id, occurred_at, coalesce(charged_cents,0) from provider_usage_events where occurred_at >= ? "
                               "and occurred_at < ? order by occurred_at", (FRM, TO_PLUS)):
    steps[c].append((ts(at), cents))
starts = defaultdict(list)
for s, at in db.execute("select session_id, occurred_at from events where kind='claude_code.start' and occurred_at >= ? order by occurred_at", (FRM,)):
    starts[s].append(ts(at))
starts = defaultdict(list)  # keyed by the BOT conversation (claude_code.start meta.parent_session_id)
for s, at in db.execute("select json_extract(meta,'$.parent_session_id'), occurred_at from events where kind='claude_code.start' and occurred_at >= ? "
                        "order by occurred_at", (FRM,)):
    starts[s].append(ts(at))
# Refusals carry Claude's session id; map to the bot conversation through launch_id -> lifecycle.claude_dispatch_requested.session_id.
conv_of = dict(db.execute("select json_extract(meta,'$.launch_id'), session_id from events where kind='lifecycle.claude_dispatch_requested' "
                          "and occurred_at >= ?", ((datetime.fromisoformat(FRM.replace('Z', '+00:00')) - timedelta(days=1)).strftime('%Y-%m-%dT%H:%M'),)).fetchall())
raw = db.execute("select json_extract(meta,'$.launch_id'), session_id, occurred_at, kind, outcome, bot from events where occurred_at >= ? and occurred_at < ? and "
                 "((kind='claude_code.blocked') or (kind='claude_code.env_preflight' and outcome='blocked'))", (FRM, TO)).fetchall()
rows = [(conv_of.get(lid) or sess, at, kind, outcome, bot) for lid, sess, at, kind, outcome, bot in raw]
print(f'refusals mapped to a bot conversation via launch_id: {sum(1 for lid, *_ in raw if lid in conv_of)} of {len(raw)}')
tot_i = tot_r = 0.0
recovered = 0
for sess, at, kind, outcome, bot in rows:
    t = ts(at)
    st = steps.get(sess, [])
    times = [x[0] for x in st]
    j = bisect_right(times, t) - 1
    iss = st[j][1] if j >= 0 and t - times[j] <= 120 else 0
    nxt = next((x for x in starts.get(sess, []) if x > t), None)
    end = min(nxt, t + 900) if nxt else t + 900
    if nxt and nxt - t <= 900:
        recovered += 1
    rec = sum(x[1] for x in st if t < x[0] <= end)
    tot_i += iss
    tot_r += rec
print(f'refused launches {len(rows)}; relaunched within 15 min: {recovered}; issuing steps ${tot_i/100:.2f}; recovery steps (upper bound) ${tot_r/100:.2f}')
