-- Efficiency: cost per completed work item, not tokens (Eric, Dec 17 2026: "Surface cost per completed ticket, merged PR, valid QA finding
-- and no-op turn, alongside repeated context consumption"). Spend is the provider-reported cost of bot turns in the window (bot_turn_costs,
-- src/turn-costs.ts); every unit row divides that same spend (or QA's share, for findings) by its own count, so the rows are alternative
-- denominators of one total, never added together.
--   completed_ticket    distinct ROWS tickets on PRs merged in the window (github/pr.merged, src/pr-ready-watch.ts recordMergedPrs)
--   merged_pr           PRs merged in the window
--   resolved_blocker    work-ledger items GitHub proved gone (failed checks, conflicts, review requests...)
--   valid_qa_finding    live QA findings kept by verification; usd is QA's spend only
--   noop_turn           turns where nothing the bot cares about changed before or during the turn (changed_since_prev_turn = 0 and changed_in_turn = 0)
--   repeated_context    ab reads whose output was identical to the same read earlier in the session (same_output_as_prev); kb and an
--                       estimate of tokens at 4 bytes per token (value_kind estimated, never billed tokens)
--   avoided_*           what the deterministic paths did instead of a bot turn: cached CI diagnoses, QA verification carried over a
--                       base merge, brief reads answered as unchanged or as a delta
-- Params: :since (ISO).
WITH spend AS (
  SELECT coalesce(sum(c.cost_cents), 0) / 100.0 AS usd, coalesce(sum(CASE WHEN t.bot = 'QA' THEN c.cost_cents END), 0) / 100.0 AS qa_usd
  FROM bot_turn_costs c JOIN bot_turns t ON t.id = c.turn_id WHERE t.started_at >= :since
), merged AS (
  SELECT count(DISTINCT pr) AS prs, count(DISTINCT ticket) AS tickets FROM events WHERE source = 'github' AND kind = 'pr.merged' AND occurred_at >= :since
), resolved AS (
  SELECT count(DISTINCT correlation_id) AS n FROM events WHERE source = 'work' AND json_extract(meta, '$.to') = 'resolved' AND occurred_at >= :since
), findings AS (
  SELECT count(*) AS n FROM qa_findings WHERE source = 'live' AND verify = 'kept' AND coalesce(verify_at, recorded_at) >= :since
), turns AS (
  SELECT count(*) AS n,
         sum(t.changed_since_prev_turn = 0 AND t.changed_in_turn = 0) AS noop,
         coalesce(sum(CASE WHEN t.changed_since_prev_turn = 0 AND t.changed_in_turn = 0 THEN c.cost_cents END), 0) / 100.0 AS noop_usd
  FROM bot_turns t LEFT JOIN bot_turn_costs c ON c.turn_id = t.id WHERE t.started_at >= :since
), reads AS (
  SELECT coalesce(sum(json_extract(metrics, '$.stdout_bytes')), 0) AS bytes,
         sum(json_extract(meta, '$.same_output_as_prev') = 1) AS rep_n,
         coalesce(sum(CASE WHEN json_extract(meta, '$.same_output_as_prev') = 1 THEN json_extract(metrics, '$.stdout_bytes') END), 0) AS rep_bytes,
         sum(kind = 'ab.brief' AND json_extract(meta, '$.read_mode') IN ('unchanged', 'delta')) AS brief_saved_n,
         coalesce(sum(CASE WHEN kind = 'ab.brief' AND json_extract(meta, '$.read_mode') IN ('unchanged', 'delta') THEN json_extract(metrics, '$.full_bytes') - json_extract(metrics, '$.returned_bytes') END), 0) AS brief_saved_bytes
  FROM events WHERE source = 'ab_cli' AND occurred_at >= :since
), avoided AS (
  SELECT sum(source = 'automation' AND kind = 'op.ci_diagnosis') AS diag,
         sum(source = 'automation' AND kind = 'op.ci_diagnosis' AND outcome = 'not_ours') AS diag_no_wake,
         sum(source = 'work' AND kind = 'review.verification_reused') AS qa_reused
  FROM events WHERE occurred_at >= :since AND source IN ('automation', 'work')
)
SELECT 'total_spend' AS metric, NULL AS items, round(s.usd, 2) AS usd, NULL AS usd_per_item, 100.0 AS share_pct, 'provider-reported cost of bot turns' AS basis FROM spend s
UNION ALL SELECT 'completed_ticket', m.tickets, round(s.usd, 2), round(s.usd / nullif(m.tickets, 0), 2), NULL, 'distinct ROWS tickets on merged PRs' FROM spend s, merged m
UNION ALL SELECT 'merged_pr', m.prs, round(s.usd, 2), round(s.usd / nullif(m.prs, 0), 2), NULL, 'PRs merged in the window' FROM spend s, merged m
UNION ALL SELECT 'resolved_blocker', r.n, round(s.usd, 2), round(s.usd / nullif(r.n, 0), 2), NULL, 'work items GitHub proved gone' FROM spend s, resolved r
UNION ALL SELECT 'valid_qa_finding', f.n, round(s.qa_usd, 2), round(s.qa_usd / nullif(f.n, 0), 2), round(100.0 * s.qa_usd / nullif(s.usd, 0), 1), 'live QA findings kept by verification; QA spend only' FROM spend s, findings f
UNION ALL SELECT 'noop_turn', t.noop, round(t.noop_usd, 2), round(t.noop_usd / nullif(t.noop, 0), 2), round(100.0 * t.noop_usd / nullif(s.usd, 0), 1), printf('%d of %d turns changed nothing', coalesce(t.noop, 0), t.n) FROM spend s, turns t
UNION ALL SELECT 'repeated_context', r.rep_n, NULL, NULL, round(100.0 * r.rep_bytes / nullif(r.bytes, 0), 1), printf('%.1f KB of %.1f KB ab output repeated; about %d tokens (estimated, 4 bytes per token)', r.rep_bytes / 1024.0, r.bytes / 1024.0, r.rep_bytes / 4) FROM reads r
UNION ALL SELECT 'avoided_ci_diagnosis', a.diag, NULL, NULL, NULL, printf('%d cached diagnosis reuses, %d of them with no Engineer wake', coalesce(a.diag, 0), coalesce(a.diag_no_wake, 0)) FROM avoided a
UNION ALL SELECT 'avoided_qa_rereview', a.qa_reused, NULL, NULL, NULL, 'QA verdicts carried over a base-merge-only head' FROM avoided a
UNION ALL SELECT 'avoided_brief_bytes', r.brief_saved_n, NULL, NULL, NULL, printf('%.1f KB of briefs not re-sent (unchanged or delta)', r.brief_saved_bytes / 1024.0) FROM reads r;
