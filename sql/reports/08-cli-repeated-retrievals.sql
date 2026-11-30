-- Board CLI: frequency, duration, output size, and repeated retrievals (same command + same args hash by the same
-- bot/session within the window). Top-level ab events only (events_top; nested ab runs are not double counted).
-- Params: :since (ISO).
SELECT coalesce(bot, '(none)') AS bot, kind AS command,
       count(*) AS calls,
       count(DISTINCT json_extract(meta, '$.args_sha256')) AS distinct_args,
       count(*) - count(DISTINCT coalesce(session_id, '') || json_extract(meta, '$.args_sha256')) AS repeated_same_args,
       round(avg(duration_ms)) AS avg_ms,
       sum(json_extract(metrics, '$.stdout_bytes')) AS stdout_bytes
FROM events_top
WHERE source = 'ab_cli' AND occurred_at >= :since
GROUP BY 1, 2
ORDER BY repeated_same_args DESC, calls DESC;
