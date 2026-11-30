-- Collector health: last success per endpoint/job, failures in the window, coverage window, auth state.
-- Params: :since (ISO). Source: collector_state, collector_runs.
SELECT s.endpoint,
       s.last_success_at,
       s.last_attempt_at,
       s.consecutive_failures,
       s.last_error,
       s.coverage_start,
       s.coverage_end,
       (SELECT count(*) FROM collector_runs r WHERE r.endpoint = s.endpoint AND r.started_at >= :since) AS runs,
       (SELECT count(*) FROM collector_runs r WHERE r.endpoint = s.endpoint AND r.started_at >= :since AND r.outcome NOT IN ('ok', 'schema_changed')) AS failed_runs,
       (SELECT round(avg(r.duration_ms)) FROM collector_runs r WHERE r.endpoint = s.endpoint AND r.started_at >= :since) AS avg_ms,
       (SELECT sum(r.http_calls) FROM collector_runs r WHERE r.endpoint = s.endpoint AND r.started_at >= :since) AS http_calls,
       (SELECT sum(r.rows_inserted) FROM collector_runs r WHERE r.endpoint = s.endpoint AND r.started_at >= :since) AS rows_inserted,
       (SELECT sum(r.rows_revised) FROM collector_runs r WHERE r.endpoint = s.endpoint AND r.started_at >= :since) AS rows_revised
FROM collector_state s
ORDER BY s.endpoint;
