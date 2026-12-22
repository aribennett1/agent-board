-- Where bot consumption went, by activity class, pool (Planner video production is its own) and bot, plus provider usage no
-- bot turn can be tied to (a conversation in which no bot ran an ab command): shown as unattributed, never spread over bots.
-- missing_* count turns without that attribution; turn_attribution.missing_attribution says why, per turn. Params: :since (ISO).
SELECT activity_class, consumption_pool, bot, count(*) AS turns, round(sum(cost_cents) / 100, 2) AS usd, sum(inference_steps) AS steps,
  round(sum(context_tokens) / 1e6, 1) AS context_mtok, max(context_tokens_peak) AS context_peak, group_concat(DISTINCT effective_model_id) AS models,
  sum(wake_id IS NULL) AS missing_wake, sum(work_item IS NULL) AS missing_work_item, sum(inference_steps IS NULL) AS missing_usage
FROM turn_attribution WHERE started_at >= :since AND activity_class IS NOT NULL GROUP BY activity_class, consumption_pool, bot
UNION ALL
SELECT 'unattributed', 'unattributed', '(no bot turn)', 0, round(sum(charged_cents) / 100, 2), count(*),
  round(sum(coalesce(input_tokens, 0) + coalesce(cache_read_tokens, 0) + coalesce(cache_write_tokens, 0)) / 1e6, 1),
  max(coalesce(input_tokens, 0) + coalesce(cache_read_tokens, 0) + coalesce(cache_write_tokens, 0)), group_concat(DISTINCT model), 0, 0, 0
FROM provider_usage_events WHERE occurred_at >= :since
  AND coalesce(conversation_id, '') NOT IN (SELECT session_id FROM bot_turns WHERE session_id IS NOT NULL)
HAVING count(*) > 0
ORDER BY usd DESC;
