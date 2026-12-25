// Disposition telemetry (PRD "Deterministic Agent Efficiency" section 5, Workstream A; docs/telemetry.md "Wake dispositions").
// Everything here writes to the EXISTING telemetry `events` table through emit(), which the hourly eric-skills export already carries
// (its `events` allow-list is every column), so no new store, table or exporter change. Ids, codes, versions, counts and times only:
// never a prompt, payload, message body, code, URL or secret. Every function catches everything; nothing here can block or delay a wake
// (every call site runs after the legacy send returned).
//
// Event kinds (source 'disposition'):
//   wake.disposition      one per new wake_dispositions row (item level; written by src/disposition-log.ts with the fields from dispositionFields)
//   disposition.wake      one per wake attempt that wrote a new row: the WAKE-level estimate (avoided_wakes_est), the only avoided-wake counter
//   disposition.continuation  a continuation outcome recorded for a disposition (setContinuationOutcome)
//   disposition.failure   Workstream A route / processing failures (log_failed, process_error, claim_interrupted, retries_exhausted)
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { emit, prOf, ticketOf } from './telemetry.ts';

/** Legacy outcomes that mean the wake could not be routed to the bot (a route failure), as recorded in wake_dispositions.legacy. */
export const ROUTE_FAILURES: ReadonlySet<string> = new Set(['not_sent', 'error', 'unprovable_key']);
/** Failure kinds a `disposition.failure` event may carry. */
export const FAILURE_KINDS = ['log_failed', 'process_error', 'claim_interrupted', 'retries_exhausted'] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];
/**
 * Suggested continuation outcomes (assignment 3, the continuation registry, owns the final list). Any lower-case token is accepted so the
 * registry can add its own; free text is refused (CONTINUATION_TOKEN).
 */
export const CONTINUATION_OUTCOMES = ['ran', 'succeeded', 'failed', 'retry_scheduled', 'retries_exhausted', 'escalated', 'not_registered',
  'refused_prerequisite', 'refused_unauthorized', 'refused_stale', 'superseded'] as const;
/** A continuation outcome or workflow id: a short lower-case token, never free text. */
export const CONTINUATION_TOKEN = /^[a-z][a-z0-9_.:-]{0,63}$/;

const h16 = (parts: unknown): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
const quiet = (what: string, e: unknown): void => { try { console.error(`disposition telemetry: ${what} (wake unaffected): ${String((e as any)?.code ?? (e as Error)?.name ?? 'error')}`); } catch { /* never */ } };

/** Columns this module adds to wake_dispositions (board DB), additively. Rows written before them read NULL (no continuation yet). */
const COLUMNS: [string, string][] = [['continuation_outcome', 'TEXT'], ['continuation_workflow', 'TEXT'], ['continuation_at', 'TEXT']];

/**
 * Adds the continuation columns to an existing wake_dispositions table when missing. Additive and idempotent; a no-op when the table
 * does not exist yet (src/disposition-log.ts ensureDispositionLog creates it, then calls this).
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { ensureDispositionTelemetryColumns } from './disposition-telemetry.ts';
 * const db = new DatabaseSync(':memory:');
 * ensureDispositionTelemetryColumns(db); // no table yet: nothing to do
 * db.exec('CREATE TABLE wake_dispositions (id INTEGER PRIMARY KEY)');
 * ensureDispositionTelemetryColumns(db); ensureDispositionTelemetryColumns(db);
 * const cols = (db.prepare('PRAGMA table_info(wake_dispositions)').all() as { name: string }[]).map((c) => c.name);
 * assert.ok(cols.includes('continuation_outcome') && cols.includes('continuation_workflow') && cols.includes('continuation_at'));
 * ```
 */
export function ensureDispositionTelemetryColumns(db: DatabaseSync): void {
  const have = new Set((db.prepare('PRAGMA table_info(wake_dispositions)').all() as { name: string }[]).map((c) => c.name));
  if (!have.size) return;
  for (const [c, t] of COLUMNS) {
    if (have.has(c)) continue;
    try { db.exec(`ALTER TABLE wake_dispositions ADD COLUMN ${c} ${t}`); } catch (e) { if (!/duplicate column/i.test(String((e as Error)?.message))) throw e; }
  }
}

/**
 * The wake_outbox row a wake attempt wrote (its `wake_id`, the same id the flow `wake.delivered` event and turn_attribution.wake_id carry),
 * found by task + bot + the attempt's timestamp. Returns null unless exactly one row matches (correlated, never guessed), when the board has
 * no outbox, or on any error. Read-only.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { wakeIdFor } from './disposition-telemetry.ts';
 * const db = new DatabaseSync(':memory:');
 * assert.equal(wakeIdFor(db, { task: 'ci-wait', bot: 'engineer', at: 't' }), null, 'no outbox table');
 * db.exec("CREATE TABLE wake_outbox (id INTEGER PRIMARY KEY, task TEXT, bot TEXT, created_at TEXT, updated_at TEXT)");
 * db.exec("INSERT INTO wake_outbox (id, task, bot, created_at, updated_at) VALUES (7, 'ci-wait', 'Engineer', 't', 't')");
 * assert.equal(wakeIdFor(db, { task: 'ci-wait', bot: 'engineer', at: 't' }), 7);
 * assert.equal(wakeIdFor(db, { task: 'ci-wait', bot: 'qa', at: 't' }), null);
 * ```
 */
export function wakeIdFor(db: DatabaseSync | null, w: { task: string; bot: string; at: string }): number | null {
  try {
    if (!db) return null;
    const rows = db.prepare('SELECT id FROM wake_outbox WHERE task = ? AND lower(bot) = ? AND (created_at = ? OR updated_at = ?) ORDER BY id DESC LIMIT 2')
      .all(w.task, String(w.bot).toLowerCase(), w.at, w.at) as { id: number }[];
    return rows.length === 1 ? Number(rows[0].id) : null;
  } catch {
    return null;
  }
}

/** What one new wake_dispositions row reports (item level). */
export type DispositionRowFacts = {
  id: number; eventId: string; workItemId: string | null; family: string; disposition: string; reason: string; policyVersion: string; stateVersion: string;
  mode: 'shadow' | 'enforced'; requested: string; woke: number | null; avoidsWake: boolean; legacy: string; procState: string; generation: string | null;
  idemKey: string | null; wakeId: number | null; pr: string | null; task: string;
};

/**
 * The PRD section 5 fields of one disposition row, as the `metrics` / `meta` / column values of its `wake.disposition` event. Pure.
 * `counted` is 1 for the first row of an idempotency key (event x work item x generation) and 0 for a `duplicate` row, so summing
 * `metrics.counted` counts each event and state once. `would_avoid` is item level (estimated in shadow); the WAKE-level avoided count is
 * `disposition.wake`'s `avoided_wakes_est`, never this. `continuation_outcome` is null until setContinuationOutcome records one.
 * @example
 * ```ts
 * import { dispositionFields } from './disposition-telemetry.ts';
 * const f = dispositionFields({ id: 1, eventId: 'e', workItemId: 'ci:rows-backend#7:lint', family: 'ci', disposition: 'SUPPRESS', reason: 'batch_unchanged',
 *   policyVersion: 'p', stateVersion: 's', mode: 'shadow', requested: 'shadow', woke: 1, avoidsWake: true, legacy: 'sent', procState: 'done',
 *   generation: null, idemKey: 'k', wakeId: 9, pr: 'rows-backend#7', task: 'ci-wait' });
 * assert.deepEqual(f.metrics, { avoids_wake: 1, woke: 1, would_avoid: 1, counted: 1 });
 * assert.equal(f.meta.avoided_basis, 'estimated');
 * assert.equal(f.meta.continuation_outcome, null);
 * assert.equal(f.meta.deliverable_key, 'rows-backend#7');
 * assert.equal(f.value_kind, 'estimated');
 * ```
 */
export function dispositionFields(r: DispositionRowFacts): { metrics: Record<string, number>; meta: Record<string, unknown>; ticket: string | null; pr: string | null; value_kind: 'estimated' | 'measured' } {
  const counted = r.procState === 'duplicate' ? 0 : 1;
  const ticket = ticketOf(r.workItemId);
  const pr = prOf(r.pr) ?? r.pr ?? null;
  const metrics: Record<string, number> = { avoids_wake: r.avoidsWake ? 1 : 0 };
  if (r.woke !== null) { metrics.woke = r.woke; metrics.would_avoid = r.avoidsWake && r.woke === 1 ? 1 : 0; }
  metrics.counted = counted;
  return {
    metrics, ticket, pr, value_kind: r.mode === 'enforced' ? 'measured' : 'estimated',
    meta: {
      family: r.family, disposition: r.disposition, reason: r.reason, policy_version: r.policyVersion, event_id: r.eventId, work_item_id: r.workItemId,
      state_version: r.stateVersion, mode: r.mode, requested_mode: r.requested, legacy: r.legacy, proc_state: r.procState, generation: r.generation, row_id: r.id,
      count_key: r.idemKey, avoided_basis: r.mode === 'enforced' ? 'measured' : 'estimated', continuation_outcome: null,
      wake_id: r.wakeId, wake_id_attribution: r.wakeId === null ? null : 'correlated', deliverable_key: ticket ?? pr,
      route_failure: ROUTE_FAILURES.has(r.legacy) ? r.legacy : null,
    },
  };
}

/**
 * Writes the `wake.disposition` event of one new row (the event_uid is the row's own natural key, so a re-sent event is stored once).
 * Never throws; returns whether the event was stored.
 * @no-example writes the telemetry DB; covered by test/disposition-telemetry.test.ts
 */
export function emitDispositionRow(r: DispositionRowFacts & { bot: string; sha: string | null; at: string }): boolean {
  try {
    const f = dispositionFields(r);
    return emit({
      event_uid: `disposition:${r.eventId}:${r.stateVersion}:${r.task}`, occurred_at: r.at, source: 'disposition', kind: 'wake.disposition', outcome: r.disposition,
      bot: r.bot, trigger: r.task, pr: f.pr, ticket: f.ticket, sha: r.sha, correlation_id: r.eventId, value_kind: f.value_kind, metrics: f.metrics, meta: f.meta,
    });
  } catch (e) { quiet('row event not written', e); return false; }
}

/** One row of a wake attempt, as the wake summary needs it. */
export type WakeRow = { eventId: string; family: string; avoidsWake: boolean; procState: string; isNew: boolean };

/**
 * The WAKE-level estimate for one wake attempt (one bot, one send, possibly several items). A wake is avoided only when the legacy path
 * really woke (woke = 1) AND every item of it would have been avoided AND at least one item is counted (not a duplicate of an event and
 * state already counted). Held wakes (woke null) carry no estimate here; their settlement does. Pure.
 * @example
 * ```ts
 * import { wakeSummary } from './disposition-telemetry.ts';
 * const row = (avoidsWake: boolean, procState = 'done') => ({ eventId: 'e', family: 'ci', avoidsWake, procState, isNew: true });
 * assert.deepEqual(wakeSummary([row(true), row(true)], 1), { outcome: 'would_avoid', metrics: { items: 2, items_counted: 2, items_would_avoid: 2, woke: 1, avoided_wakes_est: 1 } });
 * assert.equal(wakeSummary([row(true), row(false)], 1).metrics.avoided_wakes_est, 0, 'one item still needs the wake');
 * assert.equal(wakeSummary([row(true, 'duplicate')], 1).metrics.avoided_wakes_est, 0, 'same event and state counted once');
 * assert.equal(wakeSummary([row(true)], 0).metrics.avoided_wakes_est, 0, 'legacy did not wake: nothing to avoid');
 * assert.equal(wakeSummary([row(true)], null).metrics.avoided_wakes_est, undefined, 'held: not known yet');
 * ```
 */
export function wakeSummary(rows: readonly WakeRow[], woke: number | null): { outcome: string; metrics: Record<string, number> } {
  const counted = rows.filter((r) => r.procState !== 'duplicate');
  const wouldAvoidAll = rows.length > 0 && rows.every((r) => r.avoidsWake);
  const metrics: Record<string, number> = { items: rows.length, items_counted: counted.length, items_would_avoid: rows.filter((r) => r.avoidsWake).length };
  if (woke === null) return { outcome: 'held', metrics };
  metrics.woke = woke;
  metrics.avoided_wakes_est = woke === 1 && wouldAvoidAll && counted.length > 0 ? 1 : 0;
  return { outcome: woke !== 1 ? 'not_woken' : metrics.avoided_wakes_est ? 'would_avoid' : 'would_wake', metrics };
}

/**
 * Writes the `disposition.wake` event for one wake attempt (or one held-wake settlement, `held: true`). Skipped when no row is new (a
 * re-sent wake at the same state adds no row and no count). Its correlation_id is `wake:<wake_id>`, the flow wake events' own id, so
 * turn_attribution.wake_id joins it to the turn, its provider cost and its deliverable. Never throws.
 * @no-example writes the telemetry DB; covered by test/disposition-telemetry.test.ts
 */
export function emitWakeSummary(w: { task: string; bot: string; at: string; wakeId: number | null; legacy: string; woke: number | null; rows: WakeRow[]; held?: boolean; policyVersion?: string | null; mode?: string }): boolean {
  try {
    if (!w.rows.some((r) => r.isNew)) return false;
    const s = wakeSummary(w.rows, w.woke);
    const ids = [...new Set(w.rows.map((r) => r.eventId))].sort();
    return emit({
      event_uid: `disposition-wake:${w.held ? 'held:' : ''}${w.task}:${String(w.bot).toLowerCase()}:${w.at}:${h16(ids)}`, occurred_at: w.at, source: 'disposition', kind: 'disposition.wake',
      outcome: s.outcome, bot: w.bot, trigger: w.task, correlation_id: w.wakeId === null ? null : `wake:${w.wakeId}`, value_kind: w.mode === 'enforced' ? 'measured' : 'estimated',
      metrics: s.metrics,
      meta: { wake_id: w.wakeId, wake_id_attribution: w.wakeId === null ? null : 'correlated', legacy: w.legacy, held_settlement: !!w.held, mode: w.mode ?? 'shadow',
        avoided_basis: w.mode === 'enforced' ? 'measured' : 'estimated', policy_version: w.policyVersion ?? null,
        families: [...new Set(w.rows.map((r) => r.family))].sort(), event_ids: ids.slice(0, 20) },
    });
  } catch (e) { quiet('wake summary not written', e); return false; }
}

/**
 * Records the continuation outcome of a disposition (assignment 3's continuation registry calls this once its continuation ran, was
 * refused or failed): persists it on the wake_dispositions row(s) of that event and work item that are not duplicates, then writes one
 * `disposition.continuation` event per row (event_uid = row idempotency key + outcome, so recording the same outcome twice counts once).
 * `outcome` and `workflow` must be short lower-case tokens (CONTINUATION_TOKEN; e.g. CONTINUATION_OUTCOMES, an allow-listed workflow id),
 * never free text. Returns how many rows it set; 0 on bad input, no matching row, or any error. Never throws.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { setContinuationOutcome } from './disposition-telemetry.ts';
 * import { ensureDispositionLog } from './disposition-log.ts';
 * const db = new DatabaseSync(':memory:'); ensureDispositionLog(db);
 * db.exec("INSERT INTO wake_dispositions (event_id, work_item_id, family, disposition, reason, policy_version, state_version, mode, requested_mode, legacy, avoids_wake, bot, task, at, proc_state, idem_key) VALUES ('e', 'claude:run1', 'claude_lifecycle', 'EXECUTE', 'completion_needs_review', 'p', 's', 'shadow', 'shadow', 'sent', 0, 'engineer', 'claude-launch', '2026-12-25T12:00:00.000Z', 'done', 'k')");
 * assert.equal(setContinuationOutcome(db, { eventId: 'e', workItemId: 'claude:run1', outcome: 'succeeded', workflow: 'php-check', at: '2026-12-25T12:05:00.000Z' }), 1);
 * assert.equal((db.prepare('SELECT continuation_outcome FROM wake_dispositions').get() as any).continuation_outcome, 'succeeded');
 * assert.equal(setContinuationOutcome(db, { eventId: 'e', workItemId: 'claude:run1', outcome: 'Ran it, see the log', at: 'x' }), 0, 'free text refused');
 * ```
 */
export function setContinuationOutcome(db: DatabaseSync, c: { eventId: string; workItemId?: string | null; outcome: string; workflow?: string | null; at: string }): number {
  try {
    if (!CONTINUATION_TOKEN.test(String(c.outcome)) || (c.workflow != null && !CONTINUATION_TOKEN.test(String(c.workflow)))) return 0;
    ensureDispositionTelemetryColumns(db);
    const rows = db.prepare(`UPDATE wake_dispositions SET continuation_outcome = ?, continuation_workflow = ?, continuation_at = ?
      WHERE event_id = ? AND (? IS NULL OR work_item_id = ?) AND (proc_state IS NULL OR proc_state <> 'duplicate')
      RETURNING id, event_id, work_item_id, family, reason, policy_version, mode, bot, task, pr, sha, idem_key`)
      .all(c.outcome, c.workflow ?? null, c.at, c.eventId, c.workItemId ?? null, c.workItemId ?? null) as Record<string, any>[];
    for (const r of rows) {
      try {
        emit({
          event_uid: `disposition-continuation:${r.idem_key ?? r.id}:${c.outcome}`, occurred_at: c.at, source: 'disposition', kind: 'disposition.continuation', outcome: c.outcome,
          bot: r.bot, trigger: r.task, pr: r.pr, ticket: ticketOf(r.work_item_id), sha: r.sha, correlation_id: r.event_id, value_kind: 'measured',
          meta: { family: r.family, reason: r.reason, policy_version: r.policy_version, event_id: r.event_id, work_item_id: r.work_item_id, mode: r.mode, row_id: r.id,
            workflow: c.workflow ?? null, count_key: r.idem_key },
        });
      } catch { /* the stored outcome stands */ }
    }
    return rows.length;
  } catch (e) { quiet('continuation outcome not set', e); return 0; }
}

/**
 * Writes one `disposition.failure` event (a Workstream A route or processing failure): `log_failed` (a shadow row could not be written),
 * `process_error` (one failed processing attempt; retried with backoff), `claim_interrupted` (a claim expired before completion: the
 * process died; reconciled), `retries_exhausted` (the row is `failed`). The error is reduced to its code or class name; no message text.
 * The uid is deterministic per (kind, ref, attempt), so one failure is one event. Never throws.
 * @no-example writes the telemetry DB; covered by test/disposition-telemetry.test.ts
 */
export function emitDispositionFailure(f: { kind: FailureKind; at: string; ref: string; family?: string | null; rowId?: number | null; attempt?: number | null; error?: unknown; task?: string | null; bot?: string | null }): boolean {
  try {
    const err = f.error === undefined ? null : String((f.error as any)?.code ?? (f.error as Error)?.name ?? 'error').replace(/[^\w.-]/g, '').slice(0, 40) || 'error';
    return emit({
      event_uid: `disposition-failure:${f.kind}:${f.ref}:${f.attempt ?? 0}`, occurred_at: f.at, source: 'disposition', kind: 'disposition.failure', outcome: f.kind,
      bot: f.bot ?? null, trigger: f.task ?? null, value_kind: 'measured', metrics: { attempt: f.attempt ?? null },
      meta: { ref: f.ref.slice(0, 120), family: f.family ?? null, row_id: f.rowId ?? null, error_kind: err },
    });
  } catch { return false; }
}
