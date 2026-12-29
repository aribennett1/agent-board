#!/usr/bin/env python3
"""Timeline of one bot turn: provider model steps and the bot's ab calls in the same conversation, merged by time.

Read-only (uses the recomputed snapshot for turn bounds when present, else the live DB). Prints metadata only:
step tokens/cents, ab command kind, outcome, args shape and repeat flags. No prompts or outputs exist in telemetry.

Usage: turn_timeline.py <turn_id> [--max N] [--summary]
"""
import json
import os
import sqlite3
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, SNAP, arg, bot_names, connect, ts  # noqa: E402,F401


turn = int(sys.argv[1])
mx = int(sys.argv[sys.argv.index('--max') + 1]) if '--max' in sys.argv else 400
summary = '--summary' in sys.argv
db = connect(snapshot=os.path.exists(SNAP))
t = db.execute("select b.bot, b.session_id, b.invocation_id, b.started_at, b.last_seen_at, c.first_step_at, c.last_step_at, c.steps, c.cost_cents "
               "from bot_turns b left join bot_turn_costs c on c.turn_id=b.id where b.id=?", (turn,)).fetchone()
bot, sess, inv, st, ls, fs, lst, steps, cents = t
lo = min(x for x in (st, fs) if x)
hi = max(x for x in (ls, lst) if x)
print(f'turn {turn} {bot} session={sess[:12]}.. inv={inv[:12]}.. ab {st}..{ls} steps {fs}..{lst} n={steps} ${(cents or 0)/100:.2f}')
rows = []
for r in db.execute("select occurred_at, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, charged_cents, model "
                    "from provider_usage_events where conversation_id=? and occurred_at between ? and ? order by occurred_at", (sess, lo, hi)):
    rows.append((r[0], 'S', r))
for r in db.execute("select occurred_at, kind, outcome, duration_ms, invocation_id, meta, metrics from events where source='ab_cli' and session_id=? "
                    "and occurred_at between ? and ? order by occurred_at", (sess, lo, hi)):
    rows.append((r[0], 'A', r))
rows.sort(key=lambda x: (x[0], x[1]))
if summary:
    kinds = {}
    for _, k, r in rows:
        if k == 'A' and r[4] == inv:
            key = (r[1], r[2])
            kinds[key] = kinds.get(key, 0) + 1
    for (k, o), n in sorted(kinds.items(), key=lambda x: -x[1]):
        print(f'  {n:4d}  {k} {o}')
    sys.exit()
ab_only = '--ab-only' in sys.argv
if ab_only:
    # Collapse runs of steps into one line: count, cents, prompt range.
    out, buf = [], []
    for at, k, r in rows:
        if k == 'S':
            buf.append(r)
            continue
        if buf:
            out.append(('', 'G', buf))
            buf = []
        out.append((at, k, r))
    if buf:
        out.append(('', 'G', buf))
    rows = out
for i, (at, k, r) in enumerate(rows[:mx]):
    if k == 'G':
        ctx = [(x[1] or 0) + (x[2] or 0) + (x[3] or 0) for x in r]
        print(f'             {len(r):3d} steps {sum(x[5] or 0 for x in r):7.2f}c ctx {min(ctx)//1000}k..{max(ctx)//1000}k')
        continue
    if k == 'S':
        ctx = (r[1] or 0) + (r[2] or 0) + (r[3] or 0)
        print(f'{at[11:23]} STEP ctx={ctx:>7} cw={r[3] or 0:>6} out={r[4] or 0:>5} {r[5] or 0:6.2f}c')
    else:
        m = json.loads(r[5] or '{}')
        mt = json.loads(r[6] or '{}')
        other = '' if r[4] == inv else ' [other inv]'
        flags = []
        if m.get('same_output_as_prev'):
            flags.append('SAME_OUT')
        if m.get('prev_same_uid'):
            flags.append('REPEAT')
        rb = mt.get('returned_bytes')
        print(f'{at[11:23]}   ab {r[1]:<18} {r[2]:<7} {r[3] or 0:>6}ms shape={json.dumps(m.get("args_shape"))[:70]} {" ".join(flags)}'
              f'{" bytes=" + str(rb) if rb else ""}{other}')
