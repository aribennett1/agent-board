-- QA review record (ab qa-record): per-criterion pass rate across recorded reviews (one row per repo, PR, reviewed SHA and criterion).
-- Params: :since (ISO, by when the criterion was first recorded).
SELECT criterion,
       count(*) AS reviews,
       sum(pass) AS passed,
       count(*) - sum(pass) AS failed,
       round(100.0 * sum(pass) / count(*), 1) AS pass_pct
FROM qa_reviews
WHERE recorded_at >= :since
GROUP BY criterion
ORDER BY reviews DESC, criterion;
