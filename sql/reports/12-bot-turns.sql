-- Bot turns (derived from ab calls: one per bot + CURSOR_REQUEST_ID): how often the board state a bot cares about had
-- changed since its previous turn (the case for paying to wait), and within a turn. changed_in_turn includes the bot's own writes;
-- *_since_prev counts turns whose start differs from the previous turn's end, per dimension (cards, PR heads, CI).
-- The first turn of a bot has no previous turn and is left out of the since_prev percentages. Params: :since (ISO).
WITH t AS (
  SELECT bot, calls, changed_in_turn, changed_since_prev_turn, cards_changed_prev, heads_changed_prev, ci_changed_prev
  FROM bot_turns WHERE started_at >= :since
), u AS (
  SELECT bot AS grp, * FROM t UNION ALL SELECT '(all)' AS grp, * FROM t
)
SELECT grp AS bot,
       count(*) AS turns,
       sum(calls) AS ab_calls,
       count(changed_since_prev_turn) AS compared_to_prev,
       sum(changed_since_prev_turn = 0) AS no_change_since_prev,
       round(100.0 * sum(changed_since_prev_turn = 0) / nullif(count(changed_since_prev_turn), 0), 1) AS pct_no_change_since_prev,
       sum(cards_changed_prev) AS cards_changed_since_prev,
       sum(heads_changed_prev) AS heads_changed_since_prev,
       sum(ci_changed_prev) AS ci_changed_since_prev,
       sum(changed_in_turn = 0) AS no_change_in_turn,
       round(100.0 * sum(changed_in_turn = 0) / count(*), 1) AS pct_no_change_in_turn
FROM u GROUP BY grp ORDER BY grp = '(all)' DESC, grp;
