-- Invocation attribution coverage: per source and kind, how many events name a PR or ticket (exact or correlated) and how
-- many say they could not (attribution 'unknown' or NULL), so gaps are counted, never guessed. Params: :since (ISO).
SELECT source, kind,
       count(*) AS events,
       sum(attribution = 'exact') AS exact,
       sum(attribution = 'correlated') AS correlated,
       sum(attribution = 'unknown' OR attribution IS NULL) AS missing,
       round(100.0 * sum(attribution IN ('exact', 'correlated')) / count(*), 1) AS pct_attributed
FROM events WHERE occurred_at >= :since AND source IN ('wake', 'ab_cli', 'turn', 'claude_review', 'work', 'automation', 'subprocess')
GROUP BY 1, 2 HAVING count(*) > 0 ORDER BY missing DESC;
