-- Billing counter vs usage records per cycle and day (provider_billing_deltas). Unresolved discrepancies first, then days still
-- waiting for late records. counter, records and attributed are three views of the same spend: do not add them. Params: :since (ISO).
SELECT state, day, billing_cycle_start AS cycle_start, round(counter_delta_cents / 100, 2) AS counter_usd, round(records_cents / 100, 2) AS records_usd,
  round(attributed_cents / 100, 2) AS attributed_usd, round((records_cents - attributed_cents) / 100, 2) AS unattributed_usd,
  round(gap_cents / 100, 2) AS gap_usd, record_count, late_records, from_at, to_at
FROM provider_billing_deltas WHERE to_at >= :since
ORDER BY CASE state WHEN 'discrepancy' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, day DESC;
