#!/usr/bin/env python3
"""Does main-session parent orchestration reason, or mostly route structured information?

Read-only (snapshot for turn tables, it holds the same events). For main-session turns that spawned subagents
(main_parent) and main turns that did not (main_direct) in the window:
  - output tokens per step and share of cost that is cache read (re-reading the resident conversation);
  - the ab commands the parent ran (kinds);
  - for each child subagent: whether its first ab calls re-fetch item context (ab brief / ab context / ab decisions /
    ab show) - i.e. the child pulls the same board facts again regardless of what the parent passed;
  - counterfactual: the parent's steps priced at the child's median prompt size instead of the main-session prompt
    (what the same number of steps would cost in a fresh, task-scoped context), from observed tokens and fitted prices.

Usage: parent_routing.py [--from ISO] [--to ISO]
"""
import json
import os
import sqlite3
import statistics
import sys
from collections import Counter, defaultdict
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


FRM, TO = arg('--from', '2026-12-29T05:00'), arg('--to', '2026-12-29T21:51')
db = connect(snapshot=True)
db.row_factory = sqlite3.Row
rows = db.execute("select a.*, c.output_tokens o, c.input_tokens i, c.cache_read_tokens cr, c.cache_write_tokens cw, b.invocation_id inv, b.session_id sess "
                  "from turn_attribution a join bot_turn_costs c on c.turn_id=a.turn_id join bot_turns b on b.id=a.turn_id "
                  "where a.started_at >= ? and a.started_at < ?", (FRM, TO)).fetchall()
kids = defaultdict(list)
for r in rows:
    if r['parent_turn_id']:
        kids[r['parent_turn_id']].append(r)
REFETCH = {'ab.brief', 'ab.context', 'ab.decisions', 'ab.show', 'ab.open'}


def abcalls(r, n=None):
    """Return the ab command kinds of turn row `r` (by session + run id, time order), the first `n` only when given.

    No-example: this module runs read-only queries on the live telemetry DB when imported.
    """
    q = db.execute("select kind, outcome from events where source='ab_cli' and session_id=? and invocation_id=? and kind!='turn.started' "
                   "order by occurred_at" + (f' limit {n}' if n else ''), (r['sess'], r['inv'])).fetchall()
    return [k for k, _ in q]


for label, sel in (('main_parent', lambda r: r['session_kind'] == 'main' and kids.get(r['turn_id'])),
                   ('main_direct', lambda r: r['session_kind'] == 'main' and not kids.get(r['turn_id']))):
    rs = [r for r in rows if sel(r)]
    steps = sum(r['inference_steps'] or 0 for r in rs)
    cost = sum(r['cost_cents'] for r in rs)
    o = sum(r['o'] for r in rs)
    cr = sum(r['cr'] for r in rs)
    kinds = Counter(k for r in rs for k in abcalls(r))
    print(f'\n{label}: {len(rs)} turns, {steps} steps, ${cost/100:.2f}; output tokens/step {o/max(steps,1):.0f}; '
          f'cache-read share of cost {cr*0.5e-4/max(cost,1e-9):.0%}; output share {o*6e-4/max(cost,1e-9):.1%}')
    print('  ab calls:', ', '.join(f'{k}={n}' for k, n in kinds.most_common(14)))

# Children: do they re-fetch?
ch = [k for p in kids.values() for k in p if k['session_kind'] == 'subagent']
re = sum(1 for k in ch if REFETCH & set(abcalls(k, 3)))
first = Counter(tuple(abcalls(k, 1)) for k in ch)
print(f'\nsubagent children with a parent: {len(ch)}; first 3 ab calls include a board re-fetch (brief/context/decisions/show/open): {re} ({re/max(len(ch),1):.0%})')
print('  first ab call of children:', ', '.join(f'{k[0] if k else "-"}={n}' for k, n in first.most_common(8)))

# Counterfactual price of parent steps at child prompt size.
child_ctx = [k['context_tokens'] / k['inference_steps'] for k in ch if k['inference_steps']]
med_child = statistics.median(child_ctx) if child_ctx else 0
mains = [r for r in rows if r['session_kind'] == 'main' and r['inference_steps']]
act = sum(r['cost_cents'] for r in mains)
steps = sum(r['inference_steps'] for r in mains)
avg_main_ctx = sum(r['context_tokens'] for r in mains) / steps
out_c = sum(r['o'] for r in mains) * 6e-4
cf = steps * med_child * 0.5e-4 + out_c
print(f'\nmain-session turns: {len(mains)} turns, {steps} steps, ${act/100:.2f}; mean prompt/step {avg_main_ctx:,.0f} tokens; '
      f'child median mean-prompt/step {med_child:,.0f}')
print(f'counterfactual (same steps and output, prompt at child median, all cache-read): ${cf/100:.2f} -> difference ${(act-cf)/100:.2f}')
