#!/usr/bin/env python3
"""Duplicate turns and what they repeated (cost audit Dec 29 2026 §5, proposal 3).

Read-only. For turns with outcome `duplicate` that started in [--from, --to): the turn, the earlier turn it repeats, both trees' root
trigger mechanisms, session kinds (main / subagent), whether they ran at the same time, the gap, cost, and the wake ids and work items
of both roots. Then totals by (root trigger mechanism of the duplicate) and by session-kind pair, which says where a claim would act:
two main-session wakes on one item (the wake path), a subagent spawned while another tree already works the item (the spawn path), or a
repeat of the same automated nudge.

Usage: duplicates.py [--from ISO] [--to ISO] [--snap]
"""
import os
import sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import arg, connect  # noqa: E402

FRM, TO = arg('--from', '2026-12-29T05:00'), arg('--to', '2026-12-29T21:51')
db = connect()
db.row_factory = __import__('sqlite3').Row
rows = db.execute("select * from turn_attribution where outcome = 'duplicate' and started_at >= ? and started_at < ? order by started_at", (FRM, TO)).fetchall()
get = lambda i: db.execute('select * from turn_attribution where turn_id = ?', (i,)).fetchone()
print('turn\tbot\tkind\tstart_utc\tusd\tdeliverable\tdup_of\tof_kind\tgap_s\tconcurrent\troot_mech\tof_root_mech\twake\tof_wake')
by_mech, by_pair = defaultdict(lambda: [0, 0.0]), defaultdict(lambda: [0, 0.0])
for r in rows:
    o = get(r['duplicate_of_turn_id']) if r['duplicate_of_turn_id'] else None
    root = get(r['root_turn_id'])
    oroot = get(o['root_turn_id']) if o else None
    gap = (__import__('costlib').ts(r['started_at']) - __import__('costlib').ts(o['started_at'])) if o else None
    conc = bool(o and o['ended_at'] and o['ended_at'] > r['started_at'])
    print(f"{r['turn_id']}\t{r['bot']}\t{r['session_kind']}\t{r['started_at'][11:19]}\t{r['cost_cents']/100:.2f}\t{r['deliverable_key']}\t{r['duplicate_of_turn_id']}\t"
          f"{o['session_kind'] if o else ''}\t{gap:.0f}\t{conc}\t{root['trigger_mechanism'] if root else ''}\t{oroot['trigger_mechanism'] if oroot else ''}\t"
          f"{root['wake_id'] if root else ''}\t{oroot['wake_id'] if oroot else ''}")
    m = by_mech[root['trigger_mechanism'] if root else '?']
    m[0] += 1; m[1] += r['cost_cents']
    p = by_pair[(o['session_kind'] if o else '?') + '->' + r['session_kind']]
    p[0] += 1; p[1] += r['cost_cents']
print('\nby root trigger mechanism of the duplicate')
for k, (n, c) in sorted(by_mech.items(), key=lambda x: -x[1][1]):
    print(f'  {k}\t{n}\t${c/100:.2f}')
print('\nby session kinds (earlier -> duplicate)')
for k, (n, c) in sorted(by_pair.items(), key=lambda x: -x[1][1]):
    print(f'  {k}\t{n}\t${c/100:.2f}')
