// Durable processing of wake dispositions (PRD "Deterministic Agent Efficiency" A4; docs/disposition.md "Durable processing").
// The pending record is the wake_dispositions row itself (src/disposition-log.ts writes it, with its idempotency key, generation and
// starting proc_state); this module moves open rows to a settled state, safely across the board server and the ops/wake-bot.mjs processes:
//   claim        one UPDATE ... WHERE proc_state = 'pending' (or an expired claim) ... RETURNING: SQLite's write lock makes it atomic across
//                DB handles and processes; the winner holds a random claim token and the row's state_seq.
//   complete     compare-and-set on (claim_token, state_seq, proc_state = 'claimed'): a worker that lost its claim (expired, superseded by a
//                newer generation, rolled back) changes nothing and runs no side effect. The side effect runs only after its row committed.
//   retry        a failure re-pends the row with the wake outbox's own backoff (OUTBOX_BACKOFF_MS: 1, 5, 15, 60 min); after those the row is
//                `failed` (retries exhausted), which the watchdog reports.
//   reconcile    a claim older than its claim_until (a process died between claim and completion) goes back to pending, counted as an attempt.
//   rollback     a family switched off (its kill file, env, or the global kill switch) hands its open rows back to legacy routing: `legacy`
//                when the legacy path already owns the event (delivered, held in wake_outbox, or its own skip), `legacy_redeliver` (kept open
//                and reported) for an enforced row the legacy path never saw, which cannot exist while enforcement is off.
//   watchdog     overdue work, independent of any suppressed wake: deferred rows past their deadline, open rows past their deadline, claims
//                never completed (here, in wake_state_keys and in wake_outbox), retries exhausted, Claude runs / queue entries / work jobs past
//                their deadline. Recorded (disposition_watchdog table + telemetry) and exposed (dispositionStatus, /api/telemetry/health).
//                It alerts ONLY for a family whose enforcement is active (ENFORCEMENT_HOOKS, empty): in shadow it sends no wake and no notice.
// SHADOW: the legacy path already woke (or chose not to) for every event; settling a row here sends nothing. Every entry point catches
// everything: a failure is one console line, never a thrown error into a poller, and never touches a wake.
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tx } from './board.ts';
import { CLAIM_STALE_MS, OUTBOX_BACKOFF_MS } from './bot-wake.ts';
import type { DispositionModes } from './config.ts';
import { FAMILIES, generationOf, isStaleGeneration, type DispositionEvent, type DispositionPolicy, type Family } from './disposition.ts';
import { dispositionSeams, ensureDispositionLog, ENFORCEMENT_HOOKS, PENDING_RECHECK_MS, type ProcState } from './disposition-log.ts';
import { claudeRunsDir } from './claude-item.ts';
import { JOB_MAX_MS, WORK_JOBS_DIR } from './work-jobs.ts';
import { emit } from './telemetry.ts';
import { emitDispositionFailure } from './disposition-telemetry.ts';
import { postNotice } from './notices.ts';

/** Processing failures before a row is `failed` (one per OUTBOX_BACKOFF_MS step, then the last). */
export const MAX_PROCESS_ATTEMPTS = OUTBOX_BACKOFF_MS.length + 1;
/** How long a claim holds before another process may take the row over (the wake claims' own staleness bound). */
export const QUEUE_CLAIM_MS = CLAIM_STALE_MS;
/** A deadline is reported once it is this far past (so a row due this minute is not "overdue" before its tick ran). */
export const WATCHDOG_GRACE_MS = 5 * 60_000;
/** A claude-launch queue entry waiting longer than this is past its queue deadline. */
export const QUEUE_DEADLINE_MS = 2 * 3_600_000;

type Row = {
  id: number; event_id: string; work_item_id: string | null; family: Family; disposition: string; reason: string; bot: string; task: string; event: string | null;
  pr: string | null; at: string; item_kind: string | null; sha: string | null; ev_status: string | null; proc_state: ProcState; claim_token: string | null;
  claim_until: string | null; attempts: number; next_try_at: string | null; deadline: string | null; generation: string | null; state_seq: number; woke: number | null;
  mode: string; idem_key: string | null;
};
const COLS = 'id, event_id, work_item_id, family, disposition, reason, bot, task, event, pr, at, item_kind, sha, ev_status, proc_state, claim_token, claim_until, attempts, next_try_at, deadline, generation, state_seq, woke, mode, idem_key';

export type Claim = { id: number; token: string; seq: number };
const plusMs = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();
const errText = (e: unknown): string => String((e as Error)?.message ?? e).replace(/https?:\/\/\S+/g, '').slice(0, 300);

/**
 * Test seams: the side effect a settled row runs (shadow: one telemetry event, nothing sent) and the modes source.
 * @no-example a mutable seam object, not a function; exercised by test/disposition-durable.test.ts
 */
export const queueSeams: { effect: (row: Row, resolution: string, at: string) => void; modes: () => DispositionModes } = {
  effect: (row, resolution, at) => {
    emit({ event_uid: `disposition-effect:${row.idem_key ?? row.id}`, occurred_at: at, source: 'disposition', kind: 'disposition.settled', outcome: resolution,
      bot: row.bot, trigger: row.task, pr: row.pr, sha: row.sha, correlation_id: row.event_id, value_kind: 'estimated',
      meta: { family: row.family, reason: row.reason, work_item_id: row.work_item_id, mode: 'shadow', row_id: row.id, generation: row.generation } });
  },
  modes: () => dispositionSeams.modes(),
};

/**
 * Atomically claims one open row for this process: only a `pending` row, or a `claimed` row whose claim expired, can be taken, and only by
 * one caller (one UPDATE under SQLite's write lock, so two DB handles or two processes never both win). Returns the claim or null.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { ensureDispositionLog } from './disposition-log.ts';
 * import { claimRow } from './disposition-queue.ts';
 * const db = new DatabaseSync(':memory:'); ensureDispositionLog(db);
 * db.exec("INSERT INTO wake_dispositions (event_id, family, disposition, reason, policy_version, state_version, mode, requested_mode, legacy, avoids_wake, bot, task, at, proc_state) VALUES ('e', 'ci', 'DEFER', 'ci_pending', 'p', 's', 'shadow', 'shadow', 'sent', 1, 'engineer', 'ci-wait', '2026-12-25T12:00:00.000Z', 'pending')");
 * const now = '2026-12-25T12:00:00.000Z';
 * assert.ok(claimRow(db, 1, now));
 * assert.equal(claimRow(db, 1, now), null);
 * assert.ok(claimRow(db, 1, '2026-12-25T13:00:00.000Z'), 'an expired claim can be taken over');
 * ```
 */
export function claimRow(db: DatabaseSync, id: number, now: string): Claim | null {
  const token = randomUUID();
  const r = db.prepare(`UPDATE wake_dispositions SET proc_state = 'claimed', claim_token = ?, claim_until = ?, state_seq = state_seq + 1
    WHERE id = ? AND (proc_state = 'pending' OR (proc_state = 'claimed' AND (claim_until IS NULL OR claim_until < ?))) RETURNING state_seq`).get(token, plusMs(now, QUEUE_CLAIM_MS), id, now) as { state_seq: number } | undefined;
  return r ? { id, token, seq: r.state_seq } : null;
}

export type Settle = { proc_state: ProcState; resolution: string | null; next_try_at?: string | null; last_error?: string | null; attempts?: number };

/**
 * Compare-and-set completion of a claim: applies only while the row is still `claimed` by this token at this state_seq. A lost claim
 * (expired and retaken, superseded by a newer generation, rolled back) returns false and changes nothing, so a duplicate, late or stale
 * worker can never repeat a side effect or overwrite newer state.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { ensureDispositionLog } from './disposition-log.ts';
 * import { claimRow, completeClaim } from './disposition-queue.ts';
 * const db = new DatabaseSync(':memory:'); ensureDispositionLog(db);
 * db.exec("INSERT INTO wake_dispositions (event_id, family, disposition, reason, policy_version, state_version, mode, requested_mode, legacy, avoids_wake, bot, task, at, proc_state) VALUES ('e', 'ci', 'DEFER', 'ci_pending', 'p', 's', 'shadow', 'shadow', 'sent', 1, 'engineer', 'ci-wait', '2026-12-25T12:00:00.000Z', 'pending')");
 * const c = claimRow(db, 1, '2026-12-25T12:00:00.000Z')!;
 * assert.equal(completeClaim(db, c, { proc_state: 'done', resolution: 'x' }, '2026-12-25T12:01:00.000Z'), true);
 * assert.equal(completeClaim(db, c, { proc_state: 'done', resolution: 'again' }, '2026-12-25T12:02:00.000Z'), false);
 * ```
 */
export function completeClaim(db: DatabaseSync, c: Claim, s: Settle, at: string): boolean {
  const open = s.proc_state === 'pending';
  const r = db.prepare(`UPDATE wake_dispositions SET proc_state = ?, resolution = ?, resolved_at = ?, next_try_at = ?, last_error = ?, attempts = coalesce(?, attempts),
    claim_token = NULL, claim_until = NULL, state_seq = state_seq + 1 WHERE id = ? AND claim_token = ? AND state_seq = ? AND proc_state = 'claimed'`)
    .run(s.proc_state, s.resolution, open ? null : at, open ? s.next_try_at ?? null : null, s.last_error ?? null, s.attempts ?? null, c.id, c.token, c.seq);
  return Number(r.changes) === 1;
}

const eventOfRow = (r: Row, now: string): DispositionEvent => ({
  id: r.event_id, event: r.event, task: r.task, bot: r.bot, at: now, workItemId: r.work_item_id, itemKind: r.item_kind, pr: r.pr, sha: r.sha, status: r.ev_status, family: r.family,
});

/**
 * What one claimed open row settles to, from the board's CURRENT state (re-read now, never the original payload). Pure given its inputs.
 * A newer generation than the row's makes it `superseded`; a resolved obligation is `done`; an undelivered ESCALATE becomes `escalated`
 * once the legacy path delivered it, or at its deadline; a DEFER or open SUPPRESS stays `pending` until its durable deadline (a later
 * defer never moves the deadline out), then settles as a would-be wake.
 * @no-example needs a gathered state and a row; covered by test/disposition-durable.test.ts
 */
export function settleOf(db: DatabaseSync, row: Row, now: string, policy: DispositionPolicy): { settle: Settle; effect: boolean } {
  const ev = eventOfRow(row, now);
  const state = dispositionSeams.gather(db, ev, policy, {});
  if (row.generation && isStaleGeneration({ event: row.generation, current: generationOf(ev, state).current })) {
    return { settle: { proc_state: 'superseded', resolution: 'stale_generation' }, effect: false };
  }
  const due = !!row.deadline && now >= row.deadline;
  const pend = (next: string | null): { settle: Settle; effect: boolean } => ({ settle: { proc_state: 'pending', resolution: null, next_try_at: next }, effect: false });
  if (row.disposition === 'ESCALATE') {
    if (row.woke === 1) return { settle: { proc_state: 'escalated', resolution: 'escalated:legacy_delivered' }, effect: false };
    return due ? { settle: { proc_state: 'escalated', resolution: 'escalated:deadline' }, effect: true } : pend(plusMs(now, PENDING_RECHECK_MS));
  }
  const d = dispositionSeams.decide(ev, state, policy);
  if (d.disposition === 'SUPPRESS' && d.reason !== 'reminder_in_progress') return { settle: { proc_state: 'done', resolution: 'resolved:' + d.reason }, effect: false };
  if (due) return { settle: { proc_state: 'done', resolution: 'would_wake:deadline' }, effect: true };
  if (d.disposition === 'DEFER') {
    const next = d.deferUntil && row.deadline && d.deferUntil > row.deadline ? row.deadline : d.deferUntil;
    return pend(next ?? plusMs(now, PENDING_RECHECK_MS));
  }
  if (d.disposition === 'SUPPRESS') return pend(row.deadline && plusMs(now, PENDING_RECHECK_MS) > row.deadline ? row.deadline : plusMs(now, PENDING_RECHECK_MS));
  return { settle: { proc_state: 'done', resolution: 'would_wake:' + d.reason }, effect: true };
}

/**
 * Claimed rows whose claim expired (the process died between claim and completion) go back to `pending`, counted as an attempt; one past
 * MAX_PROCESS_ATTEMPTS is `failed`. Returns how many it reconciled. Safe from any process at any time.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { ensureDispositionLog } from './disposition-log.ts';
 * import { claimRow, reconcileInterrupted } from './disposition-queue.ts';
 * const db = new DatabaseSync(':memory:'); ensureDispositionLog(db);
 * db.exec("INSERT INTO wake_dispositions (event_id, family, disposition, reason, policy_version, state_version, mode, requested_mode, legacy, avoids_wake, bot, task, at, proc_state) VALUES ('e', 'ci', 'DEFER', 'ci_pending', 'p', 's', 'shadow', 'shadow', 'sent', 1, 'engineer', 'ci-wait', '2026-12-25T12:00:00.000Z', 'pending')");
 * claimRow(db, 1, '2026-12-25T12:00:00.000Z');
 * assert.equal(reconcileInterrupted(db, '2026-12-25T12:01:00.000Z'), 0, 'a live claim is left alone');
 * assert.equal(reconcileInterrupted(db, '2026-12-25T13:00:00.000Z'), 1);
 * assert.equal((db.prepare('SELECT proc_state, attempts FROM wake_dispositions').get() as any).proc_state, 'pending');
 * ```
 */
export function reconcileInterrupted(db: DatabaseSync, now: string): number {
  ensureDispositionLog(db);
  return tx(db, () => {
    const rows = db.prepare("SELECT id, attempts, family FROM wake_dispositions WHERE proc_state = 'claimed' AND (claim_until IS NULL OR claim_until < ?)").all(now) as { id: number; attempts: number; family: string }[];
    const up = db.prepare(`UPDATE wake_dispositions SET proc_state = ?, attempts = ?, next_try_at = ?, last_error = 'interrupted: claim expired before completion', resolution = ?, resolved_at = ?,
      claim_token = NULL, claim_until = NULL, state_seq = state_seq + 1 WHERE id = ? AND proc_state = 'claimed'`);
    for (const r of rows) {
      const n = r.attempts + 1;
      if (n >= MAX_PROCESS_ATTEMPTS) up.run('failed', n, null, 'retries_exhausted', now, r.id);
      else up.run('pending', n, now, null, null, r.id);
      emitDispositionFailure({ kind: n >= MAX_PROCESS_ATTEMPTS ? 'retries_exhausted' : 'claim_interrupted', at: now, ref: `row:${r.id}`, family: r.family, rowId: r.id, attempt: n });
    }
    return rows.length;
  });
}

export type RollbackResult = { family: Family; legacy: number; redeliver: number };

/**
 * Rolls one family back to legacy routing (PRD A4): every open row of it (pending, claimed) is handed back. `legacy` when the legacy path
 * already owns the event (it delivered it, holds it in wake_outbox, or skipped it on its own), so nothing is lost and nothing is sent twice;
 * an `enforced` row the legacy path never delivered (impossible while ENFORCEMENT_HOOKS is empty) becomes `legacy_redeliver`, stays open,
 * and is reported by the watchdog until legacy delivery settles it. Claims in flight lose their compare-and-set. Idempotent.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { ensureDispositionLog } from './disposition-log.ts';
 * import { rollbackFamily } from './disposition-queue.ts';
 * const db = new DatabaseSync(':memory:'); ensureDispositionLog(db);
 * db.exec("INSERT INTO wake_dispositions (event_id, family, disposition, reason, policy_version, state_version, mode, requested_mode, legacy, avoids_wake, bot, task, at, proc_state, woke) VALUES ('e', 'ci', 'DEFER', 'ci_pending', 'p', 's', 'shadow', 'shadow', 'sent', 1, 'engineer', 'ci-wait', '2026-12-25T12:00:00.000Z', 'pending', 1)");
 * assert.deepEqual(rollbackFamily(db, 'ci', '2026-12-25T12:05:00.000Z'), { family: 'ci', legacy: 1, redeliver: 0 });
 * assert.deepEqual(rollbackFamily(db, 'ci', '2026-12-25T12:06:00.000Z'), { family: 'ci', legacy: 0, redeliver: 0 });
 * ```
 */
export function rollbackFamily(db: DatabaseSync, family: Family, at: string): RollbackResult {
  ensureDispositionLog(db);
  const out = tx(db, () => {
    const rows = db.prepare("SELECT id, mode, woke, legacy FROM wake_dispositions WHERE family = ? AND proc_state IN ('pending', 'claimed')").all(family) as { id: number; mode: string; woke: number | null; legacy: string }[];
    const up = db.prepare(`UPDATE wake_dispositions SET proc_state = ?, resolution = ?, resolved_at = ?, next_try_at = NULL, claim_token = NULL, claim_until = NULL, state_seq = state_seq + 1
      WHERE id = ? AND proc_state IN ('pending', 'claimed')`);
    let legacy = 0, redeliver = 0;
    for (const r of rows) {
      if (r.mode === 'enforced' && r.woke !== 1) { up.run('legacy_redeliver', 'rolled_back:needs_legacy_delivery', null, r.id); redeliver++; continue; }
      up.run('legacy', r.woke === 1 ? 'rolled_back:legacy_delivered' : 'rolled_back:legacy_owned:' + String(r.legacy).slice(0, 40), at, r.id);
      legacy++;
    }
    return { family, legacy, redeliver };
  });
  if (out.legacy || out.redeliver) {
    console.log(`disposition: ${family} rolled back to legacy routing; ${out.legacy} open row(s) handed to legacy, ${out.redeliver} awaiting legacy delivery`);
    try { emit({ occurred_at: at, source: 'disposition', kind: 'disposition.rollback', outcome: family, metrics: { legacy: out.legacy, redeliver: out.redeliver }, meta: { family } }); } catch { /* never */ }
  }
  return out;
}

export type ProcessResult = { reconciled: number; rolledBack: RollbackResult[]; claimed: number; settled: number; repended: number; failed: number; superseded: number; lost: number; effects: number };

/**
 * One pass of the durable processor (the server runs it on a poller, any process may): hands rolled-back families' open rows to legacy,
 * reconciles interrupted claims, then claims and settles up to `limit` due rows. A processing failure re-pends the row with backoff; the
 * last allowed failure makes it `failed`. Never throws; never sends a wake or a notice.
 * @no-example writes the board DB; covered by test/disposition-durable.test.ts
 */
export function processDispositions(db: DatabaseSync, now: string, o: { limit?: number; policy?: DispositionPolicy; modes?: DispositionModes } = {}): ProcessResult {
  const res: ProcessResult = { reconciled: 0, rolledBack: [], claimed: 0, settled: 0, repended: 0, failed: 0, superseded: 0, lost: 0, effects: 0 };
  try {
    ensureDispositionLog(db);
    const modes = o.modes ?? queueSeams.modes();
    // Rollback: the global kill switch rolls back every family; a family's kill file or env 'off' rolls back that one.
    for (const f of FAMILIES) if (!modes.enabled || modes.families[f] === 'off') res.rolledBack.push(rollbackFamily(db, f, now));
    res.reconciled = reconcileInterrupted(db, now);
    if (!modes.enabled) return res;
    const policy = o.policy ?? dispositionSeams.policy();
    const due = db.prepare(`SELECT ${COLS} FROM wake_dispositions WHERE proc_state = 'pending' AND (next_try_at IS NULL OR next_try_at <= ?) ORDER BY next_try_at, id LIMIT ?`).all(now, o.limit ?? 50) as Row[];
    for (const row of due) {
      if (modes.families[row.family] === 'off') continue;
      const c = claimRow(db, row.id, now);
      if (!c) { res.lost++; continue; }
      res.claimed++;
      let out: { settle: Settle; effect: boolean };
      try {
        out = settleOf(db, row, now, policy);
      } catch (e) {
        const n = row.attempts + 1;
        const fail: Settle = n >= MAX_PROCESS_ATTEMPTS
          ? { proc_state: 'failed', resolution: 'retries_exhausted', last_error: errText(e), attempts: n }
          : { proc_state: 'pending', resolution: null, next_try_at: plusMs(now, OUTBOX_BACKOFF_MS[n - 1]), last_error: errText(e), attempts: n };
        if (completeClaim(db, c, fail, now)) {
          if (fail.proc_state === 'failed') res.failed++; else res.repended++;
          emitDispositionFailure({ kind: fail.proc_state === 'failed' ? 'retries_exhausted' : 'process_error', at: now, ref: `row:${row.id}`, family: row.family, rowId: row.id, attempt: n, error: e, task: row.task, bot: row.bot });
        } else res.lost++;
        continue;
      }
      // Persist the settled state first; the side effect runs only if this worker's compare-and-set won.
      if (!completeClaim(db, c, out.settle, now)) { res.lost++; continue; }
      if (out.settle.proc_state === 'pending') res.repended++;
      else if (out.settle.proc_state === 'superseded') res.superseded++;
      else res.settled++;
      if (out.effect) { try { queueSeams.effect(row, out.settle.resolution ?? '', now); res.effects++; } catch { /* recorded state stands */ } }
    }
  } catch (e) {
    console.error('disposition queue: pass failed (wakes unaffected): ' + errText(e));
  }
  return res;
}

// ── Watchdog ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type Finding = { kind: string; ref: string; family: Family | null; since: string; detail: string };

/**
 * The families whose enforcement is active: requested `enforce` AND an enforcement hook exists. Empty in this build (ENFORCEMENT_HOOKS is
 * empty), so the watchdog alerts no one.
 * @example
 * ```ts
 * import { enforcementActive } from './disposition-queue.ts';
 * import { loadDispositionModes } from './config.ts';
 * assert.deepEqual(enforcementActive(loadDispositionModes({ AB_DISPOSITION_CI: 'enforce' })), []);
 * ```
 */
export function enforcementActive(modes: DispositionModes): Family[] {
  return modes.enabled ? FAMILIES.filter((f) => modes.families[f] === 'enforce' && ENFORCEMENT_HOOKS.has(f)) : [];
}

const readJson = (f: string): Record<string, any> | null => { try { const v = JSON.parse(readFileSync(f, 'utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; } };
const recentDirs = (dir: string, sinceMs: number): string[] => {
  try { return readdirSync(dir).map((n) => join(dir, n)).filter((p) => { try { const s = statSync(p); return s.isDirectory() && s.mtimeMs >= sinceMs; } catch { return false; } }); } catch { return []; }
};

/**
 * Finds overdue work, independently of whether any wake was suppressed: disposition rows (deferred or open past their deadline, claims
 * past their claim_until, retries exhausted, rollback rows awaiting legacy delivery), wake claims never completed (wake_state_keys
 * 'claimed', wake_outbox 'sending' / 'acked' past CLAIM_STALE_MS), Claude runs still 'running' past JOB_MAX_MS, claude-launch queue entries
 * past QUEUE_DEADLINE_MS, and work jobs with no exit code past JOB_MAX_MS. Read-only.
 * @no-example reads the board DB and run directories; covered by test/disposition-durable.test.ts
 */
export function findOverdue(db: DatabaseSync, now: string, o: { runsDir?: string; jobsDir?: string } = {}): Finding[] {
  ensureDispositionLog(db);
  const out: Finding[] = [];
  const nowMs = Date.parse(now);
  const graced = new Date(nowMs - WATCHDOG_GRACE_MS).toISOString();
  const add = (kind: string, ref: string, family: Family | null, since: string | null, detail: string) => out.push({ kind, ref, family, since: since ?? now, detail: detail.slice(0, 200) });
  const rows = db.prepare(`SELECT id, family, disposition, reason, work_item_id, proc_state, deadline, claim_until, resolved_at, last_error FROM wake_dispositions
    WHERE (proc_state = 'pending' AND deadline IS NOT NULL AND deadline < ?) OR (proc_state = 'claimed' AND claim_until < ?) OR proc_state = 'legacy_redeliver'
       OR (proc_state = 'failed' AND resolved_at > ?) ORDER BY id LIMIT 200`).all(graced, now, new Date(nowMs - 24 * 3_600_000).toISOString()) as any[];
  for (const r of rows) {
    const ref = `disposition:${r.id}:${r.work_item_id ?? ''}`;
    if (r.proc_state === 'pending') add(r.disposition === 'DEFER' ? 'deferred_overdue' : 'pending_overdue', ref, r.family, r.deadline, `${r.disposition} ${r.reason} past its deadline`);
    else if (r.proc_state === 'claimed') add('claim_stale', ref, r.family, r.claim_until, 'claimed and never completed');
    else if (r.proc_state === 'legacy_redeliver') add('legacy_redeliver', ref, r.family, r.resolved_at, 'rolled back; awaiting legacy delivery');
    else add('retries_exhausted', ref, r.family, r.resolved_at, String(r.last_error ?? 'processing failed'));
  }
  const stale = new Date(nowMs - CLAIM_STALE_MS).toISOString();
  try {
    for (const k of db.prepare("SELECT state_key, bot, trigger, updated_at FROM wake_state_keys WHERE state = 'claimed' AND updated_at < ? LIMIT 100").all(stale) as any[]) add('wake_claim_stale', `wake_key:${k.state_key}`, null, k.updated_at, `${k.trigger} -> ${k.bot}`);
  } catch { /* no table */ }
  try {
    for (const w of db.prepare("SELECT id, task, bot, state, updated_at FROM wake_outbox WHERE state IN ('sending', 'acked') AND completed_at IS NULL AND updated_at < ? LIMIT 100").all(stale) as any[]) add('outbox_unfinished', `wake_outbox:${w.id}`, null, w.updated_at, `${w.task} -> ${w.bot} left ${w.state}`);
  } catch { /* no table */ }
  const runs = o.runsDir ?? claudeRunsDir();
  const window = nowMs - 2 * JOB_MAX_MS - 24 * 3_600_000;
  for (const d of recentDirs(runs, window)) {
    const name = d.slice(runs.length + 1);
    if (name.startsWith('queue-')) {
      try {
        for (const f of readdirSync(d)) { const st = statSync(join(d, f)); if (nowMs - st.mtimeMs > QUEUE_DEADLINE_MS) add('queue_past_deadline', `claude-queue:${name}/${f}`, 'claude_lifecycle', new Date(st.mtimeMs).toISOString(), 'queued longer than the queue deadline'); }
      } catch { /* unreadable */ }
      continue;
    }
    const meta = readJson(join(d, 'meta.json'));
    if (meta?.status === 'running' && !existsSync(join(d, 'result.json')) && typeof meta.started_at === 'string' && nowMs - Date.parse(meta.started_at) > JOB_MAX_MS) {
      add('run_past_deadline', `claude:${name}`, 'claude_lifecycle', meta.started_at, 'still running past the run deadline');
    }
  }
  const jobs = o.jobsDir ?? WORK_JOBS_DIR();
  for (const d of recentDirs(jobs, window)) {
    try { const st = statSync(d); if (!existsSync(join(d, 'rc')) && nowMs - st.birthtimeMs > JOB_MAX_MS) add('run_past_deadline', `work-job:${d.slice(jobs.length + 1)}`, null, new Date(st.birthtimeMs).toISOString(), 'no exit code past the job deadline'); } catch { /* unreadable */ }
  }
  return out;
}

function ensureWatchdogTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS disposition_watchdog (
    kind TEXT NOT NULL, ref TEXT NOT NULL, family TEXT, since TEXT NOT NULL, detail TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
    alerted_at TEXT, PRIMARY KEY (kind, ref))`);
}

export type WatchdogResult = { findings: Finding[]; alerted: number };

/**
 * The watchdog pass: finds overdue work (findOverdue), records each finding (disposition_watchdog: first / last seen; one telemetry event
 * per finding) and alerts, once per finding, ONLY when its family's enforcement is active (enforcementActive: none in this build). In shadow it
 * sends no wake and no notice. Never throws.
 * @no-example writes the board DB; covered by test/disposition-durable.test.ts
 */
export function runWatchdog(db: DatabaseSync, now: string, o: { runsDir?: string; jobsDir?: string; modes?: DispositionModes } = {}): WatchdogResult {
  try {
    const findings = findOverdue(db, now, o);
    const active = new Set(enforcementActive(o.modes ?? queueSeams.modes()));
    ensureWatchdogTable(db);
    let alerted = 0;
    tx(db, () => {
      const up = db.prepare(`INSERT INTO disposition_watchdog (kind, ref, family, since, detail, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (kind, ref) DO UPDATE SET last_seen = excluded.last_seen, detail = excluded.detail RETURNING first_seen, alerted_at`);
      for (const f of findings) {
        const r = up.get(f.kind, f.ref, f.family, f.since, f.detail, now, now) as { first_seen: string; alerted_at: string | null };
        if (r.first_seen === now) { try { emit({ event_uid: `disposition-watchdog:${f.kind}:${f.ref}`, occurred_at: now, source: 'disposition', kind: 'disposition.overdue', outcome: f.kind, meta: { ref: f.ref, family: f.family, since: f.since } }); } catch { /* never */ } }
        // Enforcement-only alert: unreachable while ENFORCEMENT_HOOKS is empty.
        if (f.family && active.has(f.family) && !r.alerted_at) {
          postNotice(db, { bot: 'Grok Bot', kind: 'disposition.overdue', category: 'recovery', text: `Overdue ${f.family} work (${f.kind}): ${f.ref}. ${f.detail}.`, at: now });
          db.prepare('UPDATE disposition_watchdog SET alerted_at = ? WHERE kind = ? AND ref = ?').run(now, f.kind, f.ref);
          alerted++;
        }
      }
    });
    return { findings, alerted };
  } catch (e) {
    console.error('disposition watchdog: pass failed (wakes unaffected): ' + errText(e));
    return { findings: [], alerted: 0 };
  }
}

/**
 * The status surface (served in /api/telemetry/health as `disposition`): flags, active enforcement (none), open and recent row counts per
 * family and proc_state, and the watchdog findings seen in the last hour. Read-only; never throws.
 * @no-example reads the board DB; covered by test/disposition-durable.test.ts
 */
export function dispositionStatus(db: DatabaseSync, now: string, o: { modes?: DispositionModes } = {}): Record<string, unknown> {
  try {
    const modes = o.modes ?? queueSeams.modes();
    ensureDispositionLog(db);
    ensureWatchdogTable(db);
    const since = new Date(Date.parse(now) - 24 * 3_600_000).toISOString();
    const counts = db.prepare(`SELECT family, proc_state, count(*) AS n FROM wake_dispositions WHERE proc_state IN ('pending', 'claimed', 'legacy_redeliver') OR at > ?
      GROUP BY family, proc_state ORDER BY family, proc_state`).all(since);
    const overdue = db.prepare('SELECT kind, ref, family, since, detail, first_seen, last_seen, alerted_at FROM disposition_watchdog WHERE last_seen > ? ORDER BY first_seen LIMIT 100')
      .all(new Date(Date.parse(now) - 3_600_000).toISOString());
    return { enabled: modes.enabled, families: modes.families, rolled_back: modes.rolledBack, enforcement_active: enforcementActive(modes), counts, overdue };
  } catch (e) {
    return { error: errText(e) };
  }
}
