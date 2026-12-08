-- Repeated reads that returned nothing new. Every ab call records out_sha256 (sha256 of stdout, equality only),
-- board_rev (the board's updated_at when it was loaded), wrote (it saved the board) and, when the same command + args ran
-- earlier in the same session (else by the same bot), same_output_as_prev / same_board_rev_as_prev (src/telemetry.ts).
-- Rows before those fields existed fall back to the old proxy: same session + args hash + identical stdout bytes and lines
-- (legacy_same_size). board = 'other' marks calls against a test or scratch board DB (not live work). Params: :since (ISO).
WITH r AS (
  SELECT e.*, json_extract(meta, '$.args_sha256') AS a, json_extract(meta, '$.board') AS board,
         json_extract(meta, '$.same_output_as_prev') AS same_out, json_extract(meta, '$.same_board_rev_as_prev') AS same_rev,
         json_extract(meta, '$.wrote') AS wrote, json_extract(metrics, '$.stdout_bytes') AS b, json_extract(metrics, '$.stdout_lines') AS l,
         lag(json_extract(metrics, '$.stdout_bytes')) OVER w AS pb, lag(json_extract(metrics, '$.stdout_lines')) OVER w AS pl, lag(id) OVER w AS pid
  FROM events e WHERE source = 'ab_cli' AND occurred_at >= :since
  WINDOW w AS (PARTITION BY coalesce(session_id, bot, ''), kind, json_extract(meta, '$.args_sha256') ORDER BY occurred_at)
)
SELECT coalesce(bot, '(none)') AS bot, kind AS command, coalesce(board, '(unrecorded)') AS board,
       count(*) AS calls,
       sum(outcome = 'ok') AS ok_calls,
       sum(pid IS NOT NULL) AS repeats,
       sum(same_out = 1) AS same_output,
       sum(same_out = 1 AND same_rev = 1) AS same_output_same_board_rev,
       sum(same_out IS NULL AND pid IS NOT NULL AND b = pb AND l = pl AND outcome = 'ok') AS legacy_same_size,
       sum(coalesce(wrote, 0)) AS wrote_board,
       round(sum(b) / 1e6, 2) AS stdout_mb,
       round(sum(CASE WHEN same_out = 1 OR (same_out IS NULL AND pid IS NOT NULL AND b = pb AND l = pl) THEN b ELSE 0 END) / 1e6, 2) AS repeated_mb
FROM r GROUP BY 1, 2, 3 HAVING repeats > 0
ORDER BY repeated_mb DESC, repeats DESC;
