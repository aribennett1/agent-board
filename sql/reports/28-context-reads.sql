-- Redundant context reads (spec t1254u sec. 13, 15 G): ab context calls per bot, how many printed the full view, how many got the
-- unchanged line (asked with --since, or automatically: the same read again in one invocation at the same rev), and full reads
-- that were identical to an earlier read in the same invocation (should be zero after the auto-unchanged rule).
-- Source: ab_cli ab.context events. Params: :since (ISO).
SELECT coalesce(bot, '(none)') AS bot,
       count(*) AS reads,
       sum(coalesce(json_extract(meta, '$.unchanged'), 0) = 0) AS full_prints,
       sum(json_extract(meta, '$.unchanged') = 1 AND coalesce(json_extract(meta, '$.auto_unchanged'), 0) = 0) AS unchanged_by_since,
       sum(json_extract(meta, '$.auto_unchanged') = 1) AS unchanged_auto,
       sum(json_extract(meta, '$.identical_in_invocation') = 1) AS identical_full_reprints,
       sum(json_extract(meta, '$.mode') = 'full') AS full_board_reads,
       round(sum(coalesce(json_extract(metrics, '$.returned_bytes'), json_extract(metrics, '$.stdout_bytes'), 0)) / 1024.0, 1) AS kb_returned
FROM events
WHERE source = 'ab_cli' AND kind = 'ab.context' AND occurred_at >= :since
GROUP BY 1 ORDER BY reads DESC;
