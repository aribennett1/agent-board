import type { DatabaseSync } from 'node:sqlite';

// Task-scoped session registry (Workstream B3, docs/session-routing.md). One row per session generation of one role on one canonical
// work item ("rows-backend#2095", "decision:<card id>", "ticket:ROWS-1"). Additive and idempotent: CREATE TABLE IF NOT EXISTS only, nothing
// existing changes, and dropping the tables loses only this history. At most one ACTIVE session per role + work item, enforced by a partial
// unique index (so a claim is atomic across processes and safe across a restart: the row is the claim). Retired rows are kept as history.
// A late callback (a job that finishes after its session was retired) is routed by job id or work item to whatever session is active now,
// never to the retired session id it started under.

type Json = Record<string, any>;

export type SessionStatus = 'active' | 'retired' | 'shadow';
export type ContextState = 'measured' | 'stale' | 'unknown';

export type TaskSession = {
  id: number;
  role: string;
  work_item: string;
  generation: number;
  scope: string;
  runtime_session_id: string | null;
  status: SessionStatus;
  routing_owner: string;
  created_at: string;
  last_activity_at: string;
  retired_at: string | null;
  retire_reason: string | null;
  context_tokens: number | null;
  context_measured_at: string | null;
  context_state: ContextState;
  active_jobs: string[];
  checkpoint_ref: number | null;
  pending: { decisions: string[]; dependencies: string[] };
  escalated_at: string | null;
};

/**
 * Create the registry tables (idempotent; safe on every open).
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * ensureSessionRegistry(db)
 * ensureSessionRegistry(db)
 * const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'task_session%' ORDER BY name").all().map((r) => r.name)
 * assert.deepEqual(names, ['task_session_checkpoints', 'task_session_jobs', 'task_sessions'])
 * ```
 */
export function ensureSessionRegistry(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS task_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    role TEXT NOT NULL,
    work_item TEXT NOT NULL,
    generation INTEGER NOT NULL,
    runtime_session_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('active','retired','shadow')),
    routing_owner TEXT NOT NULL DEFAULT 'session',
    created_at TEXT NOT NULL,
    last_activity_at TEXT NOT NULL,
    retired_at TEXT,
    retire_reason TEXT,
    context_tokens INTEGER,
    context_measured_at TEXT,
    context_state TEXT NOT NULL DEFAULT 'unknown',
    active_jobs TEXT NOT NULL DEFAULT '[]',
    checkpoint_ref INTEGER,
    pending TEXT NOT NULL DEFAULT '{"decisions":[],"dependencies":[]}',
    escalated_at TEXT,
    UNIQUE (role, work_item, generation));
  CREATE UNIQUE INDEX IF NOT EXISTS task_sessions_one_active ON task_sessions(role, work_item) WHERE status = 'active';
  CREATE INDEX IF NOT EXISTS task_sessions_runtime ON task_sessions(runtime_session_id);
  CREATE TABLE IF NOT EXISTS task_session_jobs (
    job_id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    work_item TEXT NOT NULL,
    session_id INTEGER NOT NULL,
    added_at TEXT NOT NULL,
    done_at TEXT);
  CREATE TABLE IF NOT EXISTS task_session_checkpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    work_item TEXT NOT NULL,
    created_at TEXT NOT NULL,
    valid INTEGER NOT NULL,
    missing TEXT NOT NULL DEFAULT '[]',
    json TEXT NOT NULL);`);
}

/**
 * The session scope string: role, canonical work item and generation.
 * @example
 * ```ts
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * assert.equal(scopeOf('Planner', 'decision:planner-x-1', 2), 'Planner|decision:planner-x-1|g2')
 * ```
 */
export const scopeOf = (role: string, workItem: string, generation: number): string => `${role}|${workItem}|g${generation}`;

const COLS = 'id, role, work_item, generation, runtime_session_id, status, routing_owner, created_at, last_activity_at, retired_at, retire_reason, context_tokens, context_measured_at, context_state, active_jobs, checkpoint_ref, pending, escalated_at';
const parse = (v: unknown, dflt: any): any => { try { return typeof v === 'string' ? JSON.parse(v) : dflt; } catch { return dflt; } };
function rowOf(r: Json | undefined): TaskSession | null {
  if (!r) return null;
  const pending = parse(r.pending, {});
  return {
    ...(r as TaskSession), scope: scopeOf(r.role, r.work_item, r.generation), active_jobs: parse(r.active_jobs, []),
    pending: { decisions: Array.isArray(pending.decisions) ? pending.decisions : [], dependencies: Array.isArray(pending.dependencies) ? pending.dependencies : [] },
  };
}

/**
 * The active session for a role on a work item, or null.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * assert.equal(activeSession(db, 'Planner', 'decision:a'), null)
 * claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * assert.equal(activeSession(db, 'Planner', 'decision:a')?.generation, 1)
 * ```
 */
export function activeSession(db: DatabaseSync, role: string, workItem: string): TaskSession | null {
  ensureSessionRegistry(db);
  return rowOf(db.prepare(`SELECT ${COLS} FROM task_sessions WHERE role = ? AND work_item = ? AND status = 'active'`).get(role, workItem) as Json | undefined);
}

/**
 * One session by row id, any status.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const c = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * assert.equal(sessionById(db, c.session.id)?.status, 'active')
 * ```
 */
export function sessionById(db: DatabaseSync, id: number): TaskSession | null {
  ensureSessionRegistry(db);
  return rowOf(db.prepare(`SELECT ${COLS} FROM task_sessions WHERE id = ?`).get(id) as Json | undefined);
}

/**
 * Every generation for a role on a work item, oldest first (shadow rows included).
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const a = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * retireSession(db, a.session.id, { reason: 'handoff', at: '2026-12-25T10:05:00.000Z' })
 * claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:06:00.000Z' })
 * assert.deepEqual(sessionHistory(db, 'Planner', 'decision:a').map((s) => [s.generation, s.status]), [[1, 'retired'], [2, 'active']])
 * ```
 */
export function sessionHistory(db: DatabaseSync, role: string, workItem: string): TaskSession[] {
  ensureSessionRegistry(db);
  return (db.prepare(`SELECT ${COLS} FROM task_sessions WHERE role = ? AND work_item = ? ORDER BY generation, id`).all(role, workItem) as Json[]).map((r) => rowOf(r)!);
}

export type Claim = { session: TaskSession; claimed: boolean };

/**
 * Claim the one active session for role + work item. Atomic: a single INSERT ... SELECT that the partial unique index refuses when another
 * process already holds an active claim; the loser reads and returns the holder with claimed false. Re-running after a restart returns the
 * same row (claimed false): the row is the claim, nothing is in memory.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const a = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * const b = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:01.000Z' })
 * assert.deepEqual([a.claimed, b.claimed, a.session.id === b.session.id, a.session.scope], [true, false, true, 'Planner|decision:a|g1'])
 * ```
 */
export function claimSession(db: DatabaseSync, c: { role: string; workItem: string; at: string; routingOwner?: string; checkpointRef?: number | null; jobs?: string[] }): Claim {
  ensureSessionRegistry(db);
  return immediate(db, () => {
    const r = db.prepare(`INSERT OR IGNORE INTO task_sessions (role, work_item, generation, status, routing_owner, created_at, last_activity_at, checkpoint_ref, active_jobs)
      SELECT ?1, ?2, coalesce(max(generation), 0) + 1, 'active', ?3, ?4, ?4, ?5, ?6 FROM task_sessions WHERE role = ?1 AND work_item = ?2`)
      .run(c.role, c.workItem, c.routingOwner ?? 'session', c.at, c.checkpointRef ?? null, JSON.stringify(c.jobs ?? []));
    const s = activeSession(db, c.role, c.workItem);
    if (!s) throw new Error(`session claim for ${c.role} on ${c.workItem} left no active row`);
    return { session: s, claimed: r.changes > 0 && Number(r.lastInsertRowid) === s.id };
  });
}

/** Run fn in a BEGIN IMMEDIATE transaction (the write lock is taken up front, so a concurrent writer waits on busy_timeout instead of
 * failing on a stale WAL snapshot), or inside the caller's transaction when one is open. */
function immediate<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    throw e;
  }
}

/**
 * Record what a shadow pass saw (no claim): one 'shadow' row per role + work item (generation 0), updated in place. It never takes the
 * active slot, so shadow history never blocks a real claim later.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * observeShadow(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z', context: { tokens: 90000, measured_at: '2026-12-25T09:59:00.000Z', state: 'measured' } })
 * observeShadow(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:01:00.000Z', context: { tokens: 91000, measured_at: '2026-12-25T10:00:30.000Z', state: 'measured' } })
 * const h = sessionHistory(db, 'Planner', 'decision:a')
 * assert.deepEqual(h.map((s) => [s.status, s.generation, s.context_tokens]), [['shadow', 0, 91000]])
 * ```
 */
export function observeShadow(db: DatabaseSync, o: { role: string; workItem: string; at: string; context: { tokens: number | null; measured_at: string | null; state: ContextState } }): void {
  ensureSessionRegistry(db);
  db.prepare(`INSERT INTO task_sessions (role, work_item, generation, status, routing_owner, created_at, last_activity_at, context_tokens, context_measured_at, context_state)
    VALUES (?1, ?2, 0, 'shadow', 'main', ?3, ?3, ?4, ?5, ?6)
    ON CONFLICT(role, work_item, generation) DO UPDATE SET last_activity_at = excluded.last_activity_at, context_tokens = excluded.context_tokens,
      context_measured_at = excluded.context_measured_at, context_state = excluded.context_state`)
    .run(o.role, o.workItem, o.at, o.context.tokens, o.context.measured_at, o.context.state);
}

/**
 * Note activity on a session and, when known, the runtime session id (a routine run's id is only known once it reports).
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * touchSession(db, session.id, { at: '2026-12-25T10:02:00.000Z', runtimeSessionId: 'conv-1' })
 * assert.deepEqual([sessionById(db, session.id)?.runtime_session_id, sessionById(db, session.id)?.last_activity_at], ['conv-1', '2026-12-25T10:02:00.000Z'])
 * ```
 */
export function touchSession(db: DatabaseSync, id: number, t: { at: string; runtimeSessionId?: string | null }): void {
  ensureSessionRegistry(db);
  db.prepare("UPDATE task_sessions SET last_activity_at = max(last_activity_at, ?), runtime_session_id = coalesce(?, runtime_session_id) WHERE id = ? AND status <> 'retired'")
    .run(t.at, t.runtimeSessionId ?? null, id);
}

/**
 * Store the latest context measurement on a session.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * setSessionContext(db, session.id, { tokens: 80000, measured_at: '2026-12-25T10:01:00.000Z', state: 'measured' })
 * assert.equal(sessionById(db, session.id)?.context_tokens, 80000)
 * ```
 */
export function setSessionContext(db: DatabaseSync, id: number, m: { tokens: number | null; measured_at: string | null; state: ContextState }): void {
  ensureSessionRegistry(db);
  db.prepare('UPDATE task_sessions SET context_tokens = ?, context_measured_at = ?, context_state = ? WHERE id = ?').run(m.tokens, m.measured_at, m.state, id);
}

/**
 * Replace a session's pending decisions (card ids waiting on Eric) and dependencies (anything else it waits on).
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * setPending(db, session.id, { decisions: ['planner-b'], dependencies: [] })
 * assert.deepEqual(sessionById(db, session.id)?.pending, { decisions: ['planner-b'], dependencies: [] })
 * ```
 */
export function setPending(db: DatabaseSync, id: number, p: { decisions: string[]; dependencies: string[] }): void {
  ensureSessionRegistry(db);
  db.prepare('UPDATE task_sessions SET pending = ? WHERE id = ?').run(JSON.stringify({ decisions: [...p.decisions].sort(), dependencies: [...p.dependencies].sort() }), id);
}

/**
 * Attach a job (a background run whose result arrives later) to the session; the job row remembers role + work item for late callbacks.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * attachJob(db, session.id, 'job-1', '2026-12-25T10:01:00.000Z')
 * assert.deepEqual(sessionById(db, session.id)?.active_jobs, ['job-1'])
 * ```
 */
export function attachJob(db: DatabaseSync, sessionId: number, jobId: string, at: string): void {
  ensureSessionRegistry(db);
  const s = sessionById(db, sessionId);
  if (!s || s.status !== 'active') throw new Error(`session ${sessionId} is not active`);
  db.prepare('INSERT INTO task_session_jobs (job_id, role, work_item, session_id, added_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(job_id) DO UPDATE SET session_id = excluded.session_id')
    .run(jobId, s.role, s.work_item, s.id, at);
  if (!s.active_jobs.includes(jobId)) db.prepare('UPDATE task_sessions SET active_jobs = ? WHERE id = ?').run(JSON.stringify([...s.active_jobs, jobId].sort()), s.id);
}

/**
 * Mark a job done and drop it from whichever session holds it now.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * attachJob(db, session.id, 'job-1', '2026-12-25T10:01:00.000Z')
 * completeJob(db, 'job-1', '2026-12-25T10:02:00.000Z')
 * assert.deepEqual(sessionById(db, session.id)?.active_jobs, [])
 * ```
 */
export function completeJob(db: DatabaseSync, jobId: string, at: string): void {
  ensureSessionRegistry(db);
  const j = db.prepare('SELECT session_id FROM task_session_jobs WHERE job_id = ?').get(jobId) as { session_id: number } | undefined;
  db.prepare('UPDATE task_session_jobs SET done_at = coalesce(done_at, ?) WHERE job_id = ?').run(at, jobId);
  if (!j) return;
  const s = sessionById(db, j.session_id);
  if (s) db.prepare('UPDATE task_sessions SET active_jobs = ? WHERE id = ?').run(JSON.stringify(s.active_jobs.filter((x) => x !== jobId)), s.id);
}

export type RetireResult = { ok: true } | { ok: false; blockers: string[] };

/**
 * Retire a session, only once its pending work is reconciled: no open job and no pending decision or dependency. Otherwise nothing changes
 * and the blockers are returned. A retired row is kept (history), never deleted.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * attachJob(db, session.id, 'job-1', '2026-12-25T10:01:00.000Z')
 * assert.deepEqual(retireSession(db, session.id, { reason: 'handoff', at: '2026-12-25T10:02:00.000Z' }), { ok: false, blockers: ['job:job-1'] })
 * completeJob(db, 'job-1', '2026-12-25T10:03:00.000Z')
 * assert.deepEqual(retireSession(db, session.id, { reason: 'handoff', at: '2026-12-25T10:04:00.000Z' }), { ok: true })
 * ```
 */
export function retireSession(db: DatabaseSync, id: number, r: { reason: string; at: string }): RetireResult {
  ensureSessionRegistry(db);
  const s = sessionById(db, id);
  if (!s) return { ok: false, blockers: ['missing'] };
  if (s.status === 'retired') return { ok: true };
  const open = (db.prepare('SELECT job_id FROM task_session_jobs WHERE session_id = ? AND done_at IS NULL ORDER BY job_id').all(id) as { job_id: string }[]).map((j) => j.job_id);
  const blockers = [...new Set([...open, ...s.active_jobs])].sort().map((j) => 'job:' + j)
    .concat(s.pending.decisions.map((d) => 'decision:' + d), s.pending.dependencies.map((d) => 'dependency:' + d));
  if (blockers.length) return { ok: false, blockers };
  db.prepare("UPDATE task_sessions SET status = 'retired', retired_at = ?, retire_reason = ? WHERE id = ? AND status = 'active'").run(r.at, r.reason, id);
  return { ok: true };
}

/**
 * Hand an active session to its next generation (rotation, after a valid checkpoint): its open jobs and pending items move to the new row,
 * then the old row is retired; one transaction, so a crash leaves either the old owner or the new one, never both or neither.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * attachJob(db, session.id, 'job-1', '2026-12-25T10:01:00.000Z')
 * const next = handOver(db, session.id, { at: '2026-12-25T10:05:00.000Z', checkpointRef: 7, reason: 'rotate:over_soft' })
 * assert.deepEqual([next.generation, next.active_jobs, next.checkpoint_ref, sessionById(db, session.id)?.status], [2, ['job-1'], 7, 'retired'])
 * ```
 */
export function handOver(db: DatabaseSync, id: number, h: { at: string; checkpointRef: number; reason: string }): TaskSession {
  ensureSessionRegistry(db);
  return immediate(db, () => {
    const s = sessionById(db, id);
    if (!s || s.status !== 'active') throw new Error(`session ${id} is not active`);
    db.prepare("UPDATE task_sessions SET status = 'retired', retired_at = ?, retire_reason = ? WHERE id = ?").run(h.at, h.reason, id);
    const next = claimSession(db, { role: s.role, workItem: s.work_item, at: h.at, checkpointRef: h.checkpointRef, jobs: s.active_jobs, routingOwner: s.routing_owner });
    db.prepare('UPDATE task_sessions SET pending = ? WHERE id = ?').run(JSON.stringify(s.pending), next.session.id);
    db.prepare('UPDATE task_session_jobs SET session_id = ? WHERE session_id = ? AND done_at IS NULL').run(next.session.id, id);
    return sessionById(db, next.session.id)!;
  });
}

/**
 * Mark a session escalated (a failed checkpoint). Returns true only the first time, so a caller escalates once and never loops.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * assert.deepEqual([markEscalated(db, session.id, '2026-12-25T10:01:00.000Z'), markEscalated(db, session.id, '2026-12-25T10:02:00.000Z')], [true, false])
 * ```
 */
export function markEscalated(db: DatabaseSync, id: number, at: string): boolean {
  ensureSessionRegistry(db);
  return db.prepare('UPDATE task_sessions SET escalated_at = ? WHERE id = ? AND escalated_at IS NULL').run(at, id).changes > 0;
}

export type CallbackRoute = { session: TaskSession | null; work_item: string | null; via: 'job' | 'work_item' | 'none' };

/**
 * Where a late callback goes: the job's recorded work item (else the given one), then the session ACTIVE on it now. A retired session is
 * never returned; with no active session the callback goes to the bot's main session (session null), as today.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, handOver, markEscalated, observeShadow, retireSession, routeCallback, scopeOf, sessionById, sessionHistory, setPending, setSessionContext, touchSession } from './session-registry.ts'
 * const db = new DatabaseSync(':memory:')
 * const a = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * attachJob(db, a.session.id, 'job-1', '2026-12-25T10:01:00.000Z')
 * completeJob(db, 'job-1', '2026-12-25T10:02:00.000Z')
 * retireSession(db, a.session.id, { reason: 'handoff', at: '2026-12-25T10:03:00.000Z' })
 * assert.deepEqual(routeCallback(db, { role: 'Planner', jobId: 'job-1' }), { session: null, work_item: 'decision:a', via: 'job' })
 * ```
 */
export function routeCallback(db: DatabaseSync, c: { role: string; jobId?: string | null; workItem?: string | null }): CallbackRoute {
  ensureSessionRegistry(db);
  const j = c.jobId ? db.prepare('SELECT work_item FROM task_session_jobs WHERE job_id = ? AND role = ?').get(c.jobId, c.role) as { work_item: string } | undefined : undefined;
  const item = j?.work_item ?? c.workItem ?? null;
  if (!item) return { session: null, work_item: null, via: 'none' };
  return { session: activeSession(db, c.role, item), work_item: item, via: j ? 'job' : 'work_item' };
}
