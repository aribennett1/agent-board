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

-- Provider datasets (phase 2 collector). raw_json is authoritative; typed columns keep original units
-- (ppm allowance vs cents money are never conflated) and may be refined after schema validation.
CREATE TABLE IF NOT EXISTS provider_quota_snapshots (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'cursor',
  account_sub TEXT NOT NULL DEFAULT '',
  captured_at TEXT NOT NULL,                   -- when we asked
  provider_ts TEXT,                            -- provider's own timestamp, if any
  usage_percent REAL,
  has_available_usage INTEGER,
  weekly_limit_ppm INTEGER,
  weekly_used_ppm INTEGER,
  next_reset_at TEXT,
  plan_label TEXT,
  raw_json TEXT NOT NULL,
  raw_sha TEXT NOT NULL,
  ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (provider, account_sub, captured_at)
);

CREATE TABLE IF NOT EXISTS provider_usage_breakdown (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'cursor',
  account_sub TEXT NOT NULL DEFAULT '',
  day TEXT NOT NULL,
  bot TEXT NOT NULL DEFAULT '',
  usage_source TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  requests INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  usage_ppm INTEGER,
  billed_cents REAL,
  raw_json TEXT NOT NULL,
  raw_sha TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (provider, account_sub, day, bot, usage_source, model, raw_sha)
);

CREATE TABLE IF NOT EXISTS provider_usage_events (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'cursor',
  account_sub TEXT NOT NULL DEFAULT '',
  dedup_key TEXT NOT NULL,                     -- provider event id, else sha of (timestamp, model, tokens, kind)
  occurred_at TEXT,
  model TEXT,
  usage_kind TEXT,
  bot TEXT,
  usage_source TEXT,
  conversation_id TEXT,
  request_id TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  total_tokens INTEGER,
  usage_ppm INTEGER,
  billed_cents REAL,
  is_token_based INTEGER,
  raw_json TEXT NOT NULL,
  raw_sha TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (provider, account_sub, dedup_key)
);
CREATE INDEX IF NOT EXISTS provider_usage_events_at ON provider_usage_events(occurred_at);

CREATE TABLE IF NOT EXISTS provider_aggregated_usage (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'cursor',
  account_sub TEXT NOT NULL DEFAULT '',
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  total_cents REAL,
  usage_ppm INTEGER,
  raw_json TEXT NOT NULL,
  raw_sha TEXT NOT NULL,                       -- same content collected twice = one row; revised accounting = new row
  collected_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (provider, account_sub, period_start, period_end, model, raw_sha)
);

CREATE TABLE IF NOT EXISTS provider_period_usage (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'cursor',
  account_sub TEXT NOT NULL DEFAULT '',
  billing_cycle_start TEXT,
  billing_cycle_end TEXT,
  billing_cycle_ppm INTEGER,
  included_spend_cents REAL,
  included_limit_cents REAL,
  on_demand_used_cents REAL,
  on_demand_limit_cents REAL,
  raw_json TEXT NOT NULL,
  raw_sha TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (provider, account_sub, billing_cycle_start, raw_sha)
);

-- Collector health and incremental state.
CREATE TABLE IF NOT EXISTS collector_runs (
  id INTEGER PRIMARY KEY,
  collector TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT,                                -- ok|auth_expired|http_error|rate_limited|schema_changed|error
  http_status INTEGER,
  rows_seen INTEGER,
  rows_inserted INTEGER,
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
  PRIMARY KEY (collector, endpoint)
);

-- Counters about telemetry itself (dropped writes etc.).
CREATE TABLE IF NOT EXISTS telemetry_health (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT OR IGNORE INTO schema_migrations (version, note) VALUES (1, 'events, provider datasets, collector state, health');
