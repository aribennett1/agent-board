-- Provider usage events (GetFilteredUsageEvents / CSV) per UTC day x model x usage type: calls, tokens, charged cents.
-- Cents are money as the provider charged it; included calls show their nominal cents too (is_chargeable says which).
-- Params: :since (ISO).
SELECT substr(occurred_at, 1, 10) AS day, model, usage_type, origin,
       count(*) AS calls,
       sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
       sum(cache_read_tokens) AS cache_read_tokens, sum(cache_write_tokens) AS cache_write_tokens,
       round(sum(charged_cents), 2) AS charged_cents,
       round(sum(CASE WHEN is_chargeable = 1 THEN charged_cents ELSE 0 END), 2) AS chargeable_cents
FROM provider_usage_events
WHERE occurred_at >= :since
GROUP BY 1, 2, 3, 4
ORDER BY 1, charged_cents DESC;
