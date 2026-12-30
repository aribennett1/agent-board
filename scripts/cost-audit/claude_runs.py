#!/usr/bin/env python3
"""Claude Code launches by workflow, from the launcher's run records (CLAUDE_RUNS_DIR/<launch id>/meta.json + result.json) joined to the
launching bot turn's Grok cost (Phase 2 selection, cost audit Dec 29 2026).

Read-only. For launches that started in [--from, --to): the launcher command (claude-launch / claude-tool), the --then follow-up kind
(standing-push:<kind>, or none), the bot, status, Claude's own cost, commits; joined by launch_id to the turn that issued
lifecycle.claude_dispatch_requested (its Grok cents and its tree's). Task text is never printed, only its first heading words classified
into a coarse kind (merge conflict, failing check, review fix, implementation, other) by keyword.

Usage: claude_runs.py [--from 2026-12-27T05:00] [--to 2026-12-30T05:00] [--runs-dir /workspace/agent-board-data/claude-runs] [--snap]
"""
import json
import os
import re
import sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import arg, connect  # noqa: E402

FRM, TO = arg('--from', '2026-12-27T05:00'), arg('--to', '2026-12-30T05:00')
RUNS = arg('--runs-dir', os.environ.get('CLAUDE_RUNS_DIR') or '/workspace/agent-board-data/claude-runs')
db = connect()
turn_of = {}
for meta, inv, bot in db.execute("select meta, invocation_id, bot from events where kind='lifecycle.claude_dispatch_requested' and occurred_at >= ? and occurred_at < ?", (FRM, TO)):
    lid = json.loads(meta or '{}').get('launch_id')
    if lid:
        turn_of[lid] = (inv, bot)
cost_of = {}
for tid, inv, bot, cents, root in db.execute("select a.turn_id, b.invocation_id, a.bot, a.cost_cents, a.root_turn_id from turn_attribution a join bot_turns b on b.id = a.turn_id where a.started_at >= datetime(?, '-1 day')", (FRM,)):
    cost_of[(inv, bot)] = (tid, cents, root)


def kind_of(task):
    """Coarse workflow kind of a task text by keyword (merge_conflict, failing_check, review_fix, implementation, other).

    No-example: this module reads run records and the telemetry DB when imported.
    """
    t = task.lower()
    if re.search(r'merge conflict|conflict markers|resolve the conflict|--resolve', t):
        return 'merge_conflict'
    if re.search(r'failing (check|test)|ci fail|phpstan|pint|coverage|flaky|test failure', t):
        return 'failing_check'
    if re.search(r'review (comment|thread)|reviewer|requested changes|address the comment|prc-', t):
        return 'review_fix'
    if re.search(r'implement|plan|ticket|rows-\d+', t):
        return 'implementation'
    return 'other'


ccost = {}
for meta, metrics in db.execute("select meta, metrics from events where kind='claude_code.run' and occurred_at >= ? and occurred_at < datetime(?, '+1 day')", (FRM, TO)):
    m = json.loads(meta or '{}'); x = json.loads(metrics or '{}')
    if m.get('launch_id'):
        ccost[m['launch_id']] = (x.get('cost_usd') or 0, x.get('commits') or m.get('child_commits') or 0)
agg = defaultdict(lambda: [0, 0.0, 0.0, 0, 0])
seen = 0
for lid in sorted(os.listdir(RUNS)) if os.path.isdir(RUNS) else []:
    p = os.path.join(RUNS, lid, 'meta.json')
    if not os.path.exists(p):
        continue
    try:
        m = json.load(open(p))
    except (OSError, ValueError):
        continue
    if not (FRM <= str(m.get('started_at') or '') < TO):
        continue
    seen += 1
    task = ''
    if m.get('task_file') and os.path.exists(str(m['task_file'])):
        try:
            task = open(str(m['task_file'])).read(4000)
        except OSError:
            task = ''
    then = str(m.get('then') or '-')
    k = (str(m.get('command') or '?'), 'none' if then in ('None', '-', '') else then, kind_of(task) if task else 'task_unreadable', str(m.get('bot') or '?'))
    inv_bot = turn_of.get(lid)
    grok = cost_of.get(inv_bot, (None, 0, None))[1] if inv_bot else 0
    cu, cm = ccost.get(lid, (0, 0))
    a = agg[k]
    a[0] += 1; a[1] += cu or 0; a[2] += (grok or 0) / 100; a[3] += int(cm or 0); a[4] += 1 if inv_bot else 0
print(f'{seen} launches in {FRM}..{TO} ({RUNS})')
print('launcher\tthen\ttask_kind\tbot\truns\tclaude_usd\tlaunching_turn_grok_usd\tcommits\truns_with_turn')
for k, v in sorted(agg.items(), key=lambda x: -(x[1][1] + x[1][2])):
    print('\t'.join(k) + f'\t{v[0]}\t{v[1]:.2f}\t{v[2]:.2f}\t{v[3]}\t{v[4]}')
