-- QA escapes (ab qa-escape): problems found after QA approved, next to how many reviews were recorded. metric/key rows:
-- reviews (all), approvals (all), escapes (all), escapes_by_found_by (bugbot|reviewer|ci|human), escapes_by_criterion.
-- Params: :since (ISO, by when it was first recorded).
SELECT 'reviews' AS metric, 'all' AS key, count(DISTINCT repo || '#' || pr || '@' || sha) AS n FROM qa_reviews WHERE recorded_at >= :since
UNION ALL
SELECT 'approvals', 'all', count(DISTINCT repo || '#' || pr || '@' || sha) FROM qa_reviews WHERE verdict = 'approve' AND recorded_at >= :since
UNION ALL
SELECT 'escapes', 'all', count(*) FROM qa_escapes WHERE recorded_at >= :since
UNION ALL
SELECT 'escapes_by_found_by', found_by, count(*) FROM qa_escapes WHERE recorded_at >= :since GROUP BY found_by
UNION ALL
SELECT 'escapes_by_criterion', coalesce(criterion, '(none)'), count(*) FROM qa_escapes WHERE recorded_at >= :since GROUP BY 2;
