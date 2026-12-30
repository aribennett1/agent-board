#!/usr/bin/env python3
"""Invocation-tree breakdown from turn_attribution (recomputed snapshot), with coverage against provider spend.

Read-only. Window = turns that STARTED in [--from, --to). Prints:
  1. coverage: provider step spend in the window vs spend carried by turns (turns' costs include steps after --to);
  2. spend by role: main-session parent turns with subagents (orchestration), main turns without subagents (direct),
     subagents (delegated), Grok Bot routine subagents with no parent; and by root trigger source;
  3. role x activity_class, outcome;
  4. per human-rooted tree: root, bot, mechanism, coalesced triggers, parent cost, children cost, artifacts.
Human attribution is counted once per tree (root); subagents inherit it and are never counted as separate human interaction.

Usage: tree_breakdown.py [--from ISO] [--to ISO] [--trees]
"""
import json
import os
import sqlite3
import sys
from collections import defaultdict
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


FRM, TO = arg('--from', '2026-12-29T05:00'), arg('--to', '2026-12-29T21:51')
db = connect(snapshot=True)
db.row_factory = sqlite3.Row
rows = db.execute("select * from turn_attribution where started_at >= ? and started_at < ?", (FRM, TO)).fetchall()
prov = db.execute("select sum(charged_cents), count(*) from provider_usage_events where occurred_at >= ? and occurred_at < ?", (FRM, TO)).fetchone()
kids = defaultdict(list)
for r in rows:
    if r['parent_turn_id']:
        kids[r['parent_turn_id']].append(r)


def role(r):
    """Return the role of turn row `r`: main_parent (spawned subagents), main_direct, subagent, subagent_noparent, or its session kind.

    No-example: this module runs read-only queries on the live telemetry DB when imported.
    """
    if r['session_kind'] == 'main':
        return 'main_parent' if kids.get(r['turn_id']) else 'main_direct'
    if r['session_kind'] == 'subagent':
        return 'subagent_noparent' if not r['parent_turn_id'] else 'subagent'
    return r['session_kind']


tot = sum(r['cost_cents'] for r in rows)
print(f'window {FRM}..{TO}: provider steps {prov[1]} ${prov[0]/100:.2f}; turns started {len(rows)}, their cost ${tot/100:.2f} '
      f'({tot/prov[0]:.1%}); cost by steps inside the window is lower (turn costs include steps after the window end)')


def table(title, keyf):
    """Print turns, cost, share, steps, cents per step and artifacts grouped by keyf(row) under header `title`; returns nothing.

    No-example: this module runs read-only queries on the live telemetry DB when imported.
    """
    agg = defaultdict(lambda: [0, 0.0, 0, 0])
    for r in rows:
        a = agg[keyf(r)]
        a[0] += 1; a[1] += r['cost_cents']; a[2] += r['inference_steps'] or 0; a[3] += r['artifact_total']
    print(f'\n{title}\tturns\tusd\tshare\tsteps\tusd/step\tartifacts')
    for k, (n, c, s, art) in sorted(agg.items(), key=lambda x: -x[1][1]):
        print(f'{k}\t{n}\t{c/100:.2f}\t{c/tot:.1%}\t{s}\t{(c/s/100 if s else 0):.3f}\t{art}')


table('role', role)
table('root_trigger_source', lambda r: r['root_trigger_source'])
table('role|activity_class', lambda r: f"{role(r)}|{r['activity_class']}")
table('bot|role', lambda r: f"{r['bot']}|{role(r)}")

human_roots = {r['root_turn_id'] for r in rows if r['root_trigger_source'] == 'human'}
direct = [r for r in rows if r['turn_id'] in human_roots]
print(f'\nhuman-rooted: {len(human_roots)} trees; root (direct human interaction) turns in window {len(direct)} '
      f'${sum(r["cost_cents"] for r in direct)/100:.2f}; inherited (subagents of human roots) '
      f'${sum(r["cost_cents"] for r in rows if r["root_trigger_source"]=="human" and r["turn_id"] not in human_roots)/100:.2f}')
if '--trees' in sys.argv:
    print('\nroot\tbot\tstart_utc\tmech\tcoalesced\troot_usd\troot_steps\tkids\tkids_usd\tkid_artifacts\tkid_commits\tkid_pushes')
    byroot = defaultdict(list)
    for r in rows:
        byroot[r['root_turn_id']].append(r)
    for root, rs in sorted(byroot.items(), key=lambda x: -sum(r['cost_cents'] for r in x[1])):
        rt = next((r for r in rs if r['turn_id'] == root), None)
        if not rt or rt['session_kind'] != 'main':
            continue
        ks = [r for r in rs if r['turn_id'] != root]
        print(f"{root}\t{rt['bot']}\t{rt['started_at'][11:19]}\t{rt['trigger_mechanism'][:34]}\t{rt['triggers_coalesced']}\t{rt['cost_cents']/100:.2f}\t"
              f"{rt['inference_steps']}\t{len(ks)}\t{sum(r['cost_cents'] for r in ks)/100:.2f}\t{sum(r['artifact_total'] for r in ks)}\t"
              f"{sum(r['commits'] for r in ks)}\t{sum(r['pushes'] for r in ks)}")
