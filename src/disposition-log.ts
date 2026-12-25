// Shadow logging of wake dispositions (PRD Workstream A; docs/disposition.md). At each wake choke point the board records, per logical event
// (one wake item, or an itemless wake), what src/disposition.ts WOULD decide next to what the legacy path actually DID. Shadow only: nothing
// here changes what wakes, when, or what it says. Every entry point catches everything and returns; a failure is one console line, never a
// thrown error, a skipped wake or a changed return value. The table is in the board DB (next to wake_outbox / bot_wake_log, in the same backups),
// created on first use (CREATE TABLE IF NOT EXISTS, additive), so ops/wake-bot.mjs, which opens board.db without the schema, works too.
// Stored: ids, keys, family, disposition, reason codes, versions, outcomes and times. Never a prompt, message body, code or secret.
import type { DatabaseSync } from 'node:sqlite';
import { loadDispositionModes, type DispositionMode, type DispositionModes } from './config.ts';
import { decideDisposition, DEFAULT_POLICY, familyOf, generationOf, idemKeyOf, isStaleGeneration, type Disposition, type DispositionPolicy, type Family, type Generation } from './disposition.ts';
import { eventOf, gatherState, type DispositionReads, type EventItem, type GatherExtra, type PreSnapshot } from './disposition-state.ts';
import { tx } from './board.ts';
import { emit } from './telemetry.ts';
import { continuationShadowFromWake } from './continuations.ts';

/**
 * Families with a real enforcement hook. EMPTY: nothing enforces yet, so AB_DISPOSITION_<FAMILY>=enforce is inert (logged as shadow, with
 * requested_mode 'enforce'). Adding a family here is the enforcement change and must come with its own hook at the choke point.
 */
export const ENFORCEMENT_HOOKS: ReadonlySet<Family> = new Set<Family>();

/**
 * The seams the shadow path calls through: tests replace one to prove a crash inside the new code never changes a wake.
 * @no-example a mutable seam object, not a function; exercised by test/disposition-shadow.test.ts
 */
export const dispositionSeams: { gather: typeof gatherState; decide: typeof decideDisposition; modes: () => DispositionModes; policy: () => DispositionPolicy } = {
  gather: gatherState, decide: decideDisposition, modes: () => loadDispositionModes(), policy: () => DEFAULT_POLICY,
};

/**
 * The durable-processing columns (PRD A4, src/disposition-queue.ts), added to wake_dispositions by ALTER TABLE ADD COLUMN when missing.
 * Rows written before them have proc_state NULL: log only, never processed.
 */
const DURABLE_COLUMNS: [string, string][] = [
  ['idem_key', 'TEXT'], ['generation', 'TEXT'], ['item_kind', 'TEXT'], ['sha', 'TEXT'], ['ev_status', 'TEXT'],
  ['proc_state', 'TEXT'], ['claim_token', 'TEXT'], ['claim_until', 'TEXT'], ['attempts', 'INTEGER NOT NULL DEFAULT 0'], ['next_try_at', 'TEXT'],
  ['deadline', 'TEXT'], ['last_error', 'TEXT'], ['resolution', 'TEXT'], ['resolved_at', 'TEXT'], ['state_seq', 'INTEGER NOT NULL DEFAULT 0'],
];

/**
 * Creates the wake_dispositions table and its indexes if missing, and adds the durable-processing columns (PRD A4) to an older table.
 * Additive and idempotent: safe on every open, on old and new DBs, from any process.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { ensureDispositionLog } from './disposition-log.ts';
 * const db = new DatabaseSync(':memory:');
 * ensureDispositionLog(db); ensureDispositionLog(db);
 * assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'wake_dispositions'").get());
 * assert.ok((db.prepare('PRAGMA table_info(wake_dispositions)').all() as { name: string }[]).some((c) => c.name === 'proc_state'));
 * ```
 */
export function ensureDispositionLog(db: DatabaseSync): void {
  ensureBaseTable(db);
  const have = new Set((db.prepare('PRAGMA table_info(wake_dispositions)').all() as { name: string }[]).map((c) => c.name));
  for (const [c, t] of DURABLE_COLUMNS) {
    if (have.has(c)) continue;
    try { db.exec(`ALTER TABLE wake_dispositions ADD COLUMN ${c} ${t}`); } catch (e) { if (!/duplicate column/i.test(String((e as Error)?.message))) throw e; }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS wake_dispositions_proc ON wake_dispositions (proc_state, next_try_at) WHERE proc_state IN ('pending', 'claimed', 'legacy_redeliver');
  CREATE INDEX IF NOT EXISTS wake_dispositions_idem ON wake_dispositions (idem_key);`);
}

function ensureBaseTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS wake_dispositions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL, work_item_id TEXT, family TEXT NOT NULL, disposition TEXT NOT NULL, reason TEXT NOT NULL,
    policy_version TEXT NOT NULL, state_version TEXT NOT NULL, dep_version TEXT,
    mode TEXT NOT NULL CHECK (mode IN ('shadow', 'enforced')), requested_mode TEXT NOT NULL,
    woke INTEGER, legacy TEXT NOT NULL, avoids_wake INTEGER NOT NULL, would_avoid INTEGER, defer_until TEXT, action TEXT, unknown TEXT,
    bot TEXT NOT NULL, task TEXT NOT NULL, event TEXT, pr TEXT, at TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 1,
    UNIQUE (event_id, state_version, task));
  CREATE INDEX IF NOT EXISTS wake_dispositions_item ON wake_dispositions (bot, work_item_id, id);
  CREATE INDEX IF NOT EXISTS wake_dispositions_at ON wake_dispositions (at);`);
}

/** What the wake choke point passes in: who, which trigger, and the items exactly as the legacy path holds them. */
export type ShadowInput = {
  db: DatabaseSync | null; task: string; bot: string; at: string; event: string | null; status?: string | null; items: EventItem[];
  /** The dedup key (src/bot-wake.ts wakeStateKey) per item key, so "already delivered, unchanged" is read before the legacy path writes it. */
  stateKeys?: Map<string, string>;
  extra?: GatherExtra;
};

type Pending = { input: ShadowInput & { db: DatabaseSync }; pre: Map<string, PreSnapshot>; modes: DispositionModes };

/** Per-item legacy outcome (why an item was left out) and the whole wake's outcome; filled in by the choke point as it goes. */
export type LegacyTrace = { outcome: string; items: Map<string, string>; bot?: string | null };

/**
 * Step 1, before the legacy path runs: a cheap snapshot of what the legacy send itself changes (the item's dedup key and wake target; two
 * indexed reads per item). Returns null (and the wake goes on untouched) when shadow is off, there is no DB, or anything fails.
 * @no-example reads the board DB; covered by test/disposition-shadow.test.ts
 */
export function shadowBegin(input: ShadowInput): Pending | null {
  try {
    if (!input.db) return null;
    const modes = dispositionSeams.modes();
    if (!modes.enabled) return null;
    const db = input.db;
    const pre = new Map<string, PreSnapshot>();
    const keyRow = db.prepare('SELECT state FROM wake_state_keys WHERE state_key = ?');
    const target = db.prepare('SELECT state, woken_at, retries FROM wake_targets WHERE lower(bot) = ? AND item_key = ? ORDER BY woken_at LIMIT 1');
    for (const i of input.items) {
      const sk = input.stateKeys?.get(i.key);
      let delivered: boolean | null = null, t: PreSnapshot['target'] = null;
      try { delivered = sk ? (keyRow.get(sk) as { state: string } | undefined)?.state === 'delivered' : null; } catch { /* table missing: unknown */ }
      try { t = (target.get(input.bot.toLowerCase(), i.key) as PreSnapshot['target']) ?? null; } catch { /* unknown */ }
      pre.set(i.key, { delivered, target: t });
    }
    return { input: { ...input, db }, pre, modes };
  } catch (e) {
    console.error('disposition shadow: begin failed (wake unaffected): ' + String((e as Error)?.message ?? e).slice(0, 200));
    return null;
  }
}

const ok = (woke: boolean | null | undefined): number | null => (woke === true ? 1 : woke === false ? 0 : null);

/**
 * Step 2, after the legacy path returned (or threw): decides each event from current state and writes one row per logical event. Never throws.
 * `woke` is whether the legacy path actually delivered a wake for the item (null while it is held for a burst; settled by settleHeldDispositions).
 * @no-example writes the board DB; covered by test/disposition-shadow.test.ts
 */
export function shadowFinish(p: Pending | null, legacy: LegacyTrace, woke: boolean | null | undefined): Disposition[] {
  if (!p) return [];
  try {
    const { input, pre, modes } = p;
    const db = input.db;
    ensureDispositionLog(db);
    const policy = dispositionSeams.policy();
    const reads: DispositionReads = {};
    const bot = String(legacy.bot ?? input.bot ?? '').toLowerCase() || 'unknown';
    const items: (EventItem | null)[] = input.items.length ? input.items : [null];
    const out: Disposition[] = [];
    const ins = db.prepare(`INSERT INTO wake_dispositions (event_id, work_item_id, family, disposition, reason, policy_version, state_version, dep_version, mode, requested_mode,
      woke, legacy, avoids_wake, would_avoid, defer_until, action, unknown, bot, task, event, pr, at,
      idem_key, generation, item_kind, sha, ev_status, proc_state, next_try_at, deadline, resolution, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'shadow', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (event_id, state_version, task) DO UPDATE SET seen = seen + 1 RETURNING id, seen`);
    for (const item of items) {
      try {
        const ev = eventOf({ task: input.task, bot, at: input.at, event: input.event, status: input.status ?? null }, item);
        const family = familyOf(ev);
        const requested: DispositionMode = modes.families[family] ?? 'shadow';
        if (requested === 'off') continue;
        const state = dispositionSeams.gather(db, ev, policy, { pre: item ? pre.get(item.key) ?? null : null, reads, extra: input.extra });
        const d = dispositionSeams.decide(ev, state, policy);
        const itemOutcome = item ? legacy.items.get(item.key) : undefined;
        const w = itemOutcome ? 0 : ok(woke);
        const gen = generationOf(ev, state);
        const generation = gen.event ?? gen.current;
        const idem = idemKeyOf(d.eventId, d.workItemId, generation);
        const res = tx(db, () => {
          const life = admitLifecycle(db, { d, idem, gen, woke: w, at: input.at, policy });
          const r = ins.get(d.eventId, d.workItemId, d.family, d.disposition, d.reason, d.policyVersion, d.stateVersion, state.reminder?.dependency ?? null, requested,
            w, itemOutcome ?? legacy.outcome, d.avoidsWake ? 1 : 0, w === null ? null : d.avoidsWake && w === 1 ? 1 : 0, d.deferUntil, d.action,
            state.unknown?.length ? JSON.stringify([...new Set(state.unknown)].slice(0, 12)) : null, bot, input.task, input.event, item?.pr ?? null, input.at,
            idem, generation, ev.itemKind, ev.sha, ev.status, life.proc_state, life.next_try_at, life.deadline, life.resolution, life.resolved_at) as { id: number; seen: number } | undefined;
          // A newer generation of the item makes its older pending rows moot (resolved, no side effect); a stale event touches nothing.
          if (r && r.seen === 1 && life.proc_state !== 'stale' && gen.current && d.workItemId) supersedeOlder(db, { bot, family: d.family, workItemId: d.workItemId, current: gen.current, at: input.at, keepId: r.id });
          return { r, life };
        });
        // Telemetry (PRD section 5): one event per NEW row, after the commit, into the telemetry events table the hourly export carries.
        if (res.r && res.r.seen === 1) emitDisposition({ id: res.r.id, d, requested, woke: w, legacy: itemOutcome ?? legacy.outcome, bot, task: input.task, pr: item?.pr ?? null, sha: ev.sha, at: input.at, procState: res.life.proc_state, generation });
        out.push(d);
        // PRD A3 (shadow): a Claude run's wake also records what its registered continuation WOULD run. After the legacy send, own try/catch.
        if (d.family === 'claude_lifecycle') continuationShadowFromWake(db, { workItemId: d.workItemId, status: ev.status, at: input.at });
      } catch (e) {
        console.error('disposition shadow: one event not logged (wake unaffected): ' + String((e as Error)?.message ?? e).slice(0, 200));
      }
    }
    return out;
  } catch (e) {
    console.error('disposition shadow: finish failed (wake unaffected): ' + String((e as Error)?.message ?? e).slice(0, 200));
    return [];
  }
}

/**
 * Records events the legacy path already suppressed or deferred on its own (e.g. a review push proven a no-op, or held while QA reviews), so the
 * shadow numbers include them. One call = begin + finish with woke false. Never throws.
 * @no-example writes the board DB; covered by test/disposition-shadow.test.ts
 */
export function shadowLegacySkip(input: ShadowInput, outcome: string): void {
  shadowFinish(shadowBegin(input), { outcome, items: new Map() }, false);
}

/**
 * A held (burst) wake left the outbox: its rows, logged with woke NULL and legacy 'held', get the real outcome (1 sent, 0 dropped). Never throws.
 * @no-example writes the board DB; covered by test/disposition-shadow.test.ts
 */
export function settleHeldDispositions(db: DatabaseSync, bot: string, itemKeys: string[], woke: boolean, at: string): void {
  try {
    if (!itemKeys.length || !dispositionSeams.modes().enabled) return;
    ensureDispositionLog(db);
    const up = db.prepare("UPDATE wake_dispositions SET woke = ?, would_avoid = CASE WHEN ? = 1 THEN avoids_wake ELSE 0 END, legacy = legacy || ? WHERE bot = ? AND work_item_id = ? AND woke IS NULL AND legacy = 'held' AND at <= ?");
    for (const k of new Set(itemKeys)) up.run(woke ? 1 : 0, woke ? 1 : 0, woke ? ':sent' : ':dropped', bot.toLowerCase(), k, at);
  } catch (e) {
    console.error('disposition shadow: could not settle held rows (wake unaffected): ' + String((e as Error)?.message ?? e).slice(0, 200));
  }
}

// ── Durable lifecycle at admission (PRD A4; processing is src/disposition-queue.ts) ───────────────────────────────────────────────────────

/** A row's processing state. pending / claimed / legacy_redeliver are open; everything else is settled. NULL = a row from before A4 (log only). */
export const PROC_STATES = ['pending', 'claimed', 'done', 'escalated', 'duplicate', 'stale', 'superseded', 'legacy', 'legacy_redeliver', 'failed'] as const;
export type ProcState = (typeof PROC_STATES)[number];
/** How soon an open (non-DEFER) row is looked at again. */
export const PENDING_RECHECK_MS = 10 * 60_000;
/** An ESCALATE the legacy path did not deliver must be delivered by then, or the watchdog reports it. */
export const ESCALATION_DEADLINE_MS = 30 * 60_000;
/** SUPPRESS reasons whose obligation is still open (someone is on it, not done): the row stays pending until resolved or its deadline. */
const OPEN_SUPPRESS = new Set<string>(['reminder_in_progress']);

export type Lifecycle = { proc_state: ProcState; next_try_at: string | null; deadline: string | null; resolution: string | null; resolved_at: string | null };
const plusMs = (iso: string, ms: number): string | null => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t + ms).toISOString() : null; };

/**
 * The processing state a NEW disposition row starts in. Read-only (it never writes). Stale generation (an older head / episode than the
 * board holds now) is `stale`; an event whose idempotency key already has a row is a `duplicate` (no second pending item, no second side
 * effect); DEFER and open SUPPRESS rows are `pending` with a durable deadline; an ESCALATE is `escalated` once the legacy path delivered it,
 * else `pending` until it is; everything else is `done` (the legacy path handled it).
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { admitLifecycle, ensureDispositionLog } from './disposition-log.ts';
 * import { DEFAULT_POLICY } from './disposition.ts';
 * const db = new DatabaseSync(':memory:'); ensureDispositionLog(db);
 * const d = { disposition: 'DEFER', reason: 'ci_pending', deferUntil: '2026-12-25T12:10:00.000Z' } as any;
 * const at = '2026-12-25T12:00:00.000Z';
 * assert.equal(admitLifecycle(db, { d, idem: 'k', gen: { event: null, current: null }, woke: 1, at, policy: DEFAULT_POLICY }).proc_state, 'pending');
 * assert.equal(admitLifecycle(db, { d, idem: 'k', gen: { event: 'a'.repeat(40), current: 'b'.repeat(40) }, woke: 1, at, policy: DEFAULT_POLICY }).proc_state, 'stale');
 * assert.equal(admitLifecycle(db, { d: { disposition: 'ESCALATE', reason: 'ci_head_changed' } as any, idem: 'k2', gen: { event: null, current: null }, woke: 1, at, policy: DEFAULT_POLICY }).proc_state, 'escalated');
 * ```
 */
export function admitLifecycle(db: DatabaseSync, a: { d: Pick<Disposition, 'disposition' | 'reason' | 'deferUntil'>; idem: string; gen: Generation; woke: number | null; at: string; policy: DispositionPolicy }): Lifecycle {
  const settled = (proc_state: ProcState, resolution: string): Lifecycle => ({ proc_state, next_try_at: null, deadline: null, resolution, resolved_at: a.at });
  const open = (next: string | null, deadline: string | null): Lifecycle => ({ proc_state: 'pending', next_try_at: next, deadline, resolution: null, resolved_at: null });
  if (isStaleGeneration(a.gen)) return settled('stale', 'stale_generation');
  const dup = db.prepare("SELECT id FROM wake_dispositions WHERE idem_key = ? AND proc_state IS NOT NULL AND proc_state NOT IN ('duplicate', 'stale') ORDER BY id LIMIT 1").get(a.idem) as { id: number } | undefined;
  if (dup) return settled('duplicate', 'duplicate_of:' + dup.id);
  const d = a.d;
  if (d.disposition === 'DEFER') return open(d.deferUntil, d.deferUntil);
  if (d.disposition === 'SUPPRESS' && OPEN_SUPPRESS.has(d.reason)) return open(plusMs(a.at, PENDING_RECHECK_MS), plusMs(a.at, a.policy.reminderDeadlineMs));
  if (d.disposition === 'ESCALATE') return a.woke === 1 ? settled('escalated', 'escalated:legacy_delivered') : open(plusMs(a.at, PENDING_RECHECK_MS), plusMs(a.at, ESCALATION_DEADLINE_MS));
  return settled('done', d.disposition === 'EXECUTE' ? 'executed:legacy' : 'suppressed:' + d.reason);
}

/** Older-generation open rows of the same item become `superseded` (no side effect). A claim on one loses its compare-and-set (state_seq moves). */
function supersedeOlder(db: DatabaseSync, a: { bot: string; family: string; workItemId: string; current: string; at: string; keepId: number }): void {
  const rows = db.prepare("SELECT id, generation FROM wake_dispositions WHERE bot = ? AND work_item_id = ? AND family = ? AND id != ? AND proc_state IN ('pending', 'claimed') AND generation IS NOT NULL")
    .all(a.bot, a.workItemId, a.family, a.keepId) as { id: number; generation: string }[];
  const up = db.prepare("UPDATE wake_dispositions SET proc_state = 'superseded', resolution = ?, resolved_at = ?, claim_token = NULL, claim_until = NULL, state_seq = state_seq + 1 WHERE id = ? AND proc_state IN ('pending', 'claimed')");
  for (const r of rows) if (isStaleGeneration({ event: r.generation, current: a.current })) up.run('superseded_by:' + a.keepId, a.at, r.id);
}

/** One telemetry event per new disposition row (source 'disposition'): ids, codes, versions and outcomes only. Never throws. */
function emitDisposition(a: { id: number; d: Disposition; requested: DispositionMode; woke: number | null; legacy: string; bot: string; task: string; pr: string | null; sha: string | null; at: string; procState: ProcState; generation: string | null }): void {
  try {
    emit({
      event_uid: `disposition:${a.d.eventId}:${a.d.stateVersion}:${a.task}`, occurred_at: a.at, source: 'disposition', kind: 'wake.disposition', outcome: a.d.disposition,
      bot: a.bot, trigger: a.task, pr: a.pr, sha: a.sha, correlation_id: a.d.eventId, value_kind: 'estimated',
      metrics: { avoids_wake: a.d.avoidsWake ? 1 : 0, ...(a.woke === null ? {} : { woke: a.woke, would_avoid: a.d.avoidsWake && a.woke === 1 ? 1 : 0 }) },
      meta: { family: a.d.family, disposition: a.d.disposition, reason: a.d.reason, policy_version: a.d.policyVersion, event_id: a.d.eventId, work_item_id: a.d.workItemId,
        state_version: a.d.stateVersion, mode: 'shadow', requested_mode: a.requested, legacy: a.legacy, proc_state: a.procState, generation: a.generation, row_id: a.id },
    });
  } catch { /* telemetry never affects a wake */ }
}
