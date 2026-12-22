-- Telemetry store (separate file from the board DB: /workspace/agent-board-data/telemetry.db, env TELEMETRY_DB).
-- Idempotent: src/telemetry.ts runs it when PRAGMA user_version is below the current schema version.
-- Never pruned by the board's prune. No prompts, source code, command output, card bodies or credentials:
-- structured metadata, sizes and sha256 hashes only. See docs/telemetry.md.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  note TEXT,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Internal operational telemetry: one common structured format for every boundary.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  event_uid TEXT NOT NULL UNIQUE,              -- stable id; INSERT OR IGNORE dedups replays
  ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),  -- DB-generated
  occurred_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER,
  source TEXT NOT NULL,                        -- board_mutation|ab_cli|webhook|wake|subprocess|claude_review|verification|github|learning|resource|collector|http
  kind TEXT NOT NULL,
  outcome TEXT,
  correlation_id TEXT,
  parent_event_uid TEXT,                       -- nested work: sum only top-level OR leaves, never both (docs/telemetry.md)
  bot TEXT,
  model TEXT,
  session_id TEXT,
  invocation_id TEXT,
  parent_invocation_id TEXT,
  trigger TEXT,
  ticket TEXT,
  pr TEXT,
  repo TEXT,
  worktree TEXT,
  sha TEXT,
  workflow TEXT,
  work_category TEXT CHECK (work_category IS NULL OR work_category IN ('product_dev','teammate_review','board_dev','skills_dev','research','ops_maintenance','unknown')),
  attribution TEXT CHECK (attribution IS NULL OR attribution IN ('exact','correlated','unknown')),
  value_kind TEXT CHECK (value_kind IS NULL OR value_kind IN ('measured','provider_reported','inferred','estimated','unknown')),
  metrics TEXT,                                -- JSON numbers: bytes, counts, tokens, cost
  meta TEXT                                    -- JSON small structured fields and hashes
);
CREATE INDEX IF NOT EXISTS events_occurred ON events(occurred_at);
CREATE INDEX IF NOT EXISTS events_source_kind ON events(source, kind);
CREATE INDEX IF NOT EXISTS events_correlation ON events(correlation_id);
CREATE INDEX IF NOT EXISTS events_parent ON events(parent_event_uid);
CREATE INDEX IF NOT EXISTS events_pr ON events(pr);
CREATE INDEX IF NOT EXISTS events_ticket ON events(ticket);
CREATE INDEX IF NOT EXISTS events_bot ON events(bot);

-- Double-count guards: sum durations/costs over exactly one of these per report.
CREATE VIEW IF NOT EXISTS events_top AS
SELECT * FROM events WHERE parent_event_uid IS NULL;
CREATE VIEW IF NOT EXISTS events_leaf AS
SELECT * FROM events e WHERE NOT EXISTS (SELECT 1 FROM events c WHERE c.parent_event_uid = e.event_uid);

-- Provider datasets (src/usage-collector.ts). raw_json is authoritative (unknown fields are kept there); typed
-- columns keep the provider's original units: *_ppm = parts per million of an allowance, *_cents = US cents.
-- Allowance ppm is never converted into money. Rows keyed by a natural key are upserted: first_seen_at,
-- last_seen_at and revisions track history, and every changed value keeps its previous raw_json in
-- provider_revisions (delayed accounting is recorded, never silently overwritten). account = sha256(JWT sub)[:16].

-- GetSandUsageStatus: one row per poll; a new period_start starts a new series (weekly reset).
CREATE TABLE IF NOT EXISTS provider_quota_snapshots (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'cursor',
  account TEXT NOT NULL DEFAULT '',
  captured_at TEXT NOT NULL,
  period_start TEXT,                           -- currentPeriodStart
  next_reset_at TEXT,                          -- nextResetTimestampUtc
  usage_percent REAL,                          -- weekly allowance used, 0..100
  delta_percent REAL,                          -- vs previous snapshot in the same period; never negative, NULL at a new period
  has_available_usage INTEGER,
  on_demand_enabled INTEGER,
  plan_label TEXT,
  raw_json TEXT NOT NULL,
  raw_sha TEXT NOT NULL,
  ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (provider, account, captured_at)
);
CREATE INDEX IF NOT EXISTS provider_quota_period ON provider_quota_snapshots(account, period_start, captured_at);

-- GetCurrentPeriodUsage: one row per poll (billing cycle, spend). Money in cents.
CREATE TABLE IF NOT EXISTS provider_period_usage (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'cursor',
  account TEXT NOT NULL DEFAULT '',
  captured_at TEXT NOT NULL,
  billing_cycle_start TEXT,
  billing_cycle_end TEXT,
  plan_limit_cents REAL,                       -- planUsage.limit
  plan_remaining_cents REAL,                   -- planUsage.remaining
  plan_total_percent_used REAL,
  on_demand_used_cents REAL,                   -- spendLimitUsage.individualUsed
  on_demand_limit_cents REAL,                  -- spendLimitUsage.individualLimit
  pooled_used_cents REAL,                      -- spendLimitUsage.pooledUsed (team)
  total_spend_cents REAL,                      -- spendLimitUsage.totalSpend
  delta_on_demand_cents REAL,                  -- vs previous row in the same cycle; never negative
  limit_type TEXT,
  raw_json TEXT NOT NULL,
  raw_sha TEXT NOT NULL,
  ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (provider, account, captured_at)
);

-- Billing-counter reconciliation (src/billing-reconcile.ts, schema v11): one row per billing cycle and UTC day. counter_delta_cents is
-- what the on-demand billing counter moved between two snapshots; records_cents what the usage records of that window add up to
-- (attributed_cents: the part in a known bot session). Separate measures of the same spend, never added together. gap_cents =
-- counter - records. state: reconciled | pending (records may still arrive) | discrepancy (still apart 48 h after the window).
CREATE TABLE IF NOT EXISTS provider_billing_deltas (
  account TEXT NOT NULL DEFAULT '',
  billing_cycle_start TEXT NOT NULL,
  day TEXT NOT NULL,
  from_at TEXT NOT NULL,
  to_at TEXT NOT NULL,
  counter_delta_cents REAL NOT NULL,
  records_cents REAL NOT NULL,
  attributed_cents REAL NOT NULL,
  gap_cents REAL NOT NULL,
  record_count INTEGER NOT NULL,
  late_records INTEGER NOT NULL,               -- records first seen after the window had closed
  state TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  PRIMARY KEY (account, billing_cycle_start, day)
);

-- GetGrokBotUsageBreakdown: per day x (source | bot) for the current week only (no history in the API).
CREATE TABLE IF NOT EXISTS provider_usage_breakdown (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'cursor',
  account TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL,                          -- weekly_limit_ppm | billing_cycle_ppm | billed_cents (response key)
  period_start TEXT NOT NULL,
  period_end TEXT,
  day TEXT NOT NULL,                           -- dayMs as UTC date
  dimension TEXT NOT NULL,                     -- source | bot
  dim_key TEXT NOT NULL,                       -- GROK_BOT_USAGE_SOURCE_* or botId
  bot_name TEXT,                               -- botId mapped to /home/box/agent-data/agents/<id>/profile.json name (exact)
  value REAL,                                  -- in `unit`
  raw_json TEXT NOT NULL,
  raw_sha TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revisions INTEGER NOT NULL DEFAULT 0,
  UNIQUE (provider, account, unit, period_start, day, dimension, dim_key)
);

-- GetFilteredUsageEvents (and dashboard CSV export): one row per provider usage event.
CREATE TABLE IF NOT EXISTS provider_usage_events (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'cursor',
  account TEXT NOT NULL DEFAULT '',
  dedup_key TEXT NOT NULL,                     -- usageEventId, else csv:<match_key>
  match_key TEXT NOT NULL,                     -- sha(second, model, input, cache read, output): API <-> CSV dedup
  origin TEXT NOT NULL DEFAULT 'api',          -- api | csv
  occurred_at TEXT,
  model TEXT,
  usage_kind TEXT,                             -- USAGE_EVENT_KIND_*
  usage_type TEXT,                             -- on-demand | included | ...
  conversation_id TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  token_total_cents REAL,                      -- tokenUsage.totalCents
  charged_cents REAL,
  cursor_token_fee REAL,
  requests_costs REAL,                         -- request units
  usage_based_costs TEXT,                      -- display string as given ("$0.04")
  is_token_based INTEGER,
  is_chargeable INTEGER,
  is_headless INTEGER,
  raw_json TEXT NOT NULL,
  raw_sha TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revisions INTEGER NOT NULL DEFAULT 0,
  UNIQUE (provider, account, dedup_key)
);
CREATE INDEX IF NOT EXISTS provider_usage_events_at ON provider_usage_events(occurred_at);
CREATE INDEX IF NOT EXISTS provider_usage_events_match ON provider_usage_events(match_key);

-- GetAggregatedUsageEvents: per UTC day x model intent.
CREATE TABLE IF NOT EXISTS provider_aggregated_usage (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'cursor',
  account TEXT NOT NULL DEFAULT '',
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',              -- modelIntent
  tier INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  total_cents REAL,
  raw_json TEXT NOT NULL,
  raw_sha TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revisions INTEGER NOT NULL DEFAULT 0,
  UNIQUE (provider, account, period_start, period_end, model)
);

-- Previous versions of provider rows whose values changed after first collection (delayed accounting).
CREATE TABLE IF NOT EXISTS provider_revisions (
  id INTEGER PRIMARY KEY,
  table_name TEXT NOT NULL,
  row_id INTEGER NOT NULL,
  prev_raw_sha TEXT NOT NULL,
  prev_raw_json TEXT NOT NULL,
  new_raw_sha TEXT NOT NULL,
  revised_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS provider_revisions_row ON provider_revisions(table_name, row_id);

-- Collector health and incremental state.
CREATE TABLE IF NOT EXISTS collector_runs (
  id INTEGER PRIMARY KEY,
  collector TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  outcome TEXT,                                -- ok|auth_expired|unauthorized|http_error|rate_limited|schema_changed|error|skipped
  http_status INTEGER,
  http_calls INTEGER,
  bytes INTEGER,
  rows_seen INTEGER,
  rows_inserted INTEGER,
  rows_revised INTEGER,
  window_start TEXT,
  window_end TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS collector_runs_started ON collector_runs(collector, endpoint, started_at);

CREATE TABLE IF NOT EXISTS collector_state (
  collector TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  cursor TEXT,
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  coverage_start TEXT,
  coverage_end TEXT,
  extra TEXT,                                  -- JSON: schema signature, auth card dedupe, sweep times
  PRIMARY KEY (collector, endpoint)
);

-- Counters about telemetry itself (dropped writes etc.).
CREATE TABLE IF NOT EXISTS telemetry_health (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Bot turns (src/telemetry-turns.ts): one row per (bot, CURSOR_REQUEST_ID), derived from ab calls. start_* is the board state
-- the bot cares about when its first ab call of the turn began, end_* after its latest call. Hashes and counts only.
-- Dimensions: cards = the bot's cards (id, updated_at, answered/superseded, ask count), heads = PR head SHAs the board knows
-- (heads, stamps, review_push_seen), ci = CI state of My PRs. changed_since_prev_turn compares start_* with the bot's
-- previous turn's end_* (NULL for its first turn); *_prev are the same per dimension.
CREATE TABLE IF NOT EXISTS bot_turns (
  id INTEGER PRIMARY KEY,
  bot TEXT NOT NULL,
  session_id TEXT,
  invocation_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 1,
  start_hash TEXT NOT NULL,
  end_hash TEXT NOT NULL,
  start_cards_hash TEXT NOT NULL, start_heads_hash TEXT NOT NULL, start_ci_hash TEXT NOT NULL,
  end_cards_hash TEXT NOT NULL, end_heads_hash TEXT NOT NULL, end_ci_hash TEXT NOT NULL,
  changed_in_turn INTEGER NOT NULL DEFAULT 0,
  cards_changed INTEGER NOT NULL DEFAULT 0, heads_changed INTEGER NOT NULL DEFAULT 0, ci_changed INTEGER NOT NULL DEFAULT 0,
  prev_turn_id INTEGER,
  changed_since_prev_turn INTEGER,
  cards_changed_prev INTEGER, heads_changed_prev INTEGER, ci_changed_prev INTEGER,
  UNIQUE (bot, invocation_id)
);
CREATE INDEX IF NOT EXISTS bot_turns_bot ON bot_turns(bot, id);
CREATE INDEX IF NOT EXISTS bot_turns_started ON bot_turns(started_at);

-- QA review record (ab qa-record): one row per criterion per review, upserted per (repo, pr, sha, criterion).
-- verdict repeats on each row of the review. note is a short phrase (200 chars max), never a comment body.
CREATE TABLE IF NOT EXISTS qa_reviews (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,                           -- head SHA that was reviewed
  criterion TEXT NOT NULL,
  pass INTEGER NOT NULL CHECK (pass IN (0, 1)),
  note TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN ('approve','request_changes','comment')),
  bot TEXT,
  recorded_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, sha, criterion)
);
CREATE INDEX IF NOT EXISTS qa_reviews_recorded ON qa_reviews(recorded_at);

-- QA escapes (ab qa-escape): QA approved at approved_sha and someone else later found a problem. One row per (repo, pr, ref).
CREATE TABLE IF NOT EXISTS qa_escapes (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  ref TEXT NOT NULL,                           -- comment url or id of the finding
  approved_sha TEXT NOT NULL,
  found_by TEXT NOT NULL CHECK (found_by IN ('bugbot','reviewer','ci','human')),
  found_sha TEXT,
  summary TEXT NOT NULL,
  criterion TEXT,
  bot TEXT,
  recorded_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, ref)
);
CREATE INDEX IF NOT EXISTS qa_escapes_recorded ON qa_escapes(recorded_at);

-- QA finding survival ledger (ab qa-finding): one row per finding, upserted from stage events (found, missed, kept, dropped,
-- omitted, drafted, board, posted, lost, fixed, dismissed). Short ids and one-line reasons only (200 characters max), never comment bodies.
CREATE TABLE IF NOT EXISTS qa_findings (
  fid TEXT NOT NULL PRIMARY KEY,               -- rows-backend#2112:985f1a2:1
  repo TEXT NOT NULL, pr INTEGER NOT NULL, sha7 TEXT NOT NULL, n INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('live','replay')),
  truth TEXT CHECK (truth IS NULL OR truth IN ('known_bug','control')),
  where_at TEXT,                               -- path:line
  found_at TEXT,                               -- stage found
  missed_at TEXT, missed_reason TEXT, missed_by TEXT, missed_ref TEXT,   -- stage missed (clean pass never had it)
  verify TEXT CHECK (verify IS NULL OR verify IN ('kept','dropped')), verify_at TEXT, drop_reason TEXT,
  omitted_at TEXT, omit_reason TEXT,
  drafted_at TEXT, row_id TEXT,                -- c1
  board_at TEXT, card_id TEXT,
  posted_at TEXT, posted_url TEXT,
  lost_at TEXT, lost_reason TEXT,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('fixed','dismissed')), outcome_at TEXT, outcome_by TEXT, outcome_ref TEXT, outcome_reason TEXT,
  rules_sha TEXT, rules_dirty INTEGER,         -- eric-skills commit on the newest event
  bot TEXT, recorded_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS qa_findings_pr ON qa_findings(repo, pr);
CREATE INDEX IF NOT EXISTS qa_findings_recorded ON qa_findings(recorded_at);

-- Box resource-alert verdicts (ab spike-verdict): temporary spike vs real problem, one row per (resource, alert_at).
-- top_procs_json holds short labels and percentages only, never command lines. The (resource, cause) index serves spikeHistory().
CREATE TABLE IF NOT EXISTS spike_verdicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  bot TEXT,
  resource TEXT NOT NULL CHECK (resource IN ('cpu','mem','disk_root','disk_workspace')),
  alert_at TEXT NOT NULL,
  value INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('temporary','problem')),
  cleared_after_s INTEGER,
  cause TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('none','recommended','restarted','other')),
  note TEXT NOT NULL,
  top_procs_json TEXT NOT NULL,
  UNIQUE (resource, alert_at)
);
CREATE INDEX IF NOT EXISTS spike_verdicts_resource_cause ON spike_verdicts(resource, cause);

-- Board auto-posts of approved QA review drafts (src/review-auto-post.ts): one 'attempted' row when a post starts and one
-- row for how it ended. Ids, counts and reason codes only, never a comment body. bot_wake_avoided is 1 when the board posted
-- (succeeded) or found the identical comment already on the PR (adopted_existing), 0 when it failed and QA was woken.
CREATE TABLE IF NOT EXISTS review_auto_posts (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  row_id TEXT NOT NULL,                        -- the review row (c1) or the finding number on a card with no row
  card_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('attempted','succeeded','failed','adopted_existing')),
  reason_code TEXT CHECK (reason_code IS NULL OR reason_code IN ('line_not_in_diff','unprocessable','auth','not_found','rate_limited','network','context_in_body','missing_anchor','unknown')),
  http_status INTEGER,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  bot_wake_avoided INTEGER NOT NULL DEFAULT 0 CHECK (bot_wake_avoided IN (0, 1)),
  comment_id TEXT,
  url TEXT
);
CREATE INDEX IF NOT EXISTS review_auto_posts_ts ON review_auto_posts(ts);
CREATE INDEX IF NOT EXISTS review_auto_posts_pr ON review_auto_posts(repo, pr, row_id);

-- Don't post on a QA review draft (src/review-decline.ts). decision 'declined': the row was settled by Eric's tap;
-- has_note 1 when a note came with it, bot_wake_avoided 1 for a bare Don't post (nobody woken), 0 when the note woke QA.
-- 'reraise_suppressed': a later pass tried to raise a declined draft again and the board kept it declined. Ids and flags only.
CREATE TABLE IF NOT EXISTS review_decisions (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  row_id TEXT NOT NULL,
  card_id TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('declined','reraise_suppressed')),
  has_note INTEGER NOT NULL DEFAULT 0 CHECK (has_note IN (0, 1)),
  bot_wake_avoided INTEGER NOT NULL DEFAULT 0 CHECK (bot_wake_avoided IN (0, 1))
);
CREATE INDEX IF NOT EXISTS review_decisions_ts ON review_decisions(ts);
CREATE INDEX IF NOT EXISTS review_decisions_pr ON review_decisions(repo, pr, row_id);

-- Per-turn token cost (src/turn-costs.ts, schema v8): one row per bot_turns row whose turn started in a recomputed window.
-- Joined deterministically from provider_usage_events (one row per model step) by conversation id and the bot's ab call
-- times; see docs/telemetry.md "Turn costs". cost_cents is the provider-reported value (chargedCents), never the bill.
-- shared_request 1: another bot_turns row with the same session + run id carries the cost (this row is 0, never double counted).
CREATE TABLE IF NOT EXISTS bot_turn_costs (
  turn_id INTEGER PRIMARY KEY,                 -- bot_turns.id
  bot TEXT NOT NULL,
  session_id TEXT,
  invocation_id TEXT NOT NULL,
  steps INTEGER NOT NULL DEFAULT 0,            -- provider usage rows (model steps) assigned to the turn
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_cents REAL NOT NULL DEFAULT 0,
  first_step_at TEXT,
  last_step_at TEXT,
  shared_request INTEGER NOT NULL DEFAULT 0 CHECK (shared_request IN (0, 1)),
  computed_at TEXT NOT NULL,
  model TEXT,                                  -- v11: the model that ran most of the turn's steps
  context_peak_tokens INTEGER                  -- v11: the largest prompt (input + cache read + cache write) of one step
);
CREATE INDEX IF NOT EXISTS bot_turn_costs_bot ON bot_turn_costs(bot);

-- Configuration provenance (src/provenance.ts, schema v9): one row per distinct value of a config item; the collector's
-- hourly pass moves last_seen_at while the value holds and inserts a new row when it changes. Hashes and versions only.
-- kind: repo_head | skill | skill_tree | hook | hook_tree | lesson | lesson_tree | ops | ops_tree | bot_instructions | bot_harness | runtime.
CREATE TABLE IF NOT EXISTS config_provenance (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT,                                  -- short safe value: branch@sha12, version, "N files", "N chars"
  value_sha TEXT NOT NULL,                     -- sha256 of the content / full value (equality only)
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS config_provenance_item ON config_provenance(kind, name, last_seen_at);

-- Claude Code on the box (src/claude-code-usage.ts, schema v9): metadata from ~/.claude/projects/*.jsonl, read incrementally.
CREATE TABLE IF NOT EXISTS claude_code_files (
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  offset INTEGER NOT NULL,                     -- bytes already read (whole lines only)
  scanned_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS claude_code_messages (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  request_id TEXT,
  occurred_at TEXT,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  is_sidechain INTEGER NOT NULL DEFAULT 0,
  version TEXT,
  entrypoint TEXT,
  ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),  -- DB-generated: the export's hourly key
  UNIQUE (session_id, message_id)
);
CREATE INDEX IF NOT EXISTS claude_code_messages_at ON claude_code_messages(occurred_at);
CREATE TABLE IF NOT EXISTS claude_code_sessions (
  session_id TEXT PRIMARY KEY,
  project_dir TEXT,
  cwd TEXT,
  branch TEXT,
  repo TEXT,                                   -- target repo from git / the /tmp/pr-N convention
  pr TEXT,
  ticket TEXT,
  work_category TEXT,
  attribution TEXT,
  first_at TEXT,
  last_at TEXT,
  version TEXT,
  entrypoint TEXT,
  claude_cost_usd REAL,                        -- Claude Code's own estimate (cost-state totalCostUSD), not a bill
  lines_added INTEGER,
  lines_removed INTEGER,
  api_duration_ms INTEGER,
  total_duration_ms INTEGER,
  models TEXT,
  updated_at TEXT NOT NULL
);

-- Turn attribution (src/turn-attribution.ts, schema v10): one row per bot_turns row, derived deterministically (no AI) from
-- bot_turns, bot_turn_costs and events. trigger_source: human | scheduler | webhook | agent | native_grokbot | unknown.
-- work_category: board_dev | product_dev | administrative | other. outcome: implementation | investigation | verification |
-- waiting | administrative | duplicate | no_op. Subagent turns point at the parent turn that spawned them (root_turn_id is the
-- tree's top turn), so detached work rolls up. cost_cents copies bot_turn_costs (provider-reported chargedCents, not the bill);
-- claude_cost_usd is Claude Code's own estimate (never added to cost_cents). Lists (tickets, prs, cards) are JSON arrays of ids.
-- row_sha: the row's values; a recompute rewrites only changed rows, so the hourly export re-emits a row only when it changed.
CREATE TABLE IF NOT EXISTS turn_attribution (
  turn_id INTEGER PRIMARY KEY,                 -- bot_turns.id
  bot TEXT NOT NULL,
  session_kind TEXT NOT NULL,                  -- main | subagent | other_bot_session | unknown
  session_owner TEXT,                          -- bot whose own conversation this is (NULL for subagents)
  parent_turn_id INTEGER,                      -- subagent: the same bot's main-session turn that spawned it (correlated)
  root_turn_id INTEGER NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('human','scheduler','webhook','agent','native_grokbot','unknown')),
  trigger_mechanism TEXT NOT NULL,             -- board_human:decision.answered, worker_result:claude_code, board_wake:pr-watch, subagent_spawn, ...
  trigger_ref TEXT,                            -- event_uid of the delivery, or turn:<id>
  trigger_at TEXT,
  trigger_lag_ms INTEGER,                      -- turn start - delivery logged (negative: logged after the first ab call)
  trigger_attribution TEXT NOT NULL,           -- exact | correlated | unknown
  triggers_coalesced INTEGER NOT NULL DEFAULT 0,
  root_trigger_source TEXT NOT NULL,
  root_trigger_mechanism TEXT NOT NULL,
  legacy_trigger TEXT,                         -- turn.started outcome (woken | unprompted), kept for comparison
  work_category TEXT NOT NULL CHECK (work_category IN ('board_dev','product_dev','administrative','other')),
  category_basis TEXT,
  tickets TEXT, prs TEXT, cards TEXT,
  deliverable_key TEXT,                        -- ROWS-n | repo#n | card:<id> | board:dr-eggbot
  deliverable_kind TEXT,                       -- plan | pr | review | video | ticket | card | board_change
  refs_inherited INTEGER NOT NULL DEFAULT 0,   -- 1: deliverable taken from the parent turn
  outcome TEXT NOT NULL CHECK (outcome IN ('implementation','investigation','verification','waiting','administrative','duplicate','no_op')),
  outcome_basis TEXT,
  artifacts TEXT,                              -- JSON counts: commits, pushes, plans, reviews, review_drafts, videos, claude_runs, ...
  artifact_total INTEGER NOT NULL DEFAULT 0,
  commits INTEGER NOT NULL DEFAULT 0, pushes INTEGER NOT NULL DEFAULT 0, plans INTEGER NOT NULL DEFAULT 0, reviews INTEGER NOT NULL DEFAULT 0,
  videos INTEGER NOT NULL DEFAULT 0, cards_raised INTEGER NOT NULL DEFAULT 0, replies INTEGER NOT NULL DEFAULT 0,
  claude_runs INTEGER NOT NULL DEFAULT 0, claude_cost_usd REAL NOT NULL DEFAULT 0, video_ms INTEGER NOT NULL DEFAULT 0,
  overlap_turns INTEGER NOT NULL DEFAULT 0,    -- other turns (outside this turn's tree) running at the same time
  overlap_same_bot INTEGER NOT NULL DEFAULT 0,
  overlap_same_target INTEGER NOT NULL DEFAULT 0, -- of those, sharing a ticket, PR or card
  duplicate_of_turn_id INTEGER,                -- an earlier same-bot turn on the same deliverable this artifact-free turn repeats
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  steps INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  cost_cents REAL NOT NULL DEFAULT 0,
  shared_request INTEGER NOT NULL DEFAULT 0,
  changed_in_turn INTEGER NOT NULL DEFAULT 0,
  rules_version INTEGER NOT NULL,
  row_sha TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  -- v11. NULL always means "not known", never a guess; missing_attribution says why, as {field: reason}.
  wake_id INTEGER,                             -- board.db wake_outbox row of the wake that started the tree
  work_item TEXT,                              -- that wake's work item, else deliverable_key
  session_id TEXT,
  activity_class TEXT,                         -- productive_local | investigation | external_waiting | redundant | routine_coordination | unattributed
  consumption_pool TEXT,                       -- engineering | video_production | unattributed
  effective_model_id TEXT,
  inference_steps INTEGER,
  context_tokens INTEGER,                      -- prompt tokens summed over steps (input + cache read + cache write)
  context_tokens_peak INTEGER,
  missing_attribution TEXT
);
CREATE INDEX IF NOT EXISTS turn_attribution_started ON turn_attribution(started_at);
CREATE INDEX IF NOT EXISTS turn_attribution_root ON turn_attribution(root_turn_id);
CREATE INDEX IF NOT EXISTS turn_attribution_deliverable ON turn_attribution(deliverable_key);

-- Spend class per turn: avoidable (no_op, duplicate), likely_avoidable (waiting), overhead (administrative), productive (the rest).
DROP VIEW IF EXISTS turn_spend;
CREATE VIEW turn_spend AS
SELECT a.*,
  CASE a.outcome WHEN 'no_op' THEN 'avoidable' WHEN 'duplicate' THEN 'avoidable' WHEN 'waiting' THEN 'likely_avoidable'
    WHEN 'administrative' THEN 'overhead' ELSE 'productive' END AS spend_class,
  date(datetime(a.started_at, '-5 hours')) AS et_day_approx
FROM turn_attribution a;

-- A tree (a main-session turn plus every subagent it spawned) as one unit of work: the root's trigger, the first deliverable found
-- in the tree, and summed cost. Detached Claude Code cost is its own estimate, kept apart from provider cents.
DROP VIEW IF EXISTS turn_trees;
CREATE VIEW turn_trees AS
SELECT r.turn_id AS root_turn_id, r.bot, r.started_at, r.trigger_source, r.trigger_mechanism,
  coalesce(r.deliverable_key, (SELECT s.deliverable_key FROM turn_attribution s WHERE s.root_turn_id = r.turn_id AND s.deliverable_key IS NOT NULL ORDER BY s.started_at LIMIT 1)) AS deliverable_key,
  count(a.turn_id) AS turns, sum(a.session_kind = 'subagent') AS subagent_turns,
  round(sum(a.cost_cents), 3) AS cost_cents, round(sum(CASE WHEN a.session_kind = 'subagent' THEN a.cost_cents ELSE 0 END), 3) AS subagent_cents,
  sum(a.steps) AS steps, sum(a.tokens) AS tokens, max(a.ended_at) AS ended_at,
  sum(a.artifact_total) AS artifacts, sum(a.commits) AS commits, sum(a.videos) AS videos, sum(a.claude_runs) AS claude_runs,
  round(sum(a.claude_cost_usd), 4) AS claude_cost_usd, sum(a.video_ms) AS video_ms
FROM turn_attribution r JOIN turn_attribution a ON a.root_turn_id = r.turn_id
WHERE r.turn_id = r.root_turn_id GROUP BY r.turn_id;

INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (1, 'events, provider datasets, collector state, health');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (2, 'provider tables from verified schemas: natural keys + revisions; collector run metrics');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (3, 'bot turns (state changed per turn), QA review criteria and escapes');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (4, 'board auto-posts of approved QA review drafts');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (5, 'box resource-alert verdicts (spike_verdicts)');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (6, 'review decisions: Don''t post declines and suppressed re-raises (review_decisions)');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (7, 'QA finding survival ledger (qa_findings)');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (8, 'per-turn token cost (bot_turn_costs)');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (9, 'execution records: config_provenance, claude_code_files/messages/sessions');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (11, 'invocation attribution (wake, work item, session, activity, pool, model, steps, context), provider billing-counter deltas');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (10, 'turn attribution: trigger, work category, deliverable, outcome, artifacts, concurrency (turn_attribution, views turn_spend, turn_trees)');
