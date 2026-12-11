-- Poller reliability (src/gh.ts poller.run heartbeats, src/deploy-record.ts deploy.start): per poller, passes, failed passes,
-- average and longest pass, the longest gap between two passes (a stopped or wedged poller shows here), the last pass,
-- and server starts in the window with the code sha of the last one. Params: :since (ISO).
WITH r AS (
  SELECT json_extract(meta, '$.poller') AS poller, occurred_at, duration_ms, outcome,
         lag(occurred_at) OVER (PARTITION BY json_extract(meta, '$.poller') ORDER BY occurred_at) AS prev_at
  FROM events WHERE source = 'poller' AND kind = 'poller.run' AND occurred_at >= :since
)
SELECT poller,
       count(*) AS passes,
       sum(outcome = 'failed') AS failed,
       round(avg(duration_ms) / 1000.0, 1) AS avg_pass_s,
       round(max(duration_ms) / 1000.0, 1) AS max_pass_s,
       round(max((julianday(occurred_at) - julianday(prev_at)) * 1440), 1) AS max_gap_min,
       max(occurred_at) AS last_pass_at,
       (SELECT count(*) FROM events d WHERE d.source = 'deploy' AND d.kind = 'deploy.start' AND d.occurred_at >= :since) AS server_starts,
       (SELECT json_extract(d.meta, '$.sha') FROM events d WHERE d.source = 'deploy' AND d.kind = 'deploy.start' ORDER BY d.occurred_at DESC LIMIT 1) AS deployed_sha
FROM r GROUP BY 1 ORDER BY failed DESC, max_gap_min DESC;
