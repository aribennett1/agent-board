-- Claude Code runs on the box (claude_code_sessions / claude_code_messages, src/claude-code-usage.ts): sessions, model
-- calls and tokens by target repo / PR and model, with Claude Code's own cost estimate (not a bill; no provider usage
-- for Claude reaches this box). Which bot started a session is not recorded by Claude Code: see docs/telemetry.md.
-- Params: :since (ISO).
SELECT coalesce(s.repo, '(unknown)') AS repo, coalesce(s.pr, '-') AS pr, coalesce(s.attribution, 'unknown') AS attribution, m.model,
       count(DISTINCT m.session_id) AS sessions,
       count(*) AS model_calls,
       sum(m.input_tokens) AS input_tokens, sum(m.output_tokens) AS output_tokens,
       sum(m.cache_read_tokens) AS cache_read_tokens, sum(m.cache_write_tokens) AS cache_write_tokens,
       round((SELECT sum(claude_cost_usd) FROM claude_code_sessions x WHERE coalesce(x.repo, '') = coalesce(s.repo, '') AND coalesce(x.pr, '') = coalesce(s.pr, '') AND x.last_at >= :since), 2) AS claude_estimate_usd_all_models,
       min(m.occurred_at) AS first_at, max(m.occurred_at) AS last_at
FROM claude_code_messages m LEFT JOIN claude_code_sessions s USING (session_id)
WHERE m.occurred_at >= :since
GROUP BY 1, 2, 3, 4 ORDER BY model_calls DESC;
