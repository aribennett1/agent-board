-- Cost per deliverable (turn_attribution + view turn_trees, schema v10): every turn is charged to its own deliverable, else the
-- deliverable of the tree it belongs to (a subagent's parent turn, or a main turn whose subagents named one). Deliverable keys:
-- ROWS-n (ticket), repo#n (PR), card:<id>, board:dr-eggbot. usd = provider cents of the turns, subagents included (not the bill);
-- claude_usd = Claude Code's own estimate for runs those turns launched (kept apart, never added to usd); video_min = planner-video
-- job time. avoidable_usd = no_op + duplicate turns. Params: :since (ISO).
WITH a AS (
  SELECT a.*, coalesce(a.deliverable_key, t.deliverable_key, '(none)') AS dkey
  FROM turn_attribution a LEFT JOIN turn_trees t ON t.root_turn_id = a.root_turn_id
  WHERE a.started_at >= :since
)
SELECT dkey AS deliverable, group_concat(DISTINCT deliverable_kind) AS kinds, group_concat(DISTINCT bot) AS bots,
  count(*) AS turns, sum(session_kind = 'subagent') AS subagent_turns, round(sum(cost_cents) / 100, 2) AS usd,
  round(sum(CASE WHEN session_kind = 'subagent' THEN cost_cents ELSE 0 END) / 100, 2) AS subagent_usd,
  round(sum(claude_cost_usd), 2) AS claude_usd, sum(claude_runs) AS claude_runs,
  sum(videos) AS videos, round(sum(video_ms) / 60000.0, 1) AS video_min,
  sum(commits) AS commits, sum(pushes) AS pushes, sum(plans) AS plans, sum(reviews) AS reviews,
  round(sum(CASE WHEN outcome IN ('no_op', 'duplicate') THEN cost_cents ELSE 0 END) / 100, 2) AS avoidable_usd,
  round(sum(CASE WHEN outcome = 'waiting' THEN cost_cents ELSE 0 END) / 100, 2) AS waiting_usd,
  round(sum(steps), 0) AS steps, round(sum(tokens) / 1e6, 1) AS mtok, min(started_at) AS first_at, max(ended_at) AS last_at
FROM a GROUP BY dkey ORDER BY usd DESC;
