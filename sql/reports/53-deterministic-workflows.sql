-- Deterministic board workflows (src/workflow-log.ts): runs, bot wakes avoided, and runs that still needed a bot, per workflow and day (UTC).
SELECT substr(occurred_at, 1, 10) AS day, workflow, COUNT(*) AS runs,
  SUM(COALESCE(json_extract(metrics, '$.avoided_wakes'), 0)) AS avoided_wakes,
  SUM(COALESCE(json_extract(metrics, '$.needed_bot'), 0)) AS needed_bot
FROM events WHERE kind LIKE 'workflow.%'
GROUP BY day, workflow ORDER BY day DESC, workflow;
