-- Authorization and message approval (spec t1254u sec. 5, 7, 15 F): grants by source (decision | plan | eric_words), uses
-- (minted, pushed, refused), pushes attempted with no authorization (auth.missing: a redundant ask for push authorization avoided
-- or a real gap), and message approvals: approved, delivered, failed deliveries, and texts changed after approval (held, not posted).
-- Source: board_mutation auth.* and message.* events. Params: :since (ISO).
SELECT kind,
       coalesce(outcome, '') AS outcome,
       coalesce(json_extract(meta, '$.source_kind'), json_extract(meta, '$.action'), json_extract(meta, '$.destination'), '') AS detail,
       count(*) AS events,
       count(DISTINCT coalesce(json_extract(meta, '$.authorization'), json_extract(meta, '$.auth_id'), json_extract(meta, '$.card_id'), pr)) AS distinct_subjects,
       count(DISTINCT pr) AS prs
FROM events
WHERE source = 'board_mutation' AND occurred_at >= :since AND (kind LIKE 'auth.%' OR kind LIKE 'message.%')
GROUP BY 1, 2, 3 ORDER BY kind, events DESC;
