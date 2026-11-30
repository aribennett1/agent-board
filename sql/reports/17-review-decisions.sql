-- Don't post decisions on QA review drafts (src/review-decline.ts). metric rows: declines (rows Eric declined),
-- declines_with_note, decline_wakes_avoided (bare Don't posts: no bot woken), reraises_suppressed (a declined draft a later pass tried to raise again).
-- Params: :since (ISO, by ts).
SELECT 'declines' AS metric, count(*) AS n FROM review_decisions WHERE decision = 'declined' AND ts >= :since
UNION ALL
SELECT 'declines_with_note', count(*) FROM review_decisions WHERE decision = 'declined' AND has_note = 1 AND ts >= :since
UNION ALL
SELECT 'decline_wakes_avoided', coalesce(sum(bot_wake_avoided), 0) FROM review_decisions WHERE decision = 'declined' AND ts >= :since
UNION ALL
SELECT 'reraises_suppressed', count(*) FROM review_decisions WHERE decision = 'reraise_suppressed' AND ts >= :since;
