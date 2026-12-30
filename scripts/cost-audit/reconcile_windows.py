#!/usr/bin/env python3
"""Reconcile the provider on-demand billing counter with provider usage records, per snapshot window.

Read-only. For each consecutive pair of provider_period_usage snapshots in the same billing cycle since --since,
prints the counter delta and the sum of on-demand usage records whose occurred_at falls in (prev, cur], plus the
included records in the same window. Then totals for a named window (--from/--to, UTC ISO).

Usage: reconcile_windows.py --since 2026-12-29T19:09 [--from 2026-12-29T19:50 --to 2026-12-29T20:51]
"""
import argparse
import sqlite3
import os
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


ap = argparse.ArgumentParser()
ap.add_argument('--since', default='2026-12-29T19:09')
ap.add_argument('--from', dest='frm')
ap.add_argument('--to')
a = ap.parse_args()

db = connect()
snaps = db.execute(
    "select captured_at, billing_cycle_start, on_demand_used_cents from provider_period_usage "
    "where captured_at >= ? order by captured_at", (a.since,)).fetchall()
last_ingest = db.execute("select max(first_seen_at) from provider_usage_events").fetchone()[0]
print(f'usage records last ingested at {last_ingest}')
print('window_end_utc\tcounter_delta_usd\trecords_on_demand_usd\tincluded_usd\tgap_usd')
tot_c = tot_r = 0.0
for (p_at, p_cyc, p_od), (c_at, c_cyc, c_od) in zip(snaps, snaps[1:]):
    if p_cyc != c_cyc:
        continue
    r = db.execute(
        "select coalesce(sum(case when usage_type='on-demand' then charged_cents end),0), "
        "coalesce(sum(case when usage_type='included' then token_total_cents end),0) "
        "from provider_usage_events where occurred_at > ? and occurred_at <= ?", (p_at, c_at)).fetchone()
    d = (c_od - p_od) / 100
    tot_c += d
    tot_r += r[0] / 100
    flag = '' if c_at < last_ingest else '  (records not yet ingested)'
    print(f'{c_at[:16]}\t{d:.2f}\t{r[0]/100:.2f}\t{r[1]/100:.2f}\t{d - r[0]/100:.2f}{flag}')
print(f'TOTAL since {a.since}: counter {tot_c:.2f}  records {tot_r:.2f}')

if a.frm and a.to:
    s = [x for x in snaps if a.frm <= x[0] <= a.to]
    if len(s) >= 2:
        d = (s[-1][2] - s[0][2]) / 100
        r = db.execute(
            "select coalesce(sum(case when usage_type='on-demand' then charged_cents end),0)/100.0, "
            "coalesce(sum(case when usage_type='included' then token_total_cents end),0)/100.0, count(*) "
            "from provider_usage_events where occurred_at > ? and occurred_at <= ?", (s[0][0], s[-1][0])).fetchone()
        print(f'\nNamed window {s[0][0]} .. {s[-1][0]}: counter {d:.2f} USD; on-demand records {r[0]:.2f}; '
              f'included records {r[1]:.2f}; steps {r[2]}')
