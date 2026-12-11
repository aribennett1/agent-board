-- Abandoned work and recovery: ledger dispatches by owner and attempt (attempt > 1 = the owner finished or never started
-- without clearing the blocker), how many of those items GitHub later showed resolved, how many went to one escalation
-- card, and rewake's legacy per-item outcomes beside them (gave-up = handed to the ledger quietly). Params: :since (ISO).
SELECT 'ledger' AS loop, bot AS owner, json_extract(meta, '$.attempt') AS attempt, outcome,
       count(*) AS dispatches, count(DISTINCT correlation_id) AS items,
       sum(EXISTS (SELECT 1 FROM events r WHERE r.source = 'work' AND r.correlation_id = e.correlation_id AND json_extract(r.meta, '$.to') = 'resolved' AND r.occurred_at > e.occurred_at)) AS later_resolved,
       sum(EXISTS (SELECT 1 FROM events r WHERE r.source = 'work' AND r.correlation_id = e.correlation_id AND json_extract(r.meta, '$.to') = 'escalated' AND r.occurred_at > e.occurred_at)) AS later_escalated
FROM events e WHERE source = 'wake' AND kind = 'work.dispatch' AND occurred_at >= :since GROUP BY 1, 2, 3, 4
UNION ALL
SELECT 'rewake', bot, json_extract(metrics, '$.attempts'), outcome, count(*), count(DISTINCT json_extract(meta, '$.ask_id')), NULL, NULL
FROM events WHERE source = 'wake' AND kind = 'rewake' AND occurred_at >= :since GROUP BY 1, 2, 3, 4
ORDER BY 1, 2, 3;
