#!/usr/bin/env python3
"""Per ET day metrics for before/after checks of recent optimizations, normalized for workload where possible.

Read-only (snapshot for turn tables; provider/events tables are identical copies). ET day = UTC - 5 h. Columns:
  usd            provider steps (charged_cents), all conversations
  steps, avg_prompt  model steps and mean prompt tokens per step (input + cache read + cache write)
  main_prompt    mean prompt per step in bots' main conversations
  commits/pushes/reviews/videos  artifacts from turn_attribution (turn start day)
  usd_per_out    usd / (commits + pushes + QA reviews + videos): crude workload normalizer
  disc_per_sess  discovery calls (help, --help, rules, schema) per bot conversation that ran any ab call
  ident_read     share of read calls whose output equalled the previous identical call (same_output_as_prev)
  brief_kb, ctx_kb  mean returned bytes of ab brief / ab context
  coalesced      mean triggers coalesced per human-triggered main turn
  avoided        avoided wakes counted by deterministic workflows (report 53 source rows)
Usage: daily_trends.py [--from 2026-12-15] [--to 2026-12-30]
"""
import json
import os
import sqlite3
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


FRM, TO = arg('--from', '2026-12-15'), arg('--to', '2026-12-30')
db = connect(snapshot=True)
mains = list(bot_names(db))
ph = ','.join('?' * len(mains))
day = "date(datetime(occurred_at,'-5 hours'))"
lo, hi = f'{FRM}T05:00', f'{TO}T05:00'
q = lambda sql, *p: {r[0]: r[1:] for r in db.execute(sql, p).fetchall()}
prov = q(f"select {day}, sum(charged_cents)/100.0, count(*), avg(coalesce(input_tokens,0)+coalesce(cache_read_tokens,0)+coalesce(cache_write_tokens,0)) "
         f"from provider_usage_events where occurred_at >= ? and occurred_at < ? group by 1", lo, hi)
mainp = q(f"select {day}, avg(coalesce(input_tokens,0)+coalesce(cache_read_tokens,0)+coalesce(cache_write_tokens,0)) from provider_usage_events "
          f"where occurred_at >= ? and occurred_at < ? and conversation_id in ({ph}) group by 1", lo, hi, *mains)
art = q("select date(datetime(started_at,'-5 hours')), sum(commits), sum(pushes), sum(reviews), sum(videos) from turn_attribution "
        "where started_at >= ? and started_at < ? group by 1", lo, hi)
qa = q("select date(datetime(recorded_at,'-5 hours')), count(distinct repo||pr||sha) from qa_reviews where recorded_at >= ? and recorded_at < ? group by 1", lo, hi)
abq = q(f"select {day}, count(distinct session_id), "
        "sum(kind in ('ab.help','ab.--help','ab.rules','ab.schema')), "
        "sum(kind in ('ab.context','ab.brief','ab.decisions','ab.show','ab.open','ab.activity','ab.reviews') and json_extract(meta,'$.same_output_as_prev')=1), "
        "sum(kind in ('ab.context','ab.brief','ab.decisions','ab.show','ab.open','ab.activity','ab.reviews')), "
        "avg(case when kind='ab.brief' then json_extract(metrics,'$.returned_bytes') end)/1000.0, "
        "avg(case when kind='ab.context' then json_extract(metrics,'$.returned_bytes') end)/1000.0 "
        "from events where source='ab_cli' and bot is not null and occurred_at >= ? and occurred_at < ? group by 1", lo, hi)
coal = q("select date(datetime(started_at,'-5 hours')), avg(triggers_coalesced) from turn_attribution where session_kind='main' and trigger_source='human' "
         "and started_at >= ? and started_at < ? group by 1", lo, hi)
avd = q(f"select {day}, sum(coalesce(json_extract(metrics,'$.avoided_wakes'),0)) from events where source='workflow' and occurred_at >= ? and occurred_at < ? group by 1", lo, hi)
print('et_day\tusd\tsteps\tavg_prompt_k\tmain_prompt_k\tcommits\tpushes\tqa_reviews\tvideos\tusd_per_out\tdisc_per_sess\tident_read\tbrief_kb\tctx_kb\tcoalesced')
for d in sorted(prov):
    usd, n, ap = prov[d]
    mp = (mainp.get(d) or (0,))[0] or 0
    c, p, r, v = art.get(d, (0, 0, 0, 0))
    qr = (qa.get(d) or (0,))[0]
    out = (c or 0) + (p or 0) + qr + (v or 0)
    s, disc, same, reads, bkb, ckb = abq.get(d, (0, 0, 0, 0, None, None))
    co = (coal.get(d) or (None,))[0]
    print(f'{d}\t{usd:.2f}\t{n}\t{ap/1000:.0f}\t{mp/1000:.0f}\t{c}\t{p}\t{qr}\t{v}\t{(usd/out if out else 0):.2f}\t{(disc/s if s else 0):.2f}\t'
          f'{(same/reads if reads else 0):.1%}\t{bkb or 0:.1f}\t{ckb or 0:.1f}\t{(co or 0):.1f}')
