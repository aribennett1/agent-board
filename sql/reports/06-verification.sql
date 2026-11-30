-- Verification (php-check queue): jobs, pass/fail, queue wait, run time, retries (prior jobs on the same branch and
-- fingerprint), receipt reuse at enqueue, and per-step durations. Params: :since (ISO).
SELECT 'job' AS level, coalesce(bot, '(unknown)') AS who, NULL AS step,
       count(*) AS n,
       sum(outcome = 'pass') AS passed, sum(outcome = 'fail') AS failed,
       round(avg(json_extract(metrics, '$.queue_wait_ms')) / 1000.0, 1) AS avg_queue_wait_s,
       round(max(json_extract(metrics, '$.queue_wait_ms')) / 1000.0, 1) AS max_queue_wait_s,
       round(avg(duration_ms) / 1000.0, 1) AS avg_run_s,
       sum(json_extract(metrics, '$.prior_jobs_same_fingerprint') > 0) AS reruns_same_files
FROM events WHERE source = 'verification' AND kind = 'php_check.job' AND occurred_at >= :since GROUP BY 2
UNION ALL
SELECT 'step', NULL, json_extract(meta, '$.step'), count(*), sum(outcome = 'pass'), sum(outcome = 'fail'), NULL, NULL,
       round(avg(duration_ms) / 1000.0, 1), count(DISTINCT json_extract(meta, '$.failure_fingerprint'))
FROM events WHERE source = 'verification' AND kind = 'php_check.step' AND occurred_at >= :since GROUP BY 3
UNION ALL
SELECT 'enqueue', outcome, NULL, count(*), NULL, NULL, NULL, NULL, NULL, sum(json_extract(meta, '$.receipt_reuse') = 1)
FROM events WHERE source = 'verification' AND kind = 'php_check.enqueue' AND occurred_at >= :since GROUP BY 2
ORDER BY 1, 2, 3;
