-- Turn attribution (turn_attribution, schema v10; docs/telemetry.md "Turn attribution"): spend per trigger, root trigger, mechanism,
-- session kind, work category, outcome and spend class. One row per (dimension, key). usd = provider-reported cents / 100 (not the
-- bill); unchanged_usd = turns where nothing the bot watches changed during the turn (changed_in_turn = 0, the old "unchanged-state"
-- number); legacy_unprompted_usd = the part the old turn.started outcome called 'unprompted'. root_trigger: what started the tree a
-- subagent belongs to, so detached work is charged to the wake, answer or message that caused it. Params: :since (ISO).
WITH a AS (
  SELECT *, CASE outcome WHEN 'no_op' THEN 'avoidable' WHEN 'duplicate' THEN 'avoidable' WHEN 'waiting' THEN 'likely_avoidable'
    WHEN 'administrative' THEN 'overhead' ELSE 'productive' END AS spend_class,
    CASE WHEN instr(trigger_mechanism, ':') > 0 THEN substr(trigger_mechanism, 1, instr(trigger_mechanism, ':') - 1) ELSE trigger_mechanism END AS mech_group
  FROM turn_attribution WHERE started_at >= :since
), d AS (
  SELECT 'trigger' AS dimension, trigger_source AS key, * FROM a
  UNION ALL SELECT 'root_trigger', root_trigger_source, * FROM a
  UNION ALL SELECT 'mechanism', trigger_source || '/' || mech_group, * FROM a
  UNION ALL SELECT 'session', session_kind, * FROM a
  UNION ALL SELECT 'category', work_category, * FROM a
  UNION ALL SELECT 'outcome', outcome, * FROM a
  UNION ALL SELECT 'spend_class', spend_class, * FROM a
  UNION ALL SELECT '(all)', '(all)', * FROM a
)
SELECT dimension, key, count(*) AS turns, round(sum(cost_cents) / 100, 2) AS usd,
  round(sum(CASE WHEN changed_in_turn = 0 THEN cost_cents ELSE 0 END) / 100, 2) AS unchanged_usd,
  round(sum(CASE WHEN legacy_trigger = 'unprompted' THEN cost_cents ELSE 0 END) / 100, 2) AS legacy_unprompted_usd,
  round(sum(CASE WHEN changed_in_turn = 0 AND legacy_trigger = 'unprompted' THEN cost_cents ELSE 0 END) / 100, 2) AS unchanged_unprompted_usd,
  sum(artifact_total > 0) AS turns_with_artifacts, sum(steps) AS steps, round(sum(tokens) / 1e6, 1) AS mtok,
  round(sum(duration_ms) / 60000.0, 1) AS turn_minutes
FROM d GROUP BY dimension, key
ORDER BY CASE dimension WHEN '(all)' THEN 0 WHEN 'trigger' THEN 1 WHEN 'root_trigger' THEN 2 WHEN 'mechanism' THEN 3 WHEN 'session' THEN 4
  WHEN 'category' THEN 5 WHEN 'outcome' THEN 6 ELSE 7 END, usd DESC;
