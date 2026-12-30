#!/usr/bin/env python3
"""Read-only ad-hoc SQL runner used during the audit.

Usage: q.py [--board] "SQL" ["SQL" ...]
Opens telemetry.db (or board.db with --board) with mode=ro and prints each result as tab-separated text.
Only aggregate queries were run through it; it never writes.
"""
import sqlite3
import sys
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, SNAP, arg, bot_names, connect, ts  # noqa: E402,F401


args = sys.argv[1:]
path = os.environ.get('TELEMETRY_DB') or '/workspace/agent-board-data/telemetry.db'
if args and args[0] == '--board':
    path = os.environ.get('AGENT_BOARD_DB') or '/workspace/agent-board-data/board.db'
    args = args[1:]
elif args and args[0] == '--snap':  # the recomputed copy made by snapshot_recompute.mjs
    path = SNAP
    args = args[1:]
c = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=5)


def fmt(v):
    """Format one SQLite value for tab-separated output: floats to 2 decimals, NULL as empty; returns a string.

    No-example: this module runs read-only queries on the live telemetry DB when imported.
    """
    if v is None:
        return ''
    if isinstance(v, float):
        return f'{v:.2f}'
    return str(v)


for sql in args:
    cur = c.execute(sql)
    print('\t'.join(d[0] for d in cur.description))
    for r in cur.fetchall():
        print('\t'.join(fmt(v) for v in r))
    print()
