-- Undo-check exceptions (spec t1254u sec. 15 I): Eric's answers on undo-pass cards (approved = Pass once and push, rejected = Hold
-- or decline), hunks and files per card, and recurrence: a file (hashed path) passed on more than one card in the window.
-- Source: board_mutation undo.exception events. Params: :since (ISO).
WITH u AS (
  SELECT id, outcome, json_extract(meta, '$.card') AS card, json_extract(metrics, '$.hunks') AS hunks, meta
  FROM events WHERE source = 'board_mutation' AND kind = 'undo.exception' AND occurred_at >= :since
), files AS (
  SELECT u.card, f.value AS file_hash FROM u, json_each(json_extract(u.meta, '$.file_hashes')) f
)
SELECT outcome,
       count(*) AS cards,
       sum(hunks) AS hunks,
       (SELECT count(*) FROM (SELECT file_hash FROM files GROUP BY file_hash HAVING count(DISTINCT card) > 1)) AS recurring_files
FROM u GROUP BY outcome;
