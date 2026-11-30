-- Provider usage (Cursor, provider_reported) by day x bot and day x source, in the provider's own unit
-- (weekly_limit_ppm = parts per million of the weekly allowance; never converted to money).
-- Breakdown history exists only from when the collector started (the API returns the current week only).
-- Params: :since (ISO).
SELECT day, dimension, coalesce(bot_name, dim_key) AS key, unit, value,
       round(value / 10000.0, 2) AS pct_of_allowance_if_ppm, revisions, last_seen_at
FROM provider_usage_breakdown
WHERE day >= substr(:since, 1, 10)
ORDER BY day, dimension, value DESC;
