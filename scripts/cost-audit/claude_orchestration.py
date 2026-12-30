#!/usr/bin/env python3
"""Phase 2 selection data: Grok orchestration around Claude Code launches, by workflow (cost audit Dec 29 2026 §5: Engineer subagents that
launched Claude Code cost $62.27 of bot inference around $52.27 of Claude Code's own estimate).

Read-only (use --snap after snapshot_recompute.mjs for the current attribution rules). For bot turns that launched Claude Code (claude_runs
> 0) that started in [--from, --to): per bot and root trigger mechanism of their tree, the turns, Grok cents, steps, Claude runs, Claude's
own estimate and commits; the Grok-to-Claude ratio; and the whole tree's Grok cost (root + every turn in the tree) for trees that launched
Claude. Then, per launching turn, the work-item kinds it touched (card ids by prefix), which shows which board events start the work.

Usage: claude_orchestration.py [--from 2026-12-27T05:00] [--to 2026-12-30T05:00] [--snap] [--bot Engineer]
"""
import json
import os
import re
import sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import arg, connect  # noqa: E402

FRM, TO, BOT = arg('--from', '2026-12-27T05:00'), arg('--to', '2026-12-30T05:00'), arg('--bot', None)
db = connect()
db.row_factory = __import__('sqlite3').Row
rows = db.execute("select * from turn_attribution where started_at >= ? and started_at < ?" + (" and bot = ?" if BOT else ""), (FRM, TO, *( [BOT] if BOT else []))).fetchall()
byid = {r['turn_id']: r for r in rows}
launch = [r for r in rows if (r['claude_runs'] or 0) > 0]
agg = defaultdict(lambda: [0, 0.0, 0, 0, 0.0, 0])
for r in launch:
    root = byid.get(r['root_turn_id'], r)
    k = (r['bot'], r['session_kind'], root['trigger_mechanism'])
    a = agg[k]
    a[0] += 1; a[1] += r['cost_cents']; a[2] += r['steps'] or 0; a[3] += r['claude_runs']; a[4] += r['claude_cost_usd'] or 0; a[5] += r['commits'] or 0
print(f'window {FRM}..{TO}: {len(launch)} launching turns, grok ${sum(r["cost_cents"] for r in launch)/100:.2f}, claude ${sum(r["claude_cost_usd"] or 0 for r in launch):.2f}')
print('bot\tsession\troot_trigger\tturns\tgrok_usd\tsteps\tclaude_runs\tclaude_usd\tcommits\tgrok_per_claude_run')
for k, (n, c, s, cr, cu, cm) in sorted(agg.items(), key=lambda x: -x[1][1]):
    print(f'{k[0]}\t{k[1]}\t{k[2]}\t{n}\t{c/100:.2f}\t{s}\t{cr}\t{cu:.2f}\t{cm}\t{c/100/max(cr,1):.2f}')
trees = defaultdict(list)
for r in rows:
    trees[r['root_turn_id']].append(r)
tree_grok = sum(sum(x['cost_cents'] for x in trees[root]) for root in {r['root_turn_id'] for r in launch})
print(f'\ntrees that launched Claude: {len({r["root_turn_id"] for r in launch})}, whole-tree grok ${tree_grok/100:.2f}')
kinds = defaultdict(lambda: [0, 0.0, 0, 0.0])
for r in launch:
    cards = json.loads(r['cards'] or '[]')
    ks = sorted({re.sub(r'-\d.*$', '', c) for c in cards}) or ['(no card)']
    k = '+'.join(ks)[:60]
    x = kinds[k]
    x[0] += 1; x[1] += r['cost_cents']; x[2] += r['claude_runs']; x[3] += r['claude_cost_usd'] or 0
print('\ncard kinds touched by launching turns\tturns\tgrok_usd\tclaude_runs\tclaude_usd')
for k, (n, c, cr, cu) in sorted(kinds.items(), key=lambda x: -x[1][1])[:15]:
    print(f'  {k}\t{n}\t{c/100:.2f}\t{cr}\t{cu:.2f}')
