-- Card construction (spec t1254u sec. 13, 15 E): every ab raise/build/say/reply/note try, by bot and command: tries, refusals by
-- category (substantive | mechanical | tooling), identical repeats (the same payload hash refused again), retries that changed the
-- input, and how many cards (lineages) finished posted vs not. Source: board_mutation card.attempt events. Params: :since (ISO).
WITH a AS (
  SELECT bot, json_extract(meta, '$.cmd') AS cmd, json_extract(meta, '$.lineage') AS lineage, outcome,
         json_extract(meta, '$.category') AS category, json_extract(meta, '$.identical_repeat') AS identical, json_extract(meta, '$.input_changed') AS changed,
         occurred_at
  FROM events WHERE source = 'board_mutation' AND kind = 'card.attempt' AND occurred_at >= :since
), last AS (
  SELECT lineage, outcome FROM a a1 WHERE occurred_at = (SELECT max(occurred_at) FROM a a2 WHERE a2.lineage = a1.lineage)
)
SELECT coalesce(a.bot, '(none)') AS bot, a.cmd,
       count(*) AS tries,
       sum(a.outcome = 'ok') AS ok,
       sum(a.outcome <> 'ok') AS refused,
       round(100.0 * sum(a.outcome <> 'ok') / count(*), 1) AS pct_refused,
       sum(a.category = 'substantive') AS substantive,
       sum(a.category = 'mechanical') AS mechanical,
       sum(a.category = 'tooling') AS tooling,
       sum(a.identical = 1) AS identical_repeats,
       sum(a.changed = 1) AS changed_retries,
       count(DISTINCT a.lineage) AS cards,
       (SELECT count(*) FROM last l WHERE l.outcome = 'ok' AND l.lineage IN (SELECT lineage FROM a x WHERE x.bot IS a.bot AND x.cmd IS a.cmd)) AS cards_finished_ok
FROM a GROUP BY 1, 2 ORDER BY tries DESC;
