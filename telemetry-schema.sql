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

INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (1, 'events, provider datasets, collector state, health');
INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (2, 'provider tables from verified schemas: natural keys + revisions; collector run metrics');
