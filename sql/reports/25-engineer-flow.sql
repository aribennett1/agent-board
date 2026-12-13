-- Engineer flow (source 'flow', docs/telemetry.md "Engineer flow"): one row per metric. metric/key/n/p50/p90/p95/total_ms. Params: :since (ISO).
-- actionable_to_dispatch: work_item_actionable -> next wake_requested of the same item. waits: closed wait intervals by reason (ms).
-- wakes: wake.summary by classification with queue latency and observed span. rework: events by category. gaps: heartbeat gaps.
WITH act AS (
  SELECT a.correlation_id AS item, a.occurred_at AS at,
         (SELECT min(r.occurred_at) FROM events r WHERE r.source = 'flow' AND r.kind = 'lifecycle.wake_requested' AND r.correlation_id = a.correlation_id AND r.occurred_at >= a.occurred_at) AS dispatched
  FROM events a WHERE a.source = 'flow' AND a.kind = 'lifecycle.work_item_actionable' AND a.occurred_at >= :since
), lat AS (
  SELECT 'actionable_to_dispatch_ms' AS metric, 'all' AS key, CAST((julianday(dispatched) - julianday(at)) * 86400000 AS INTEGER) AS v FROM act WHERE dispatched IS NOT NULL
  UNION ALL SELECT 'wait_ms', json_extract(meta, '$.reason'), duration_ms FROM events WHERE source = 'flow' AND kind = 'wait.end' AND occurred_at >= :since
  UNION ALL SELECT 'wake_queue_latency_ms', outcome, json_extract(metrics, '$.queue_latency_ms') FROM events WHERE source = 'flow' AND kind = 'wake.summary' AND occurred_at >= :since
  UNION ALL SELECT 'wake_observed_span_ms', outcome, json_extract(metrics, '$.observed_span_ms') FROM events WHERE source = 'flow' AND kind = 'wake.summary' AND occurred_at >= :since
  UNION ALL SELECT 'claude_execution_ms', outcome, duration_ms FROM events WHERE source = 'flow' AND kind = 'lifecycle.claude_execution_completes' AND occurred_at >= :since
  UNION ALL SELECT 'ci_check_ms', outcome, duration_ms FROM events WHERE source = 'flow' AND kind = 'lifecycle.ci_completes' AND occurred_at >= :since
  UNION ALL SELECT 'gap_ms', kind, duration_ms FROM events WHERE source = 'flow' AND kind LIKE 'gap.%' AND occurred_at >= :since
), ranked AS (
  SELECT metric, key, v, row_number() OVER (PARTITION BY metric, key ORDER BY v) AS rn, count(*) OVER (PARTITION BY metric, key) AS n FROM lat WHERE v IS NOT NULL
)
SELECT metric, key, max(n) AS n,
       max(CASE WHEN rn = max(1, CAST(round(n * 0.50) AS INTEGER)) THEN v END) AS p50,
       max(CASE WHEN rn = max(1, CAST(round(n * 0.90) AS INTEGER)) THEN v END) AS p90,
       max(CASE WHEN rn = max(1, CAST(round(n * 0.95) AS INTEGER)) THEN v END) AS p95,
       sum(v) AS total_ms
FROM ranked GROUP BY metric, key
UNION ALL
SELECT 'events', kind, count(*), NULL, NULL, NULL, NULL FROM events WHERE source = 'flow' AND occurred_at >= :since GROUP BY kind
ORDER BY 1, 2;
