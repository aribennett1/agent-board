// Shared telemetry writer: the ONE module every boundary uses (board server, bin/ab.mjs, bin/telemetry-emit,
// ops/php-check, hooks via telemetry-emit). Purely observational:
// - never throws, never prints, never changes a caller's result, stdout or exit code;
// - one cached connection per process, busy_timeout 250 ms, a failed open backs off for 30 s;
// - dropped writes are counted in-process and flushed into telemetry_health on the next good write.
// Stores structured metadata, sizes and sha256 hashes only: never prompts, code, command output, card bodies
// or credentials. Schema: telemetry-schema.sql. Decisions and rules: docs/telemetry.md.
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { TICKET_RE } from './ticket-links.ts';
import { argsShape, flagSet, outputHasher, previousSame } from './telemetry-exec.ts';

export const SCHEMA_VERSION = 11; // v11 adds attribution columns (addColumns below) and provider_billing_deltas; v3 to v10 only add tables (v3: bot_turns, qa_reviews, qa_escapes; v4: review_auto_posts; v5: spike_verdicts; v6: review_decisions; v7: qa_findings; v8: bot_turn_costs; v9: config_provenance, claude_code_*; v10: turn_attribution + views turn_spend, turn_trees): the idempotent schema file is the migration
export const DEFAULT_TELEMETRY_DB = '/workspace/agent-board-data/telemetry.db';
export const ENV_CORRELATION = 'AB_TELEMETRY_CORRELATION_ID';
export const ENV_PARENT = 'AB_TELEMETRY_PARENT';
/** The spawning bot turn's run id (its CURSOR_REQUEST_ID), exported in a subagent's shell from the `ab brief` SUBAGENT ENV line. */
export const ENV_PARENT_INVOCATION = 'AB_PARENT_INVOCATION_ID';
const BUSY_MS = 250;
const RETRY_OPEN_MS = 30_000;
const META_MAX = 4096;

/**
 * Off with AB_TELEMETRY_DISABLE=1, and under `node --test` (NODE_TEST_CONTEXT) or vitest (VITEST), both inherited by spawned CLI
 * children, unless the test names its own TELEMETRY_DB. A TELEMETRY_DB that resolves to the live DEFAULT_TELEMETRY_DB does not count
 * as "its own": a shell that exports the live path (bots do) must not make `npm test` write the live store.
 *
 * @example
 * ```ts
 * import { telemetryDisabled, DEFAULT_TELEMETRY_DB } from './telemetry.ts'
 * assert.equal(telemetryDisabled({ AB_TELEMETRY_DISABLE: '1' }), true)
 * assert.equal(telemetryDisabled({}), false)
 * assert.equal(telemetryDisabled({ NODE_TEST_CONTEXT: 'child-v8' }), true)
 * assert.equal(telemetryDisabled({ NODE_TEST_CONTEXT: 'child-v8', TELEMETRY_DB: '/tmp/t.db' }), false)
 * assert.equal(telemetryDisabled({ NODE_TEST_CONTEXT: 'child-v8', TELEMETRY_DB: DEFAULT_TELEMETRY_DB }), true)
 * ```
 */
export const telemetryDisabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env.AB_TELEMETRY_DISABLE === '1' || (!!(env.NODE_TEST_CONTEXT || env.VITEST) && (!env.TELEMETRY_DB?.trim() || resolve(env.TELEMETRY_DB.trim()) === DEFAULT_TELEMETRY_DB));
const STR_MAX = 300;

export type Source = 'board_mutation' | 'ab_cli' | 'webhook' | 'wake' | 'subprocess' | 'claude_review' | 'verification' | 'github' | 'learning' | 'resource' | 'collector' | 'http';
export type WorkCategory = 'product_dev' | 'teammate_review' | 'board_dev' | 'skills_dev' | 'research' | 'ops_maintenance' | 'unknown';
export type Attribution = 'exact' | 'correlated' | 'unknown';
export type ValueKind = 'measured' | 'provider_reported' | 'inferred' | 'estimated' | 'unknown';

export type TelemetryEvent = {
  source: Source | string;
  kind: string;
  event_uid?: string;
  occurred_at?: string;
  ended_at?: string | null;
  duration_ms?: number | null;
  outcome?: string | null;
  correlation_id?: string | null;
  parent_event_uid?: string | null;
  bot?: string | null;
  model?: string | null;
  session_id?: string | null;
  invocation_id?: string | null;
  parent_invocation_id?: string | null;
  trigger?: string | null;
  ticket?: string | null;
  pr?: string | number | null;
  repo?: string | null;
  worktree?: string | null;
  sha?: string | null;
  workflow?: string | null;
  work_category?: WorkCategory | null;
  attribution?: Attribution | null;
  value_kind?: ValueKind | null;
  metrics?: Record<string, number | null | undefined> | null;
  meta?: Record<string, unknown> | null;
};

const COLS = ['event_uid', 'occurred_at', 'ended_at', 'duration_ms', 'source', 'kind', 'outcome', 'correlation_id', 'parent_event_uid', 'bot', 'model',
  'session_id', 'invocation_id', 'parent_invocation_id', 'trigger', 'ticket', 'pr', 'repo', 'worktree', 'sha', 'workflow', 'work_category', 'attribution',
  'value_kind', 'metrics', 'meta'] as const;

// ── connection ──────────────────────────────────────────────────────────
type Conn = { path: string; db: DatabaseSync; insert: StatementSync; health: StatementSync; ino: number; checkedAt: number };
const INODE_CHECK_MS = 30_000;
let conn: Conn | null = null;
let openFailedAt = 0;
let openFailedPath = '';
const pending: Record<string, number> = {};
const counters = { written: 0, duplicates: 0, dropped: 0, lastError: null as string | null };

/**
 * The telemetry DB path: TELEMETRY_DB (trimmed), else the default, resolved to an absolute path.
 *
 * @example
 * ```ts
 * import { telemetryDbPath } from './telemetry.ts'
 * assert.equal(telemetryDbPath({ TELEMETRY_DB: ' /tmp/t.db ' }), '/tmp/t.db')
 * ```
 */
export function telemetryDbPath(env: Record<string, string | undefined> = process.env): string {
  return resolve(env.TELEMETRY_DB?.trim() || DEFAULT_TELEMETRY_DB);
}

const schemaFile = () => new URL('../telemetry-schema.sql', import.meta.url);

/** mkdir -p without { recursive: true } (which can spin forever on some pseudo filesystems such as /proc). */
function ensureDir(dir: string): void {
  const missing: string[] = [];
  let d = dir;
  for (let i = 0; i < 16 && !existsSync(d); i++) {
    missing.unshift(d);
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  for (const m of missing) mkdirSync(m);
}

/**
 * Open (creating if needed) a telemetry DB with the schema applied. Throws; emit() wraps it.
 * First-open races (several processes creating the DB at once) can make `PRAGMA journal_mode = WAL` or the
 * migration fail with a generic SQLITE error that busy_timeout does not cover; retry those briefly (jittered) so
 * one lost race does not trigger the 30 s open backoff and drop every later write.
 * The default path is telemetryDbPath() (TELEMETRY_DB, else DEFAULT_TELEMETRY_DB, the live store).
 * @no-example creates and migrates a DB file (the live telemetry store by default)
 */
export function openTelemetryDb(path = telemetryDbPath()): DatabaseSync {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      return openTelemetryDbOnce(path);
    } catch (e) {
      const sqlite = typeof (e as any)?.code === 'string' && (e as any).code.startsWith('ERR_SQLITE');
      if (!sqlite || attempt >= 8) throw e;
      Atomics.wait(wait, 0, 0, 10 + Math.floor(Math.random() * 40) * (attempt + 1));
    }
  }
}

function openTelemetryDbOnce(path: string): DatabaseSync {
  ensureDir(dirname(path));
  const db = new DatabaseSync(path, { timeout: BUSY_MS });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    const version = () => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version() < SCHEMA_VERSION) {
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('BEGIN IMMEDIATE');
      try {
        const v = version(); // re-read under the write lock: another process may have migrated already
        if (v < SCHEMA_VERSION) {
          if (v === 1) migrateV1toV2(db);
          // v11: existing tables gain columns in place; a table that does not exist yet is created complete by the schema file.
          addColumns(db, 'bot_turn_costs', ['model TEXT', 'context_peak_tokens INTEGER']);
          addColumns(db, 'turn_attribution', ['wake_id INTEGER', 'work_item TEXT', 'session_id TEXT', 'activity_class TEXT', 'consumption_pool TEXT',
            'effective_model_id TEXT', 'inference_steps INTEGER', 'context_tokens INTEGER', 'context_tokens_peak INTEGER', 'missing_attribution TEXT']);
          db.exec(readFileSync(schemaFile(), 'utf8'));
          db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
    }
  } catch (e) {
    try { db.close(); } catch { /* ignore */ }
    throw e;
  }
  return db;
}

/**
 * v1 -> v2: the provider tables were placeholders (created before any endpoint was verified) and the collector
 * never wrote them. Empty ones are recreated with the verified columns; a non-empty one (not expected) is kept
 * as <name>_v1 instead of being dropped. collector_runs / collector_state gain columns in place.
 */
function migrateV1toV2(db: DatabaseSync): void {
  for (const t of ['provider_quota_snapshots', 'provider_usage_breakdown', 'provider_usage_events', 'provider_aggregated_usage', 'provider_period_usage']) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (!exists) continue;
    const n = (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
    if (n === 0) db.exec(`DROP TABLE ${t}`);
    else db.exec(`ALTER TABLE ${t} RENAME TO ${t}_v1`);
  }
  db.exec('DROP INDEX IF EXISTS provider_usage_events_at');
  addColumns(db, 'collector_runs', ['duration_ms INTEGER', 'http_calls INTEGER', 'bytes INTEGER', 'rows_revised INTEGER']);
  addColumns(db, 'collector_state', ['extra TEXT']);
}

function addColumns(db: DatabaseSync, table: string, cols: string[]): void {
  const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  if (!have.size) return;
  for (const c of cols) if (!have.has(c.split(' ')[0])) db.exec(`ALTER TABLE ${table} ADD COLUMN ${c}`);
}

function getConn(): Conn | null {
  const path = telemetryDbPath();
  if (conn && conn.path === path) {
    // A restore (ops/telemetry-backup.js) swaps the file: long-lived processes reopen instead of writing to the old inode.
    if (Date.now() - conn.checkedAt < INODE_CHECK_MS) return conn;
    conn.checkedAt = Date.now();
    let ino = -1;
    try { ino = statSync(path).ino; } catch { /* missing: reopen creates it */ }
    if (ino === conn.ino) return conn;
  }
  if (conn) closeTelemetry();
  if (openFailedPath === path && Date.now() - openFailedAt < RETRY_OPEN_MS) {
    drop('open_backoff', null);
    return null;
  }
  try {
    const db = openTelemetryDb(path);
    conn = {
      path,
      db,
      ino: statSync(path).ino,
      checkedAt: Date.now(),
      insert: db.prepare(`INSERT OR IGNORE INTO events (${COLS.join(', ')}) VALUES (${COLS.map(() => '?').join(', ')})`),
      health: db.prepare(`INSERT INTO telemetry_health (key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        ON CONFLICT(key) DO UPDATE SET value = value + excluded.value, updated_at = excluded.updated_at`),
    };
    openFailedAt = 0;
    return conn;
  } catch (e) {
    openFailedAt = Date.now();
    openFailedPath = path;
    drop('open', e);
    return null;
  }
}

function drop(reason: string, e: unknown): void {
  counters.dropped++;
  counters.lastError = `${reason}: ${(e as any)?.code ?? (e instanceof Error ? e.message.split('\n')[0].slice(0, 120) : 'error')}`;
  pending.dropped_writes = (pending.dropped_writes ?? 0) + 1;
  pending[`dropped_writes_${reason}`] = (pending[`dropped_writes_${reason}`] ?? 0) + 1;
}

function flushHealth(c: Conn): void {
  for (const k of Object.keys(pending)) {
    try {
      c.health.run(k, pending[k]);
      delete pending[k];
    } catch { /* keep for next time */ }
  }
}

/**
 * Run fn on the cached telemetry connection (same disabled switch, open backoff and error swallowing as emit()), for the
 * telemetry-owned tables that are not `events` (bot_turns). Returns undefined when disabled, unavailable or failed. Never throws.
 * @no-example opens the configured telemetry DB
 */
export function withTelemetryDb<T>(fn: (db: DatabaseSync) => T): T | undefined {
  try {
    if (telemetryDisabled()) return undefined;
    const c = getConn();
    return c ? fn(c.db) : undefined;
  } catch (err) {
    try { drop('unexpected', err); } catch { /* ignore */ }
    return undefined;
  }
}

/**
 * Close the cached connection (tests; long-lived processes never need it).
 * @no-example closes the shared module-level connection
 */
export function closeTelemetry(): void {
  try { conn?.db.close(); } catch { /* ignore */ }
  conn = null;
}

/** In-process counters (tests and diagnostics). */
export function telemetryHealth() {
  return { ...counters, pending: { ...pending } };
}

export function _resetTelemetryForTests(): void {
  closeTelemetry();
  openFailedAt = 0;
  openFailedPath = '';
  for (const k of Object.keys(pending)) delete pending[k];
  counters.written = 0; counters.duplicates = 0; counters.dropped = 0; counters.lastError = null;
}

// ── values ──────────────────────────────────────────────────────────────
/**
 * SHA-256 of s as 64 hex chars.
 *
 * @example
 * ```ts
 * import { hashOf } from './telemetry.ts'
 * assert.equal(hashOf('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
 * ```
 */
export const hashOf = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
const nowIso = () => new Date().toISOString();

function cleanMetrics(m: TelemetryEvent['metrics']): string | null {
  if (!m) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(m)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

function cleanMeta(m: TelemetryEvent['meta']): string | null {
  if (!m) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m)) {
    if (v === undefined) continue;
    if (typeof v === 'string') out[k] = v.length > STR_MAX ? v.slice(0, STR_MAX) : v;
    else if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 20).map((x) => (typeof x === 'string' ? x.slice(0, 120) : typeof x === 'number' || typeof x === 'boolean' ? x : null));
  }
  if (!Object.keys(out).length) return null;
  const s = JSON.stringify(out);
  return s.length > META_MAX ? JSON.stringify({ truncated: true, sha256: hashOf(s) }) : s;
}

const str = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : String(v).slice(0, STR_MAX));
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);

/**
 * Write one event. Returns true when stored (or already stored: same event_uid), false when dropped. Never throws.
 * @no-example writes to the telemetry DB
 */
export function emit(e: TelemetryEvent): boolean {
  try {
    if (telemetryDisabled()) return false;
    const c = getConn();
    if (!c) return false;
    const row: Record<(typeof COLS)[number], string | number | null> = {
      event_uid: str(e.event_uid) ?? randomUUID(),
      occurred_at: str(e.occurred_at) ?? nowIso(),
      ended_at: str(e.ended_at),
      duration_ms: int(e.duration_ms),
      source: str(e.source) ?? 'unknown',
      kind: str(e.kind) ?? 'unknown',
      outcome: str(e.outcome),
      correlation_id: str(e.correlation_id),
      parent_event_uid: str(e.parent_event_uid),
      bot: str(e.bot),
      model: str(e.model),
      session_id: str(e.session_id),
      invocation_id: str(e.invocation_id),
      parent_invocation_id: str(e.parent_invocation_id),
      trigger: str(e.trigger),
      ticket: str(e.ticket),
      pr: str(e.pr),
      repo: str(e.repo),
      worktree: str(e.worktree),
      sha: str(e.sha),
      workflow: str(e.workflow),
      work_category: str(e.work_category),
      attribution: str(e.attribution),
      value_kind: str(e.value_kind) ?? 'measured',
      metrics: cleanMetrics(e.metrics),
      meta: cleanMeta(e.meta),
    };
    let r;
    try {
      r = c.insert.run(...COLS.map((k) => row[k]));
    } catch (err) {
      drop((err as any)?.errcode === 5 || /locked|busy/i.test(String((err as any)?.message)) ? 'busy' : 'insert', err);
      return false;
    }
    if (r.changes) counters.written++;
    else counters.duplicates++;
    if (Object.keys(pending).length) flushHealth(c);
    return true;
  } catch (err) {
    try { drop('unexpected', err); } catch { /* ignore */ }
    return false;
  }
}

// ── runtime context and spans ───────────────────────────────────────────
/**
 * Identifiers inherited from the environment, for CLI processes only (the server must not use this: its env is
 * whatever started it). CURSOR_CONVERSATION_ID / CURSOR_REQUEST_ID are set by the Grok Bot runtime for every
 * command a bot runs; AB_TELEMETRY_* are set by span({ propagateEnv }) for child processes. AGENT_BOT gives `bot` (normalized).
 * AB_PARENT_INVOCATION_ID (exported by a subagent from its brief's SUBAGENT ENV line) gives `parent_invocation_id`: the confirmed
 * spawning turn. It is dropped when it equals the process's own CURSOR_REQUEST_ID (a turn that ran its own brief's line).
 *
 * @example
 * ```ts
 * import { fromEnv } from './telemetry.ts'
 * assert.deepEqual(fromEnv({ AB_TELEMETRY_CORRELATION_ID: 'c1', AB_TELEMETRY_PARENT: 'p1', CURSOR_CONVERSATION_ID: 's1', CURSOR_REQUEST_ID: 'r1' }),
 *   { correlation_id: 'c1', parent_event_uid: 'p1', session_id: 's1', invocation_id: 'r1' })
 * assert.deepEqual(fromEnv({}), {})
 * assert.deepEqual(fromEnv({ CURSOR_REQUEST_ID: 'r2', AB_PARENT_INVOCATION_ID: 'r1', AGENT_BOT: 'planner' }), { invocation_id: 'r2', parent_invocation_id: 'r1', bot: 'Planner' })
 * assert.deepEqual(fromEnv({ CURSOR_REQUEST_ID: 'r1', AB_PARENT_INVOCATION_ID: 'r1' }), { invocation_id: 'r1' })
 * ```
 */
export function fromEnv(env: Record<string, string | undefined> = process.env): Partial<TelemetryEvent> {
  const out: Partial<TelemetryEvent> = {};
  if (env[ENV_CORRELATION]) out.correlation_id = env[ENV_CORRELATION];
  if (env[ENV_PARENT]) out.parent_event_uid = env[ENV_PARENT];
  if (env.CURSOR_CONVERSATION_ID) out.session_id = env.CURSOR_CONVERSATION_ID;
  if (env.CURSOR_REQUEST_ID) out.invocation_id = env.CURSOR_REQUEST_ID;
  const parent = env[ENV_PARENT_INVOCATION]?.trim();
  if (parent && parent !== env.CURSOR_REQUEST_ID) out.parent_invocation_id = parent;
  const bot = normalizeBot(env.AGENT_BOT);
  if (bot) out.bot = bot;
  return out;
}

export type SpanCtx = { uid: string; correlation_id: string; set: (f: Partial<TelemetryEvent>) => void; childEnv: () => Record<string, string> };

/**
 * Run fn and record one event with its duration and outcome ('ok', or 'error' when fn throws; fn may override via
 * ctx.set). fn's result, rejection and exceptions pass through untouched. With propagateEnv, AB_TELEMETRY_* are set
 * on process.env while fn runs so spawned children link to this span (CLI processes only; never in the server).
 */
export function span<T>(fields: TelemetryEvent & { propagateEnv?: boolean }, fn: (ctx: SpanCtx) => T): T {
  const { propagateEnv, ...base } = fields;
  const uid = base.event_uid ?? randomUUID();
  const correlation = base.correlation_id ?? uid;
  const extra: Partial<TelemetryEvent> = {};
  const started = Date.now();
  const ctx: SpanCtx = {
    uid,
    correlation_id: correlation,
    set: (f) => Object.assign(extra, f, { metrics: { ...(extra.metrics ?? {}), ...(f.metrics ?? {}) }, meta: { ...(extra.meta ?? {}), ...(f.meta ?? {}) } }),
    childEnv: () => ({ [ENV_CORRELATION]: correlation, [ENV_PARENT]: uid }),
  };
  const saved = propagateEnv ? { c: process.env[ENV_CORRELATION], p: process.env[ENV_PARENT] } : null;
  if (saved) Object.assign(process.env, ctx.childEnv());
  const restore = () => {
    if (!saved) return;
    if (saved.c === undefined) delete process.env[ENV_CORRELATION]; else process.env[ENV_CORRELATION] = saved.c;
    if (saved.p === undefined) delete process.env[ENV_PARENT]; else process.env[ENV_PARENT] = saved.p;
  };
  const finish = (threw: boolean) => {
    restore();
    const ended = Date.now();
    emit({
      ...base, ...extra, event_uid: uid, correlation_id: correlation,
      occurred_at: new Date(started).toISOString(), ended_at: new Date(ended).toISOString(), duration_ms: ended - started,
      outcome: extra.outcome ?? base.outcome ?? (threw ? 'error' : 'ok'),
      metrics: { ...(base.metrics ?? {}), ...(extra.metrics ?? {}) },
      meta: { ...(base.meta ?? {}), ...(extra.meta ?? {}) },
    });
  };
  let r: T;
  try {
    r = fn(ctx);
  } catch (e) {
    finish(true);
    throw e;
  }
  if (r && typeof (r as any).then === 'function') {
    (r as any).then(() => finish(false), () => finish(true));
    return r;
  }
  finish(false);
  return r;
}

// ── attribution (deterministic, no AI) ──────────────────────────────────
const BOT_NAMES: Record<string, string> = {
  planner: 'Planner', qa: 'QA', engineer: 'Engineer', 'dr eggbot': 'dr eggbot', eggbot: 'dr eggbot', 'grok bot': 'Grok Bot', grok: 'Grok Bot',
  ops: 'ops', chief: 'chief', human: 'human', script: 'script', hook: 'hook',
};
/** Board display names (Planner, QA, Engineer, dr eggbot, Grok Bot); the tasks tables use lowercase ids. */
export function normalizeBot(b: unknown): string | null {
  if (typeof b !== 'string' || !b.trim()) return null;
  return BOT_NAMES[b.trim().toLowerCase()] ?? b.trim().slice(0, 40);
}

/** Eric's own branches and GitHub login: rows-backend work on these is product_dev, anyone else's PR is teammate_review. */
export const OWN_BRANCH_PREFIXES = ['ericb/', 'arib/'];
export const OWN_LOGINS = ['aribennett1'];

type GitInfo = { root: string; repo: string | null; branch: string | null; sha: string | null };
const gitCache = new Map<string, { at: number; info: GitInfo | null }>();

function readText(p: string): string | null {
  try { return readFileSync(p, 'utf8'); } catch { return null; }
}

/** Git facts from files only (no git subprocess): root, repo name (origin url, else folder), branch, HEAD sha. */
export function gitInfo(cwd: string): GitInfo | null {
  const hit = gitCache.get(cwd);
  if (hit && Date.now() - hit.at < 5000) return hit.info;
  let info: GitInfo | null = null;
  try {
    let dir = resolve(cwd);
    for (let i = 0; i < 40; i++) {
      const dotgit = join(dir, '.git');
      if (existsSync(dotgit)) {
        let gitDir = dotgit;
        if (statSync(dotgit).isFile()) {
          const m = /gitdir:\s*(.+)/.exec(readText(dotgit) ?? '');
          if (m) gitDir = resolve(dir, m[1].trim());
        }
        const common = readText(join(gitDir, 'commondir'));
        const commonDir = common ? resolve(gitDir, common.trim()) : gitDir;
        const head = (readText(join(gitDir, 'HEAD')) ?? '').trim();
        const ref = /^ref:\s*(.+)$/.exec(head)?.[1] ?? null;
        let sha: string | null = ref ? null : /^[0-9a-f]{40}$/.test(head) ? head : null;
        if (ref) {
          sha = (readText(join(gitDir, ref)) ?? readText(join(commonDir, ref)))?.trim() || null;
          if (!sha) sha = new RegExp(`^([0-9a-f]{40}) ${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').exec(readText(join(commonDir, 'packed-refs')) ?? '')?.[1] ?? null;
        }
        const url = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/.exec(readText(join(commonDir, 'config')) ?? '')?.[1];
        const repo = url ? basename(url).replace(/\.git$/, '') : basename(dirname(commonDir)) || null;
        info = { root: dir, repo, branch: ref?.replace(/^refs\/heads\//, '') ?? null, sha };
        break;
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {
    info = null;
  }
  gitCache.set(cwd, { at: Date.now(), info });
  return info;
}

/** Ticket key (ROWS-1234) in a branch name or text: the same pattern ticket-links.ts enforces on board text. */
export function ticketOf(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const m = new RegExp(TICKET_RE.source, 'i').exec(s);
  return m ? m[0].toUpperCase() : null;
}

/** "repo#N" from a GitHub PR url, an item key (pr:repo/N, mypr:repo/N) or a "repo#N" string. */
export function prOf(s: unknown): string | null {
  if (typeof s === 'number' && s > 0) return String(s);
  if (typeof s !== 'string') return null;
  let m = /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/.exec(s);
  if (m) return `${m[1]}#${m[2]}`;
  m = /^(?:pr|mypr):([\w.-]+)\/(\d+)$/.exec(s);
  if (m) return `${m[1]}#${m[2]}`;
  m = /^([\w.-]+)#(\d+)$/.exec(s);
  if (m) return `${m[1]}#${m[2]}`;
  return null;
}

export type AttributeCtx = {
  cwd?: string;
  repo?: string | null;
  branch?: string | null;
  pr?: string | number | null;
  prAuthor?: string | null;
  ticket?: string | null;
  bot?: string | null;
  /** Explicit ids embedded in structured fields (card_ref url, group, item key); never free text. */
  refs?: unknown[];
  /** Names guessed by convention (e.g. "engineer-pr-2104-..." card ids): attribution 'correlated'. */
  conventionRefs?: unknown[];
  category?: WorkCategory | null;
  withSha?: boolean;
};

/**
 * Deterministic attribution. 'exact' when ticket/PR/repo come from explicit identifiers (args, git, structured refs);
 * 'correlated' when only a naming convention or checkout location ties it; 'unknown' when nothing does.
 * With `cwd` it reads that checkout's .git files (no subprocess); without it, it is pure.
 *
 * @example
 * ```ts
 * import { attribute } from './telemetry.ts'
 * const a = attribute({ refs: ['https://github.com/ROWSHR/rows-backend/pull/42'] })
 * assert.deepEqual([a.pr, a.repo, a.attribution], ['rows-backend#42', 'rows-backend', 'exact'])
 * const c = attribute({ conventionRefs: ['engineer-pr-2104-merge'] })
 * assert.deepEqual([c.pr, c.attribution], ['2104', 'correlated'])
 * assert.equal(attribute({}).attribution, 'unknown')
 * assert.equal(attribute({ repo: 'agent-board' }).work_category, 'board_dev')
 * ```
 */
export function attribute(ctx: AttributeCtx): Pick<TelemetryEvent, 'repo' | 'worktree' | 'sha' | 'ticket' | 'pr' | 'bot' | 'work_category' | 'attribution'> & { branch: string | null } {
  let exact = false;
  let correlated = false;
  const g = ctx.cwd ? gitInfo(ctx.cwd) : null;
  const repo = ctx.repo ?? g?.repo ?? null;
  const branch = ctx.branch ?? g?.branch ?? null;
  if (ctx.repo || g?.repo) exact = true;
  let pr: string | null = ctx.pr != null ? prOf(ctx.pr) ?? String(ctx.pr) : null;
  let ticket: string | null = ctx.ticket ? ticketOf(ctx.ticket) ?? ctx.ticket : null;
  if (pr || ticket) exact = true;
  for (const r of ctx.refs ?? []) {
    if (!pr) { pr = prOf(r); if (pr) exact = true; }
    if (!ticket && typeof r === 'string' && /^(?:ticket:)?ROWS-\d+$|linear\.app\//i.test(r)) { ticket = ticketOf(r); if (ticket) exact = true; }
  }
  if (!ticket && branch) { ticket = ticketOf(branch); if (ticket) exact = true; }
  for (const r of ctx.conventionRefs ?? []) {
    if (pr || typeof r !== 'string') break;
    const m = /(?:^|[-_/])pr-?(\d{3,})(?:$|[-_/])/i.exec(r);
    if (m) { pr = m[1]; correlated = true; }
    if (!ticket) { const t = ticketOf(r); if (t) { ticket = t; correlated = true; } }
  }
  const prRepo = pr && pr.includes('#') ? pr.split('#')[0] : null;
  const effRepo = repo ?? prRepo;
  let category: WorkCategory = ctx.category ?? 'unknown';
  if (!ctx.category) {
    const own = (ctx.prAuthor && OWN_LOGINS.includes(ctx.prAuthor.toLowerCase())) || (branch && OWN_BRANCH_PREFIXES.some((p) => branch.startsWith(p)));
    const teammate = ctx.prAuthor ? !OWN_LOGINS.includes(ctx.prAuthor.toLowerCase()) : false;
    const where = g?.root ?? ctx.cwd ?? '';
    if (effRepo === 'rows-backend') {
      if (teammate) category = 'teammate_review';
      else if (own) category = 'product_dev';
      else if (/\/qa-clones\/|^\/tmp\/pr-\d+/.test(where)) { category = 'teammate_review'; correlated = true; }
      else category = 'unknown';
    } else if (effRepo === 'agent-board') category = 'board_dev';
    else if (effRepo === 'eric-skills') category = /\/ops(\/|$)/.test(ctx.cwd ?? '') ? 'ops_maintenance' : 'skills_dev';
  }
  return {
    repo: effRepo,
    worktree: g?.root ?? null,
    sha: ctx.withSha ? g?.sha ?? null : null,
    ticket,
    pr,
    bot: normalizeBot(ctx.bot),
    branch,
    work_category: category,
    attribution: exact ? 'exact' : correlated ? 'correlated' : 'unknown',
  };
}

// ── CLI wrapper (bin/ab.mjs) ────────────────────────────────────────────
let cliBot: string | null = null;
let cliRule: string | null = null;
/**
 * The stable id of the rule that refused this ab command (`no_context`, `cleared`, ...): goes in the CLI event's meta.rule, never the message.
 * Only a 2-40 char [a-z0-9_] id is kept; anything else is ignored.
 * @no-example sets process-wide CLI state read at exit by instrumentCli
 */
export function setRefusalRule(rule: unknown): void {
  if (typeof rule === 'string' && /^[a-z0-9_]{2,40}$/.test(rule)) cliRule = rule;
}
let cliObserved: { meta: Record<string, unknown>; metrics: Record<string, number> } = { meta: {}, metrics: {} };
/**
 * Facts a CLI command knows about what it read or wrote, merged into its one ab_cli event at exit (no extra event, no
 * output change): board_rev (the board document's updated_at when loaded), wrote (it saved the board), section names and
 * bytes, record counts. Primitive values and arrays of primitives only; content never. Non-finite metrics are dropped. Never throws.
 * @no-example sets process-wide CLI state read at exit by instrumentCli
 */
export function cliObserve(f: { meta?: Record<string, unknown>; metrics?: Record<string, number | null | undefined> }): void {
  try {
    Object.assign(cliObserved.meta, f.meta ?? {});
    for (const [k, v] of Object.entries(f.metrics ?? {})) if (typeof v === 'number' && Number.isFinite(v)) cliObserved.metrics[k] = v;
  } catch { /* observational */ }
}
/** Which board a CLI call used: 'live' (the served board DB) or 'other' (a test or scratch DB): test runs stay separable. */
export const LIVE_BOARD_DB = '/workspace/agent-board-data/board.db';
const boardScope = (env: Record<string, string | undefined> = process.env): string => {
  const p = env.AGENT_BOARD_DB?.trim();
  return p && resolve(p) === LIVE_BOARD_DB ? 'live' : 'other';
};

/** Hooks bin/ab.mjs gives instrumentCli (bot turns, src/telemetry-turns.ts). Both must never throw. */
export type CliHooks = { botKnown?: (bot: string) => void; exit?: () => void };
let cliHooks: CliHooks | undefined;
const BOARD_BOT_NAMES = new Set(['Planner', 'QA', 'Engineer', 'dr eggbot', 'Grok Bot']);

/**
 * The shared box cannot hold per-bot env, so bots pass `--bot <Name>` instead of AGENT_BOT. Adopt a valid board bot
 * name into process.env.AGENT_BOT (when unset) so this process's telemetry (fromEnv) and its children carry the bot.
 * An existing AGENT_BOT is never overridden. Returns the name when it was adopted, else null.
 * Valid names: Planner, QA, Engineer, dr eggbot, Grok Bot.
 * @no-example sets process.env.AGENT_BOT
 */
export function adoptBot(name: unknown): string | null {
  try {
    if (typeof name !== 'string' || !BOARD_BOT_NAMES.has(name) || process.env.AGENT_BOT?.trim()) return null;
    process.env.AGENT_BOT = name;
    try { cliHooks?.botKnown?.(name); } catch { /* observational */ }
    return name;
  } catch {
    return null;
  }
}
const isRefArg = (a: string) => a.length < 300 && !a.trimStart().startsWith('{') && !a.trimStart().startsWith('[');

/**
 * Observe one CLI process: command, duration, exit code, stdout/stderr bytes, args hash, bot. Counts bytes as they
 * pass through process.stdout/stderr.write (the bytes themselves are untouched) and writes one event from the exit
 * handler. Children inherit AB_TELEMETRY_PARENT so their events nest under this one. Never throws.
 * A `--bot <Name>` in argv is adopted (adoptBot) even with telemetry off. Returns the event uid, or null when telemetry is off.
 * @no-example wraps process.stdout / stderr and registers an exit handler
 */
export function instrumentCli(tool: string, argv: string[], hooks?: CliHooks): { uid: string } | null {
  try {
    const botArg = argv.indexOf('--bot');
    if (botArg >= 0) adoptBot(argv[botArg + 1]); // before anything reads AGENT_BOT, even with telemetry off
    if (telemetryDisabled()) return null;
    cliHooks = hooks;
    const started = Date.now();
    const uid = randomUUID();
    const env = fromEnv();
    const m = { stdout_bytes: 0, stdout_lines: 0, stderr_bytes: 0 };
    const outHash = outputHasher();
    cliObserved = { meta: {}, metrics: {} };
    const count = (chunk: unknown, key: 'stdout' | 'stderr') => {
      if (key === 'stdout') outHash.add(chunk);
      try {
        if (typeof chunk === 'string') {
          m[`${key}_bytes`] += Buffer.byteLength(chunk);
          if (key === 'stdout') for (let i = chunk.indexOf('\n'); i !== -1; i = chunk.indexOf('\n', i + 1)) m.stdout_lines++;
        } else if (chunk instanceof Uint8Array) {
          m[`${key}_bytes`] += chunk.byteLength;
          if (key === 'stdout') for (const b of chunk) if (b === 10) m.stdout_lines++;
        }
      } catch { /* counting only */ }
    };
    for (const key of ['stdout', 'stderr'] as const) {
      const stream = process[key];
      const orig = stream.write;
      stream.write = function (this: unknown, chunk: unknown, ...rest: unknown[]) {
        count(chunk, key);
        return (orig as any).call(stream, chunk, ...rest);
      } as typeof stream.write;
    }
    const cmd = argv[0] ?? '(none)';
    const flags = [...argv];
    const botAt = flags.indexOf('--bot');
    const bot = normalizeBot(botAt >= 0 ? flags[botAt + 1] : undefined) ?? env.bot ?? null;
    cliBot = bot;
    if (bot) try { hooks?.botKnown?.(bot); } catch { /* observational */ }
    const actor = process.env.AB_TELEMETRY_ACTOR || null;
    const refs = argv.filter(isRefArg);
    const correlation = env.correlation_id ?? uid;
    process.env[ENV_CORRELATION] = correlation;
    process.env[ENV_PARENT] = uid;
    process.on('exit', (code) => {
      try { hooks?.exit?.(); } catch { /* observational */ }
      try {
        const finalBot = bot ?? normalizeBot(process.env.AGENT_BOT); // a bot named only in the card JSON (adoptBot) counts too
        const a = attribute({ cwd: process.cwd(), bot: finalBot, refs, conventionRefs: refs });
        const ended = Date.now();
        const argsSha = hashOf(JSON.stringify(argv));
        const out = outHash.digest();
        const occurred = new Date(started).toISOString();
        const kind = `${tool}.${cmd}`;
        // Same command + args earlier in this session (else by this bot): did the output change? Equality of hashes only.
        let prev: ReturnType<typeof previousSame> = null;
        try { prev = withTelemetryDb((db) => previousSame(db, { source: 'ab_cli', kind, argsSha, session: env.session_id ?? null, bot: finalBot, before: occurred })) ?? null; } catch { prev = null; }
        const g = gitInfo(process.cwd());
        emit({
          ...env, ...a,
          event_uid: uid, correlation_id: correlation, parent_event_uid: env.parent_event_uid ?? null,
          source: 'ab_cli', kind: `${tool}.${cmd}`, outcome: code === 0 ? 'ok' : `exit_${code}`,
          occurred_at: new Date(started).toISOString(), ended_at: new Date(ended).toISOString(), duration_ms: ended - started,
          bot: finalBot, trigger: actor === 'human' ? 'ui' : env.invocation_id ? 'bot' : null,
          // repo/worktree of the caller's cwd says nothing about board CLI work; keep the PR/ticket refs only
          repo: a.pr ? a.repo : null, worktree: null, work_category: a.pr || a.ticket ? a.work_category : null,
          metrics: { ...m, exit_code: typeof code === 'number' ? code : null, argv_count: argv.length, argv_bytes: Buffer.byteLength(argv.join('\0')),
            ...(prev ? { prev_same_gap_ms: started - Date.parse(prev.at) } : {}), ...cliObserved.metrics },
          meta: {
            command: cmd, args_sha256: argsSha, actor, ...(cliRule ? { rule: cliRule } : {}),
            args_shape: argsShape(argv), flags: flagSet(argv), out_sha256: out, board: boardScope(), exec_repo: g?.repo ?? null,
            ...cliObserved.meta,
            ...(prev ? { prev_same_uid: prev.uid, same_output_as_prev: !!out && prev.out === out, same_board_rev_as_prev: prev.board_rev != null && prev.board_rev === (cliObserved.meta.board_rev ?? null) } : {}),
          },
        });
        // Engineer flow (docs/telemetry.md): a refused or failed bot command is a failed_or_rejected_operation rework event.
        if (finalBot && (cliRule || code !== 0)) emit({ ...env, source: 'flow', kind: 'rework.failed_or_rejected_operation', occurred_at: new Date(ended).toISOString(), outcome: 'failed_or_rejected_operation',
          correlation_id: correlation, parent_event_uid: uid, bot: finalBot, repo: a.pr ? a.repo : null, pr: a.pr, attribution: a.pr ? 'exact' : 'unknown',
          meta: { category: 'failed_or_rejected_operation', cause: cliRule ? 'ab_refused:' + cliRule : 'ab_exit_' + String(code), command: cmd, invocation_id: env.invocation_id ?? null } });
      } catch { /* never affect the exit */ }
    });
    return { uid };
  } catch {
    return null;
  }
}

// ── board mutations ─────────────────────────────────────────────────────
/** Lifecycle state a board-document op moves a card or item to (history is the ordered events per id). */
export const OP_TO_STATE: Record<string, string> = {
  raise: 'open', say: 'open', assistant: 'open', 'slack-draft': 'open', restore: 'open',
  answer: 'answered', 'already-answered': 'answered', 'note-pending': 'noted', clear: 'cleared', supersede: 'superseded',
  ask: 'asked', reply: 'replied', 'review-status': 'review_status',
};

/**
 * One board-document mutation (the metadata line bin/ab.mjs writes to ui_log: op, ids, counts; never text).
 * actor: AB_TELEMETRY_ACTOR when set (the board UI sets it when it runs ab), 'human' when o.by is 'app', else 'bot' (--bot / AGENT_BOT) or 'script'.
 * Emits one board_mutation event, kind card.<op>. Returns emit's result. Never throws.
 * @no-example writes a telemetry event
 */
export function boardOp(o: Record<string, unknown>, bot: string | null = null): boolean {
  try {
    const op = String(o.op ?? 'unknown');
    const actor = process.env.AB_TELEMETRY_ACTOR || (o.by === 'app' ? 'human' : null);
    const id = typeof o.id === 'string' ? o.id : null;
    const key = typeof o.key === 'string' ? o.key : null;
    const env = fromEnv();
    const a = attribute({ bot: bot ?? cliBot ?? env.bot, refs: [key, o.pr, o.group].filter(Boolean), conventionRefs: [id, key].filter(Boolean) });
    const meta: Record<string, unknown> = { op, card_id: id, item_key: key, to_state: OP_TO_STATE[op] ?? null, actor: actor ?? (a.bot ? 'bot' : 'script') };
    for (const k of ['by', 'live', 'kind', 'settled', 'healed', 'status', 'priority', 'edited', 'replace', 'dry', 'repeat_of', 'card_bot']) if (o[k] !== undefined && o[k] !== null) meta[k] = o[k];
    const metrics: Record<string, number> = {};
    for (const k of ['count', 'questions', 'recovered', 'missing', 'parked', 'milestones']) if (typeof o[k] === 'number') metrics[k] = o[k] as number;
    return emit({
      ...env, ...a, repo: a.pr ? a.repo : null, worktree: null, work_category: a.pr || a.ticket ? a.work_category : null,
      source: 'board_mutation', kind: `card.${op}`, outcome: 'ok', occurred_at: typeof o.at === 'string' ? o.at : undefined,
      trigger: actor === 'human' ? 'human' : null, meta, metrics,
    });
  } catch {
    return false;
  }
}
