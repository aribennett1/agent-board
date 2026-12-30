#!/usr/bin/env python3
"""One-command cost measurement for a window, and a before/after comparison normalized for workload (cost audit Dec 29 2026).

Read-only (costlib.connect opens every store with mode=ro). Deterministic: the same rows give the same JSON.

  cost_metrics.py measure --since ISO --until ISO [--label NAME] [--json OUT] [--snap]
  cost_metrics.py compare BASELINE.json AFTER.json            (two saved measurements)
  cost_metrics.py compare BASELINE.json --since ISO --until ISO (measure the after window now, then compare)

Windows are [since, until) in UTC. Turn-level numbers use turn_attribution rows whose turn STARTED in the window; the collector recomputes
them hourly over the last 3 days, so measure a window once the 3-hour ingestion lag has passed (or pass --snap after
snapshot_recompute.mjs). What it reports (all money in USD):
  provider      bot inference spend: on-demand / included, steps, tokens by class (input = uncached), spend by token class at fitted prices
  context       main-session prompt per step (mean, p90, max), steps over 300K and their spend, compaction drops (>50%), context alerts
  turns         turn spend by role (parent orchestration = main turns that spawned subagents), outcome, spend class, steps
  parentage     subagent turns by parent link: confirmed / correlated / none
  duplicates    duplicate-outcome turns and spend; brief work-claim outcomes (held_by_other = a second run told); session routes
  discovery     help / rules / schema calls, per bot conversation, after the conversation's first, issuing-step and carried-context spend
  claude_code   Claude Code runs and their own cost estimate (a separate provider, never added to bot spend); bot spend of launching turns
  work          outputs (commits, pushes, QA reviews, videos, plans), completed work items, cost and steps per completed item / output
  unattributed  spend no turn carries (window_split): no bot identity, unassigned bot-session steps
  pilot         Phase 2 Claude dispatch pilot (claude_dispatch.pilot events, AB_CLAUDE_DISPATCH): launches by outcome, their Claude runs, cost, commits
"""
import json
import os
import statistics
import sys
from collections import Counter, defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import costlib as L  # noqa: E402


def _pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(len(xs) * q))] if xs else 0


def measure(db, since, until, label=None):
    """All metrics for [since, until) as one JSON-ready dict (see the module docstring for the sections).

    >>> import sqlite3; d = sqlite3.connect(':memory:'); _ = d.executescript(open(L.HERE + '/../../telemetry-schema.sql').read())
    >>> m = measure(d, '2026-12-29T05:00:00Z', '2026-12-30T05:00:00Z', 'empty'); (m['label'], m['provider']['usd'], m['work']['completed_items'])
    ('empty', 0.0, 0)
    """
    q = lambda sql, *p: db.execute(sql, p).fetchall()
    out = {'label': label or f'{since}..{until}', 'since': since, 'until': until, 'schema': 1}
    names = L.bot_names(db)
    mains = set(names)

    # provider
    prov = q("select coalesce(usage_type,''), count(*), sum(coalesce(charged_cents,0)), sum(coalesce(input_tokens,0)), sum(coalesce(cache_read_tokens,0)), "
             "sum(coalesce(cache_write_tokens,0)), sum(coalesce(output_tokens,0)) from provider_usage_events where occurred_at >= ? and occurred_at < ? group by 1", since, until)
    tok = dict(input=0, cache_read=0, cache_write=0, output=0)
    usd_by_type, steps = {}, 0
    for ut, n, c, i, cr, cw, o in prov:
        usd_by_type[ut or 'unknown'] = round(c / 100, 2)
        steps += n
        tok['input'] += i; tok['cache_read'] += cr; tok['cache_write'] += cw; tok['output'] += o
    usd = round(float(sum(usd_by_type.values())), 2)
    counter = q("select sum(counter_delta_cents), sum(records_cents), count(*) from provider_billing_deltas where from_at >= ? and to_at <= ?", since, until)[0]
    out['provider'] = {
        'usd': usd, 'usd_by_usage_type': usd_by_type, 'steps': steps, 'tokens': tok,
        'usd_by_token_class_fitted': {k: round(v * L.PRICE[k] / 100, 2) for k, v in tok.items()},
        'mean_prompt_per_step': round((tok['input'] + tok['cache_read'] + tok['cache_write']) / steps) if steps else 0,
        'billing_counter_days_in_window': counter[2], 'billing_counter_usd': round((counter[0] or 0) / 100, 2),
    }

    # context
    steps_by = L.load_steps(db, since, until)
    main_prompts, over, over_c, drops = [], 0, 0.0, 0
    for c, st in steps_by.items():
        if c not in mains:
            continue
        prev = None
        for _, p, cents in st:
            main_prompts.append(p)
            if p > L.CONTEXT_ALERT_TOKENS:
                over += 1; over_c += cents
            if prev and p and p < 0.5 * prev:
                drops += 1
            prev = p or prev
    alerts = q("select kind, count(*) from events where source='collector' and kind in ('context.alert','context.growth','context.compaction') and occurred_at >= ? and occurred_at < ? group by 1", since, until)
    out['context'] = {
        'main_steps': len(main_prompts), 'main_prompt_mean': round(statistics.mean(main_prompts)) if main_prompts else 0,
        'main_prompt_p90': _pct(main_prompts, 0.9), 'main_prompt_max': max(main_prompts, default=0),
        'main_steps_over_300k': over, 'main_usd_over_300k': round(over_c / 100, 2), 'main_compaction_drops': drops,
        'alert_events': {k: n for k, n in alerts},
    }

    # turns (turn_attribution, started in window)
    rows = [dict(zip([d[0] for d in cur.description], r)) for cur in [db.execute("select * from turn_attribution where started_at >= ? and started_at < ?", (since, until))] for r in cur.fetchall()]
    kids = defaultdict(list)
    for r in rows:
        if r['parent_turn_id']:
            kids[r['parent_turn_id']].append(r)

    def role(r):
        if r['session_kind'] == 'main':
            return 'main_parent' if kids.get(r['turn_id']) else 'main_direct'
        if r['session_kind'] == 'subagent':
            return 'subagent' if r['parent_turn_id'] else 'subagent_noparent'
        return r['session_kind']

    def agg(keyf, sel=lambda r: True):
        a = defaultdict(lambda: {'turns': 0, 'usd': 0.0, 'steps': 0, 'artifacts': 0})
        for r in rows:
            if not sel(r):
                continue
            x = a[keyf(r)]
            x['turns'] += 1; x['usd'] += r['cost_cents'] / 100; x['steps'] += r['steps'] or 0; x['artifacts'] += r['artifact_total'] or 0
        return {k: {**v, 'usd': round(v['usd'], 2)} for k, v in sorted(a.items())}

    turn_usd = round(sum(r['cost_cents'] for r in rows) / 100, 2)
    spend_class = lambda r: {'no_op': 'avoidable', 'duplicate': 'avoidable', 'waiting': 'likely_avoidable', 'administrative': 'overhead'}.get(r['outcome'], 'productive')
    out['turns'] = {
        'turns': len(rows), 'usd': turn_usd, 'steps': sum(r['steps'] or 0 for r in rows),
        'by_role': agg(role), 'by_outcome': agg(lambda r: r['outcome']), 'by_spend_class': agg(spend_class),
        'parent_orchestration_usd': round(sum(r['cost_cents'] for r in rows if role(r) == 'main_parent') / 100, 2),
        'main_session_usd': round(sum(r['cost_cents'] for r in rows if r['session_kind'] == 'main') / 100, 2),
        'rules_versions': sorted({r['rules_version'] for r in rows}),
    }
    subs = [r for r in rows if r['session_kind'] == 'subagent']
    out['parentage'] = agg(lambda r: {'exact': 'confirmed', 'correlated': 'correlated'}.get(r['trigger_attribution'], 'none'), lambda r: r['session_kind'] == 'subagent')
    out['parentage']['subagent_turns'] = len(subs)

    # duplicates
    dup = [r for r in rows if r['outcome'] == 'duplicate']
    claims = q("select json_extract(meta,'$.claim'), count(*) from events where source='ab_cli' and kind='ab.brief' and json_extract(meta,'$.claim') is not null "
               "and occurred_at >= ? and occurred_at < ? group by 1", since, until)
    routes = q("select coalesce(outcome,''), count(*) from events where kind='session.route' and occurred_at >= ? and occurred_at < ? group by 1", since, until)
    out['duplicates'] = {
        'turns': len(dup), 'usd': round(sum(r['cost_cents'] for r in dup) / 100, 2),
        'by_kind': dict(Counter(r['outcome_basis'] for r in dup)),
        'overlap_same_target_turns': sum(1 for r in rows if r['overlap_same_target']),
        'brief_claims': {k: n for k, n in claims}, 'session_routes': {k: n for k, n in routes},
    }

    # discovery
    calls = L.load_calls(db, since, until, mains)
    issuer, per_step = L.issuers(calls, steps_by)
    convs = {c['sess'] for c in calls}
    seen, disc, after_first, disc_step, disc_carry, disc_bytes = set(), 0, 0, 0.0, 0.0, 0
    by_shape = Counter()
    for i, c in enumerate(calls):
        if not (c['kind'] in L.DISCOVERY or c['help']):
            continue
        disc += 1
        if c['sess'] in seen:
            after_first += 1
        seen.add(c['sess'])
        disc_step += L.step_share(i, calls, steps_by, issuer, per_step)
        disc_carry += L.carry_cents(c, steps_by)
        disc_bytes += c['rb']
        by_shape[c['kind'] + (' --help' if c['help'] and c['kind'] not in L.DISCOVERY else ' --full' if c['full'] else ' <topic>' if c['nargs'] else '')] += 1
    sub_convs = {c['sess'] for c in calls if c['sess'].startswith('sand-subagent-')}
    out['discovery'] = {
        'calls': disc, 'bot_conversations': len(convs), 'per_conversation': round(disc / len(convs), 2) if convs else 0,
        'subagent_conversations': len(sub_convs), 'after_first_in_conversation': after_first,
        'issuing_step_usd': round(disc_step / 100, 2), 'carried_context_usd': round(disc_carry / 100, 2),
        'returned_kb': round(disc_bytes / 1000, 1), 'by_shape': dict(sorted(by_shape.items())),
        'ab_calls': len(calls), 'brief_calls': sum(1 for c in calls if c['kind'] == 'ab.brief'),
    }

    # claude code (its own estimate; a separate provider)
    cc = q("select coalesce(outcome,''), count(*), sum(coalesce(json_extract(metrics,'$.cost_usd'),0)) from events where source='subprocess' and kind='claude_code.run' "
           "and occurred_at >= ? and occurred_at < ? group by 1", since, until)
    launching = [r for r in rows if (r['claude_runs'] or 0) > 0]
    out['claude_code'] = {
        'runs': sum(n for _, n, _ in cc), 'runs_by_outcome': {k: n for k, n, _ in cc}, 'usd_estimate': round(sum(c for _, _, c in cc), 2),
        'launching_turns': len(launching), 'launching_turns_bot_usd': round(sum(r['cost_cents'] for r in launching) / 100, 2),
        'launching_turns_claude_usd': round(sum(r['claude_cost_usd'] or 0 for r in launching), 2),
        'blocked_launches': q("select count(*) from events where kind='claude_code.blocked' and occurred_at >= ? and occurred_at < ?", since, until)[0][0],
    }

    # work and quality
    qa = q("select count(distinct repo || '#' || pr || '@' || sha), sum(verdict='approve'), sum(verdict='request_changes') from "
           "(select repo, pr, sha, max(verdict) verdict from qa_reviews where recorded_at >= ? and recorded_at < ? group by 1,2,3)", since, until)[0]
    findings = q("select count(*), sum(verify='kept'), sum(verify='dropped'), sum(outcome='fixed') from qa_findings where coalesce(found_at, verify_at, drafted_at) is not null "
                 "and coalesce(verify_at, drafted_at, board_at) >= ? and coalesce(verify_at, drafted_at, board_at) < ?", since, until)[0]
    sums = lambda k: sum(r[k] or 0 for r in rows)
    completed = {r['deliverable_key'] for r in rows if r['deliverable_key'] and r['outcome'] in ('implementation', 'verification')}
    outputs = sums('commits') + sums('pushes') + (qa[0] or 0) + sums('videos') + sums('plans')
    handoffs = q("select count(*) from events where source='ab_cli' and kind='ab.handoff' and outcome='ok' and occurred_at >= ? and occurred_at < ?", since, until)[0][0]
    out['work'] = {
        'commits': sums('commits'), 'pushes': sums('pushes'), 'videos': sums('videos'), 'plans': sums('plans'), 'cards_raised': sums('cards_raised'),
        'replies': sums('replies'), 'qa_reviews': qa[0] or 0, 'qa_approvals': qa[1] or 0, 'qa_change_requests': qa[2] or 0,
        'qa_findings': findings[0] or 0, 'qa_findings_kept': findings[1] or 0, 'qa_findings_dropped': findings[2] or 0, 'handoffs': handoffs,
        'outputs': outputs, 'completed_items': len(completed),
        'usd_per_completed_item': round(usd / len(completed), 2) if completed else None,
        'turn_usd_per_completed_item': round(turn_usd / len(completed), 2) if completed else None,
        'steps_per_completed_item': round(steps / len(completed), 1) if completed else None,
        'usd_per_output': round(usd / outputs, 2) if outputs else None,
    }

    # unattributed
    split = L.window_split(db, since, until)
    out['unattributed'] = {k: {'steps': v[0], 'usd': round(v[1] / 100, 2)} for k, v in sorted(split.items())}
    out['unattributed']['share_not_in_a_turn'] = round(sum(v[1] for k, v in split.items() if k in ('no_ab_conversation', 'session_unassigned')) / max(usd * 100, 1e-9), 3) if usd else 0

    # Phase 2 pilot (deterministic Claude dispatch, docs/cost-opt-2026-12-29.md)
    pilot = q("select coalesce(outcome,''), json_extract(meta,'$.launch_id') from events where kind = 'claude_dispatch.pilot' and occurred_at >= ? and occurred_at < ?", since, until)
    runs = {lid: (o, c, cm) for lid, o, c, cm in q("select json_extract(meta,'$.launch_id'), outcome, coalesce(json_extract(metrics,'$.cost_usd'),0), coalesce(json_extract(meta,'$.child_commits'),0) "
                                                    "from events where kind='claude_code.run' and occurred_at >= ?", since)}
    by = defaultdict(lambda: {'launches': 0, 'claude_runs_seen': 0, 'claude_usd': 0.0, 'commits': 0})
    for outcome, lid in pilot:
        b = by[outcome]
        b['launches'] += 1
        if lid in runs:
            b['claude_runs_seen'] += 1; b['claude_usd'] = round(b['claude_usd'] + (runs[lid][1] or 0), 2); b['commits'] += int(runs[lid][2] or 0)
    out['pilot'] = dict(by)
    return out


# Metrics compared, with how to normalize: 'abs' (raw), 'per_item' (divide by completed items), 'per_output' (divide by outputs).
COMPARE = [
    ('provider.usd', 'per_item'), ('provider.steps', 'per_item'), ('provider.tokens.input', 'per_item'), ('provider.tokens.cache_read', 'per_item'),
    ('provider.tokens.cache_write', 'per_item'), ('provider.tokens.output', 'per_item'), ('provider.mean_prompt_per_step', 'abs'),
    ('context.main_prompt_mean', 'abs'), ('context.main_prompt_max', 'abs'), ('context.main_steps_over_300k', 'abs'),
    ('turns.parent_orchestration_usd', 'per_item'), ('turns.main_session_usd', 'per_item'),
    ('duplicates.usd', 'per_item'), ('duplicates.turns', 'per_item'),
    ('discovery.per_conversation', 'abs'), ('discovery.calls', 'per_item'), ('discovery.issuing_step_usd', 'per_item'), ('discovery.carried_context_usd', 'per_item'),
    ('claude_code.usd_estimate', 'per_item'), ('claude_code.launching_turns_bot_usd', 'per_item'),
    ('work.completed_items', 'abs'), ('work.outputs', 'abs'), ('work.commits', 'abs'), ('work.qa_reviews', 'abs'), ('work.qa_findings_kept', 'abs'), ('work.videos', 'abs'),
    ('work.usd_per_completed_item', 'abs'), ('work.steps_per_completed_item', 'abs'), ('work.usd_per_output', 'abs'),
    ('unattributed.share_not_in_a_turn', 'abs'),
]


def get(m, path):
    """Value at a dotted path in a measurement dict, or None.

    >>> get({'a': {'b': 2}}, 'a.b'), get({'a': {}}, 'a.c')
    (2, None)
    """
    for p in path.split('.'):
        if not isinstance(m, dict) or p not in m:
            return None
        m = m[p]
    return m


def compare(base, after):
    """Rows (metric, baseline, after, change %, after scaled to the baseline's workload) for COMPARE. Scaling divides by the after window's
    completed items (or outputs) and multiplies by the baseline's, so fewer tasks never read as savings.

    >>> b = {'work': {'completed_items': 10, 'outputs': 20}, 'provider': {'usd': 100.0}}; a = {'work': {'completed_items': 5, 'outputs': 10}, 'provider': {'usd': 60.0}}
    >>> [r for r in compare(b, a) if r[0] == 'provider.usd'][0]
    ('provider.usd', 100.0, 60.0, -40.0, 120.0)
    """
    rows = []
    for path, norm in COMPARE:
        bv, av = get(base, path), get(after, path)
        chg = round((av - bv) / bv * 100, 1) if isinstance(bv, (int, float)) and isinstance(av, (int, float)) and bv else None
        scaled = None
        if norm != 'abs' and isinstance(av, (int, float)):
            k = 'completed_items' if norm == 'per_item' else 'outputs'
            bw, aw = get(base, 'work.' + k), get(after, 'work.' + k)
            if bw and aw:
                scaled = round(av / aw * bw, 2)
        rows.append((path, bv, av, chg, scaled))
    return rows


def print_compare(base, after):
    """Print the comparison table (tab-separated) with both windows' labels; returns nothing.

    >>> print_compare({'label': 'b', 'work': {}}, {'label': 'a', 'work': {}})  # doctest: +ELLIPSIS
    baseline: b
    after:    a
    ...
    """
    print(f"baseline: {base.get('label')}\nafter:    {after.get('label')}")
    print('metric\tbaseline\tafter\tchange_%\tafter_at_baseline_workload')
    for path, bv, av, chg, scaled in compare(base, after):
        f = lambda v: '' if v is None else str(v)
        print(f'{path}\t{f(bv)}\t{f(av)}\t{f(chg)}\t{f(scaled)}')


def main(argv):
    """CLI entry: `measure` or `compare` (module docstring); returns the exit code.

    >>> main(['nope'])
    2
    """
    if not argv or argv[0] not in ('measure', 'compare'):
        print(__doc__, file=sys.stderr)
        return 2
    if argv[0] == 'measure':
        since, until = L.arg('--since', None), L.arg('--until', None)
        if not since or not until:
            print('measure needs --since and --until', file=sys.stderr)
            return 2
        m = measure(L.connect(), since, until, L.arg('--label', None))
        text = json.dumps(m, indent=1, sort_keys=True)
        dest = L.arg('--json', None)
        if dest:
            open(dest, 'w').write(text + '\n')
            print(f'wrote {dest}')
        else:
            print(text)
        return 0
    base = json.load(open(argv[1]))
    if len(argv) > 2 and not argv[2].startswith('--'):
        after = json.load(open(argv[2]))
    else:
        after = measure(L.connect(), L.arg('--since', None), L.arg('--until', None), L.arg('--label', None))
    print_compare(base, after)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
