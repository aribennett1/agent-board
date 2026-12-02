-- QA finding survival (ab qa-finding): how far each finding got, recall on replayed known bugs, where findings were lost. metric/key/n/of rows
-- ("of" is the total for a percent, NULL elsewhere): findings (all), findings_by_source, findings_by_truth, stage_<stage> (found|missed|kept|dropped|omitted|drafted|board|
-- posted|lost|fixed|dismissed), recall_<found|kept|drafted|posted|fixed> and never_found (truth=known_bug), lost_<dropped|omitted|not_drafted|at_board|at_post|marked>,
-- drop_reasons (top 10), control_prs, control_findings_per_pr, control_dismissed (of control findings), rules_dirty, post_unconfirmed and answer_swallowed
-- (events the lost-Post detector writes; 0 until it runs). Logging only: nothing here gates anything.
-- Params: :since (ISO, by when the finding was first recorded; events by when they occurred).
WITH f AS (SELECT * FROM qa_findings WHERE recorded_at >= :since),
kb AS (SELECT * FROM f WHERE truth = 'known_bug'),
ctl AS (SELECT * FROM f WHERE truth = 'control'),
rate(metric, key, n, "of") AS (
  SELECT 'findings', 'all', count(*), NULL FROM f
  UNION ALL SELECT 'findings_by_source', source, count(*), NULL FROM f GROUP BY source
  UNION ALL SELECT 'findings_by_truth', coalesce(truth, '(none)'), count(*), NULL FROM f GROUP BY 2
  UNION ALL SELECT 'stage_found', 'all', count(found_at), NULL FROM f
  UNION ALL SELECT 'stage_missed', 'all', count(missed_at), NULL FROM f
  UNION ALL SELECT 'stage_kept', 'all', count(*), NULL FROM f WHERE verify = 'kept'
  UNION ALL SELECT 'stage_dropped', 'all', count(*), NULL FROM f WHERE verify = 'dropped'
  UNION ALL SELECT 'stage_omitted', 'all', count(omitted_at), NULL FROM f
  UNION ALL SELECT 'stage_drafted', 'all', count(drafted_at), NULL FROM f
  UNION ALL SELECT 'stage_board', 'all', count(board_at), NULL FROM f
  UNION ALL SELECT 'stage_posted', 'all', count(posted_at), NULL FROM f
  UNION ALL SELECT 'stage_lost', 'all', count(lost_at), NULL FROM f
  UNION ALL SELECT 'stage_fixed', 'all', count(*), NULL FROM f WHERE outcome = 'fixed'
  UNION ALL SELECT 'stage_dismissed', 'all', count(*), NULL FROM f WHERE outcome = 'dismissed'
  UNION ALL SELECT 'recall_found', 'known_bug', count(found_at), count(*) FROM kb
  UNION ALL SELECT 'recall_kept', 'known_bug', count(*), (SELECT count(*) FROM kb) FROM kb WHERE found_at IS NOT NULL AND coalesce(verify, '') <> 'dropped'
  UNION ALL SELECT 'recall_drafted', 'known_bug', count(*), (SELECT count(*) FROM kb) FROM kb WHERE found_at IS NOT NULL AND drafted_at IS NOT NULL
  UNION ALL SELECT 'recall_posted', 'known_bug', count(*), (SELECT count(*) FROM kb) FROM kb WHERE found_at IS NOT NULL AND posted_at IS NOT NULL
  UNION ALL SELECT 'recall_fixed', 'known_bug', count(*), (SELECT count(*) FROM kb) FROM kb WHERE found_at IS NOT NULL AND outcome = 'fixed'
  UNION ALL SELECT 'never_found', 'known_bug', count(*), NULL FROM kb WHERE found_at IS NULL
  UNION ALL SELECT 'lost_dropped', 'all', count(*), NULL FROM f WHERE found_at IS NOT NULL AND verify = 'dropped'
  UNION ALL SELECT 'lost_omitted', 'all', count(omitted_at), NULL FROM f
  UNION ALL SELECT 'lost_not_drafted', 'all', count(*), NULL FROM f WHERE verify = 'kept' AND drafted_at IS NULL AND omitted_at IS NULL
  UNION ALL SELECT 'lost_at_board', 'all', count(*), NULL FROM f WHERE drafted_at IS NOT NULL AND board_at IS NULL
  UNION ALL SELECT 'lost_at_post', 'all', count(*), NULL FROM f WHERE board_at IS NOT NULL AND posted_at IS NULL AND coalesce(outcome, '') <> 'dismissed' AND board_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')
  UNION ALL SELECT 'lost_marked', 'all', count(lost_at), NULL FROM f
  UNION ALL SELECT 'control_prs', 'all', count(DISTINCT repo || '#' || pr), NULL FROM ctl
  UNION ALL SELECT 'control_findings_per_pr', 'all', coalesce(round(1.0 * count(*) / nullif(count(DISTINCT repo || '#' || pr), 0), 2), 0), NULL FROM ctl
  UNION ALL SELECT 'control_dismissed', 'all', count(*) FILTER (WHERE outcome = 'dismissed'), count(*) FROM ctl
  UNION ALL SELECT 'rules_dirty', 'all', count(*), NULL FROM f WHERE rules_dirty = 1
  UNION ALL SELECT 'post_unconfirmed', 'all', count(*), NULL FROM events WHERE kind = 'review.post_unconfirmed' AND coalesce(occurred_at, ingested_at) >= :since
  UNION ALL SELECT 'answer_swallowed', 'all', count(*), NULL FROM events WHERE kind = 'review.answer_swallowed' AND coalesce(occurred_at, ingested_at) >= :since
)
SELECT metric, key, n, "of" FROM rate
UNION ALL
SELECT * FROM (SELECT 'drop_reasons', drop_reason, count(*), NULL FROM f WHERE drop_reason IS NOT NULL GROUP BY drop_reason ORDER BY count(*) DESC, drop_reason LIMIT 10);
