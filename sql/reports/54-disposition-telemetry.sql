-- Wake disposition telemetry (PRD section 5; docs/telemetry.md "Wake dispositions"). Params: :since (ISO). One row per metric + key; `basis`
-- says what kind of number it is. Never add rows of different metrics or bases together.
-- Dedup: item rows count once per idempotency key (metrics.counted); avoided wakes come ONLY from disposition.wake (wake level), never from
-- the item-level would_avoid; turns are counted once per root turn (DISTINCT), whatever number of wakes or items point at them.
-- Cost: cost_cents is Cursor provider-reported (chargedCents, not the bill); claude_cost_usd is Claude Code's own estimate. Never summed.
WITH d AS (
  SELECT json_extract(meta, '$.family') AS family, outcome AS disposition, json_extract(meta, '$.reason') AS reason,
    json_extract(meta, '$.policy_version') AS policy_version, json_extract(meta, '$.mode') AS mode,
    coalesce(json_extract(metrics, '$.counted'), 1) AS counted, json_extract(metrics, '$.would_avoid') AS would_avoid,
    json_extract(meta, '$.route_failure') AS route_failure
  FROM events WHERE source = 'disposition' AND kind = 'wake.disposition' AND occurred_at >= :since
),
w AS (
  SELECT json_extract(meta, '$.wake_id') AS wake_id, json_extract(meta, '$.policy_version') AS policy_version, json_extract(meta, '$.mode') AS mode,
    json_extract(metrics, '$.avoided_wakes_est') AS avoided, json_extract(metrics, '$.woke') AS woke
  FROM events WHERE source = 'disposition' AND kind = 'disposition.wake' AND occurred_at >= :since
),
-- Turn trees (a main turn and its subagents) started by a wake the rules would have avoided (turn_attribution.wake_id = the outbox row
-- id), each tree once however many wakes point at it.
avoided_turns AS (
  SELECT DISTINCT t.root_turn_id, t.cost_cents, t.claude_cost_usd
  FROM turn_attribution r JOIN turn_trees t ON t.root_turn_id = r.root_turn_id
  WHERE r.wake_id IN (SELECT wake_id FROM w WHERE avoided = 1 AND wake_id IS NOT NULL)
),
woken_turns AS (
  SELECT DISTINCT t.root_turn_id, t.cost_cents, t.claude_cost_usd
  FROM turn_attribution r JOIN turn_trees t ON t.root_turn_id = r.root_turn_id
  WHERE r.wake_id IN (SELECT wake_id FROM w WHERE woke = 1 AND wake_id IS NOT NULL)
)
SELECT 'dispositions' AS metric, family || '/' || disposition || '/' || reason AS key, sum(counted) AS n, 'counted_once' AS basis FROM d GROUP BY key
UNION ALL SELECT 'duplicate_rows', family, sum(1 - counted), 'not_counted' FROM d GROUP BY family HAVING sum(1 - counted) > 0
UNION ALL SELECT 'items_would_avoid', family, sum(would_avoid), mode FROM d WHERE counted = 1 GROUP BY family, mode
UNION ALL SELECT 'route_failures', route_failure, count(*), 'measured' FROM d WHERE route_failure IS NOT NULL GROUP BY route_failure
UNION ALL SELECT 'wakes_seen', policy_version || '/' || mode, count(*), 'measured' FROM w WHERE woke = 1 GROUP BY policy_version, mode
UNION ALL SELECT 'avoided_wakes', policy_version || '/' || mode, sum(avoided), CASE mode WHEN 'enforced' THEN 'measured' ELSE 'estimated' END FROM w WHERE avoided IS NOT NULL GROUP BY policy_version, mode
UNION ALL SELECT 'wakes_without_wake_id', 'all', count(*), 'coverage' FROM w WHERE woke = 1 AND wake_id IS NULL
UNION ALL SELECT 'avoided_turns', 'all', count(*), 'estimated' FROM avoided_turns
UNION ALL SELECT 'est_avoided_cost_cents', 'cursor', round(sum(cost_cents), 3), 'estimated' FROM avoided_turns
UNION ALL SELECT 'est_avoided_claude_usd', 'claude_code', round(sum(claude_cost_usd), 4), 'estimated' FROM avoided_turns
UNION ALL SELECT 'woken_turns', 'all', count(*), 'measured' FROM woken_turns
UNION ALL SELECT 'woken_cost_cents', 'cursor', round(sum(cost_cents), 3), 'provider_reported' FROM woken_turns
UNION ALL SELECT 'woken_claude_usd', 'claude_code', round(sum(claude_cost_usd), 4), 'claude_estimate' FROM woken_turns
UNION ALL SELECT 'continuations', json_extract(meta, '$.family') || '/' || outcome, count(DISTINCT json_extract(meta, '$.count_key') || ':' || outcome), 'measured'
  FROM events WHERE source = 'disposition' AND kind = 'disposition.continuation' AND occurred_at >= :since GROUP BY 2
UNION ALL SELECT 'failures', outcome, count(*), 'measured' FROM events WHERE source = 'disposition' AND kind = 'disposition.failure' AND occurred_at >= :since GROUP BY outcome
ORDER BY metric, key;
