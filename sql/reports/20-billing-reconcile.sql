-- Billing reconciliation, per billing cycle, over identical windows. For the latest billing snapshot of each cycle
-- (provider_period_usage, captured_at) it sums the detailed usage events (provider_usage_events) from the cycle start to
-- that same captured_at, so both sides cover the same period and collection window. Kept apart, never added together:
--   snapshot_on_demand_cents  the billing snapshot's on-demand spend (what the bill shows)
--   events_on_demand_cents    detailed on-demand event charges (chargedCents, usage_type on-demand) in the same window
--   events_included_cents     provider-reported value of included usage (not billed as on-demand)
--   plan_pct_used             allowance consumption from the same snapshot
-- gap_cents = snapshot - events. events_first_at later than the cycle start means the events side is missing the start of
-- the cycle (collection began later or the API's lookback did not reach): coverage_complete = 0, the gap is not a discrepancy.
-- Params: :since (ISO) keeps cycles whose snapshot was captured after it.
WITH snap AS (
  SELECT p.*, row_number() OVER (PARTITION BY billing_cycle_start ORDER BY captured_at DESC, id DESC) AS rn
  FROM provider_period_usage p WHERE captured_at >= :since AND billing_cycle_start IS NOT NULL
)
SELECT s.billing_cycle_start AS cycle_start,
       s.billing_cycle_end AS cycle_end,
       s.captured_at AS window_end,
       s.on_demand_used_cents AS snapshot_on_demand_cents,
       s.on_demand_limit_cents,
       s.plan_total_percent_used AS plan_pct_used,
       s.total_spend_cents AS snapshot_total_spend_cents,
       round((SELECT sum(charged_cents) FROM provider_usage_events e WHERE e.usage_type = 'on-demand' AND e.occurred_at >= s.billing_cycle_start AND e.occurred_at < s.captured_at), 2) AS events_on_demand_cents,
       round((SELECT sum(charged_cents) FROM provider_usage_events e WHERE e.usage_type = 'included' AND e.occurred_at >= s.billing_cycle_start AND e.occurred_at < s.captured_at), 2) AS events_included_cents,
       (SELECT count(*) FROM provider_usage_events e WHERE e.occurred_at >= s.billing_cycle_start AND e.occurred_at < s.captured_at) AS events,
       (SELECT min(occurred_at) FROM provider_usage_events e WHERE e.occurred_at >= s.billing_cycle_start AND e.occurred_at < s.captured_at) AS events_first_at,
       (SELECT max(occurred_at) FROM provider_usage_events e WHERE e.occurred_at >= s.billing_cycle_start AND e.occurred_at < s.captured_at) AS events_last_at,
       round(s.on_demand_used_cents - coalesce((SELECT sum(charged_cents) FROM provider_usage_events e WHERE e.usage_type = 'on-demand' AND e.occurred_at >= s.billing_cycle_start AND e.occurred_at < s.captured_at), 0), 2) AS gap_cents,
       CASE WHEN (SELECT min(occurred_at) FROM provider_usage_events e WHERE e.occurred_at >= s.billing_cycle_start) <= strftime('%Y-%m-%dT%H:%M:%fZ', s.billing_cycle_start, '+1 hour') THEN 1 ELSE 0 END AS coverage_complete,
       (SELECT count(*) FROM provider_revisions r WHERE r.table_name = 'provider_usage_events') AS event_revisions_total
FROM snap s WHERE s.rn = 1 ORDER BY s.billing_cycle_start DESC;
