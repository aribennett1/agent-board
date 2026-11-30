-- Board auto-posts of approved QA review drafts (src/review-auto-post.ts). metric/key rows: auto_posts (finished: posted or
-- adopted or failed), auto_post_failures, wakes_avoided (QA wakes the board saved), failures_by_reason, outcomes.
-- Params: :since (ISO, by ts).
SELECT 'auto_posts' AS metric, 'all' AS key, count(*) AS n FROM review_auto_posts WHERE outcome <> 'attempted' AND ts >= :since
UNION ALL
SELECT 'auto_post_failures', 'all', count(*) FROM review_auto_posts WHERE outcome = 'failed' AND ts >= :since
UNION ALL
SELECT 'wakes_avoided', 'all', coalesce(sum(bot_wake_avoided), 0) FROM review_auto_posts WHERE ts >= :since
UNION ALL
SELECT 'failures_by_reason', coalesce(reason_code, '(none)'), count(*) FROM review_auto_posts WHERE outcome = 'failed' AND ts >= :since GROUP BY 2
UNION ALL
SELECT 'outcomes', outcome, count(*) FROM review_auto_posts WHERE ts >= :since GROUP BY 2;
