-- Script vs AI (source 'automation', src/work-ledger.ts automationOp): per operation (ci_rerun, ci_rerun_verified,
-- mark_ready, dispatch, infra_escalation), how often it ran, succeeded, involved an AI turn, escalated, recovered abandoned
-- work and was verified by GitHub afterwards, with retries and time. Params: :since (ISO).
SELECT json_extract(meta, '$.op') AS op, outcome,
       count(*) AS runs,
       sum(json_extract(meta, '$.ai_involved')) AS ai_involved,
       sum(json_extract(meta, '$.escalation') IS NOT NULL) AS escalated,
       sum(json_extract(meta, '$.recovered')) AS recovered,
       sum(json_extract(meta, '$.verified_progress')) AS verified_by_github,
       sum(json_extract(metrics, '$.retries')) AS retries,
       round(sum(duration_ms) / 1000.0, 1) AS seconds
FROM events WHERE source = 'automation' AND occurred_at >= :since GROUP BY 1, 2 ORDER BY runs DESC;
