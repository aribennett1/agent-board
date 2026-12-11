-- AI usage per completed item: for each PR with ledger items resolved in the window, the items GitHub closed, the
-- dispatches it took, and the provider cost of bot turns attributed to that PR (a turn's PR is the one its own ab calls
-- named, ab_cli events with the turn's invocation_id; turns naming none or several PRs are the 'unattributed' row, never
-- spread). review-ready = a qa ready card.
-- Params: :since (ISO).
WITH done AS (
  SELECT repo, pr, count(DISTINCT correlation_id) AS items_resolved
  FROM events WHERE source = 'work' AND json_extract(meta, '$.to') = 'resolved' AND occurred_at >= :since GROUP BY 1, 2
), disp AS (
  SELECT repo, pr, count(*) AS dispatches FROM events WHERE source = 'wake' AND kind = 'work.dispatch' AND occurred_at >= :since GROUP BY 1, 2
), turns AS (
  SELECT coalesce(p.pr, '(unattributed)') AS pr, sum(c.cost_cents) AS cents, count(DISTINCT c.turn_id) AS turns
  FROM bot_turn_costs c JOIN bot_turns t ON t.id = c.turn_id
  LEFT JOIN (SELECT invocation_id, min(pr) AS pr FROM events WHERE source = 'ab_cli' AND pr IS NOT NULL AND occurred_at >= :since GROUP BY 1 HAVING count(DISTINCT pr) = 1) p ON p.invocation_id = t.invocation_id
  WHERE t.started_at >= :since GROUP BY 1
)
SELECT d.repo, d.pr, d.items_resolved, coalesce(x.dispatches, 0) AS dispatches,
       (SELECT count(*) FROM events r WHERE r.source = 'work' AND r.kind = 'review.human_card' AND r.pr = d.pr AND r.occurred_at >= :since) AS review_ready_cards,
       coalesce(t.turns, 0) AS turns, round(coalesce(t.cents, 0) / 100.0, 2) AS provider_usd,
       round(coalesce(t.cents, 0) / 100.0 / d.items_resolved, 2) AS usd_per_item
FROM done d LEFT JOIN disp x USING (repo, pr) LEFT JOIN turns t ON t.pr = d.pr
UNION ALL
SELECT NULL, '(unattributed)', NULL, NULL, NULL, turns, round(cents / 100.0, 2), NULL FROM turns WHERE pr = '(unattributed)'
ORDER BY provider_usd DESC;
