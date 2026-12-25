// Shadow logging of wake dispositions (PRD Workstream A; docs/disposition.md). At each wake choke point the board records, per logical event
// (one wake item, or an itemless wake), what src/disposition.ts WOULD decide next to what the legacy path actually DID. Shadow only: nothing
// here changes what wakes, when, or what it says. Every entry point catches everything and returns; a failure is one console line, never a
// thrown error, a skipped wake or a changed return value. The table is in the board DB (next to wake_outbox / bot_wake_log, in the same backups),
// created on first use (CREATE TABLE IF NOT EXISTS, additive), so ops/wake-bot.mjs, which opens board.db without the schema, works too.
// Stored: ids, keys, family, disposition, reason codes, versions, outcomes and times. Never a prompt, message body, code or secret.
import type { DatabaseSync } from 'node:sqlite';
import { loadDispositionModes, type DispositionMode, type DispositionModes } from './config.ts';
import { decideDisposition, DEFAULT_POLICY, familyOf, type Disposition, type DispositionPolicy, type Family } from './disposition.ts';
import { eventOf, gatherState, type DispositionReads, type EventItem, type GatherExtra, type PreSnapshot } from './disposition-state.ts';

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
 * Creates the wake_dispositions table and its indexes if missing. Additive and idempotent: safe on every open, on old and new DBs.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { ensureDispositionLog } from './disposition-log.ts';
 * const db = new DatabaseSync(':memory:');
 * ensureDispositionLog(db); ensureDispositionLog(db);
 * assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'wake_dispositions'").get());
 * ```
 */
export function ensureDispositionLog(db: DatabaseSync): void {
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
      woke, legacy, avoids_wake, would_avoid, defer_until, action, unknown, bot, task, event, pr, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'shadow', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (event_id, state_version, task) DO UPDATE SET seen = seen + 1`);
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
        ins.run(d.eventId, d.workItemId, d.family, d.disposition, d.reason, d.policyVersion, d.stateVersion, state.reminder?.dependency ?? null, requested,
          w, itemOutcome ?? legacy.outcome, d.avoidsWake ? 1 : 0, w === null ? null : d.avoidsWake && w === 1 ? 1 : 0, d.deferUntil, d.action,
          state.unknown?.length ? JSON.stringify([...new Set(state.unknown)].slice(0, 12)) : null, bot, input.task, input.event, item?.pr ?? null, input.at);
        out.push(d);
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
