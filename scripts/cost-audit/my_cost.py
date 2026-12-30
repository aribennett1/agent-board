#!/usr/bin/env python3
"""Cost of this investigation: this Claude Code session's tokens from claude_code_messages, priced with rates fitted on
completed sessions (claude_cost_usd = Claude Code's own estimate; least squares on per-session token sums, single-model
sessions only). Read-only. The session's own claude_cost_usd appears only after it ends, so this is an estimate.

Usage: my_cost.py [--cwd /workspace/es-wt-telemetry-audit]
"""
import sqlite3
import sys

import numpy as np
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


cwd = sys.argv[sys.argv.index('--cwd') + 1] if '--cwd' in sys.argv else '/workspace/es-wt-telemetry-audit'
db = connect()
rows = db.execute("select s.claude_cost_usd, sum(m.input_tokens), sum(m.cache_read_tokens), sum(m.cache_write_tokens), sum(m.output_tokens) "
                  "from claude_code_sessions s join claude_code_messages m using(session_id) where s.claude_cost_usd > 0 and s.models = 'claude-opus-5-5' "
                  "group by s.session_id").fetchall()
a = np.array(rows, dtype=float)
# Uncached input is a few hundred tokens per session, so its coefficient is not identifiable (it came out negative): fit without it.
X = a[:, 2:]
c3, *_ = np.linalg.lstsq(X, a[:, 0], rcond=None)
coef = np.concatenate([[0.0], c3])
pred = X @ c3
r2 = 1 - ((a[:, 0] - pred) ** 2).sum() / ((a[:, 0] - a[:, 0].mean()) ** 2).sum()
print(f'fitted Claude Code (opus-5-5) $/M tokens from {len(rows)} sessions: input {coef[0]*1e6:.2f}, cache_read {coef[1]*1e6:.3f}, '
      f'cache_write {coef[2]*1e6:.2f}, output {coef[3]*1e6:.2f} (R2 {r2:.4f})')
me = db.execute("select s.session_id, s.first_at, max(m.occurred_at), count(*), sum(m.input_tokens), sum(m.cache_read_tokens), sum(m.cache_write_tokens), "
                "sum(m.output_tokens) from claude_code_sessions s join claude_code_messages m using(session_id) where s.cwd = ? group by s.session_id", (cwd,)).fetchall()
for sid, f, l, n, i, cr, cw, o in me:
    usd = i * coef[0] + cr * coef[1] + cw * coef[2] + o * coef[3]
    print(f'session {sid[:8]}.. {f} .. {l}: {n} messages, input {i:,}, cache_read {cr:,}, cache_write {cw:,}, output {o:,} -> est ${usd:.2f}')
