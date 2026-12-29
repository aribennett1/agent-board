#!/usr/bin/env python3
"""Fit the provider's effective per-token prices from usage records (charged_cents vs token columns), per model.

Read-only. Least squares (no intercept) of charged_cents on input, cache_read, cache_write, output tokens for
on-demand records since --since. Reports $/M tokens and the fit residual, so savings estimates use observed prices.

Usage: fit_prices.py [--since 2026-12-22]
"""
import sqlite3
import sys

import numpy as np
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


since = sys.argv[sys.argv.index('--since') + 1] if '--since' in sys.argv else '2026-12-22'
db = connect()
models = db.execute("select model, count(*), sum(charged_cents)/100.0 from provider_usage_events where occurred_at >= ? "
                    "and usage_type='on-demand' group by model order by 3 desc", (since,)).fetchall()
print(f'on-demand records since {since}')
print('model\tsteps\tusd\t$/M input\t$/M cache_read\t$/M cache_write\t$/M output\tR2\tmax_abs_resid_c')
for model, n, usd in models:
    rows = db.execute("select coalesce(input_tokens,0), coalesce(cache_read_tokens,0), coalesce(cache_write_tokens,0), coalesce(output_tokens,0), "
                      "coalesce(charged_cents,0) from provider_usage_events where occurred_at >= ? and usage_type='on-demand' and model is ?",
                      (since, model)).fetchall()
    a = np.array(rows, dtype=float)
    X, y = a[:, :4], a[:, 4]
    if n < 20:
        print(f'{model}\t{n}\t{usd:.2f}\t(too few rows)')
        continue
    coef, *_ = np.linalg.lstsq(X, y, rcond=None)
    pred = X @ coef
    ss = ((y - y.mean()) ** 2).sum()
    r2 = 1 - ((y - pred) ** 2).sum() / ss if ss else 1
    per_m = coef * 1e6 / 100
    print(f'{model}\t{n}\t{usd:.2f}\t' + '\t'.join(f'{p:.3f}' for p in per_m) + f'\t{r2:.4f}\t{np.abs(y - pred).max():.2f}')
