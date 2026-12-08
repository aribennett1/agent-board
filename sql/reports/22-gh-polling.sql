-- GitHub subprocess load by caller and normalized operation (src/gh.ts, bin/gh-enrich.mjs): calls, refresh cycles,
-- calls per cycle, output, unchanged responses (same out_sha256 as the previous call of the same operation + target),
-- conditional-probe cache hits (304) and the lowest rate limit seen. Rows before op fingerprints existed group under
-- subcommand only. Params: :since (ISO).
WITH g AS (
  SELECT e.*, json_extract(meta, '$.caller') AS caller, coalesce(json_extract(meta, '$.op'), json_extract(meta, '$.subcommand')) AS op,
         json_extract(meta, '$.target_pr') AS target, json_extract(meta, '$.out_sha256') AS h, json_extract(meta, '$.cycle_id') AS cyc,
         json_extract(meta, '$.cache') AS cache, json_extract(meta, '$.rate_remaining') AS rate,
         lag(json_extract(meta, '$.out_sha256')) OVER (PARTITION BY json_extract(meta, '$.op'), json_extract(meta, '$.target_pr') ORDER BY occurred_at) AS ph
  FROM events e WHERE source = 'subprocess' AND kind = 'gh' AND occurred_at >= :since
)
SELECT caller, op,
       count(*) AS calls,
       count(DISTINCT cyc) AS cycles,
       round(1.0 * sum(cyc IS NOT NULL) / nullif(count(DISTINCT cyc), 0), 1) AS calls_per_cycle,
       count(DISTINCT target) AS targets,
       sum(outcome <> 'ok' AND cache IS NULL) AS failed,
       sum(h IS NOT NULL AND h = ph) AS unchanged_response,
       sum(cache = 'hit') AS cache_hits,
       sum(cache = 'miss') AS cache_misses,
       min(rate) AS min_rate_remaining,
       round(sum(duration_ms) / 3.6e6, 2) AS process_hours,
       round(sum(json_extract(metrics, '$.output_bytes')) / 1e6, 1) AS output_mb
FROM g GROUP BY 1, 2 ORDER BY calls DESC;
