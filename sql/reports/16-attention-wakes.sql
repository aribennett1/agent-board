-- PR-attention wakes to Engineer (retired src/attention.ts). metric/key/n rows:
-- wakes_delivered, wake_failures, dedupes, shabbos_skips, disabled_skips, adopted, covered (each key 'all'), wakes_by_pr (key = repo#pr).
-- Params: :since (ISO).
SELECT 'wakes_delivered' AS metric, 'all' AS key, count(*) AS n FROM events WHERE kind = 'attention.wake' AND outcome = 'delivered' AND occurred_at >= :since
UNION ALL
SELECT 'wake_failures', 'all', count(*) FROM events WHERE kind = 'attention.wake' AND outcome = 'failed' AND occurred_at >= :since
UNION ALL
SELECT 'dedupes', 'all', count(*) FROM events WHERE kind = 'attention.skip' AND outcome = 'dedupe' AND occurred_at >= :since
UNION ALL
SELECT 'shabbos_skips', 'all', count(*) FROM events WHERE kind = 'attention.skip' AND outcome = 'shabbos' AND occurred_at >= :since
UNION ALL
SELECT 'disabled_skips', 'all', count(*) FROM events WHERE kind = 'attention.skip' AND outcome = 'disabled' AND occurred_at >= :since
UNION ALL
SELECT 'adopted', 'all', count(*) FROM events WHERE kind = 'attention.adopted' AND occurred_at >= :since
UNION ALL
SELECT 'covered', 'all', count(*) FROM events WHERE kind = 'attention.skip' AND outcome = 'covered' AND occurred_at >= :since
UNION ALL
SELECT 'wakes_by_pr', coalesce(repo, '(unknown)') || '#' || coalesce(pr, '?'), count(*) FROM events
  WHERE kind = 'attention.wake' AND outcome = 'delivered' AND occurred_at >= :since GROUP BY 2;
