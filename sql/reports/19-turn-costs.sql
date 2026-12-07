-- Turn costs (bot_turn_costs, src/turn-costs.ts): what empty turns cost. "Empty" is the bot-turns report's definition:
-- nothing the bot cares about (its cards, PR heads, CI) changed since its previous turn (changed_since_prev_turn = 0).
-- idle_*: empty turns where nothing changed during the turn either (changed_in_turn = 0, own writes count as change),
-- the closest to pure waiting; an empty turn can still go on to do real work. A bot's first turn has no previous turn and is counted as first_turns, not as empty or changed. Cents are the
-- provider-reported value (chargedCents), not the bill. costed_turns: turns with at least one model step joined; steps
-- in sessions with no ab call nearby stay unassigned (see collector_state endpoint 'turn_costs'). Params: :since (ISO).
WITH t AS (
  SELECT b.bot, b.changed_since_prev_turn AS csp, b.changed_in_turn AS cit, c.turn_id IS NOT NULL AS has_row, coalesce(c.steps, 0) AS steps,
         coalesce(c.cost_cents, 0) AS cents, coalesce(c.cache_read_tokens, 0) AS cache_read
  FROM bot_turns b LEFT JOIN bot_turn_costs c ON c.turn_id = b.id
  WHERE b.started_at >= :since
), u AS (
  SELECT bot AS grp, * FROM t UNION ALL SELECT '(all)' AS grp, * FROM t
)
SELECT grp AS bot,
       count(*) AS turns,
       sum(has_row) AS turns_with_cost_row,
       sum(steps > 0) AS costed_turns,
       sum(csp = 0) AS empty_turns,
       sum(csp = 1) AS changed_turns,
       sum(csp IS NULL) AS first_turns,
       sum(steps) AS steps,
       round(sum(cents), 2) AS cents,
       round(sum(CASE WHEN csp = 0 THEN cents ELSE 0 END), 2) AS empty_cents,
       round(sum(CASE WHEN csp = 1 THEN cents ELSE 0 END), 2) AS changed_cents,
       sum(csp = 0 AND cit = 0) AS idle_turns,
       round(sum(CASE WHEN csp = 0 AND cit = 0 THEN cents ELSE 0 END), 2) AS idle_cents,
       round(100.0 * sum(CASE WHEN csp = 0 THEN cents ELSE 0 END) / nullif(sum(cents), 0), 1) AS pct_cents_empty,
       round(sum(CASE WHEN csp = 0 THEN cents ELSE 0 END) / nullif(sum(csp = 0 AND steps > 0), 0), 2) AS cents_per_costed_empty_turn,
       round(sum(CASE WHEN csp = 1 THEN cents ELSE 0 END) / nullif(sum(csp = 1 AND steps > 0), 0), 2) AS cents_per_costed_changed_turn,
       round(1.0 * sum(CASE WHEN csp = 0 THEN steps ELSE 0 END) / nullif(sum(csp = 0 AND steps > 0), 0), 1) AS steps_per_costed_empty_turn,
       round(sum(CASE WHEN csp = 0 THEN cache_read ELSE 0 END) / 1e6, 1) AS empty_cache_read_mtok
FROM u GROUP BY grp ORDER BY grp = '(all)' DESC, grp;
