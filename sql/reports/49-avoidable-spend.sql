-- Avoidable spend (turn_attribution, schema v10): how much of the turn spend was avoidable (no_op, duplicate), likely avoidable
-- (waiting), overhead (administrative) or productive (implementation, investigation, verification), split by trigger and work
-- category, with the duplicate and overlap evidence behind it. The last row is provider spend no turn carries (steps in sessions
-- with no ab call nearby: see collector_state 'turn_costs'), so the classes plus that row add up to the provider total. usd is
-- provider-reported (not the bill). Params: :since (ISO).
WITH a AS (
  SELECT *, CASE outcome WHEN 'no_op' THEN 'avoidable' WHEN 'duplicate' THEN 'avoidable' WHEN 'waiting' THEN 'likely_avoidable'
    WHEN 'administrative' THEN 'overhead' ELSE 'productive' END AS spend_class
  FROM turn_attribution WHERE started_at >= :since
)
SELECT * FROM (
SELECT spend_class, trigger_source, work_category, count(*) AS turns, round(sum(cost_cents) / 100, 2) AS usd,
  round(sum(CASE WHEN changed_in_turn = 0 THEN cost_cents ELSE 0 END) / 100, 2) AS unchanged_usd,
  sum(duplicate_of_turn_id IS NOT NULL) AS duplicates, sum(overlap_same_target > 0) AS overlapping_same_target,
  round(sum(CASE WHEN overlap_same_target > 0 THEN cost_cents ELSE 0 END) / 100, 2) AS overlap_same_target_usd,
  group_concat(DISTINCT outcome || ':' || outcome_basis) AS why
FROM a GROUP BY spend_class, trigger_source, work_category
UNION ALL
SELECT 'unattributed', '(no turn)', NULL, NULL,
  round(((SELECT coalesce(sum(charged_cents), 0) FROM provider_usage_events WHERE occurred_at >= :since)
    - (SELECT coalesce(sum(cost_cents), 0) FROM turn_attribution WHERE started_at >= :since)) / 100, 2), NULL, NULL, NULL, NULL,
  'provider steps with no bot turn (no ab call nearby)'
)
ORDER BY CASE spend_class WHEN 'avoidable' THEN 0 WHEN 'likely_avoidable' THEN 1 WHEN 'overhead' THEN 2 WHEN 'productive' THEN 3 ELSE 4 END, usd DESC;
