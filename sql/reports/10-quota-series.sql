-- Weekly allowance (GetSandUsageStatus) per period: first/last reading, sum of non-negative deltas, and on-demand
-- spend (GetCurrentPeriodUsage, cents) per billing cycle. Params: :since (ISO).
SELECT 'weekly' AS series, period_start AS period, min(captured_at) AS first_at, max(captured_at) AS last_at,
       count(*) AS snapshots, max(usage_percent) AS max_usage_percent, round(sum(coalesce(delta_percent, 0)), 2) AS observed_increase,
       max(next_reset_at) AS resets_at
FROM provider_quota_snapshots WHERE captured_at >= :since GROUP BY period_start
UNION ALL
SELECT 'billing_cycle', billing_cycle_start, min(captured_at), max(captured_at), count(*), max(on_demand_used_cents),
       round(sum(coalesce(delta_on_demand_cents, 0)), 2), max(billing_cycle_end)
FROM provider_period_usage WHERE captured_at >= :since GROUP BY billing_cycle_start
ORDER BY 1, 2;
