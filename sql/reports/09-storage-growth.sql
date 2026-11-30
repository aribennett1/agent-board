-- Storage growth and collector overhead: hourly storage.health snapshots (telemetry.db bytes, rows per table,
-- collector durations). Params: :since (ISO).
SELECT occurred_at,
       json_extract(metrics, '$.db_bytes') AS db_bytes,
       json_extract(metrics, '$.wal_bytes') AS wal_bytes,
       json_extract(metrics, '$.rows_events') AS events,
       json_extract(metrics, '$.rows_provider_usage_events') AS provider_events,
       json_extract(metrics, '$.rows_provider_revisions') AS revisions,
       json_extract(metrics, '$.collector_avg_ms_24h') AS collector_avg_ms_24h,
       json_extract(metrics, '$.collector_max_ms_24h') AS collector_max_ms_24h
FROM events
WHERE source = 'collector' AND kind = 'storage.health' AND occurred_at >= :since
ORDER BY occurred_at;
