-- Review coverage (src/work-ledger.ts reconcileReviewWork): per teammate PR Eric was asked to review, when the request was
-- seen, minutes to QA's first record and to the human review card (qa-<n>-ready), whether the ledger had to recover it
-- (no QA wake reached it the normal way), dispatches, and its last state. Params: :since (ISO).
WITH ev AS (SELECT * FROM events WHERE source = 'work' AND correlation_id LIKE 'review:%' AND occurred_at >= :since)
SELECT correlation_id AS request,
       min(CASE WHEN kind = 'review.discovered' THEN occurred_at END) AS discovered_at,
       round((julianday(min(CASE WHEN kind = 'review.qa_recorded' THEN occurred_at END)) - julianday(min(CASE WHEN kind = 'review.discovered' THEN occurred_at END))) * 1440, 1) AS min_to_qa,
       round((julianday(min(CASE WHEN kind = 'review.human_card' THEN occurred_at END)) - julianday(min(CASE WHEN kind = 'review.discovered' THEN occurred_at END))) * 1440, 1) AS min_to_human_card,
       max(kind = 'review.recovered') AS recovered,
       (SELECT count(*) FROM events d WHERE d.source = 'wake' AND d.kind = 'work.dispatch' AND d.correlation_id = ev.correlation_id AND d.occurred_at >= :since) AS dispatches,
       (SELECT json_extract(x.meta, '$.to') FROM ev x WHERE x.correlation_id = ev.correlation_id AND x.kind LIKE 'work.%' ORDER BY x.occurred_at DESC, x.id DESC LIMIT 1) AS last_state
FROM ev GROUP BY 1 ORDER BY discovered_at DESC;
