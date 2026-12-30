#!/usr/bin/env python3
"""Why CLI documentation lookups per conversation rose (cost audit Dec 29 2026 §5: 0.8-1.3 on Dec 17-25, 1.59 on Dec 28, 2.37 on Dec 29).

Read-only. Per ET day: bot conversations that ran `ab` (main vs sand-subagent-*), discovery calls (help, --help, rules, schema) per
conversation of each kind, the share of subagent conversations that look anything up, mean returned KB, and the share of lookups that are
`--full`. Then, for --top-from..--to: which topics `ab help <topic>` / `ab schema <topic>` asked for (decoded by hashing each command name
the way the CLI hashes argv: sha256 of JSON.stringify([command, topic]); unmatched topics print as <other>), and which command each
conversation ran next after a lookup (what the lookup was for). Separates a per-conversation rise (more lookups in each fresh context)
from a mix shift (more fresh contexts, each looking up as before).

Usage: discovery_trend.py [--from 2026-12-17] [--to 2026-12-30] [--top-from 2026-12-28T05:00] [--top-to 2026-12-30T05:00]
"""
import hashlib
import json
import os
import re
import sys
from collections import Counter, defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import DISCOVERY, arg, bot_names, connect  # noqa: E402

FRM, TO = arg('--from', '2026-12-17'), arg('--to', '2026-12-30')
TFRM, TTO = arg('--top-from', '2026-12-28T05:00'), arg('--top-to', '2026-12-30T05:00')
db = connect()
mains = set(bot_names(db))
AB = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'bin', 'ab.mjs')
commands = sorted(set(re.findall(r'cmd === "([a-z][a-z0-9-]*)"', open(AB).read())) | {'brief', 'handoff', 'all', 'decision', 'reply', 'ask'})


def sha(argv):
    """sha256 hex of the CLI's argv JSON (src/telemetry.ts hashOf(JSON.stringify(argv))); sha(['help']) starts 74f8312970e9, the
    args_sha256 the CLI records for a bare `ab help`.

    No-example: this module runs read-only queries on the live telemetry DB when imported.
    """
    return hashlib.sha256(json.dumps(argv, separators=(',', ':')).encode()).hexdigest()


decode = {}
for c in commands:
    for head in ('help', 'schema', 'rules'):
        decode[sha([head, c])] = f'{head} {c}'
        decode[sha([head, c, '--full'])] = f'{head} {c} --full'
    decode[sha([c, '--help'])] = f'{c} --help'

day = "date(datetime(occurred_at,'-5 hours'))"
rows = db.execute(f"select {day} d, session_id, kind, json_extract(meta,'$.args_shape'), coalesce(json_extract(metrics,'$.returned_bytes'), json_extract(metrics,'$.stdout_bytes')), occurred_at, "
                  "json_extract(meta,'$.args_sha256') from events where source='ab_cli' and bot is not null and session_id is not null and kind != 'turn.started' "
                  "and occurred_at >= ? and occurred_at < ? order by occurred_at", (FRM + 'T05:00', TO + 'T05:00')).fetchall()
per = defaultdict(lambda: {'main': set(), 'sub': set(), 'disc_main': 0, 'disc_sub': 0, 'sub_with_disc': set(), 'kb': 0.0, 'full': 0})
for d, s, k, shape, rb, at, h in rows:
    kind = 'main' if s in mains else 'sub'
    p = per[d]
    p[kind].add(s)
    shape = json.loads(shape or '[]')
    if k in DISCOVERY or '--help' in shape:
        p['disc_' + kind] += 1
        p['kb'] += (rb or 0) / 1000
        p['full'] += '--full' in shape
        if kind == 'sub':
            p['sub_with_disc'].add(s)
print('et_day\tmain_convs\tsub_convs\tdisc_main\tdisc_sub\tdisc_per_main\tdisc_per_sub\tsub_share_looking_up\tdisc_per_conv_all\tmean_kb\tfull_share')
for d in sorted(per):
    p = per[d]
    m, s = len(p['main']), len(p['sub'])
    n = p['disc_main'] + p['disc_sub']
    print(f"{d}\t{m}\t{s}\t{p['disc_main']}\t{p['disc_sub']}\t{p['disc_main']/max(m,1):.2f}\t{p['disc_sub']/max(s,1):.2f}\t"
          f"{len(p['sub_with_disc'])/max(s,1):.0%}\t{n/max(m+s,1):.2f}\t{p['kb']/max(n,1):.1f}\t{p['full']/max(n,1):.0%}")

top, nxt, first = Counter(), Counter(), Counter()
conv_calls = defaultdict(list)
for d, s, k, shape, rb, at, h in rows:
    if TFRM <= at < TTO:
        conv_calls[s].append((k, json.loads(shape or '[]'), h))
for s, calls in conv_calls.items():
    if calls:
        first[calls[0][0]] += 1
    for i, (k, shape, h) in enumerate(calls):
        if not (k in DISCOVERY or '--help' in shape):
            continue
        label = k[3:] + (' --full' if '--full' in shape else '') if len(shape) == ('--full' in shape) else decode.get(h, k[3:] + ' <other>')
        top[label] += 1
        after = next((c[0] for c in calls[i + 1:] if not (c[0] in DISCOVERY or '--help' in c[1])), None)
        if after:
            nxt[after] += 1
print(f'\n{TFRM}..{TTO}: lookups by topic (top 30)')
for t, n in top.most_common(30):
    print(f'  {n}\t{t}')
print('\nfirst ab call of each conversation (top 10):', ', '.join(f'{k}={n}' for k, n in first.most_common(10)))
print('command run next after a lookup (top 20):', ', '.join(f'{k}={n}' for k, n in nxt.most_common(20)))
