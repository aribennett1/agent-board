// Cursor provider usage collector (spec step 2). Deterministic, no model calls: reads the five DashboardService
// endpoints through src/cursor-api.ts (auth via src/cursor-auth.ts) into the provider_* tables of telemetry.db.
// - quota: GetSandUsageStatus + GetCurrentPeriodUsage (one row per poll, period/billing resets start a new series)
// - detail: GetGrokBotUsageBreakdown (current week), GetFilteredUsageEvents (paged, incremental with overlap and a
//   periodic lookback sweep), GetAggregatedUsageEvents (per UTC day in the lookback window)
// - natural keys + revisions (provider_revisions keeps the previous raw_json), original units kept, raw_json authoritative
// - never throws to its caller; every endpoint run lands in collector_runs + collector_state and emits a
//   source=collector telemetry event. Never prints or stores tokens. See docs/telemetry.md.
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { emit, hashOf, openTelemetryDb, telemetryDbPath } from './telemetry.ts';
import { AuthExpired, credPath, loadCredentials } from './cursor-auth.ts';
import { CursorApiError, dashboardRequest, type RetryOpts } from './cursor-api.ts';
import { lessonCommitEvents, repeatedMissEvents } from './learning-telemetry.ts';
import { computeTurnCosts, type TurnCostSummary } from './turn-costs.ts';
import { reconcileBilling } from './billing-reconcile.ts';
import { computeTurnAttribution, type AttributionSummary } from './turn-attribution.ts';
import { recordProvenance } from './provenance.ts';
import { collectClaudeCode } from './claude-code-usage.ts';
import { contextAlertText, contextGuard, newMainSteps, type GuardState } from './context-guard.ts';

type FetchLike = typeof fetch;
export const COLLECTOR = 'cursor';
const HOUR = 3600_000;
const DAY = 24 * HOUR;

export type CollectorDeps = {
  db?: DatabaseSync;
  fetchImpl?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Puts the auth-expired card on the board; returns true when it got there. Default: ab raise, else ab notify. */
  raiseAuthCard?: () => boolean;
  /** botId -> agent name (default: /home/box/agent-data/agents/<id>/profile.json). */
  agentNames?: () => Map<string, string>;
  /** false: skip the local provenance, Claude Code and context-guard jobs (tests that only exercise the API endpoints). */
  localJobs?: boolean;
  /** Reports one context-guard alert (src/context-guard.ts); returns true when it got there. Default: `ab notify` (an activity-log line, no wake). */
  reportContext?: (text: string) => boolean;
  retry?: RetryOpts;
  env?: Record<string, string | undefined>;
};

export type Config = {
  quotaIntervalS: number;
  detailIntervalS: number;
  lookbackH: number;
  overlapH: number;
  sweepIntervalH: number;
  pageSize: number;
  maxPages: number;
  spacingMs: number;
  rawRetentionDays: number;
};

export function config(env: Record<string, string | undefined> = process.env): Config {
  const n = (k: string, d: number) => {
    const v = Number(env[k]);
    return Number.isFinite(v) && v > 0 ? v : d;
  };
  return {
    quotaIntervalS: n('USAGE_QUOTA_INTERVAL_S', 900),
    detailIntervalS: n('USAGE_DETAIL_INTERVAL_S', 3600),
    lookbackH: n('USAGE_LOOKBACK_H', 48),
    overlapH: n('USAGE_OVERLAP_H', 2),
    sweepIntervalH: n('USAGE_SWEEP_INTERVAL_H', 24),
    pageSize: n('USAGE_PAGE_SIZE', 500),
    maxPages: n('USAGE_MAX_PAGES', 400),
    spacingMs: env.USAGE_CALL_SPACING_MS !== undefined ? Math.max(0, Number(env.USAGE_CALL_SPACING_MS) || 0) : 1000,
    rawRetentionDays: n('TELEMETRY_RAW_RETENTION_DAYS', 90),
  };
}

// ── small helpers ───────────────────────────────────────────────────────
const iso = (ms: number) => new Date(ms).toISOString();
const msToIso = (v: unknown): string | null => {
  const n = typeof v === 'string' && /^\d{9,}$/.test(v) ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n > 0 ? iso(n) : null;
};
const tsToIso = (v: unknown): string | null => {
  if (typeof v !== 'string' || !v) return msToIso(v);
  if (/^\d{9,}$/.test(v)) return msToIso(v);
  const t = Date.parse(v);
  return Number.isFinite(t) ? iso(t) : null;
};
const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const int = (v: unknown): number | null => {
  const x = num(v);
  return x === null ? null : Math.round(x);
};
const bool = (v: unknown): number | null => (typeof v === 'boolean' ? (v ? 1 : 0) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
/** Canonical JSON (sorted keys) so the same content always hashes the same. */
export function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canon((v as any)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/** Account id stored with provider rows: sha256(JWT sub) prefix, never the raw user id. */
export function accountId(): string {
  try {
    const sub = loadCredentials()?.sub;
    return sub ? hashOf(sub).slice(0, 16) : '';
  } catch {
    return '';
  }
}

/**
 * Agent id -> name, read from <dir>/<uuid>/profile.json for every uuid-named folder that has a string name. Unreadable folders or a
 * missing dir give an empty map.
 *
 * @example
 * ```ts
 * import { defaultAgentNames } from './usage-collector.ts'
 * assert.equal(defaultAgentNames('/nonexistent/agents').size, 0)
 * ```
 */
export function defaultAgentNames(dir = '/home/box/agent-data/agents'): Map<string, string> {
  const m = new Map<string, string>();
  try {
    for (const d of readdirSync(dir)) {
      if (!/^[0-9a-f-]{36}$/.test(d)) continue;
      try {
        const p = JSON.parse(readFileSync(join(dir, d, 'profile.json'), 'utf8'));
        if (typeof p?.name === 'string') m.set(d, p.name);
      } catch { /* skip */ }
    }
  } catch { /* none */ }
  return m;
}

// ── generic upsert with revision history ────────────────────────────────
export type UpsertResult = 'inserted' | 'revised' | 'same';

export function upsertRow(db: DatabaseSync, table: string, key: Record<string, unknown>, vals: Record<string, unknown>, raw: unknown, nowIso: string): UpsertResult {
  const rawJson = canon(raw);
  const sha = hashOf(rawJson);
  const kc = Object.keys(key);
  const where = kc.map((k) => `${k} IS ?`).join(' AND ');
  const kv = kc.map((k) => key[k] as any);
  const cur = db.prepare(`SELECT id, raw_sha, raw_json FROM ${table} WHERE ${where}`).get(...kv) as { id: number; raw_sha: string; raw_json: string } | undefined;
  if (!cur) {
    const cols = [...kc, ...Object.keys(vals), 'raw_json', 'raw_sha', 'first_seen_at', 'last_seen_at'];
    const args = [...kv, ...Object.values(vals), rawJson, sha, nowIso, nowIso] as any[];
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...args);
    return 'inserted';
  }
  if (cur.raw_sha === sha) {
    db.prepare(`UPDATE ${table} SET last_seen_at = ? WHERE id = ?`).run(nowIso, cur.id);
    return 'same';
  }
  db.prepare('INSERT INTO provider_revisions (table_name, row_id, prev_raw_sha, prev_raw_json, new_raw_sha, revised_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(table, cur.id, cur.raw_sha, cur.raw_json, sha, nowIso);
  const vc = Object.keys(vals);
  db.prepare(`UPDATE ${table} SET ${[...vc.map((c) => `${c} = ?`), 'raw_json = ?', 'raw_sha = ?', 'last_seen_at = ?', 'revisions = revisions + 1'].join(', ')} WHERE id = ?`)
    .run(...(Object.values(vals) as any[]), rawJson, sha, nowIso, cur.id);
  return 'revised';
}

function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

// ── state ───────────────────────────────────────────────────────────────
type State = { cursor: string | null; last_attempt_at: string | null; last_success_at: string | null; consecutive_failures: number; coverage_start: string | null; coverage_end: string | null; extra: Record<string, any> };

export function getState(db: DatabaseSync, endpoint: string): State {
  const r = db.prepare('SELECT * FROM collector_state WHERE collector = ? AND endpoint = ?').get(COLLECTOR, endpoint) as any;
  let extra: Record<string, any> = {};
  try { extra = r?.extra ? JSON.parse(r.extra) : {}; } catch { extra = {}; }
  return {
    cursor: r?.cursor ?? null, last_attempt_at: r?.last_attempt_at ?? null, last_success_at: r?.last_success_at ?? null,
    consecutive_failures: r?.consecutive_failures ?? 0, coverage_start: r?.coverage_start ?? null, coverage_end: r?.coverage_end ?? null, extra,
  };
}

function putState(db: DatabaseSync, endpoint: string, patch: Partial<State> & { last_error?: string | null }): void {
  const cur = getState(db, endpoint);
  const next = { ...cur, ...patch, extra: { ...cur.extra, ...(patch.extra ?? {}) } };
  db.prepare(`INSERT INTO collector_state (collector, endpoint, cursor, last_attempt_at, last_success_at, last_error, consecutive_failures, coverage_start, coverage_end, extra)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(collector, endpoint) DO UPDATE SET cursor = excluded.cursor, last_attempt_at = excluded.last_attempt_at,
      last_success_at = excluded.last_success_at, last_error = excluded.last_error, consecutive_failures = excluded.consecutive_failures,
      coverage_start = excluded.coverage_start, coverage_end = excluded.coverage_end, extra = excluded.extra`)
    .run(COLLECTOR, endpoint, next.cursor, next.last_attempt_at, next.last_success_at, patch.last_error !== undefined ? patch.last_error : null,
      next.consecutive_failures, next.coverage_start, next.coverage_end, JSON.stringify(next.extra));
}

// ── one endpoint run ────────────────────────────────────────────────────
type Counts = { seen: number; inserted: number; revised: number };
type RunCtx = {
  call: <T = any>(method: string, body: unknown) => Promise<T>;
  counts: Counts;
  window: { start: string | null; end: string | null };
  warn: (code: string, meta: Record<string, unknown>) => void;
  notes: Record<string, unknown>;
};
export type RunResult = { endpoint: string; outcome: string; counts: Counts; httpCalls: number; bytes: number; error: string | null };

class Ctx {
  db: DatabaseSync;
  deps: CollectorDeps;
  cfg: Config;
  account: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  lastCallAt = 0;
  authExpiredThisPass = false;
  constructor(deps: CollectorDeps) {
    this.deps = deps;
    this.cfg = config(deps.env ?? process.env);
    this.db = deps.db ?? openCollectorDb();
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.account = accountId();
  }
}

/**
 * Opens (creating when needed) the telemetry DB for the collector, with a 5 s busy timeout so it waits for writers instead of dropping data.
 *
 * @no-example creates and opens the telemetry DB
 */
export function openCollectorDb(path = telemetryDbPath()): DatabaseSync {
  const db = openTelemetryDb(path);
  db.exec('PRAGMA busy_timeout = 5000'); // the collector is off the hot path; wait for writers rather than drop data
  return db;
}

function credFingerprint(): string {
  try {
    const s = statSync(credPath());
    return `${Math.round(s.mtimeMs)}:${s.size}`;
  } catch {
    return 'missing';
  }
}

/** Endpoint-specific 401s (e.g. a missing request field) are not an expired login: only treat it as expiry when the
 * token itself is refused (refresh rejected, no credential) or the basic quota call is refused. */
function isGlobalAuthFailure(e: AuthExpired, endpoint: string): boolean {
  return !/still 401 after refresh/.test(e.reason) || endpoint === 'GetSandUsageStatus';
}

async function runEndpoint(c: Ctx, endpoint: string, fn: (r: RunCtx) => Promise<void>): Promise<RunResult> {
  const startedMs = c.now();
  const started = iso(startedMs);
  const counts: Counts = { seen: 0, inserted: 0, revised: 0 };
  let httpCalls = 0;
  let bytes = 0;
  let status: number | null = null;
  const notes: Record<string, unknown> = {};
  const warnings: string[] = [];
  const warningEvents: { code: string; meta: Record<string, unknown> }[] = [];
  const window = { start: null as string | null, end: null as string | null };
  const ctx: RunCtx = {
    counts, window, notes,
    // buffered: warnings raised inside a provider-table transaction would find the telemetry writer locked out
    warn: (code, meta) => {
      warnings.push(code);
      warningEvents.push({ code, meta });
    },
    call: async (method, body) => {
      const wait = c.cfg.spacingMs - (c.now() - c.lastCallAt);
      if (c.lastCallAt && wait > 0) await c.sleep(wait);
      try {
        const r = await dashboardRequest<any>(method, body, { fetchImpl: c.deps.fetchImpl, retry: { sleep: c.deps.sleep, ...(c.deps.retry ?? {}) }, onHttp: () => { httpCalls++; } });
        bytes += r.bytes;
        status = r.status;
        return r.data;
      } finally {
        c.lastCallAt = c.now();
      }
    },
  };
  const prev = getState(c.db, endpoint);
  let outcome = 'ok';
  let error: string | null = null;
  try {
    await fn(ctx);
    if (warnings.length) outcome = 'schema_changed';
  } catch (e) {
    if (e instanceof AuthExpired) {
      if (isGlobalAuthFailure(e, endpoint)) {
        outcome = 'auth_expired';
        c.authExpiredThisPass = true;
        markAuthExpired(c, e.reason);
      } else outcome = 'unauthorized';
      error = e.message.slice(0, 300);
    } else if (e instanceof CursorApiError) {
      status = e.status;
      outcome = e.status === 429 ? 'rate_limited' : 'http_error';
      error = e.message.slice(0, 300);
    } else {
      outcome = 'error';
      error = `${(e as Error)?.name ?? 'Error'}: ${String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200)}`;
    }
  }
  const finishedMs = c.now();
  const ok = outcome === 'ok' || outcome === 'schema_changed';
  try {
    c.db.prepare(`INSERT INTO collector_runs (collector, endpoint, started_at, finished_at, duration_ms, outcome, http_status, http_calls, bytes, rows_seen, rows_inserted, rows_revised, window_start, window_end, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(COLLECTOR, endpoint, started, iso(finishedMs), finishedMs - startedMs, outcome, status, httpCalls, bytes, counts.seen, counts.inserted, counts.revised, window.start, window.end, error ?? (warnings.length ? `warnings: ${warnings.join(',')}` : null));
    putState(c.db, endpoint, {
      last_attempt_at: started,
      last_success_at: ok ? iso(finishedMs) : prev.last_success_at,
      last_error: ok ? null : error,
      consecutive_failures: ok ? 0 : prev.consecutive_failures + 1,
      ...(ok && window.end ? {
        coverage_end: !prev.coverage_end || window.end > prev.coverage_end ? window.end : prev.coverage_end,
        coverage_start: !prev.coverage_start || (window.start && window.start < prev.coverage_start) ? window.start : prev.coverage_start,
      } : {}),
      extra: (notes.stateExtra as Record<string, unknown>) ?? {},
    });
    if (ok) clearAuthExpired(c);
  } catch { /* bookkeeping is best-effort; the event below still records the run */ }
  for (const w of warningEvents.slice(0, 20)) {
    emit({ source: 'collector', kind: 'usage.schema_warning', outcome: w.code, value_kind: 'measured', work_category: 'ops_maintenance', meta: { endpoint, ...w.meta } });
  }
  const { stateExtra: _s, ...metaNotes } = notes;
  emit({
    source: 'collector', kind: `usage.${endpoint}`, outcome, occurred_at: started, ended_at: iso(finishedMs), duration_ms: finishedMs - startedMs,
    work_category: 'ops_maintenance', value_kind: 'measured',
    metrics: { http_calls: httpCalls, bytes, rows_seen: counts.seen, rows_inserted: counts.inserted, rows_revised: counts.revised, http_status: status },
    meta: { endpoint, window_start: window.start, window_end: window.end, error, warnings: warnings.length ? warnings : undefined, ...metaNotes },
  });
  return { endpoint, outcome, counts, httpCalls, bytes, error };
}

// ── auth expiry: one health event + one board card per expired credential ─
function markAuthExpired(c: Ctx, reason: string): void {
  try {
    const fp = credFingerprint();
    const st = getState(c.db, 'auth');
    const already = st.extra.expired && st.extra.fingerprint === fp;
    putState(c.db, 'auth', { last_attempt_at: iso(c.now()), last_error: 'auth_expired', consecutive_failures: st.consecutive_failures + 1, extra: { expired: true, fingerprint: fp, since: already ? st.extra.since : iso(c.now()) } });
    if (!already) emit({ source: 'collector', kind: 'usage.auth_expired', outcome: 'auth_expired', work_category: 'ops_maintenance', meta: { reason: reason.slice(0, 200) } });
    if (st.extra.card_for !== fp) {
      const raised = (c.deps.raiseAuthCard ?? raiseAuthCardViaAb)();
      putState(c.db, 'auth', { last_error: 'auth_expired', extra: { card_for: fp, card_raised: raised, card_at: iso(c.now()) } });
      emit({ source: 'collector', kind: 'usage.auth_card', outcome: raised ? 'raised' : 'failed', work_category: 'ops_maintenance' });
    }
  } catch { /* never throw */ }
}

function clearAuthExpired(c: Ctx): void {
  const st = getState(c.db, 'auth');
  if (st.extra.expired || !st.last_success_at || Date.parse(st.last_success_at) < c.now() - HOUR) {
    putState(c.db, 'auth', { last_success_at: iso(c.now()), last_error: null, consecutive_failures: 0, extra: { expired: false } });
  }
}

/** True while the stored credential is the one that already failed (skip calls until Eric signs in again). */
function authBlocked(c: Ctx): boolean {
  const st = getState(c.db, 'auth');
  return !!st.extra.expired && st.extra.fingerprint === credFingerprint();
}

export const AUTH_CARD_NOTICE = '(This action was performed via scheduled script, not a bot.)';
export const AUTH_CARD_TEXT = `Cursor usage collection stopped: the saved Cursor sign-in expired or was refused. To restart it, run bin/cursor-usage-login.sh in /workspace/agent-board and open the link it prints. ${AUTH_CARD_NOTICE}`;

/**
 * Same path as eric-skills ops/backup-board.sh raise_failure: `ab raise --bot "Grok Bot"` (needs a ticket/PR group:
 * USAGE_CARD_GROUP / USAGE_CARD_LINK), and when raise refuses the card, an `ab notify` with the scheduled-script note.
 */
export function raiseAuthCardViaAb(): boolean {
  const run = runAbAsScript;
  try {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const card = {
      id: `grok-cursor-usage-login-${day}`,
      title: 'Cursor usage collector needs a new sign-in',
      context: AUTH_CARD_TEXT,
      question: 'Sign in to Cursor again now?',
      what_happens_after: 'After you sign in, the collector resumes on its next pass and re-reads the last two days.',
      options: [{ id: 'signed-in', label: 'Signed in' }, { id: 'later', label: 'Later' }],
      priority: 'medium',
      group: process.env.USAGE_CARD_GROUP || undefined,
      card_ref: process.env.USAGE_CARD_LINK || undefined,
    };
    if (process.env.USAGE_CARD_GROUP && process.env.USAGE_CARD_LINK && run(['raise', '--bot', 'Grok Bot', JSON.stringify(card)])) return true;
    return run(['notify', '--bot', 'Grok Bot', '--text', AUTH_CARD_TEXT]);
  } catch {
    return false;
  }
}

// ── schema checks ───────────────────────────────────────────────────────
function checkFields(r: RunCtx, obj: any, expected: string[], known: string[], label: string): void {
  if (!obj || typeof obj !== 'object') {
    r.warn('missing_object', { object: label });
    return;
  }
  const missing = expected.filter((k) => !(k in obj));
  const unknown = Object.keys(obj).filter((k) => !known.includes(k) && !expected.includes(k));
  if (missing.length) r.warn('missing_fields', { object: label, fields: missing });
  if (unknown.length) r.notes[`unknown_fields_${label}`] = unknown.slice(0, 20);
}

// ── quota ───────────────────────────────────────────────────────────────
const SAND_KNOWN = ['usagePercent', 'hasAvailableUsage', 'hasNonZeroIncludedLimit', 'onDemandSettings', 'grokPlanLabel', 'isTeamSeat', 'cursorPlanName', 'billingBrand', 'upgradeOption', 'usesPooledEnterpriseAllowance', 'availableBankedResetCount', 'upgradeRecommendation'];
const PERIOD_KNOWN = ['planUsage', 'spendLimitUsage', 'displayThreshold', 'enabled', 'displayMessage', 'autoModelSelectedDisplayMessage', 'namedModelSelectedDisplayMessage', 'autoBucketModels'];

export async function collectSandStatus(c: Ctx): Promise<RunResult> {
  return runEndpoint(c, 'GetSandUsageStatus', async (r) => {
    const d = await r.call('GetSandUsageStatus', {});
    const at = iso(c.now());
    r.window.start = at; r.window.end = at;
    // proto3 JSON leaves zero values out: a missing usagePercent is stored as NULL (reports read NULL as 0 only when hasNonZeroIncludedLimit)
    checkFields(r, d, ['currentPeriodStart', 'nextResetTimestampUtc'], SAND_KNOWN, 'sand');
    const periodStart = tsToIso(d?.currentPeriodStart);
    const pct = num(d?.usagePercent);
    const prev = c.db.prepare('SELECT period_start, usage_percent FROM provider_quota_snapshots WHERE account = ? ORDER BY captured_at DESC LIMIT 1').get(c.account) as { period_start: string | null; usage_percent: number | null } | undefined;
    let delta: number | null = null;
    if (prev && prev.period_start === periodStart) {
      const a = prev.usage_percent ?? 0, b = pct ?? 0;
      if (b < a) r.warn('negative_delta', { field: 'usagePercent', prev: a, cur: b });
      delta = Math.max(0, b - a);
    } else if (prev && periodStart) {
      emit({ event_uid: `usage-reset:weekly:${c.account}:${periodStart}`, source: 'collector', kind: 'usage.period_reset', outcome: 'weekly', value_kind: 'provider_reported', work_category: 'ops_maintenance', meta: { prev_period_start: prev.period_start, period_start: periodStart } });
    }
    c.db.prepare(`INSERT OR IGNORE INTO provider_quota_snapshots (account, captured_at, period_start, next_reset_at, usage_percent, delta_percent, has_available_usage, on_demand_enabled, plan_label, raw_json, raw_sha)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(c.account, at, periodStart, tsToIso(d?.nextResetTimestampUtc), pct, delta, bool(d?.hasAvailableUsage), bool(d?.onDemandSettings?.enabled), str(d?.grokPlanLabel), canon(d), hashOf(canon(d)));
    r.counts.seen = 1; r.counts.inserted = 1;
    r.notes.usage_percent = pct;
  });
}

export async function collectPeriodUsage(c: Ctx): Promise<RunResult> {
  return runEndpoint(c, 'GetCurrentPeriodUsage', async (r) => {
    const d = await r.call('GetCurrentPeriodUsage', {});
    const at = iso(c.now());
    r.window.start = at; r.window.end = at;
    checkFields(r, d, ['billingCycleStart', 'billingCycleEnd'], PERIOD_KNOWN, 'period');
    const start = tsToIso(d?.billingCycleStart);
    const pu = d?.planUsage ?? {};
    const sl = d?.spendLimitUsage ?? {};
    const used = num(sl.individualUsed);
    const prev = c.db.prepare('SELECT billing_cycle_start, on_demand_used_cents FROM provider_period_usage WHERE account = ? ORDER BY captured_at DESC LIMIT 1').get(c.account) as { billing_cycle_start: string | null; on_demand_used_cents: number | null } | undefined;
    let delta: number | null = null;
    if (prev && prev.billing_cycle_start === start) {
      const a = prev.on_demand_used_cents ?? 0, b = used ?? 0;
      if (b < a) r.warn('negative_delta', { field: 'spendLimitUsage.individualUsed', prev: a, cur: b });
      delta = Math.max(0, b - a);
    } else if (prev && start) {
      emit({ event_uid: `usage-reset:billing:${c.account}:${start}`, source: 'collector', kind: 'usage.period_reset', outcome: 'billing_cycle', value_kind: 'provider_reported', work_category: 'ops_maintenance', meta: { prev_cycle_start: prev.billing_cycle_start, cycle_start: start } });
    }
    c.db.prepare(`INSERT OR IGNORE INTO provider_period_usage (account, captured_at, billing_cycle_start, billing_cycle_end, plan_limit_cents, plan_remaining_cents, plan_total_percent_used,
      on_demand_used_cents, on_demand_limit_cents, pooled_used_cents, total_spend_cents, delta_on_demand_cents, limit_type, raw_json, raw_sha) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(c.account, at, start, tsToIso(d?.billingCycleEnd), num(pu.limit), num(pu.remaining), num(pu.totalPercentUsed), used, num(sl.individualLimit), num(sl.pooledUsed), num(sl.totalSpend), delta, str(sl.limitType), canon(d), hashOf(canon(d)));
    r.counts.seen = 1; r.counts.inserted = 1;
  });
}

// ── detail ──────────────────────────────────────────────────────────────
const BREAKDOWN_UNITS: Record<string, string> = { weeklyLimitPpm: 'weekly_limit_ppm', billingCyclePpm: 'billing_cycle_ppm', billedCents: 'billed_cents' };

export async function collectBreakdown(c: Ctx): Promise<RunResult> {
  return runEndpoint(c, 'GetGrokBotUsageBreakdown', async (r) => {
    const d = await r.call('GetGrokBotUsageBreakdown', {});
    const names = (c.deps.agentNames ?? defaultAgentNames)();
    const at = iso(c.now());
    const units = Object.keys(d ?? {}).filter((k) => k in BREAKDOWN_UNITS);
    const unknown = Object.keys(d ?? {}).filter((k) => !(k in BREAKDOWN_UNITS));
    if (unknown.length) r.notes.unknown_fields_breakdown = unknown.slice(0, 20);
    if (!units.length) r.warn('missing_fields', { object: 'breakdown', fields: Object.keys(BREAKDOWN_UNITS) });
    tx(c.db, () => {
      for (const u of units) {
        const blk = d[u] ?? {};
        const ps = msToIso(blk.periodStartMs);
        const pe = msToIso(blk.periodEndMs);
        if (!ps) { r.warn('missing_fields', { object: `breakdown.${u}`, fields: ['periodStartMs'] }); continue; }
        r.window.start = ps; r.window.end = pe ?? at;
        for (const [dim, list, keyField] of [['source', blk.bySource, 'source'], ['bot', blk.byBot, 'botId']] as const) {
          if (!Array.isArray(list)) continue;
          for (const it of list) {
            const day = msToIso(it?.dayMs)?.slice(0, 10);
            const k = str(it?.[keyField]);
            if (!day || !k) { r.warn('missing_fields', { object: `breakdown.${u}.${dim}`, fields: [!day ? 'dayMs' : keyField] }); continue; }
            r.counts.seen++;
            const res = upsertRow(c.db, 'provider_usage_breakdown',
              { provider: 'cursor', account: c.account, unit: BREAKDOWN_UNITS[u], period_start: ps, day, dimension: dim, dim_key: k },
              { period_end: pe, bot_name: dim === 'bot' ? names.get(k) ?? null : null, value: num(it?.ppm ?? it?.cents ?? it?.value) }, it, at);
            if (res === 'inserted') r.counts.inserted++;
            if (res === 'revised') r.counts.revised++;
          }
        }
      }
    });
  });
}

/** Key shared by API rows and dashboard CSV rows for the same call (no event id in the CSV). */
export function matchKey(occurredAt: string | null, model: string | null, input: number | null, cacheRead: number | null, output: number | null): string {
  return hashOf([occurredAt ? occurredAt.slice(0, 19) : '', model ?? '', input ?? 0, cacheRead ?? 0, output ?? 0].join('|')).slice(0, 32);
}

const EVENT_KNOWN = ['timestamp', 'model', 'kind', 'requestsCosts', 'usageBasedCosts', 'isTokenBasedCall', 'tokenUsage', 'owningUser', 'owningTeam', 'cursorTokenFee', 'isChargeable', 'serviceAccountId', 'isHeadless', 'chargedCents', 'conversationId', 'usageEventId', 'usageType', 'subscriptionProductId'];

export function storeUsageEvent(db: DatabaseSync, account: string, e: any, nowIso: string): UpsertResult {
  const tu = e?.tokenUsage ?? {};
  const occurred = msToIso(e?.timestamp);
  const model = str(e?.model);
  const input = int(tu.inputTokens), cacheRead = int(tu.cacheReadTokens), output = int(tu.outputTokens);
  const mk = matchKey(occurred, model, input, cacheRead, output);
  const dedup = str(e?.usageEventId) ?? `m:${mk}`;
  const vals = {
    match_key: mk, origin: 'api', occurred_at: occurred, model, usage_kind: str(e?.kind), usage_type: str(e?.usageType), conversation_id: str(e?.conversationId),
    input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead, cache_write_tokens: int(tu.cacheWriteTokens), token_total_cents: num(tu.totalCents),
    charged_cents: num(e?.chargedCents), cursor_token_fee: num(e?.cursorTokenFee), requests_costs: num(e?.requestsCosts), usage_based_costs: str(e?.usageBasedCosts),
    is_token_based: bool(e?.isTokenBasedCall), is_chargeable: bool(e?.isChargeable), is_headless: bool(e?.isHeadless),
  };
  // A CSV-imported row for the same call becomes this API row (keeps its first_seen_at; counted as a revision).
  const exists = db.prepare("SELECT 1 FROM provider_usage_events WHERE provider = 'cursor' AND account = ? AND dedup_key = ?").get(account, dedup);
  if (!exists) {
    const csv = db.prepare("SELECT id FROM provider_usage_events WHERE account = ? AND match_key = ? AND origin = 'csv' ORDER BY id LIMIT 1").get(account, mk) as { id: number } | undefined;
    if (csv) db.prepare('UPDATE provider_usage_events SET dedup_key = ? WHERE id = ?').run(dedup, csv.id);
  }
  return upsertRow(db, 'provider_usage_events', { provider: 'cursor', account, dedup_key: dedup }, vals, e, nowIso);
}

async function fetchEventsWindow(c: Ctx, r: RunCtx, startMs: number, endMs: number): Promise<void> {
  const at = iso(c.now());
  let warned = false;
  for (let page = 1; page <= c.cfg.maxPages; page++) {
    const d = await r.call('GetFilteredUsageEvents', { startDate: String(startMs), endDate: String(endMs), page, pageSize: c.cfg.pageSize });
    const list = d?.usageEventsDisplay;
    if (list !== undefined && !Array.isArray(list)) { r.warn('missing_fields', { object: 'events', fields: ['usageEventsDisplay[]'] }); break; }
    const evs: any[] = list ?? [];
    tx(c.db, () => {
      for (const e of evs) {
        if (!warned) {
          checkFields(r, e, ['timestamp', 'usageEventId', 'model'], EVENT_KNOWN, 'event');
          warned = true;
        }
        r.counts.seen++;
        const res = storeUsageEvent(c.db, c.account, e, at);
        if (res === 'inserted') r.counts.inserted++;
        if (res === 'revised') r.counts.revised++;
      }
    });
    const total = num(d?.totalUsageEventsCount);
    r.notes.pages = page;
    r.notes.total_reported = total;
    if (evs.length < c.cfg.pageSize || (total !== null && page * c.cfg.pageSize >= total)) return;
  }
  r.warn('max_pages', { max_pages: c.cfg.maxPages });
}

export async function collectEvents(c: Ctx, opts: { startMs?: number; endMs?: number; sweep?: boolean } = {}): Promise<RunResult> {
  return runEndpoint(c, 'GetFilteredUsageEvents', async (r) => {
    const st = getState(c.db, 'GetFilteredUsageEvents');
    const now = c.now();
    const endMs = opts.endMs ?? now;
    const lastSweep = st.extra.last_sweep_at ? Date.parse(st.extra.last_sweep_at) : 0;
    const sweep = opts.sweep ?? (!st.coverage_end || now - lastSweep >= c.cfg.sweepIntervalH * HOUR);
    // incremental: from the last covered end minus an overlap; periodically re-read the whole lookback (delayed accounting)
    const startMs = opts.startMs ?? (sweep ? now - c.cfg.lookbackH * HOUR : Math.min(Date.parse(st.coverage_end!) - c.cfg.overlapH * HOUR, now - c.cfg.overlapH * HOUR));
    r.window.start = iso(startMs); r.window.end = iso(endMs);
    // backfill walks day-sized windows newest first so paging stays short and stable
    for (let hi = endMs; hi > startMs; hi -= DAY) await fetchEventsWindow(c, r, Math.max(startMs, hi - DAY), hi);
    r.notes.sweep = sweep;
    if (sweep && opts.startMs === undefined) r.notes.stateExtra = { last_sweep_at: iso(now) };
  });
}

export async function collectAggregated(c: Ctx, opts: { days?: number } = {}): Promise<RunResult> {
  return runEndpoint(c, 'GetAggregatedUsageEvents', async (r) => {
    const now = c.now();
    const days = opts.days ?? Math.ceil(c.cfg.lookbackH / 24) + 1;
    const today = Math.floor(now / DAY) * DAY;
    const first = today - (days - 1) * DAY;
    r.window.start = iso(first); r.window.end = iso(now);
    const at = iso(now);
    for (let day = today; day >= first; day -= DAY) {
      const d = await r.call('GetAggregatedUsageEvents', { teamId: -1, startDate: String(day), endDate: String(Math.min(day + DAY, now)) });
      const list = d?.aggregations;
      if (list !== undefined && !Array.isArray(list)) { r.warn('missing_fields', { object: 'aggregated', fields: ['aggregations[]'] }); continue; }
      tx(c.db, () => {
        for (const a of list ?? []) {
          r.counts.seen++;
          const res = upsertRow(c.db, 'provider_aggregated_usage',
            { provider: 'cursor', account: c.account, period_start: iso(day), period_end: iso(day + DAY), model: str(a?.modelIntent) ?? '' },
            { tier: int(a?.tier), input_tokens: int(a?.inputTokens), output_tokens: int(a?.outputTokens), cache_read_tokens: int(a?.cacheReadTokens), cache_write_tokens: int(a?.cacheWriteTokens), total_cents: num(a?.totalCents) },
            a, at);
          if (res === 'inserted') r.counts.inserted++;
          if (res === 'revised') r.counts.revised++;
        }
      });
    }
  });
}

// ── CSV import (dashboard usage export) ─────────────────────────────────
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((x) => x !== '')) rows.push(row);
  return rows;
}

const norm = (h: string) => h.toLowerCase().replace(/^﻿/, '').replace(/[^a-z0-9]/g, '');
const HEADERS: Record<string, string[]> = {
  date: ['date', 'timestamp', 'time', 'createdat'],
  model: ['model'],
  kind: ['kind', 'type'],
  input_wo: ['inputwocachewrite', 'inputwithoutcachewrite', 'inputtokens', 'input'],
  input_w: ['inputwcachewrite', 'inputwithcachewrite'],
  cache_read: ['cacheread', 'cachereadtokens'],
  cache_write: ['cachewrite', 'cachewritetokens'],
  output: ['outputtokens', 'output'],
  total: ['totaltokens', 'tokens'],
  cost: ['cost', 'charged', 'chargedcost', 'amount'],
};

/** Import the dashboard's usage CSV export. Columns are matched by header name; rows already present (same call
 * from the API, or an earlier import) are skipped. value_kind provider_reported, origin csv. Never throws.
 * @no-example reads a CSV file and writes the telemetry DB (deps.db, else the configured one), covered by test/usage-collector.test.ts
 */
export function importCsv(file: string, deps: CollectorDeps = {}): { rows: number; inserted: number; duplicates: number; skipped: number; error?: string } {
  const out = { rows: 0, inserted: 0, duplicates: 0, skipped: 0 } as { rows: number; inserted: number; duplicates: number; skipped: number; error?: string };
  const started = Date.now();
  try {
    const db = deps.db ?? openCollectorDb();
    const account = accountId();
    const rows = parseCsv(readFileSync(file, 'utf8'));
    const head = (rows.shift() ?? []).map(norm);
    const col: Record<string, number> = {};
    for (const [k, names] of Object.entries(HEADERS)) {
      const i = names.map((n) => head.indexOf(n)).find((x) => x >= 0);
      if (i !== undefined) col[k] = i;
    }
    if (col.date === undefined || col.model === undefined) throw new Error('CSV needs Date and Model columns');
    const at = new Date().toISOString();
    const seenInFile = new Map<string, number>();
    const get = (r: string[], k: string) => (col[k] !== undefined ? r[col[k]]?.trim() ?? '' : '');
    const n = (s: string) => (s === '' ? null : num(s.replace(/[$,\s]/g, '')));
    tx(db, () => {
      for (const r of rows) {
        out.rows++;
        const t = Date.parse(get(r, 'date'));
        if (!Number.isFinite(t)) { out.skipped++; continue; }
        const occurred = new Date(t).toISOString();
        const model = get(r, 'model') || null;
        const input = n(get(r, 'input_wo'));
        const inputW = n(get(r, 'input_w'));
        const cacheRead = n(get(r, 'cache_read'));
        const output = n(get(r, 'output'));
        const cacheWrite = n(get(r, 'cache_write')) ?? (inputW !== null && input !== null ? Math.max(0, inputW - input) : null);
        const costS = get(r, 'cost');
        const costN = n(costS);
        const mk = matchKey(occurred, model, input, cacheRead, output);
        const nth = (seenInFile.get(mk) ?? 0) + 1;
        seenInFile.set(mk, nth);
        const already = (db.prepare('SELECT count(*) AS n FROM provider_usage_events WHERE account = ? AND match_key = ?').get(account, mk) as { n: number }).n;
        if (already >= nth) { out.duplicates++; continue; }
        const raw = Object.fromEntries(head.map((h, i) => [h, r[i] ?? '']));
        db.prepare(`INSERT OR IGNORE INTO provider_usage_events (account, dedup_key, match_key, origin, occurred_at, model, usage_kind, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          charged_cents, usage_based_costs, raw_json, raw_sha, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'csv', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(account, `csv:${mk}:${nth}`, mk, occurred, model, get(r, 'kind') || null, input, output, cacheRead, cacheWrite,
            costN !== null && /\$|^\d/.test(costS) ? Math.round(costN * 100 * 10000) / 10000 : null, costS || null, canon(raw), hashOf(canon(raw)), at, at);
        out.inserted++;
      }
    });
  } catch (e) {
    out.error = (e as Error)?.message?.split('\n')[0].slice(0, 200) ?? 'error';
  }
  emit({ source: 'collector', kind: 'usage.csv_import', outcome: out.error ? 'error' : 'ok', duration_ms: Date.now() - started, value_kind: 'provider_reported', work_category: 'ops_maintenance', metrics: { ...out, error: undefined } as any, meta: { error: out.error } });
  return out;
}

/** Runs `ab <args>` from the board checkout as the scheduled script (AB_TELEMETRY_ACTOR=script); true on exit 0. */
function runAbAsScript(args: string[]): boolean {
  const board = process.env.AGENT_BOARD_DIR || new URL('..', import.meta.url).pathname;
  return spawnSync(process.execPath, ['--env-file-if-exists=.env', 'bin/ab.mjs', ...args], { cwd: board, stdio: 'ignore', timeout: 30_000, env: { ...process.env, AB_TELEMETRY_ACTOR: 'script' } }).status === 0;
}

/** Default context-guard report: `ab notify` with no question and no --eric-said, which the board keeps as an activity-log line only (never a
 * notification card, never a wake; bin/ab.mjs say/notify path (c)). */
function reportContextViaAb(text: string): boolean {
  try { return runAbAsScript(['notify', '--bot', 'Grok Bot', '--text', text]); } catch { return false; }
}

/** First pass with no state looks back this far, so enabling the guard does not report old history. */
const CONTEXT_GUARD_START_MS = 2 * HOUR;

/**
 * Hourly context guard over main conversations (src/context-guard.ts): new provider steps since the stored ingestion cursor, a deterministic
 * fold into per-conversation alert levels, one `context.compaction` event per detected compaction and one `context.alert` event plus one
 * activity-log line per new alert level. Event uids are derived from conversation and step time, so a re-run never doubles them.
 */
function contextGuardJob(c: Ctx, passStart: string): Record<string, number> {
  const st = getState(c.db, 'context_guard');
  const names = (c.deps.agentNames ?? defaultAgentNames)();
  const cursor = typeof st.extra.cursor === 'string' ? st.extra.cursor : iso(c.now() - CONTEXT_GUARD_START_MS);
  const read = newMainSteps(c.db, [...names.keys()], cursor);
  const r = contextGuard(read.steps, (st.extra.convs ?? {}) as GuardState, names);
  let reported = 0;
  for (const k of r.compactions)
    emit({ source: 'collector', kind: 'context.compaction', outcome: 'detected', event_uid: `context.compaction:${k.conv}:${k.at}`, occurred_at: k.at, bot: k.bot, session_id: k.conv,
      work_category: 'ops_maintenance', value_kind: 'measured', metrics: { from_tokens: k.from, to_tokens: k.to } });
  for (const a of r.alerts) {
    const ok = (c.deps.reportContext ?? reportContextViaAb)(contextAlertText(a));
    if (ok) reported++;
    emit({ source: 'collector', kind: 'context.alert', outcome: a.kind, event_uid: `context.alert:${a.conv}:${a.at}:${a.level}`, occurred_at: a.at, bot: a.bot, session_id: a.conv,
      work_category: 'ops_maintenance', value_kind: 'measured', metrics: { tokens: a.tokens, level: a.level, threshold: a.threshold, next_tokens: a.next }, meta: { reported: ok } });
  }
  const out = { steps: read.steps.length, alerts: r.alerts.length, reported, compactions: r.compactions.length };
  putState(c.db, 'context_guard', { last_attempt_at: passStart, last_success_at: iso(c.now()), extra: { cursor: read.cursor, convs: r.state, last: out } });
  return out;
}

// ── storage health + retention ──────────────────────────────────────────
const COUNT_TABLES = ['events', 'provider_quota_snapshots', 'provider_period_usage', 'provider_usage_breakdown', 'provider_usage_events', 'provider_aggregated_usage', 'provider_revisions', 'collector_runs'];

/**
 * Storage health numbers for the telemetry DB: file and WAL sizes (0 when missing), row counts of the collector tables that exist, and
 * collector run timings over the last 24 h. Read only.
 *
 * @no-example reads the telemetry DB and its files
 */
export function storageStats(db: DatabaseSync, path = telemetryDbPath()): Record<string, number> {
  const m: Record<string, number> = {};
  const size = (p: string) => { try { return statSync(p).size; } catch { return 0; } };
  m.db_bytes = size(path);
  m.wal_bytes = size(`${path}-wal`);
  for (const t of COUNT_TABLES) {
    try { m[`rows_${t}`] = (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n; } catch { /* missing */ }
  }
  try {
    const r = db.prepare("SELECT avg(duration_ms) AS a, max(duration_ms) AS x FROM collector_runs WHERE started_at >= ?").get(iso(Date.now() - DAY)) as { a: number | null; x: number | null };
    m.collector_avg_ms_24h = Math.round(r.a ?? 0);
    m.collector_max_ms_24h = r.x ?? 0;
  } catch { /* ignore */ }
  return m;
}

/** Downsample raw resource samples older than the retention window to one per hour. Provider data and lifecycle
 * events are kept forever. */
export function applyRetention(db: DatabaseSync, days: number, now = Date.now()): number {
  const cutoff = iso(now - days * DAY);
  const r = db.prepare(`DELETE FROM events WHERE source = 'resource' AND kind = 'sample' AND occurred_at < ?
    AND id NOT IN (SELECT min(id) FROM events WHERE source = 'resource' AND kind = 'sample' AND occurred_at < ? GROUP BY substr(occurred_at, 1, 13))`).run(cutoff, cutoff);
  return Number(r.changes);
}

// ── orchestration ───────────────────────────────────────────────────────
function lockFile(): string {
  return join(dirname(telemetryDbPath()), 'usage-collect.lock');
}

/**
 * One collector pass at a time across processes (O_EXCL lock file; stale after 30 min or a dead pid).
 * @no-example creates a lock file next to the telemetry DB
 */
export function withLock<T>(fn: () => Promise<T>): Promise<T | null> {
  const p = lockFile();
  try {
    let fd: number;
    try {
      fd = openSync(p, 'wx', 0o600);
    } catch {
      let stale = false;
      try {
        const pid = Number(readFileSync(p, 'utf8'));
        stale = Date.now() - statSync(p).mtimeMs > 30 * 60_000;
        if (!stale && pid) { try { process.kill(pid, 0); } catch { stale = true; } }
      } catch { stale = true; }
      if (!stale) return Promise.resolve(null);
      try { unlinkSync(p); } catch { /* raced */ }
      fd = openSync(p, 'wx', 0o600);
    }
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    return Promise.resolve(null);
  }
  return fn().finally(() => { try { unlinkSync(p); } catch { /* ignore */ } });
}

export type PassResult = { ran: string[]; results: RunResult[]; skipped?: string; turnCosts?: TurnCostSummary; turnAttribution?: AttributionSummary };

/** How far back each hourly pass recomputes per-turn costs: provider rows can arrive hours late (lookback and sweeps). */
export const TURN_COST_DAYS = 3;

/** Per-turn cost from rows already stored (no API call). The summary goes to collector_state endpoint 'turn_costs'. `passStart` is the
 * pass's start stamp: `due()` measures the next pass from it, so a slow API phase earlier in this pass cannot push the next hourly run
 * past its slot (Dec 29 21:50 UTC skip: 3594.7 s since a mid-pass stamp, against a 3595 s threshold). */
function turnCosts(c: Ctx, w: { since: string; until: string }, passStart: string): TurnCostSummary | null {
  const now = iso(c.now());
  try {
    const sum = computeTurnCosts(c.db, { ...w, agentNames: (c.deps.agentNames ?? defaultAgentNames)(), now: c.now });
    putState(c.db, 'turn_costs', { last_attempt_at: passStart, last_success_at: now, coverage_start: w.since, coverage_end: w.until, extra: { last: sum } });
    emit({ source: 'collector', kind: 'turn_costs', outcome: 'ok', work_category: 'ops_maintenance', value_kind: 'inferred',
      metrics: { turns: sum.turns, costed_turns: sum.costed_turns, steps: sum.steps, steps_assigned: sum.steps_assigned, session_cents: sum.session_cents, assigned_cents: sum.assigned_cents } });
    return sum;
  } catch (e) {
    const msg = (e as Error)?.message?.split('\n')[0].slice(0, 200) ?? 'error';
    putState(c.db, 'turn_costs', { last_attempt_at: passStart, last_error: msg });
    emit({ source: 'collector', kind: 'turn_costs', outcome: 'error', work_category: 'ops_maintenance', meta: { error: msg } });
    return null;
  }
}

/** Trigger, work, outcome, artifacts and concurrency per turn (turn_attribution), from rows already stored: runs after turn costs over
 * the same window, so each row carries that pass's cost. The summary goes to collector_state endpoint 'turn_attribution'. */
function turnAttribution(c: Ctx, w: { since: string; until: string }, passStart: string): AttributionSummary | null {
  const now = iso(c.now());
  try {
    const sum = computeTurnAttribution(c.db, { ...w, owners: (c.deps.agentNames ?? defaultAgentNames)(), now: c.now });
    putState(c.db, 'turn_attribution', { last_attempt_at: passStart, last_success_at: now, coverage_start: w.since, coverage_end: w.until, extra: { last: sum } });
    emit({ source: 'collector', kind: 'turn_attribution', outcome: 'ok', work_category: 'ops_maintenance', value_kind: 'inferred', metrics: { turns: sum.turns, written: sum.written } });
    return sum;
  } catch (e) {
    const msg = (e as Error)?.message?.split('\n')[0].slice(0, 200) ?? 'error';
    putState(c.db, 'turn_attribution', { last_attempt_at: passStart, last_error: msg });
    emit({ source: 'collector', kind: 'turn_attribution', outcome: 'error', work_category: 'ops_maintenance', meta: { error: msg } });
    return null;
  }
}

/**
 * One collector pass: runs the requested jobs (quota, detail, backfill, turn costs; with `due`, only jobs whose interval has passed),
 * fetching usage from the provider API and writing it to the telemetry DB with job state and telemetry events. Returns which jobs ran
 * and their results, or skipped "db_unavailable" when the DB cannot be opened.
 *
 * @no-example calls the provider API and writes the telemetry DB
 */
export async function runPass(what: { quota?: boolean; detail?: boolean; due?: boolean; backfillDays?: number; turnCosts?: { since: string; until: string } }, deps: CollectorDeps = {}): Promise<PassResult> {
  const out: PassResult = { ran: [], results: [] };
  let c: Ctx;
  try {
    c = new Ctx(deps);
  } catch (e) {
    emit({ source: 'collector', kind: 'usage.pass', outcome: 'error', work_category: 'ops_maintenance', meta: { error: (e as Error)?.message?.slice(0, 200) } });
    return { ...out, skipped: 'db_unavailable' };
  }
  try {
    const now = c.now();
    const due = (job: string, intervalS: number) => {
      const st = getState(c.db, job);
      return !st.last_attempt_at || now - Date.parse(st.last_attempt_at) >= intervalS * 1000 - 5000;
    };
    const mark = (job: string) => putState(c.db, job, { last_attempt_at: iso(now), last_success_at: iso(now) });
    const doQuota = what.quota || (what.due && due('quota', c.cfg.quotaIntervalS));
    const doDetail = what.detail || (what.due && due('detail', c.cfg.detailIntervalS));
    const needsApi = doQuota || doDetail || !!what.backfillDays;
    if (needsApi && authBlocked(c)) {
      out.skipped = 'auth_expired';
      if (doQuota) mark('quota');
      if (doDetail) mark('detail');
    } else {
      if (doQuota) {
        out.ran.push('quota');
        mark('quota');
        out.results.push(await collectSandStatus(c));
        if (!c.authExpiredThisPass) out.results.push(await collectPeriodUsage(c));
      }
      if (doDetail && !c.authExpiredThisPass) {
        out.ran.push('detail');
        mark('detail');
        out.results.push(await collectBreakdown(c));
        if (!c.authExpiredThisPass) out.results.push(await collectEvents(c));
        if (!c.authExpiredThisPass) out.results.push(await collectAggregated(c));
      }
      if (what.backfillDays && !c.authExpiredThisPass) {
        out.ran.push('backfill');
        const days = what.backfillDays;
        out.results.push(await collectEvents(c, { startMs: now - days * DAY, endMs: now, sweep: false }));
        // the aggregated endpoint errors on very long single ranges; one call per UTC day
        if (!c.authExpiredThisPass) out.results.push(await collectAggregated(c, { days }));
      }
    }
    if (what.due && due('storage', 3600)) {
      out.ran.push('storage');
      mark('storage');
      emit({ source: 'collector', kind: 'storage.health', outcome: 'ok', work_category: 'ops_maintenance', value_kind: 'measured', metrics: storageStats(c.db) });
    }
    if (what.due && due('learning', 3600)) {
      out.ran.push('learning');
      const st = getState(c.db, 'learning');
      const { events, head } = lessonCommitEvents(st.cursor);
      let n = 0;
      for (const e of [...events, ...repeatedMissEvents()]) if (emit(e)) n++;
      putState(c.db, 'learning', { cursor: head ?? st.cursor, last_attempt_at: iso(now), last_success_at: iso(now), extra: { last_events: n } });
    }
    if (what.turnCosts || (what.due && due('turn_costs', 3600))) {
      out.ran.push('turn_costs');
      const w = what.turnCosts ?? { since: iso(now - TURN_COST_DAYS * DAY), until: iso(now) };
      const sum = turnCosts(c, w, iso(now));
      if (sum) out.turnCosts = sum;
      const attr = turnAttribution(c, w, iso(now));
      if (attr) out.turnAttribution = attr;
    }
    // Local only: after new snapshots or (possibly late) records, recompare the billing counter with the records.
    if (doQuota || doDetail || what.backfillDays) {
      try { reconcileBilling(c.db, now); } catch (e) { emit({ source: 'collector', kind: 'billing_reconcile', outcome: 'error', work_category: 'ops_maintenance', meta: { error: (e as Error)?.message?.split('\n')[0].slice(0, 200) } }); }
    }
    // Local-only jobs (no API call): config provenance and Claude Code usage metadata, hourly. Scheduled from the pass start (see turnCosts).
    for (const [job, run] of [['provenance', () => recordProvenance(c.db)], ['claude_code', () => collectClaudeCode(c.db)]] as const) {
      if (!(what.due && due(job, 3600)) || c.deps.localJobs === false) continue;
      out.ran.push(job);
      try {
        const r = run();
        putState(c.db, job, { last_attempt_at: iso(now), last_success_at: iso(c.now()), extra: { last: r } });
        emit({ source: 'collector', kind: job, outcome: 'ok', work_category: 'ops_maintenance', metrics: r as Record<string, number> });
      } catch (e) {
        const msg = (e as Error)?.message?.split('\n')[0].slice(0, 200) ?? 'error';
        putState(c.db, job, { last_attempt_at: iso(now), last_error: msg });
        emit({ source: 'collector', kind: job, outcome: 'error', work_category: 'ops_maintenance', meta: { error: msg } });
      }
    }
    if (what.due && due('context_guard', 3600) && c.deps.localJobs !== false) {
      out.ran.push('context_guard');
      try {
        const r = contextGuardJob(c, iso(now));
        emit({ source: 'collector', kind: 'context_guard', outcome: 'ok', work_category: 'ops_maintenance', metrics: r });
      } catch (e) {
        const msg = (e as Error)?.message?.split('\n')[0].slice(0, 200) ?? 'error';
        putState(c.db, 'context_guard', { last_attempt_at: iso(now), last_error: msg });
        emit({ source: 'collector', kind: 'context_guard', outcome: 'error', work_category: 'ops_maintenance', meta: { error: msg } });
      }
    }
    if (what.due && due('retention', 86400)) {
      out.ran.push('retention');
      mark('retention');
      const removed = applyRetention(c.db, c.cfg.rawRetentionDays, now);
      emit({ source: 'collector', kind: 'retention.resource_samples', outcome: 'ok', work_category: 'ops_maintenance', metrics: { removed, retention_days: c.cfg.rawRetentionDays } });
    }
  } catch (e) {
    emit({ source: 'collector', kind: 'usage.pass', outcome: 'error', work_category: 'ops_maintenance', meta: { error: (e as Error)?.message?.split('\n')[0].slice(0, 200) } });
  } finally {
    if (!deps.db) try { c.db.close(); } catch { /* ignore */ }
  }
  return out;
}

/**
 * Collector health for reports and GET /api/telemetry/health (read-only): auth_expired, per-endpoint state, last run per job, and the
 * non-ok runs of the last 24 hours by endpoint and outcome.
 * @no-example needs the telemetry DB's collector tables, covered by test/usage-collector.test.ts
 */
export function collectorHealth(db: DatabaseSync): Record<string, unknown> {
  const states = db.prepare('SELECT endpoint, last_attempt_at, last_success_at, last_error, consecutive_failures, coverage_start, coverage_end, extra FROM collector_state WHERE collector = ? ORDER BY endpoint').all(COLLECTOR) as any[];
  const auth = states.find((s) => s.endpoint === 'auth');
  let authExpired = false;
  try { authExpired = !!JSON.parse(auth?.extra ?? '{}').expired; } catch { /* ignore */ }
  const failures24h = db.prepare("SELECT endpoint, outcome, count(*) AS n FROM collector_runs WHERE started_at >= ? AND outcome NOT IN ('ok') GROUP BY endpoint, outcome").all(iso(Date.now() - DAY));
  return {
    auth_expired: authExpired,
    endpoints: states.filter((s) => /^Get/.test(s.endpoint)).map(({ extra: _e, ...s }) => s),
    jobs: states.filter((s) => !/^Get/.test(s.endpoint) && s.endpoint !== 'auth').map((s) => ({ job: s.endpoint, last_run_at: s.last_attempt_at })),
    failures_24h: failures24h,
  };
}

export const _test = { Ctx, credFingerprint, existsSync };
