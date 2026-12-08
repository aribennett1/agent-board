-- Wake chain: for each rewake backstop event (wake/rewake, keyed by ask id) and each task wake, what followed for that bot:
-- delivery (webhook event to the bot within 2 min), its next bot turn (bot_turns started within 30 min, joined by bot and
-- time: approximate) and whether that turn changed the board, plus the provider cost of that turn (bot_turn_costs).
-- outcome classes: delivery_failed | no_turn_seen | turn_no_change | turn_changed_board. Params: :since (ISO).
WITH w AS (
  SELECT id, occurred_at, bot, kind, outcome, json_extract(meta, '$.ask_id') AS ask_id, json_extract(meta, '$.task_id') AS task_id
  FROM events WHERE source = 'wake' AND kind IN ('rewake', 'wake.sent') AND occurred_at >= :since AND bot IS NOT NULL
), d AS (
  SELECT w.id, (SELECT min(outcome) FROM events x WHERE x.source = 'webhook' AND x.bot = w.bot AND x.occurred_at BETWEEN w.occurred_at AND strftime('%Y-%m-%dT%H:%M:%fZ', w.occurred_at, '+2 minutes')) AS delivery,
         (SELECT t.id FROM bot_turns t WHERE t.bot = w.bot AND t.started_at >= w.occurred_at AND t.started_at < strftime('%Y-%m-%dT%H:%M:%fZ', w.occurred_at, '+30 minutes') ORDER BY t.started_at LIMIT 1) AS turn_id
  FROM w
)
SELECT w.bot, w.kind, w.outcome AS wake_outcome,
       count(*) AS wakes,
       count(DISTINCT coalesce(w.ask_id, w.task_id)) AS distinct_items,
       sum(d.delivery = 'failed') AS delivery_failed,
       sum(d.turn_id IS NULL AND coalesce(d.delivery, '') <> 'failed') AS no_turn_seen,
       sum(t.changed_in_turn = 0) AS turn_no_change,
       sum(t.changed_in_turn = 1) AS turn_changed_board,
       round(sum(c.cost_cents) / 100.0, 2) AS turn_cost_usd_provider_value
FROM w JOIN d USING (id) LEFT JOIN bot_turns t ON t.id = d.turn_id LEFT JOIN bot_turn_costs c ON c.turn_id = t.id
GROUP BY 1, 2, 3 ORDER BY wakes DESC;
