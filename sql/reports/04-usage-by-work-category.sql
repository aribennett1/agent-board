-- Provider usage by work category, exact and correlated kept apart (never summed together):
--  exact:      provider conversation_id = an internal event's session_id (CURSOR_CONVERSATION_ID), whose
--              work_category came from explicit ids (attribution 'exact');
--  correlated: no exact match; the latest board CLI event with a category in the 5 minutes before the call
--              (temporal guess);
--  unknown:    neither.
-- Params: :since (ISO).
WITH ev AS (
  SELECT p.id, p.occurred_at, p.charged_cents, p.input_tokens, p.output_tokens, p.cache_read_tokens,
         (SELECT e.work_category FROM events e
            WHERE e.session_id = p.conversation_id AND e.work_category IS NOT NULL AND e.work_category <> 'unknown' AND e.attribution = 'exact'
            ORDER BY e.occurred_at DESC LIMIT 1) AS exact_cat,
         (SELECT e.work_category FROM events e
            WHERE e.source = 'ab_cli' AND e.work_category IS NOT NULL AND e.work_category <> 'unknown'
              AND e.occurred_at <= p.occurred_at AND e.occurred_at >= strftime('%Y-%m-%dT%H:%M:%fZ', p.occurred_at, '-5 minutes')
            ORDER BY e.occurred_at DESC LIMIT 1) AS corr_cat
  FROM provider_usage_events p
  WHERE p.occurred_at >= :since
)
SELECT CASE WHEN exact_cat IS NOT NULL THEN 'exact' WHEN corr_cat IS NOT NULL THEN 'correlated' ELSE 'unknown' END AS attribution,
       coalesce(exact_cat, corr_cat, 'unknown') AS work_category,
       count(*) AS calls,
       round(sum(charged_cents), 2) AS charged_cents,
       sum(input_tokens) + sum(output_tokens) + sum(cache_read_tokens) AS tokens
FROM ev
GROUP BY 1, 2
ORDER BY 1, charged_cents DESC;
