-- PR lifecycle from github/pr.* events: time to first review, review rounds, comments, CI flips, inferred pushes,
-- approval. waiting_h = opened -> first review (nobody acting on it as observed); active_h = first review -> approved
-- or last event. Lower bounds: events exist only from when the feed observer started. Params: :since (ISO).
WITH p AS (
  SELECT pr,
         max(work_category) AS work_category,
         min(CASE WHEN kind = 'pr.opened' THEN occurred_at END) AS opened_at,
         min(CASE WHEN kind = 'pr.review_submitted' THEN occurred_at END) AS first_review_at,
         min(CASE WHEN kind = 'pr.approved' THEN occurred_at END) AS approved_at,
         max(CASE WHEN kind = 'pr.closed_or_merged' THEN occurred_at END) AS left_at,
         max(occurred_at) AS last_at,
         sum(kind = 'pr.review_submitted') AS review_events,
         max(CASE WHEN kind = 'pr.review_submitted' THEN json_extract(metrics, '$.reviews') END) AS reviews_total,
         sum(kind = 'pr.changes_requested') AS changes_requested,
         max(CASE WHEN kind = 'pr.comments' THEN json_extract(metrics, '$.comments') END) AS comments,
         sum(kind = 'pr.ci' AND outcome = 'failing') AS ci_failures,
         sum(kind = 'pr.push_inferred') AS pushes
  FROM events WHERE source = 'github' AND kind LIKE 'pr.%' AND kind <> 'pr.lifecycle' AND pr IS NOT NULL
  GROUP BY pr
)
SELECT pr, work_category, opened_at, first_review_at, approved_at, left_at,
       round((julianday(first_review_at) - julianday(opened_at)) * 24, 1) AS waiting_h,
       round((julianday(coalesce(approved_at, left_at, last_at)) - julianday(coalesce(first_review_at, opened_at))) * 24, 1) AS active_h,
       reviews_total, changes_requested, comments, ci_failures, pushes
FROM p
WHERE coalesce(last_at, opened_at) >= :since
ORDER BY opened_at DESC;
