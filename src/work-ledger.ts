import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeDispatchPilot } from './claude-dispatch.ts';
import { execFile } from 'node:child_process';
import { emit } from './telemetry.ts';
import { recordActivity } from './activity.ts';
import { onWorkTransition, ciChecks } from './telemetry-flow.ts';
import { lastAbCallAt, lastAbCallForPr, BUSY_WINDOW_MS } from './bot-activity.ts';
import { wakeBot, NOTICE_TAIL, etTime, type WakeEntry } from './bot-wake.ts';
import { checkItemKey, itemKey as makeItemKey } from './item-keys.ts';
import { blockerCardFor, blockerCardLine, blockerPlaceholderId, setBlockerPlaceholderQueued } from './pr-comment-card.ts';
import { cardsOnPr } from './ticket-pr-link.ts';
import { prIdentity } from './ui-modules.ts';
import { cardEverExisted, openCardIds, settleCards, writeCard } from './card-write.ts';
import { postCommentsDone } from './card-lifecycle.ts';
import { boxPauses, type PauseWindow } from './box-pause.ts';
import { qaReadyCard } from './raise-core.ts';
import { readyBlockers } from './ready-upkeep.ts';
import { workflowRun } from './workflow-log.ts';
import { checkNamed, ciState, CI_HOLD_CAP_MS, classifyFailure, contextsOf, failureFingerprint, knownHang, isActivelyRunning, isCancelled, isPassed, isRunning, rerunReplaced, runIdOf, supersededCancel } from './ci-checks.ts';
import { DEFAULT_BRANCHES } from './my-pr-status.ts';
import { baseWithTip, draftHeld, isConflicting } from './pr-blockers.ts';
import { errText, ghRun, ghWrite, invalidateGhReads } from './gh.ts';
import { defaultJobs, JOB_MAX_MS, type Job, type JobRunner } from './work-jobs.ts';
import { addNotReadyLabel, afterReady, removeNotReadyLabel, requestTierReviewers } from './pr-ready-steps.ts';
import { phpCheckActiveBranches, phpCheckTimeout, type PhpCheckTimeout } from './php-check-queue.ts';
import { endTarget, makeRewakeSend, tellBotNoCard } from './rewake.ts';
import { handsOffReason, noteNotReady, notReadyLabelOf, NOT_READY_LABEL_NAME } from './not-ready.ts';
import { readGithubWrites, syncNotReadyAccess } from './github-writes.ts';
import { cancelNotDevTests, rerunBoardCancels, withBoardCancels, type NotDevCiDeps } from './not-dev-ci.ts';
import { DEDUPE_MS } from './failure-hook.ts';
import { latestQaReview, qaHandoffs, type QaReview } from './item-brief.ts';
import { HOLD_MAX_MS } from './review-push-inflight.ts';
import { feedBaseOf, ownEditsSame, ownEditsSameOnBase } from './merge-only-cards.ts';
import { baseNotDevReason, closeBaseGatedReadyCards, isBaseGateClosed, readyCardIdFor, readyCardIds } from './base-gate.ts';
import { diagnosisWakeNote, duplicateOf, failureSignature, hitDiagnosis, itemDiagnosisKey, lookupDiagnosis, type Diagnosis } from './ci-diagnosis.ts';

// Work ledger: the ONE record of who owns each actionable blocker on a monitored PR until GitHub proves it gone (Eric, Dec 10 2026, t1254u §8–§12).
// Detectors stay where they are (src/pr-watch.ts reads Eric's PRs, src/review-push-watch.ts reads teammate PRs he is asked to review); after each PR
// is read they call reconcilePrWork / reconcileReviewWork, which:
//   1. observe the blockers GitHub shows now (failed check, conflict, draft, review request) as work_items, one stable id each;
//   2. resolve an item ONLY from GitHub state (the check passing at the head, mergeable no longer CONFLICTING, the PR out of draft, QA's record at
//      the head, the request gone): never from a wake being delivered, a bot's ab say, or an unrelated commit. The evidence is stored;
//   3. give every open item exactly one of: active work (a waiting wake target, a queued pr-watch row, a lease, a live Claude run, a busy bot),
//      a legit waiting condition (checks running, an infra rerun in flight, backoff, a draft prerequisite), or an escalation card. One with none is
//      dispatched (invariant, checked again by `ab work --unowned`);
//   4. tell apart working / waiting / finished_unhandled (the bot ran after its dispatch and the blocker is still there) / failed_to_start (no run
//      since) / blocked (Engineer raised the blocker to Eric). The last two get a bounded redispatch with backoff (REDISPATCH_BACKOFF_MS), deduped by
//      item + head sha + attempt, never while the bot is busy; after MAX_DISPATCHES the items are folded into ONE escalation card per owner.
//   5. CI administration in code: an infra failure on Eric's own PR (classifyFailure, src/ci-checks.ts) is rerun once per head through
//      eric-skills ops/ci-rerun (rerun-ci under the standing infra OK), never woken to Engineer; the same infra fingerprint on 2+ PRs, or a rerun
//      that fails again, is ONE card per fingerprint. Checks still running are waited on silently: nobody is woken to check CI.
//      A failed check a bot diagnosed as not_ours or flaky (src/ci-diagnosis.ts) waits as known_failure at that head (DE-72): at most one
//      board rerun for not_ours on Eric's PR (run attempt 1 only), never one for a flake, never again after a refusal at that head.
//   6. A draft of Eric's whose prerequisites hold (checks green, no conflict, no open review threads, QA passed this head, not stacked, not held by
//      his choice) is marked ready (gh pr ready) by the script; otherwise its outstanding prerequisites are its waiting condition. Right after, the
//      script turns on auto-merge, adds the ready label and, once the review gate labels the tier, requests that many reviewers (src/pr-ready-steps.ts).
//   7. Deterministic repairs on Eric's own PRs before any AI (Eric's spec t1254u, Track B gaps 1-2): a head whose only failures are Pint runs
//      eric-skills ops/pint-fix (Pint on the changed files, mini-CI, standing pint OK, normal push); a conflict runs
//      one conflict probe through dev-merge-loop.sh --merge-one (it never pushes a clean merge: exit 11 = no conflict, nothing pushed, which
//      waits on GitHub and wakes nobody). Both run in the background (src/work-jobs.ts) and are verified on GitHub; Engineer
//      is woken only when the script fails, Pint still fails at the pushed head, or the merge has a real conflict (then with --resolve <branch>).
// Every transition is a work_transitions row and a telemetry event (source 'work'); script operations are 'automation' events (telemetry J).

type Json = Record<string, any>;

export const WORK_STATES = ['unassigned', 'assigned', 'working', 'waiting', 'finished_unhandled', 'failed_to_start', 'blocked', 'escalated', 'resolved'] as const;
export type WorkState = (typeof WORK_STATES)[number];
export type WorkKind = 'failed_check' | 'infra_check' | 'conflict' | 'draft' | 'review_request' | 'base_behind' | 'ready_setup';
export type Owner = 'Engineer' | 'QA' | 'script' | 'Eric';

/** How long a dispatch owns its item before a still-present blocker counts as abandoned. */
export const LEASE_MS = 45 * 60_000;
/** Waits before redispatch 1, 2 (after the first dispatch's lease ran out). */
export const REDISPATCH_BACKOFF_MS = [30 * 60_000, 90 * 60_000];
/** Dispatches per item per head sha (the first plus the redispatches) before it goes on the owner's escalation card. */
export const MAX_DISPATCHES = REDISPATCH_BACKOFF_MS.length + 1;
/** An unsent pr_watch_seen row counts as an active target for this long (one pass, from its first_seen): pr-watch sends it itself in that pass. After that the ledger no longer waits on it. */
export const UNSENT_ACTIVE_MS = 2 * 60_000;
/** A failed check still unsent after this long on an open PR is dispatched by the ledger (stalled_unsent): a failure never sits unsent silently. */
export const STALLED_UNSENT_MS = 10 * 60_000;
/** At most one ledger wake per owner in this window (all due items of one PR go in it); the rest wait for the next pass. No wake storms after a deploy or an outage. */
export const DISPATCH_COOLDOWN_MS = () => Number(process.env.AB_WORK_COOLDOWN_MS ?? 10 * 60_000);

/** The owner got a ledger wake less than DISPATCH_COOLDOWN_MS ago. */
export function ownerCooling(db: DatabaseSync, owner: string, now: Date): boolean {
  ensureWorkLedger(db);
  const r = db.prepare('SELECT max(dispatched_at) AS at FROM work_items WHERE owner = ?').get(owner) as { at: string | null } | undefined;
  return !!r?.at && now.getTime() - Date.parse(r.at) < DISPATCH_COOLDOWN_MS();
}
/**
 * Waits between the follow-up wakes of a failed check on Eric's own PR after its MAX_DISPATCHES ran out (DE-72 follow-up, Eric Dec 31 2026: the board
 * never goes silent while a check fails with no fix path): 2 h, 4 h, then every 8 h, counted from the latest wake, until the check is green, the head
 * changes, or a fix path is recorded (a platform rerun done, the flake path handled, a card to Eric, Eric's "I'll handle it").
 */
export const CI_FOLLOWUP_BACKOFF_MS = [2 * 3_600_000, 4 * 3_600_000, 8 * 3_600_000];

/**
 * Engineer has an open CI wake on this PR at this head: a waiting wake target of Engineer's for one of the PR's failed checks (chk:<repo>/<n>:...)
 * woken at `sha`. A check that fails later at the same head joins it instead of a second wake: pr-watch keeps the new row pending (openWakeCover)
 * and the ledger counts it as covered. Once Engineer is done with that wake (its targets acted, closed or ended), the checks that failed meanwhile
 * go out in one follow-up wake. False with no sha.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { recordWakeTarget } from './bot-wake.ts'
 * import { openCiWake } from './work-ledger.ts'
 * const db = open(':memory:'), sha = 'a'.repeat(40), at = '2026-12-31T15:40:00.000Z'
 * assert.equal(openCiWake(db, 'widgets#9', sha), false)
 * recordWakeTarget(db, { kind: 'pr', bot: 'Engineer', item_key: 'chk:widgets/9:test', pr: 'widgets#9', label: '#9 failed check "test"', wake_kind: 'act', sha }, at)
 * assert.equal(openCiWake(db, 'widgets#9', sha), true)
 * assert.equal(openCiWake(db, 'widgets#9', 'b'.repeat(40)), false, 'another head')
 * assert.equal(openCiWake(db, 'widgets#90', sha), false, 'another PR')
 * db.prepare("UPDATE wake_targets SET state = 'acted'").run()
 * assert.equal(openCiWake(db, 'widgets#9', sha), false, 'Engineer finished it')
 * ```
 */
export function openCiWake(db: DatabaseSync, pr: string, sha: string | null): boolean {
  return ciWakeAt(db, pr, sha).open;
}

/** Engineer's CI wake on this PR at this head (its chk: targets woken at `sha`): still open, when it was sent (latest woken_at, ms), and whether Engineer finished any of it (an acted target). */
function ciWakeAt(db: DatabaseSync, pr: string, sha: string | null): { open: boolean; wokenAt: number | null; acted: boolean } {
  if (!sha) return { open: false, wokenAt: null, acted: false };
  const prefix = `chk:${pr.replace('#', '/')}:`;
  const r = db.prepare(`SELECT MAX(CASE WHEN state = 'waiting' THEN 1 ELSE 0 END) AS open, MAX(CASE WHEN state = 'acted' THEN 1 ELSE 0 END) AS acted, MAX(woken_at) AS at
    FROM wake_targets WHERE lower(bot) = 'engineer' AND substr(item_key, 1, ?) = ? AND branch_sha_at_wake = ?`).get(prefix.length, prefix, sha) as { open: number | null; acted: number | null; at: string | null } | undefined;
  return { open: !!r?.open, wokenAt: r?.at ? Date.parse(r.at) : null, acted: !!r?.acted };
}
/**
 * A known failure on Eric's own PR has a fix path at this head when it came with an action: the board's platform rerun was done (accepted by
 * GitHub; rerun_done_sha, or an older row's accepted rerun) or the flake path was handled (flake_handled_sha). A diagnosis alone is not one.
 */
const knownFailureFixPath = (d: Json, sha: string | null): boolean =>
  !!sha && (d.rerun_done_sha === sha || d.flake_handled_sha === sha || (d.rerun_sha === sha && !!d.rerun_run && d.rerun_refused_sha !== sha && !d.rerun_skipped));
/** Engineer was woken about this item at this head: dispatched since the head (observeWork clears dispatched_at on a new head) or a wake target of its key at this sha. */
function wokenAtHead(db: DatabaseSync, w: WorkItem, sha: string | null): boolean {
  if (!sha || w.sha !== sha) return false;
  if (w.dispatched_at) return true;
  return !!w.wake_key && !!db.prepare('SELECT 1 FROM wake_targets WHERE item_key = ? AND branch_sha_at_wake = ? LIMIT 1').get(w.wake_key, sha);
}
/** Infra reruns per check per head sha. */
export const MAX_INFRA_RERUNS = 1;
export const CLAUDE_RUNS_DIR = () => process.env.CLAUDE_RUNS_DIR || '/workspace/agent-board-data/claude-runs';
export const CI_RERUN_CMD = () => process.env.AB_CI_RERUN_CMD || '/workspace/eric-skills/ops/ci-rerun';
export const PINT_FIX_CMD = () => process.env.AB_PINT_FIX_CMD || '/workspace/eric-skills/ops/pint-fix';
export const DEV_MERGE_CMD = () => process.env.AB_DEV_MERGE_CMD || '/workspace/eric-skills/ops/dev-merge-loop.sh';
/** A scripted push (Pint fix, merge) whose head GitHub has not shown after this long goes to Engineer. */
export const PUSH_SETTLE_MS = 30 * 60_000;
/** Merge attempts per head that came back busy (box queue, run lock) before Engineer gets it. */
export const MAX_MERGE_BUSY = 3;
/** After the board marks a draft ready, how long to wait for the review gate's review-tier label before carding it. */
export const READY_TIER_WAIT_MS = 2 * 3_600_000;
/** Waits that a script resolves: pr-watch re-reads the PR every pass while one is open. */
/** ready_due: a draft whose prerequisites all cleared outside a pr-watch pass (settleStaleChecks); the next pass marks it ready. */
const SCRIPT_WAITS = new Set(['ci_running', 'infra_rerun', 'pint_fix', 'pint_fix_pushed', 'merge_attempt', 'merge_pushed', 'merge_no_conflict', 'merge_busy', 'merge_queued', 'pint_queued', 'review_tier', 'ready_steps', 'ready_due']);

export type WorkItem = {
  id: string; kind: WorkKind; pr: string; sha: string | null; owner: Owner | null; state: WorkState; waiting_on: string | null;
  lease_until: string | null; attempts: number; next_try_at: string | null; card_id: string | null; wake_key: string | null; detail: string | null;
  first_seen_at: string; assigned_at: string | null; dispatched_at: string | null; updated_at: string; resolved_at: string | null; evidence: string | null;
};

export function ensureWorkLedger(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS work_items (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, pr TEXT NOT NULL, sha TEXT, owner TEXT, state TEXT NOT NULL, waiting_on TEXT,
    lease_until TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_try_at TEXT, card_id TEXT, wake_key TEXT, detail TEXT,
    first_seen_at TEXT NOT NULL, assigned_at TEXT, dispatched_at TEXT, updated_at TEXT NOT NULL, resolved_at TEXT, evidence TEXT);
  CREATE INDEX IF NOT EXISTS work_items_open ON work_items(pr) WHERE state <> 'resolved';
  CREATE TABLE IF NOT EXISTS work_transitions (
    id INTEGER PRIMARY KEY, item_id TEXT NOT NULL, at TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL, owner TEXT,
    waiting_on TEXT, reason TEXT, evidence TEXT, sha TEXT);
  CREATE INDEX IF NOT EXISTS work_transitions_item ON work_transitions(item_id, at);`);
}

const COLS = 'id, kind, pr, sha, owner, state, waiting_on, lease_until, attempts, next_try_at, card_id, wake_key, detail, first_seen_at, assigned_at, dispatched_at, updated_at, resolved_at, evidence';
export const getWork = (db: DatabaseSync, id: string): WorkItem | undefined => { ensureWorkLedger(db); return db.prepare(`SELECT ${COLS} FROM work_items WHERE id = ?`).get(id) as WorkItem | undefined; };
export function openWork(db: DatabaseSync, f: { pr?: string; kind?: WorkKind } = {}): WorkItem[] {
  ensureWorkLedger(db);
  return db.prepare(`SELECT ${COLS} FROM work_items WHERE state <> 'resolved' AND (?1 IS NULL OR pr = ?1) AND (?2 IS NULL OR kind = ?2) ORDER BY first_seen_at, id`).all(f.pr ?? null, f.kind ?? null) as WorkItem[];
}
const detailOf = (w: Pick<WorkItem, 'detail'>): Json => { try { return w.detail ? JSON.parse(w.detail) : {}; } catch { return {}; } };
/** Eric tapped "I'll handle it" on this item at its CURRENT head: nothing re-opens, re-dispatches or re-escalates it until the head sha changes (Eric, Dec 11 2026, auth-d6121f4ce693). */
export const handledAtHead = (w: Pick<WorkItem, 'detail' | 'sha'>): boolean => !!w.sha && detailOf(w).handled_sha === w.sha;
/** "I'll handle it": Eric owns the item and the dismissal is tied to its head sha (observeWork's new-head reset makes it the owner's again). */
function markHandled(db: DatabaseSync, w: WorkItem, at: string): void {
  setWork(db, w.id, { state: 'blocked', owner: 'Eric', waiting_on: 'eric', detail: JSON.stringify({ ...detailOf(w), handled_sha: w.sha, handled_at: at }) }, 'eric_handles', at);
}

function telemetry(w: WorkItem, kind: string, f: { from?: string | null; fromWaiting?: string | null; reason?: string; evidence?: string | null; at: string }): void {
  onWorkTransition(w, { from: f.from ?? null, fromWaiting: f.fromWaiting ?? null, reason: f.reason ?? kind, at: f.at }); // flow telemetry: never throws
  const [repo, n] = w.pr.split('#');
  emit({ source: 'work', kind: `work.${kind}`, occurred_at: f.at, outcome: w.state, bot: w.owner, repo, pr: n ?? null, sha: w.sha, correlation_id: w.id,
    meta: { item: w.id, item_kind: w.kind, from: f.from ?? null, to: w.state, owner: w.owner, waiting_on: w.waiting_on, attempts: w.attempts, reason: f.reason ?? null, evidence: f.evidence ?? null, card: w.card_id, wake_key: w.wake_key } });
}

export type WorkPatch = Partial<Pick<WorkItem, 'kind' | 'state' | 'owner' | 'waiting_on' | 'lease_until' | 'attempts' | 'next_try_at' | 'card_id' | 'wake_key' | 'detail' | 'sha' | 'assigned_at' | 'dispatched_at' | 'resolved_at' | 'evidence'>>;

/** Change an item; a state, owner or waiting change is a transition row and a telemetry event. Returns the new row. */
export function setWork(db: DatabaseSync, id: string, patch: WorkPatch, reason: string, at: string): WorkItem | undefined {
  const old = getWork(db, id);
  if (!old) return undefined;
  const next: WorkItem = { ...old, ...patch, updated_at: at };
  const keys = Object.keys(patch) as (keyof WorkPatch)[];
  if (!keys.some((k) => patch[k] !== old[k])) return old;
  db.prepare(`UPDATE work_items SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => (patch[k] ?? null) as any), at, id);
  if (next.state !== old.state || next.owner !== old.owner || next.waiting_on !== old.waiting_on || patch.evidence) {
    db.prepare('INSERT INTO work_transitions (item_id, at, from_state, to_state, owner, waiting_on, reason, evidence, sha) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, at, old.state, next.state, next.owner, next.waiting_on, reason, patch.evidence ?? null, next.sha);
    telemetry(next, next.state === old.state ? 'update' : next.state, { from: old.state, fromWaiting: old.waiting_on, reason, evidence: patch.evidence ?? null, at });
  }
  return next;
}

/**
 * Record that GitHub shows this blocker now. New: unassigned. Resolved before: reopened (a new episode). A new head sha resets the dispatch budget
 * (a new commit gives fresh data; it never proves completion). Returns the current row.
 */
export function observeWork(db: DatabaseSync, o: { id: string; kind: WorkKind; pr: string; sha: string | null; owner: Owner; wake_key?: string | null; detail?: Json }, at: string): WorkItem {
  ensureWorkLedger(db);
  const old = getWork(db, o.id);
  const detail = JSON.stringify({ ...(old ? detailOf(old) : {}), ...(o.detail ?? {}) });
  if (!old) {
    db.prepare(`INSERT INTO work_items (id, kind, pr, sha, owner, state, attempts, wake_key, detail, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, 'unassigned', 0, ?, ?, ?, ?)`)
      .run(o.id, o.kind, o.pr, o.sha, o.owner, o.wake_key ?? null, detail, at, at);
    db.prepare("INSERT INTO work_transitions (item_id, at, from_state, to_state, owner, reason, sha) VALUES (?, ?, NULL, 'unassigned', ?, 'detected', ?)").run(o.id, at, o.owner, o.sha);
    const w = getWork(db, o.id)!;
    telemetry(w, 'detected', { reason: 'detected', at });
    return w;
  }
  if (old.state === 'resolved') {
    return setWork(db, o.id, { state: 'unassigned', kind: o.kind, owner: o.owner, sha: o.sha, attempts: 0, waiting_on: null, lease_until: null, next_try_at: null, card_id: null, resolved_at: null, evidence: null, dispatched_at: null, assigned_at: null, wake_key: o.wake_key ?? old.wake_key, detail }, 'reopened', at)!;
  }
  if (o.sha && old.sha && o.sha !== old.sha) {
    // A new head is a new attempt at the item: fresh budget, its default owner again (an infra rerun, an escalation or Eric's "I'll handle it" was about the old head).
    return setWork(db, o.id, { sha: o.sha, kind: o.kind, owner: o.owner, state: 'unassigned', waiting_on: null, card_id: null, attempts: 0, next_try_at: null, lease_until: null, dispatched_at: null, wake_key: o.wake_key ?? old.wake_key, detail }, 'new_head', at)!;
  }
  return setWork(db, o.id, { detail, wake_key: o.wake_key ?? old.wake_key }, 'observed', at) ?? old;
}

export function resolveWork(db: DatabaseSync, id: string, evidence: string, at: string): void {
  setWork(db, id, { state: 'resolved', waiting_on: null, lease_until: null, resolved_at: at, evidence }, 'verified', at);
}

// ── execution state (pure) ──────────────────────────────────────────────
export type ExecFacts = {
  now: number;
  /** A waiting wake target or a queued pr-watch row for this item: the existing wake path owns it right now. */
  activeTarget: boolean;
  /** Latest dispatch (this ledger's or any wake of the same item key), ms. */
  dispatchedAt: number | null;
  leaseUntil: number | null;
  /** The owner's latest ab call (ISO), undefined when telemetry is unreadable. */
  lastCall: string | null | undefined;
  /** The owner's latest ab call that names THIS item's PR; when set it, not lastCall, decides owner_busy (a bot working another PR is not working this one). Undefined: fall back to lastCall. */
  lastItemCall?: string | null | undefined;
  claudeRunning: boolean;
  /** A legit external wait (checks running at the head, an infra rerun in flight, a draft prerequisite). */
  waitingOn: string | null;
  /** An open card that puts the item to Eric (Engineer re-raised its placeholder as a question, or this ledger's escalation). */
  cardOpen: boolean;
  attempts: number;
  nextTryAt: number | null;
  /** A failed check only: when its pr-watch row was first seen and is still unsent (ms). Unsent for over STALLED_UNSENT_MS dispatches it (stalled_unsent). */
  unsentSince?: number | null;
  /** The item looks exactly as it did at its last dispatch (workStateHash): no new information since. */
  unchangedSinceDispatch?: boolean;
};
export type Decision = { state: WorkState; action: 'none' | 'dispatch' | 'escalate'; waiting_on: string | null; reason: string };

export function decideWork(f: ExecFacts): Decision {
  const ran = f.lastCall && f.dispatchedAt !== null && Date.parse(f.lastCall) > f.dispatchedAt;
  const lastBusy = f.lastItemCall !== undefined ? f.lastItemCall : f.lastCall;
  const busy = !!lastBusy && f.now - Date.parse(lastBusy) < BUSY_WINDOW_MS;
  if (f.cardOpen) return { state: 'blocked', action: 'none', waiting_on: 'eric_card', reason: 'card_open' };
  if (f.claudeRunning) return { state: 'working', action: 'none', waiting_on: 'claude_run', reason: 'claude_running' };
  // The invariant: a failed check unsent for over STALLED_UNSENT_MS is never left to wait (not on running CI, not on a lease that ran out), unless a wake target is open
  // (Engineer was woken), a lease is live, or its dispatch budget and backoff say not yet.
  if (f.unsentSince != null && f.now - f.unsentSince > STALLED_UNSENT_MS && !f.activeTarget && !(f.leaseUntil !== null && f.now < f.leaseUntil)
    && f.attempts < MAX_DISPATCHES && (f.nextTryAt === null || f.now >= f.nextTryAt)) return { state: 'unassigned', action: 'dispatch', waiting_on: null, reason: 'stalled_unsent' };
  if (f.waitingOn) return { state: 'waiting', action: 'none', waiting_on: f.waitingOn, reason: 'external_wait' };
  if (f.activeTarget) return { state: ran ? 'working' : 'assigned', action: 'none', waiting_on: null, reason: 'wake_target_open' };
  if (f.leaseUntil !== null && f.now < f.leaseUntil) return { state: ran ? 'working' : 'assigned', action: 'none', waiting_on: null, reason: 'lease' };
  if (f.dispatchedAt === null) return { state: 'unassigned', action: 'dispatch', waiting_on: null, reason: 'never_dispatched' };
  // The lease ran out and GitHub still shows the blocker.
  if (busy) return { state: 'working', action: 'none', waiting_on: null, reason: 'owner_busy' };
  const state: WorkState = ran ? 'finished_unhandled' : 'failed_to_start';
  if (f.attempts >= MAX_DISPATCHES) return { state, action: 'escalate', waiting_on: null, reason: 'dispatches_exhausted' };
  if (f.nextTryAt !== null && f.now < f.nextTryAt) return { state, action: 'none', waiting_on: 'retry_backoff', reason: 'backoff' };
  // Bounded and state-driven (t1304u): the owner already ran on a redispatch and nothing changed since; a third identical wake would not help.
  if (ran && f.unchangedSinceDispatch && f.attempts >= 2) return { state, action: 'escalate', waiting_on: null, reason: 'unchanged_after_redispatch' };
  return { state, action: 'dispatch', waiting_on: null, reason: ran ? 'redispatch_unhandled' : 'redispatch_not_started' };
}

/** What the item looks like (kind, head, its detail minus timestamps and this ledger's bookkeeping): equal hashes mean no new information. */
export function workStateHash(w: Pick<WorkItem, 'kind' | 'sha' | 'detail'>): string {
  const d = detailOf(w);
  const keep = Object.keys(d).filter((k) => !/_at$/.test(k) && !['dispatch_state', 'outcome_for', 'handled_sha', 'stall'].includes(k)).sort();
  return createHash('sha256').update(JSON.stringify([w.kind, w.sha, keep.map((k) => [k, d[k]])])).digest('hex').slice(0, 16);
}

/**
 * True when an open item of this PR needs a fresh read now (its lease or backoff ran out), so pr-watch reads it even if GitHub shows no change.
 * Also when an owned conflict, failed check or base-behind item (any of blocked, working, assigned, waiting) has no stall record at its head yet
 * or its next stall check is due (detail.stall.due_at, GB-337): a blocked item would otherwise never be read again while GitHub is quiet.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { observeWork, setWork, workDue } from './work-ledger.ts'
 * const db = open(':memory:')
 * const at = '2026-12-29T12:00:00.000Z'
 * const w = observeWork(db, { id: 'conflict:widgets/9', kind: 'conflict', pr: 'widgets#9', sha: 'f'.repeat(40), owner: 'Engineer' }, at)
 * setWork(db, w.id, { state: 'blocked', waiting_on: 'eric_card', detail: JSON.stringify({ stall: { head: w.sha, due_at: '2026-12-29T13:15:00.000Z' } }) }, 'test', at)
 * assert.equal(workDue(db, 'widgets#9', new Date('2026-12-29T13:00:00Z')), false)
 * assert.equal(workDue(db, 'widgets#9', new Date('2026-12-29T13:15:00Z')), true)
 * ```
 */
export function workDue(db: DatabaseSync, pr: string, now: Date): boolean {
  const t = now.getTime();
  return openWork(db, { pr }).some((w) => (!['escalated', 'blocked'].includes(w.state) && w.waiting_on !== 'eric'
    && ((w.lease_until && Date.parse(w.lease_until) <= t) || (w.next_try_at && Date.parse(w.next_try_at) <= t) || w.state === 'unassigned' || SCRIPT_WAITS.has(w.waiting_on ?? '')))
    || stallDue(w, t));
}

/** Open items with no owner doing anything, no legit wait and no card: what the invariant forbids. Read-only. */
export function unownedWork(db: DatabaseSync, now: Date): WorkItem[] {
  return openWork(db).filter((w) => {
    // A stale owner_cooldown (the window has passed) is no wait: it hid #2095 from this invariant on Dec 15 2026.
    const waiting = w.waiting_on === 'owner_cooldown' && !ownerCooling(db, w.owner ?? 'Engineer', now) ? null : w.waiting_on;
    if (w.card_id || waiting) return false;
    if (w.lease_until && Date.parse(w.lease_until) > now.getTime()) return false;
    return !['assigned', 'working', 'blocked', 'escalated', 'waiting'].includes(w.state);
  });
}

/**
 * ab work: open items oldest first (first_seen_at, id); with `all`, every item including resolved ones, most recently updated first;
 * with `unowned`, only the invariant's violations (unownedWork, oldest first; it wins over `all`). `pr` ("<repo>#<n>") filters to one PR.
 * counts is the number of returned items per state. Creates the ledger tables if missing; otherwise read-only.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { ensureWorkLedger, workReport } from './work-ledger.ts'
 * const db = new DatabaseSync(':memory:')
 * ensureWorkLedger(db)
 * const add = db.prepare('INSERT INTO work_items (id, kind, pr, state, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
 * add.run('ci:widgets/1', 'ci', 'widgets#1', 'unassigned', '2026-12-01T00:00:00Z', '2026-12-03T00:00:00Z')
 * add.run('conflict:widgets/2', 'conflict', 'widgets#2', 'working', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')
 * add.run('ci:widgets/3', 'ci', 'widgets#3', 'resolved', '2026-12-01T00:00:00Z', '2026-12-04T00:00:00Z')
 * const now = new Date('2026-12-05T00:00:00Z')
 * const open = workReport(db, { now })
 * assert.deepEqual(open.items.map((w) => w.id), ['ci:widgets/1', 'conflict:widgets/2'])
 * assert.deepEqual(open.counts, { unassigned: 1, working: 1 })
 * assert.equal(workReport(db, { all: true, now }).items[0].id, 'ci:widgets/3')
 * assert.deepEqual(workReport(db, { pr: 'widgets#2', now }).items.map((w) => w.id), ['conflict:widgets/2'])
 * ```
 */
export function workReport(db: DatabaseSync, o: { unowned?: boolean; all?: boolean; pr?: string | null; now: Date }): { items: WorkItem[]; counts: Record<string, number> } {
  ensureWorkLedger(db);
  let items = o.unowned ? unownedWork(db, o.now) : o.all ? (db.prepare('SELECT * FROM work_items ORDER BY updated_at DESC').all() as unknown as WorkItem[]) : openWork(db);
  if (o.pr) items = items.filter((w) => w.pr === o.pr);
  const counts: Record<string, number> = {};
  for (const w of items) counts[w.state] = (counts[w.state] ?? 0) + 1;
  return { items, counts };
}

// ── facts from the box ──────────────────────────────────────────────────
/** A Claude Code run for this PR still running (ops/claude-launch meta.json, status running). */
export function claudeRunningFor(prNumber: number, dir = CLAUDE_RUNS_DIR()): boolean {
  try {
    if (!existsSync(dir)) return false;
    for (const id of readdirSync(dir)) {
      const f = join(dir, id, 'meta.json');
      if (!existsSync(f) || existsSync(join(dir, id, 'result.json'))) continue;
      try { const m = JSON.parse(readFileSync(f, 'utf8')); if (m.status === 'running' && Number(m.pr) === prNumber) return true; } catch { /* skip */ }
    }
  } catch { /* unreadable: not running */ }
  return false;
}

/**
 * What the wake path holds for an item. A waiting wake target is active. An unsent pr-watch row is active only for UNSENT_ACTIVE_MS from its first_seen
 * (pr-watch sends it in that pass); a row pr-watch keeps unsent longer used to make the ledger wait on pr-watch while pr-watch waited on the ledger
 * (rows-backend#2095). `unsentSince` is that row's first_seen however old it is, for the stalled_unsent invariant.
 */
function targetFacts(db: DatabaseSync, wakeKey: string | null, pendingRow: { pr: string; kind: string; ext_id: string } | null | undefined, nowMs: number): { active: boolean; lastWoken: number | null; unsentSince: number | null } {
  let unsentSince: number | null = null;
  if (pendingRow) {
    try {
      const r = db.prepare('SELECT first_seen FROM pr_watch_seen WHERE pr = ? AND kind = ? AND ext_id = ? AND sent_at IS NULL').get(pendingRow.pr, pendingRow.kind, pendingRow.ext_id) as { first_seen: string } | undefined;
      if (r && !Number.isNaN(Date.parse(r.first_seen))) unsentSince = Date.parse(r.first_seen);
    } catch { unsentSince = null; }
  }
  const queued = unsentSince !== null && nowMs - unsentSince <= UNSENT_ACTIVE_MS;
  if (!wakeKey) return { active: queued, lastWoken: null, unsentSince };
  const t = db.prepare("SELECT MAX(CASE WHEN state = 'waiting' THEN 1 ELSE 0 END) AS active, MAX(woken_at) AS last FROM wake_targets WHERE item_key = ?").get(wakeKey) as { active: number | null; last: string | null } | undefined;
  return { active: !!t?.active || queued, lastWoken: t?.last ? Date.parse(t.last) : null, unsentSince };
}

function boardDecisions(db: DatabaseSync): Json[] {
  try { const r = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined; return r ? (JSON.parse(r.json).decisions ?? []) : []; } catch { return []; }
}
// A reply card whose post_comments were all posted or skipped is finished with no top-level answer (postCommentsDone): not open (rows-backend#2446, GB-337).
const openQuestion = (ds: Json[], id: string) => ds.some((d) => d.id === id && d.kind !== 'statement' && !d.answer && !d.superseded_by && !d.settled && !postCommentsDone(d));
/** An open question card the item's owner raised on its PR at its head sha (a card with no sha, or another one, is not about this head): the owner already put the item to Eric. */
const ownerCardAtHead = (ds: Json[], w: Pick<WorkItem, 'pr' | 'owner' | 'sha'>): Json | undefined => {
  const head = w.sha ?? '';
  return cardsOnPr(ds, prIdentity(w.pr)!).find((d) => d.raised_by === w.owner && openQuestion(ds, d.id) && !!head && !!d.sha && (head.startsWith(d.sha) || d.sha.startsWith(head)));
};

// ── automation telemetry (J) ────────────────────────────────────────────
export function automationOp(f: { op: string; item?: string | null; pr?: string | null; sha?: string | null; startedAt: number; outcome: string; retries?: number; ai?: boolean; escalated?: string | null; recovered?: boolean; verified?: boolean; meta?: Json }): void {
  const [repo, n] = String(f.pr ?? '').split('#');
  emit({ source: 'automation', kind: `op.${f.op}`, occurred_at: new Date(f.startedAt).toISOString(), ended_at: new Date().toISOString(), duration_ms: Date.now() - f.startedAt, outcome: f.outcome,
    repo: repo || null, pr: n ?? null, sha: f.sha ?? null, correlation_id: f.item ?? null,
    metrics: { retries: f.retries ?? 0 }, meta: { op: f.op, item: f.item ?? null, ai_involved: !!f.ai, escalation: f.escalated ?? null, recovered: !!f.recovered, verified_progress: !!f.verified, ...(f.meta ?? {}) } });
}

// ── dispatch and escalation ─────────────────────────────────────────────
export type WorkSend = (payload: Record<string, any>) => Promise<boolean>;
export const DISPATCH_INSTRUCTION = `Work the board's scripts could not finish on their own. Each item is a blocker GitHub still shows on one of Eric's PRs. Fix it under the standing OK (hooks/bin/write-approval --standing <kind>; when Claude Code does the fix, launch it with --then standing-push:<kind> so a clean run pushes itself and wakes nobody) or, if it needs Eric's judgment, re-raise its placeholder card as a question. No notice or ab say is needed: the board checks GitHub and closes the item itself when the blocker is gone. ${NOTICE_TAIL}`;

export type Due = { w: WorkItem; entry: WakeEntry; reason: string; /** The pr-watch row this wake covers: marked sent once the wake is accepted, so pr-watch never wakes it a second time. */ pending?: { pr: string; kind: string; ext_id: string } };

/**
 * The dedup state of a dispatch: the item's own state (workStateHash: kind, head, blocker detail) and the try, capped at 2. Unchanged work is
 * handed over once and re-handed once; a later try on the same state is not sent (wakeBot suppresses it, which counts as handed over, so the
 * attempts still run out and the item escalates). A try per attempt used to re-wake the owner about work that had not moved (Eric, Dec 14 2026).
 */
const dispatchState = (w: WorkItem): string => `work:${workStateHash(w)}:${Math.min(w.attempts + 1, 2)}`;

/** One wake for every due item of one owner (one PR's blockers, or one review request), deduped per item, head and attempt. With the Phase 2
 * pilot on (src/claude-dispatch.ts, AB_CLAUDE_DISPATCH=on), Engineer's eligible failed checks go straight to Claude Code instead and are marked
 * dispatched the same way; the rest wake the owner as before. */
async function dispatch(db: DatabaseSync, due: Due[], send: WorkSend | undefined, at: string, instruction = DISPATCH_INSTRUCTION): Promise<string[]> {
  const owner = due[0]?.w.owner;
  if (!send || !owner || owner === 'script' || owner === 'Eric') return [];
  const startedAt = Date.now();
  const attemptOf = (w: WorkItem) => w.attempts + 1;
  const markPending = (list: Due[]) => { for (const { pending } of list) if (pending) { try { db.prepare("UPDATE pr_watch_seen SET sent_at = ?, delivery = 'sent' WHERE pr = ? AND kind = ? AND ext_id = ? AND sent_at IS NULL").run(at, pending.pr, pending.kind, pending.ext_id); } catch { /* no pr-watch table: nothing to mark */ } } };
  const assigned = (w: WorkItem, reason: string, extra: Json = {}) => {
    const backoff = REDISPATCH_BACKOFF_MS[Math.min(attemptOf(w) - 1, REDISPATCH_BACKOFF_MS.length - 1)];
    return { state: 'assigned', attempts: attemptOf(w), dispatched_at: at, assigned_at: w.assigned_at ?? at, lease_until: new Date(Date.parse(at) + LEASE_MS).toISOString(), next_try_at: new Date(Date.parse(at) + LEASE_MS + backoff).toISOString(), waiting_on: null,
      detail: JSON.stringify({ ...detailOf(w), dispatch_state: workStateHash(w), dispatch_reason: reason, ...extra }) } as const;
  };
  if (owner === 'Engineer') {
    const pilot = claudeDispatchPilot(db, due.map(({ w }) => ({ id: w.id, kind: w.kind, owner: w.owner, pr: w.pr, sha: w.sha, attempts: w.attempts, detail: detailOf(w) })));
    const launched = new Map(pilot.launched.map((l) => [l.id, l]));
    if (launched.size) {
      const took = due.filter((d) => launched.has(d.w.id));
      markPending(took);
      for (const { w, reason } of took) {
        setWork(db, w.id, assigned(w, reason, { claude_dispatch_sha: w.sha, claude_launch_id: launched.get(w.id)!.launch_id }), `claude_dispatch:${reason}`, at);
        automationOp({ op: 'claude_dispatch', item: w.id, pr: w.pr, sha: w.sha, startedAt, outcome: launched.get(w.id)!.status, ai: true, meta: { launch_id: launched.get(w.id)!.launch_id } });
      }
      due = due.filter((d) => !launched.has(d.w.id));
      if (!due.length) return took.map((d) => d.w.id);
      return [...took.map((d) => d.w.id), ...await dispatch(db, due, send, at, instruction)];
    }
  }
  // A follow-up after the dispatch cap (ci_followup) says so: still failing, no fix path recorded, and what ends it.
  const tryNote = (w: WorkItem, reason: string) => reason === 'ci_followup'
    ? ` (follow-up ${detailOf(w).followup?.n ?? 1} after ${MAX_DISPATCHES} dispatches: still failing at ${(w.sha ?? '').slice(0, 7)} with no fix path recorded; fix it and push, or re-raise its card as a question to Eric. The board keeps following up until it is green)`
    : attemptOf(w) > 1 ? ` (dispatch ${attemptOf(w)} of ${MAX_DISPATCHES}: ${reason.replace(/_/g, ' ')})` : '';
  const text = due.map(({ w, entry, reason }) => `${entry.ref}${tryNote(w, reason)}`).join('\n');
  const payload = { event: 'work.dispatch', to_bot: owner, text, instruction, read_more: `ab context --bot ${owner}` };
  let ok = false;
  try {
    ok = await wakeBot({ db, kind: 'act', bot: owner.toLowerCase(), items: due.map(({ w, entry }) => ({ ...entry, state: dispatchState(w) })), send, payload, task: 'work-ledger', at, refs: due.map((d) => d.w.id),
      okLine: `work-ledger: dispatched ${owner} on ${due.map((d) => `${d.w.id} (${d.reason}, ${attemptOf(d.w)}/${MAX_DISPATCHES})`).join(', ')}`, failLine: `work-ledger: ${owner}'s webhook did not accept ${due.map((d) => d.w.id).join(', ')}` });
  } catch (e) { console.error(`work-ledger: dispatch of ${due.map((d) => d.w.id).join(', ')} failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`); }
  if (ok) markPending(due);
  for (const { w, reason } of due) {
    const attempt = attemptOf(w);
    const backoff = REDISPATCH_BACKOFF_MS[Math.min(attempt - 1, REDISPATCH_BACKOFF_MS.length - 1)];
    setWork(db, w.id, ok ? assigned(w, reason) : { state: 'failed_to_start', attempts: attempt, next_try_at: new Date(Date.parse(at) + backoff).toISOString() }, ok ? `dispatched:${reason}` : `dispatch_refused:${reason}`, at);
    emit({ source: 'wake', kind: 'work.dispatch', occurred_at: at, outcome: ok ? 'delivered' : 'refused', bot: owner, pr: w.pr.split('#')[1] ?? null, repo: w.pr.split('#')[0], sha: w.sha, correlation_id: w.id, trigger: attempt > 1 ? 'retry' : 'event',
      meta: { item: w.id, reason, attempt, of: MAX_DISPATCHES, batch: due.length, state_hash: workStateHash(w), prev_state_hash: detailOf(w).dispatch_state ?? null,
        state_changed: detailOf(w).dispatch_state ? detailOf(w).dispatch_state !== workStateHash(w) : null, dedupe_key: `work:${w.sha ?? ''}:${attempt}`, lease_at_dispatch: w.lease_until, prior_state: w.state } });
    automationOp({ op: 'dispatch', item: w.id, pr: w.pr, sha: w.sha, startedAt, outcome: ok ? 'ok' : 'refused', retries: attempt - 1, ai: true, escalated: null, recovered: attempt > 1 });
  }
  return ok ? due.map((d) => d.w.id) : [];
}

type GrokSend = (payload: Record<string, any>) => Promise<boolean>;
const GROK_ENV = fileURLToPath(new URL('../.env', import.meta.url));
/** Where a no-card alert wakes Grok Bot: the given sender (tests), else Grok Bot's own board webhook, as the re-wakes and the failure hook use. */
const grokSender = (db: DatabaseSync, send?: GrokSend): GrokSend => send ?? (makeRewakeSend(db, { envFile: GROK_ENV }) as unknown as GrokSend);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const prLink = (pr: string) => `https://github.com/ROWSHR/${pr.replace('#', '/pull/')}`;

/** Wake targets waiting on a labeled PR end as closed (Eric's answers and nudges stay): nothing re-wakes or reminds a bot about it, and they stay out of the stuck counts. */
export function closeNotReadyTargets(db: DatabaseSync, pr: string, at: string): number {
  const rows = db.prepare("SELECT key, kind, bot, item_key, label, link, ask_ids, notification_id FROM wake_targets WHERE state = 'waiting' AND kind = 'pr' AND pr = ? AND coalesce(item_kind, '') NOT IN ('answer', 'nudge')").all(pr) as Parameters<typeof endTarget>[1][];
  for (const t of rows) endTarget(db, t, 'closed', at);
  return rows.length;
}

/** The activity-log kind of a work escalation: an owner could not clear items after MAX_DISPATCHES (one line and one Grok Bot wake per set of items). */
export const ESCALATION_KIND = 'wake.work_escalation';
const ESCALATION_PREFIX = 'grok-work-escalation-';

/**
 * Everything one owner could not finish after MAX_DISPATCHES: one activity-log line and one wake to Grok Bot, never a card on Eric's Home (Eric,
 * Dec 16 2026 10:47 AM ET, card grok-work-escalation-engineer-5636c0c5d8: "I don't want to see this"). Same path as CI infrastructure failures and
 * the stuck and silent bot alerts (rewake.ts tellBotNoCard), at most once per set of items per 2 hours (the failure hook's DEDUPE_MS). The items are
 * marked escalated with the old card id as their marker, so they are not escalated again until their head sha changes. An item Eric took at its
 * current head ("I'll handle it"), or one already escalated, is never escalated again (Eric, Dec 11 2026: "You already asked me about this").
 * `lead` replaces "after <MAX_DISPATCHES> tries" in the text (a stalled blocker, GB-337, was not tried that many times). Returns the escalation id,
 * or null when nothing was left to escalate.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { escalateWork, getWork, observeWork } from './work-ledger.ts'
 * const db = open(':memory:')
 * const now = new Date('2026-12-29T18:00:00Z')
 * const w = observeWork(db, { id: 'conflict:widgets/9', kind: 'conflict', pr: 'widgets#9', sha: 'f'.repeat(40), owner: 'Engineer' }, now.toISOString())
 * return escalateWork(db, 'Engineer', [w], now, 'merge conflict on #9 unresolved on GitHub for 3 h', async () => true, 'while it stalled').then((id) => {
 *   assert.match(String(id), /^grok-work-escalation-engineer-/)
 *   assert.equal(getWork(db, w.id)?.state, 'escalated')
 *   const line = db.prepare("SELECT text FROM activity_log WHERE kind = 'wake.work_escalation'").get() as { text: string }
 *   assert.match(line.text, /could not clear 1 PR blocker while it stalled \(merge conflict on #9 unresolved on GitHub for 3 h\)/)
 *   return escalateWork(db, 'Engineer', [getWork(db, w.id)!], now, 'again')
 * }).then((again) => assert.equal(again, null))
 * ```
 */
export async function escalateWork(db: DatabaseSync, owner: string, all0: WorkItem[], now: Date, why: string, grokSend?: GrokSend, lead?: string): Promise<string | null> {
  const items = all0.filter((w) => !handledAtHead(w) && !(w.state === 'escalated' && w.card_id));
  if (!items.length) return null;
  const id = ESCALATION_PREFIX + slug(owner) + '-' + createHash('sha256').update(items.map((w) => w.id + '@' + (w.sha ?? '')).sort().join('\n')).digest('hex').slice(0, 10);
  const prs = [...new Set(items.map((w) => w.pr))];
  const lines = items.map((w) => { const d = detailOf(w); return w.pr + ' ' + (d.label ?? w.kind) + (w.sha ? ' at ' + w.sha.slice(0, 7) : '') + ': ' + w.state.replace(/_/g, ' ') + ' after ' + w.attempts + ' dispatch' + (w.attempts === 1 ? '' : 'es'); });
  const what = owner + ' could not clear ' + items.length + ' PR blocker' + (items.length === 1 ? '' : 's') + ' ' + (lead ?? 'after ' + MAX_DISPATCHES + ' tries') + ' (' + why + '): ' + lines.join('; ') + '.';
  await tellBotNoCard(db, grokSender(db, grokSend), {
    kind: ESCALATION_KIND, key: id, bot: 'Grok Bot', category: 'recovery', itemKey: items.length === 1 ? items[0].wake_key : null, withinMs: DEDUPE_MS,
    text: (what + ' Eric gets no card about this; the items stay escalated until a new commit. ' + NOTICE_TAIL).slice(0, 800),
    data: { key: id, bot: 'Grok Bot', owner, prs, items: items.map((w) => w.id) },
    items: items.map((w) => ({ key: w.wake_key ?? w.id, kind: 'pr', ref: w.pr + ' ' + (detailOf(w).label ?? w.kind), pr: w.pr, link: prLink(w.pr), state: id })),
    refs: [id, ...items.map((w) => w.id)],
    payload: { event: 'work.escalation', to_bot: 'Grok Bot', item_key: id, prs,
      instruction: what + ' Eric gets no card about this. Find out why ' + owner + ' could not clear them; the board does not dispatch them again until the PR gets a new commit.',
      read_more: 'ab context --bot Grok Bot' },
    task: 'work-escalation', okLine: 'work-ledger: told Grok Bot about ' + id, failLine: "work-ledger: Grok Bot's webhook did not accept the work escalation wake " + id,
  }, now);
  const at = now.toISOString();
  for (const w of items) setWork(db, w.id, { state: 'escalated', card_id: id, waiting_on: null }, 'escalated:' + why, at);
  return id;
}

/** Eric's answer on an escalation card: retry gives the items a fresh budget; handle makes him the owner (no more dispatches). */
export function applyEscalationAnswers(db: DatabaseSync, at: string): void {
  settleCards(db, openCardIds(db, ESCALATION_PREFIX), { answer: 'Not needed: work escalations go to the activity log and Grok Bot.' }, new Date(at));
  const ds = boardDecisions(db);
  for (const w of openWork(db).filter((x) => x.state === 'escalated' && x.card_id)) {
    const d = ds.find((x) => x.id === w.card_id);
    const a = d?.answer?.answer;
    if (a === 'retry') setWork(db, w.id, { state: 'unassigned', attempts: 0, card_id: null, next_try_at: null, lease_until: null, dispatched_at: null }, 'eric_retry', at);
    else if (a === 'handle') markHandled(db, w, at);
    else if (d && (d.superseded_by || d.settled)) setWork(db, w.id, { state: 'unassigned', attempts: 0, card_id: null, dispatched_at: null }, 'card_closed', at);
  }
}

// ── stalled blockers (GB-337) ───────────────────────────────────────────
// rows-backend#2446, Dec 28-29 2026: a conflict sat blocked for days on a finished reply card, and on Dec 29 Engineer merged locally, the
// pre-commit hook's php-check timed out (jobs 2586, 2587, exit 124) and nothing was pushed. Nobody was told. Deterministic, no LLM:
// a conflict, failed check or base-behind blocker a bot owns that sees no push for STALLED_BLOCKER_MS (clock below) wakes its owner once as
// stuck; still no push STALLED_BLOCKER_MS after that wake goes to escalateWork (activity log and Grok Bot, never Eric's Home: Eric, Dec 16 2026).

/**
 * How long an owned blocker may go without a push before its owner is woken as stuck, and again before it is escalated (env AB_STALLED_BLOCKER_MS, ms).
 *
 * @example
 * ```ts
 * import { STALLED_BLOCKER_MS } from './work-ledger.ts'
 * const prev = process.env.AB_STALLED_BLOCKER_MS
 * delete process.env.AB_STALLED_BLOCKER_MS
 * assert.equal(STALLED_BLOCKER_MS(), 75 * 60_000)
 * process.env.AB_STALLED_BLOCKER_MS = '600000'
 * assert.equal(STALLED_BLOCKER_MS(), 600_000)
 * if (prev === undefined) delete process.env.AB_STALLED_BLOCKER_MS; else process.env.AB_STALLED_BLOCKER_MS = prev
 * ```
 */
export const STALLED_BLOCKER_MS = (): number => { const v = Number(process.env.AB_STALLED_BLOCKER_MS); return Number.isFinite(v) && v > 0 ? v : 75 * 60_000; };
/** A queued or running php-check job or Claude run on the branch pauses the clock (work in progress), at most this long per clock start: a hung job never hides a stall. */
const STALL_WORK_PAUSE_CAP_MS = 60 * 60_000;
/** While the clock is paused, pr-watch re-reads the PR this often to look again. */
const STALL_RECHECK_MS = 15 * 60_000;
const STALL_KINDS = new Set<WorkKind>(['conflict', 'failed_check', 'base_behind']);
/** The states the stall clock watches; unassigned, finished_unhandled and failed_to_start are the redispatch loop's, which ends in its own escalation. */
const STALL_STATES = new Set<WorkState>(['blocked', 'working', 'assigned', 'waiting']);

const stallWatched = (w: WorkItem): boolean => STALL_KINDS.has(w.kind) && STALL_STATES.has(w.state) && w.owner !== 'script' && w.owner !== 'Eric' && !handledAtHead(w);

/** pr-watch must read this PR now: a watched item has no stall record yet, or its next stall check (detail.stall.due_at) is here. */
function stallDue(w: WorkItem, t: number): boolean {
  if (!stallWatched(w)) return false;
  const s = detailOf(w).stall;
  if (!s || s.head !== w.sha) return true;
  return !!s.due_at && Date.parse(s.due_at) <= t;
}

/** When the item's current episode began: its latest detected / reopened / new_head transition (the last head change the ledger saw), else first_seen_at. */
function episodeStart(db: DatabaseSync, w: WorkItem): string {
  const r = db.prepare("SELECT max(at) AS at FROM work_transitions WHERE item_id = ? AND reason IN ('detected', 'reopened', 'new_head')").get(w.id) as { at: string | null } | undefined;
  return r?.at ?? w.first_seen_at;
}

/** Milliseconds of [from, to] inside box pauses (src/box-pause.ts): nothing runs then, bots included. */
const pausedWithin = (pauses: PauseWindow[], from: number, to: number): number =>
  pauses.reduce((s, p) => s + Math.max(0, Math.min(to, p.end) - Math.max(from, p.start)), 0);

/** A real open question on this PR at this head, by anyone (a finished reply card is not one, postCommentsDone): Eric has the next move. */
const ericQuestionAtHead = (ds: Json[], w: Pick<WorkItem, 'pr' | 'sha'>): boolean => {
  const head = w.sha ?? '';
  const id = prIdentity(w.pr);
  return !!head && !!id && cardsOnPr(ds, id).some((d) => openQuestion(ds, d.id) && !!d.sha && (head.startsWith(d.sha) || d.sha.startsWith(head)));
};

const LABEL_OF: Record<string, string> = { conflict: 'merge conflict', failed_check: 'failed check', base_behind: 'base behind' };
const hoursSince = (from: string, t: number): string => { const h = (t - Date.parse(from)) / 3_600_000; return h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : `${Math.round(h * 10) / 10} h`; };
const timeoutLine = (lt: Json | undefined): string => lt?.at ? `local ${String(lt.origin ?? 'php-check').replace(/_/g, '-')} check timed out at ${etTime(new Date(lt.at))} (php-check job ${lt.job}${lt.summary ? `: ${lt.summary}` : ''})` : '';

/**
 * A php-check job on the PR's branch that timed out since the item's episode began (the pre-commit hook's jobs have bot 'hook' and wake nobody):
 * recorded as detail.local_check_timeout, with one work_transitions row (reason local_check_timeout) the first time each job is seen.
 */
function recordLocalTimeout(db: DatabaseSync, w: WorkItem, branch: string, deps: PrWorkDeps, at: string): WorkItem {
  if (!branch) return w;
  const hit = (deps.localCheckTimeout ?? phpCheckTimeout)(branch, episodeStart(db, w));
  const d = detailOf(w);
  if (!hit || d.local_check_timeout?.job === hit.job) return w;
  const next = setWork(db, w.id, { detail: JSON.stringify({ ...d, local_check_timeout: hit }) }, 'local_check_timeout', at) ?? w;
  const evidence = `php-check job ${hit.job} on ${branch} (${hit.origin ?? 'origin unknown'}) timed out at ${hit.at}${hit.summary ? `: ${hit.summary}` : ''}`;
  db.prepare('INSERT INTO work_transitions (item_id, at, from_state, to_state, owner, waiting_on, reason, evidence, sha) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(w.id, at, w.state, w.state, w.owner, w.waiting_on, 'local_check_timeout', evidence, w.sha);
  telemetry(next, 'local_check_timeout', { from: w.state, fromWaiting: w.waiting_on, reason: 'local_check_timeout', evidence, at });
  return next;
}

const STALL_INSTRUCTION = `A PR blocker you own has had no push for a while and looks stuck. Finish it and push (under its standing OK), or, if it needs Eric's judgment, re-raise its card as a question. If a local check timed out, rerun it or split the commit; do not leave a local merge or commit unpushed. If nothing is pushed the board escalates it to Grok Bot. ${NOTICE_TAIL}`;

/**
 * The stall clock of one PR's owned blockers, after the ledger's pass. The clock starts at the later of the owner's last pickup (dispatch, wake,
 * assignment, the stage-1 stuck wake) and the item's last head change (else its episode's start), and does not run while Eric has the move (an
 * open question at the head) or during box pauses; a php-check job or Claude run on the branch pauses it for at most STALL_WORK_PAUSE_CAP_MS.
 * Pauses are accounted pass by pass in detail.stall. Stage 1: one wake to the owner (state stall:<head>:1). Stage 2: escalateWork. A new head
 * starts over. Returns the escalated item ids.
 */
async function stallStep(db: DatabaseSync, c: { pr: string; number: number; sha: string | null; branch: string }, ds: Json[], now: Date, deps: PrWorkDeps): Promise<string[]> {
  const at = now.toISOString(), t = now.getTime(), limit = STALLED_BLOCKER_MS();
  let pauses: PauseWindow[] = [];
  try { pauses = boxPauses(db, now); } catch { /* no activity log: wall clock */ }
  let busy: boolean | null = null;
  const working = () => busy ??= (!!c.branch && (deps.phpCheckBranches ?? (() => phpCheckActiveBranches()))().has(c.branch)) || (deps.claudeRunning ?? claudeRunningFor)(c.number);
  const wakes: { w: WorkItem; line: string }[] = [];
  const escalations: { w: WorkItem; why: string }[] = [];
  for (const w0 of openWork(db, { pr: c.pr })) {
    if (!STALL_KINDS.has(w0.kind)) continue;
    const w = recordLocalTimeout(db, w0, c.branch, deps, at);
    if (!stallWatched(w)) continue;
    const d = detailOf(w);
    const prev: Json = d.stall?.head === w.sha ? d.stall : {};
    const stage = Number(prev.stage ?? 0);
    if (stage >= 2) continue;
    const headAt = Date.parse(episodeStart(db, w));
    const picks = [w.dispatched_at, w.assigned_at, prev.woke_at].map((x) => (x ? Date.parse(x) : NaN)).concat(targetFacts(db, w.wake_key, null, t).lastWoken ?? NaN).filter((x) => !Number.isNaN(x));
    const startMs = Math.max(headAt, ...picks);
    const start = new Date(startMs).toISOString();
    const fresh = prev.start !== start;
    let paused = fresh ? 0 : Number(prev.paused_ms ?? 0);
    let workPaused = fresh ? 0 : Number(prev.work_paused_ms ?? 0);
    const last = fresh ? startMs : Math.max(startMs, Date.parse(prev.last_at ?? start));
    const delta = Math.max(0, t - last - pausedWithin(pauses, last, t));
    const why = ericQuestionAtHead(ds, w) ? 'eric_question' : working() && workPaused < STALL_WORK_PAUSE_CAP_MS ? 'work_in_progress' : null;
    if (why === 'eric_question') paused += delta;
    else if (why === 'work_in_progress') { const add = Math.min(delta, STALL_WORK_PAUSE_CAP_MS - workPaused); workPaused += add; paused += add; }
    const elapsed = Math.max(0, t - startMs - pausedWithin(pauses, startMs, t) - paused);
    const next: Json = { ...prev, head: w.sha, stage, start, paused_ms: paused, work_paused_ms: workPaused, last_at: at, paused: why,
      due_at: new Date(why ? t + STALL_RECHECK_MS : t + Math.max(0, limit - elapsed)).toISOString() };
    const label = `${LABEL_OF[w.kind] ?? w.kind}${d.check ? ` "${d.check}"` : ''} on #${c.number}`;
    const lt = timeoutLine(d.local_check_timeout);
    if (!why && elapsed >= limit && !deps.dryRun && !deps.seedPass) {
      if (stage === 0) {
        Object.assign(next, { stage: 1, at, since: start });
        wakes.push({ w, line: `${c.pr} ${label} at ${(w.sha ?? '').slice(0, 7)} is stuck: nothing pushed since ${etTime(new Date(start))} (${hoursSince(start, t)})${lt ? `; ${lt}` : ''}. ${prLink(c.pr)}` });
      } else {
        Object.assign(next, { stage: 2, escalated_at: at, due_at: null });
        escalations.push({ w, why: `${label} unresolved on GitHub for ${hoursSince(prev.since ?? start, t)}; ${w.owner} was re-woken as stuck at ${etTime(new Date(prev.at ?? start))} and nothing was pushed${lt ? `; ${lt}` : ''}` });
      }
    }
    setWork(db, w.id, { detail: JSON.stringify({ ...detailOf(getWork(db, w.id) ?? w), stall: next }) }, 'stall_clock', at);
  }
  if (wakes.length) {
    const owner = wakes[0].w.owner ?? 'Engineer';
    let ok = false;
    if (deps.send) {
      const text = wakes.map((x) => x.line).join('\n');
      try {
        ok = await wakeBot({ db, kind: 'act', bot: owner.toLowerCase(), send: deps.send, task: 'work-ledger', at, refs: wakes.map((x) => x.w.id),
          items: wakes.map(({ w, line }) => ({ key: w.wake_key ?? w.id, kind: w.kind === 'failed_check' ? 'check' : w.kind, ref: line, label: `#${c.number} stuck ${LABEL_OF[w.kind] ?? w.kind}`, pr: c.pr, sha: w.sha, link: prLink(c.pr), state: `stall:${w.sha ?? ''}:1` })),
          payload: { event: 'work.stalled', to_bot: owner, stuck: true, text, instruction: STALL_INSTRUCTION, read_more: `ab context --bot ${owner}` },
          okLine: `work-ledger: woke ${owner} as stuck on ${wakes.map((x) => x.w.id).join(', ')}`, failLine: `work-ledger: ${owner}'s webhook did not accept the stuck wake for ${wakes.map((x) => x.w.id).join(', ')}` });
      } catch (e) { console.error(`work-ledger: stuck wake for ${wakes.map((x) => x.w.id).join(', ')} failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`); }
    }
    // Recorded whether or not the webhook took it: one stuck wake per head; an owner who cannot be reached is escalated on the same clock.
    for (const { w, line } of wakes) {
      const cur = getWork(db, w.id)!;
      const s = detailOf(cur).stall;
      setWork(db, w.id, { detail: JSON.stringify({ ...detailOf(cur), stall: { ...s, woke_at: at, delivered: ok, due_at: new Date(t + limit).toISOString() } }) }, 'stall_clock', at);
      db.prepare('INSERT INTO work_transitions (item_id, at, from_state, to_state, owner, waiting_on, reason, evidence, sha) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(w.id, at, cur.state, cur.state, cur.owner, cur.waiting_on, ok ? 'stalled_woken' : 'stalled_wake_refused', line.slice(0, 500), cur.sha);
      emit({ source: 'wake', kind: 'work.stalled', occurred_at: at, outcome: ok ? 'delivered' : 'refused', bot: owner, repo: c.pr.split('#')[0], pr: String(c.number), sha: w.sha, correlation_id: w.id, meta: { item: w.id, stage: 1, since: s?.since ?? null } });
    }
  }
  const out: string[] = [];
  for (const { w, why } of escalations) {
    const cur = getWork(db, w.id)!;
    // A failed check on Eric's own PR is never escalated into silence: the ledger keeps following Engineer up on it (CI_FOLLOWUP_BACKOFF_MS, DE-72 follow-up).
    if (deps.own && cur.kind === 'failed_check') {
      emit({ source: 'automation', kind: 'op.stall_escalation', occurred_at: at, outcome: 'ci_followup', repo: c.pr.split('#')[0], pr: String(c.number), sha: w.sha, correlation_id: w.id, meta: { item: w.id, why } });
      continue;
    }
    const id = await escalateWork(db, cur.owner ?? 'Engineer', [cur], now, why, deps.grokSend, 'after a stuck wake, with nothing pushed');
    if (id) out.push(w.id);
    emit({ source: 'automation', kind: 'op.stall_escalation', occurred_at: at, outcome: id ? 'escalated' : 'skipped', repo: c.pr.split('#')[0], pr: String(c.number), sha: w.sha, correlation_id: w.id, meta: { item: w.id, why } });
  }
  return out;
}

// ── one PR of Eric's (pr-watch) ─────────────────────────────────────────
export type PrWorkDeps = {
  /** Branches with a php-check job queued or running (default: the box's queue). */
  phpCheckBranches?: () => Set<string>;
  /** The latest php-check job on a branch that timed out after an ISO time (default: the box's queue, src/php-check-queue.ts phpCheckTimeout). */
  localCheckTimeout?: (branch: string, since: string) => PhpCheckTimeout | null;
  send?: WorkSend;
  /** Where a CI infrastructure escalation wakes Grok Bot (default: Grok Bot's own board webhook, as the re-wakes and the failure hook use). */
  grokSend?: (payload: Record<string, any>) => Promise<boolean>;
  dryRun?: boolean;
  /** Eric's own PR (author aribennett1): only these get infra reruns and auto-ready. */
  own?: boolean;
  claudeRunning?: (n: number) => boolean;
  lastCall?: (bot: string) => string | null | undefined;
  /** The bot's latest ab call naming this PR (see lastAbCallForPr); default: lastCall when given, else telemetry. */
  lastItemCall?: (bot: string, repo: string, pr: number) => string | null | undefined;
  /** The failed job's log (tail), for classification. Null when it cannot be read. */
  failureLog?: (runUrl: string) => Promise<string | null>;
  /** Annotations of a cancelled check run's job (timeout or not), and its log. */
  cancelAnnotations?: (jobUrl: string) => Promise<string | null>;
  jobLog?: (jobUrl: string) => Promise<string | null>;
  /** Removes the "Not Ready For Tests" label from a retargeted PR (default: gh pr edit --remove-label). */
  unlabel?: (repo: string, n: number, label: string) => Promise<boolean>;
  /** Adds the "Not Ready For Tests 🚧" label to a draft or a PR not based on dev (default: gh pr edit --add-label). */
  addLabel?: (repo: string, n: number) => Promise<boolean>;
  /** pr-watch only: this PR is Eric's own or one he took over (src/pr-watch.ts). */
  ericPr?: boolean;
  /** Rerun one whole run with `gh run rerun <id>` (a cancelled run a passing twin replaced). Resolves to whether GitHub accepted it. */
  rerunRun?: (repo: string, runId: string) => Promise<boolean>;
  /** Rerun the failed jobs of one run under the standing infra OK. Resolves to whether GitHub accepted the rerun. */
  rerun?: (a: { pr: string; runId: string; branch: string; check: string; sha: string }) => Promise<boolean>;
  /** GitHub's run_attempt of a workflow run (1 = never rerun), or null when it cannot be read (default: gh api .../actions/runs/<id>). */
  runAttempt?: (repo: string, runId: string) => Promise<number | null>;
  /** Mark a draft ready for review. */
  markReady?: (repo: string, n: number) => Promise<boolean>;
  /** QA's recorded verdicts at shas of this PR. */
  qaRecords?: (repoFull: string, n: number) => { sha: string; verdict: string | null }[];
  /** The PR's own edits are the same at two shas against origin/<base> (default src/merge-only-cards.ts ownEditsSame; tests stub it). */
  sameEdits?: (base: string, oldSha: string, newSha: string) => boolean;
  /** pr-watch's seeding pass: observe only, dispatch nothing (a brand-new board stays quiet). */
  seedPass?: boolean;
  /** Cancelling the test runs of a PR not based on dev (src/not-dev-ci.ts cancelNotDevTests; pr-watch only, with ericPr). Tests stub gh and cancel here. */
  notDevCi?: NotDevCiDeps;
  /** Eric chose to keep this draft (src/my-pr-status.ts readyChoice 'hold'). */
  heldDraft?: boolean;
  /** Background script runs (ops/pint-fix, dev-merge-loop.sh --merge-one). */
  jobs?: JobRunner;
  /** Right after mark-ready: auto-merge and the ready label. */
  afterReady?: (repo: string, n: number) => Promise<{ autoMerge: boolean; label: boolean }>;
  /** Once the gate labeled the tier: request the shortfall of reviewers. done = nothing more to do. */
  requestReviewers?: (repo: string, n: number) => Promise<{ done: boolean; requested: boolean; tier: number | null; need: number; have: string[]; add: string[]; reason: string }>;
  /**
   * Collect this PR's due items here instead of dispatching them, so the caller (pr-watch, after every PR of its pass) hands them to
   * flushDeferredDispatches: one wake per owner per cooldown window carrying its due items across all PRs, oldest first. Dispatching per PR
   * in pr-watch's newest-first order let newer PRs take every window, and older ones (#2095, Dec 15 2026) never got a turn.
   */
  deferDispatch?: Due[];
};

/** ops/pint-fix exit codes (eric-skills ops/pint-fix header). */
const PINT_EXIT: Record<number, string> = { 2: 'usage', 3: 'refused (not his open PR at this head)', 4: 'Pint errored', 5: 'Pint changed nothing', 6: 'the local mini-CI failed after Pint', 7: 'the approval or push was refused' };

const blkKey = (pr: string, kind: string, extId: string) => makeItemKey('blk', `${pr.replace('#', '/')}:${kind}:${extId}`);

export async function defaultFailureLog(runUrl: string): Promise<string | null> {
  const id = runIdOf(runUrl);
  if (!id) return null;
  try { return (await ghRun(['run', 'view', id, '--repo', 'ROWSHR/rows-backend', '--log-failed'], 'work-ledger', 'run view', 32 << 20)).slice(-20_000); } catch { return null; }
}

/**
 * Cancelled CI runs (GB-273, Eric, Dec 15 2026 12:03 PM ET: "Yes. Preferably the script should also send the hang and save some AI use").
 * A check run cancelled because it hit the job timeout is a hang: Engineer's, as a failing check, not infra. The job's annotations say so
 * ("The job has exceeded the maximum execution time of ..."). The likely hung test comes from the job log: the last test that started but
 * never finished, else the last 30 log lines. Cancels for any other reason keep today's behavior.
 */
const TIMEOUT_CANCEL = /exceeded the maximum execution time|maximum execution time of \d+/i;
const jobIdOf = (url: string): string | null => /\/job\/(\d+)/.exec(url)?.[1] ?? null;

export async function cancelAnnotations(jobUrl: string): Promise<string | null> {
  const job = jobIdOf(jobUrl);
  if (!job) return null;
  try { return await ghRun(['api', `repos/ROWSHR/rows-backend/check-runs/${job}/annotations`, '--jq', '[.[].message] | join("\\n")'], 'work-ledger', 'api annotations'); } catch { return null; }
}

export async function jobLog(jobUrl: string): Promise<string | null> {
  const job = jobIdOf(jobUrl);
  if (!job) return null;
  try { return await ghRun(['api', `repos/ROWSHR/rows-backend/actions/jobs/${job}/logs`], 'work-ledger', 'api job logs', 32 << 20); } catch { return null; }
}

/** Pure. The likely hung test from a job log, or its last 30 lines. */
export function hangExcerpt(log: string | null): string {
  if (!log) return 'job log not available';
  const lines = log.split('\n').map((l) => l.replace(/^\uFEFF/, '').replace(/^\S+Z\s/, '').trimEnd()).filter((l) => l.trim());
  // Pest / PHPUnit progress: a finished test prints ✓, ✔, ⨯, - or a result word; a started test prints its name with no result.
  const done = /^\s*(✓|✔|⨯|✘|ⅹ|-|!|\?)\s|^\s*(PASS|FAIL|WARN|SKIP|TODO|INCOMPLETE)\b|^\s*(OK|FAILURES!|ERRORS!)\b/;
  const noise = /^\s*(##\[|Running|\d+\)|Run |composer|npm|>|Post |Complete|Cleaning|\[)/i;
  let lastDone = -1;
  lines.forEach((l, i) => { if (done.test(l)) lastDone = i; });
  const started = lines.map((l, i) => ({ l, i })).filter(({ l, i }) => i > lastDone && !noise.test(l) && !/^\s*$/.test(l));
  if (started.length) return `likely hung test: ${started[0].l.trim()}`;
  return `last ${Math.min(30, lines.length)} log lines:\n${lines.slice(-30).join('\n')}`;
}

export const defaultRerunRun: NonNullable<PrWorkDeps['rerunRun']> = (repo, runId) =>
  ghWrite(['run', 'rerun', runId, '-R', 'ROWSHR/' + repo], 'work-ledger', 'run rerun').then(() => true, (e) => { console.error('work-ledger: gh run rerun ' + runId + ' refused: ' + errText(e)); return false; });

export const defaultRerun: NonNullable<PrWorkDeps['rerun']> = (a) => new Promise((resolve) => {
  execFile(CI_RERUN_CMD(), ['--pr', a.pr.split('#')[1], '--run-id', a.runId, '--branch', a.branch, '--sha', a.sha, '--check', a.check], { timeout: 120_000 }, (err, _out, stderr) => {
    if (err) console.error(`work-ledger: ci-rerun refused ${a.pr} run ${a.runId}: ${String(stderr ?? '').trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
    invalidateGhReads();
    resolve(!err);
  });
});
/**
 * GitHub's run_attempt for workflow run `runId` of ROWSHR/<repo> (1 = never rerun), read with gh api. Resolves to null when gh fails or the
 * answer is not a positive integer; never throws.
 *
 * @no-example calls gh api against GitHub
 */
export const defaultRunAttempt: NonNullable<PrWorkDeps['runAttempt']> = async (repo, runId) => {
  try {
    const out = await ghRun(['api', `repos/ROWSHR/${repo}/actions/runs/${runId}`, '--jq', '.run_attempt'], 'work-ledger', 'api run_attempt');
    const n = Number(String(out).trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch { return null; }
};
export const defaultMarkReady: NonNullable<PrWorkDeps['markReady']> = async (repo, n) => {
  try { await ghRun(['pr', 'ready', String(n), '--repo', `ROWSHR/${repo}`], 'work-ledger', 'pr ready'); return true; } catch { return false; }
};

/** Why a draft of Eric's is not ready yet; empty = mark it ready. */
/**
 * Verification reuse (Eric, Dec 17 2026: "Reuse verification results when relevant code ... remain unchanged"): QA's records that cover a head.
 * A record at the head itself; else the newest record whose PR own edits are the same as the head's (only base merges since, src/merge-only-cards.ts
 * ownEditsSame), carried to the head instead of a second QA review of the same change. CI still runs at the head; only QA's reading is reused.
 */
export function qaRecordsAtHead<T extends { sha: string }>(records: T[], head: string, sameEdits?: (oldSha: string) => boolean): { rec: T[]; carriedFrom: string | null } {
  const at = records.filter((r) => r.sha && head.startsWith(r.sha));
  if (at.length || !sameEdits || !head) return { rec: at, carriedFrom: null };
  const last = records.filter((r) => r.sha).at(-1);
  return last && sameEdits(last.sha) ? { rec: [last], carriedFrom: last.sha } : { rec: [], carriedFrom: null };
}

export function draftPrerequisites(data: Json, qa: { sha: string; verdict: string | null }[], held: boolean, sameEdits?: (oldSha: string) => boolean): string[] {
  const out: string[] = [];
  const head = String(data?.headRefOid ?? '');
  const ci = ciState(data);
  if (held) out.push('eric_hold');
  if (data?.baseRefName && !DEFAULT_BRANCHES.has(String(data.baseRefName))) out.push('stacked_base_open');
  if (ci.running.length) out.push('checks_running');
  if (ci.failed.length) out.push('checks_failing');
  if (!ci.green && !ci.running.length && !ci.failed.length) out.push('checks_missing');
  if (isConflicting(data)) out.push('conflict');
  if ((data?.reviewThreads?.nodes ?? []).some((t: Json) => !t?.isResolved && !t?.isOutdated)) out.push('open_threads');
  if (!qaRecordsAtHead(qa, head, sameEdits).rec.some((r) => r.verdict === 'approve')) out.push('qa_pass_at_head');
  return out;
}

/** draftPrerequisites for one PR with the ledger's deps: QA's records, the hold, and verification reuse across base merges (ownEditsSame). */
function draftPrereqsOf(ref: { repo: string; number: number }, data: Json, deps: Pick<PrWorkDeps, 'qaRecords' | 'heldDraft' | 'sameEdits'>): string[] {
  return draftPrerequisites(data, (deps.qaRecords ?? (() => []))(`ROWSHR/${ref.repo}`, ref.number), !!deps.heldDraft,
    (old) => (deps.sameEdits ?? ((b, o, n) => ownEditsSame(b, o, n)))(String(data?.baseRefName ?? ''), old, String(data?.headRefOid ?? '')));
}

/**
 * Settles one failed_check / infra_check item that GitHub no longer reports as failing at the head, from the newest attempt of its check
 * (checkNamed, never a first attempt a rerun replaced): still running is a ci_running wait; passed or gone resolves it, and an infra rerun or
 * Pint fix the script owned is recorded as verified. reconcilePrWork step 2 and settleStaleChecks (ab gh-refresh) both settle through here.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { getWork, observeWork, setWork, settleCheckItem } from './work-ledger.ts'
 * const db = open(':memory:'), sha = 'f'.repeat(40), at = '2026-12-30T18:00:00.000Z'
 * observeWork(db, { id: 'ci:widgets/9:test', kind: 'infra_check', pr: 'widgets#9', sha, owner: 'script', detail: { check: 'test' } }, at)
 * const w = setWork(db, 'ci:widgets/9:test', { state: 'waiting', waiting_on: 'ci_running' }, 'check_running', at)!
 * const job = (conclusion: string | null, job: number) => ({ __typename: 'CheckRun', name: 'test', status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, startedAt: `2026-12-30T17:0${job}:00Z`, detailsUrl: `https://github.com/ROWSHR/widgets/actions/runs/7/job/${job}` })
 * assert.equal(settleCheckItem(db, w, [job('FAILURE', 1), job(null, 2)], sha, at), 'running')
 * assert.equal(settleCheckItem(db, w, [job('FAILURE', 1), job('SUCCESS', 2)], sha, at), 'resolved')
 * assert.equal(getWork(db, 'ci:widgets/9:test')!.evidence, 'github: "test" passed at fffffff')
 * ```
 */
export function settleCheckItem(db: DatabaseSync, w: WorkItem, contexts: Json[], sha: string | null, at: string): 'running' | 'resolved' {
  const d = detailOf(w);
  const c = checkNamed(contexts, String(d.check ?? ''));
  if (c && isRunning(c)) { setWork(db, w.id, { state: 'waiting', waiting_on: 'ci_running' }, 'check_running', at); return 'running'; }
  resolveWork(db, w.id, c && isPassed(c) ? `github: "${d.check}" passed at ${(sha ?? '').slice(0, 7)}` : `github: "${d.check}" is no longer reported at ${(sha ?? '').slice(0, 7)}`, at);
  if (w.state === 'waiting' && w.waiting_on === 'infra_rerun') automationOp({ op: 'ci_rerun_verified', item: w.id, pr: w.pr, sha, startedAt: Date.parse(d.rerun_at ?? at), outcome: 'ok', ai: false, verified: true });
  if (d.pint_pushed_sha && w.owner === 'script') automationOp({ op: 'pint_fix_verified', item: w.id, pr: w.pr, sha, startedAt: Date.parse(d.pint_done_at ?? at), outcome: c && isPassed(c) ? 'ok' : 'gone', ai: false, verified: true });
  return 'resolved';
}

export type StaleCheckDeps = {
  /** The same full PR read pr-watch uses (bin/gh-enrich.mjs prDataAsync). */
  read: (repo: string, n: number) => Promise<Json | null>;
  /** QA's records of a PR (src/feed.ts qaRecordsOf). */
  qaRecords: NonNullable<PrWorkDeps['qaRecords']>;
  /** Eric's hold on a draft (src/pr-blockers.ts draftHeld). */
  held?: (db: DatabaseSync, data: Json, repo: string, n: number) => boolean;
  sameEdits?: PrWorkDeps['sameEdits'];
};

/**
 * ab gh-refresh's ledger step (Eric via QA, Dec 30 2026, board idea 113): every check item still waiting on its CI (ci_running, infra_rerun)
 * is re-read from GitHub now instead of on pr-watch's next pass. A check whose newest attempt finished green (or is gone) at the same head
 * resolves through settleCheckItem, the code pr-watch uses; one still running stays; one failing again, or a new head, is left to pr-watch's
 * rerun, known-failure (DE-72) and escalation path; a failed check of Eric's own PR there is followed up, never escalated (DE-72 follow-up,
 * CI_FOLLOWUP_BACKOFF_MS). Then the PR's draft item, when it waits on prerequisites at that head, is re-evaluated (draftPrerequisites):
 * the remaining ones are recorded, and none left is ready_due, a script wait that makes pr-watch's next pass read the PR and mark it ready.
 * GitHub is only read here; nothing is marked ready, rerun, cancelled, labeled or woken (the test-run cancels and Not Ready label edits of GB-353 are
 * pr-watch's: src/not-dev-ci.ts, labelStep).
 * Eric's draft rows-backend#2897: QA passed ffa5990 at 12:00 PM ET; the box was suspended from 12:45 to 1:53 PM ET while the `test` rerun
 * went green, and the `ab gh-refresh` at 1:55 PM changed nothing in the ledger, which still said ci_running / prereq:checks_running.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { getWork, observeWork, setWork, settleStaleChecks } from './work-ledger.ts'
 * const db = open(':memory:'), sha = 'f'.repeat(40), at = '2026-12-30T17:32:49.000Z'
 * observeWork(db, { id: 'ci:widgets/9:test', kind: 'infra_check', pr: 'widgets#9', sha, owner: 'script', detail: { check: 'test' } }, at)
 * setWork(db, 'ci:widgets/9:test', { state: 'waiting', waiting_on: 'ci_running' }, 'check_running', at)
 * observeWork(db, { id: 'draft:widgets/9', kind: 'draft', pr: 'widgets#9', sha, owner: 'script' }, at)
 * setWork(db, 'draft:widgets/9', { state: 'waiting', waiting_on: 'prereq:checks_running' }, 'draft_prerequisites', at)
 * const job = (conclusion: string, job: number) => ({ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion, startedAt: `2026-12-30T17:0${job}:00Z`, detailsUrl: `https://github.com/ROWSHR/widgets/actions/runs/7/job/${job}` })
 * const data = { headRefOid: sha, isDraft: true, baseRefName: 'dev', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [job('FAILURE', 1), job('SUCCESS', 2)] } } } }] } }
 * return settleStaleChecks(db, new Date('2026-12-30T18:53:31Z'), { read: async () => data, qaRecords: () => [{ sha, verdict: 'approve' }], held: () => false }).then((r) => {
 *   assert.deepEqual(r.resolved, ['ci:widgets/9:test'])
 *   assert.deepEqual(r.drafts, [{ id: 'draft:widgets/9', prerequisites: [] }])
 *   assert.equal(getWork(db, 'draft:widgets/9')!.waiting_on, 'ready_due')
 * })
 * ```
 */
export async function settleStaleChecks(db: DatabaseSync, now: Date, deps: StaleCheckDeps): Promise<{ prs: string[]; resolved: string[]; running: string[]; drafts: { id: string; prerequisites: string[] }[]; errors: string[] }> {
  const at = now.toISOString();
  const out = { prs: [] as string[], resolved: [] as string[], running: [] as string[], drafts: [] as { id: string; prerequisites: string[] }[], errors: [] as string[] };
  const stale = openWork(db).filter((w) => (w.kind === 'failed_check' || w.kind === 'infra_check') && w.state === 'waiting' && (w.waiting_on === 'ci_running' || w.waiting_on === 'infra_rerun'));
  for (const [pr, items] of groupBy(stale, (w) => w.pr)) {
    const [repo, num] = pr.split('#');
    const n = Number(num);
    let data: Json | null;
    try { data = await deps.read(repo, n); } catch (e) { out.errors.push(`${pr}: ${errText(e)}`); continue; }
    if (!data) { out.errors.push(`${pr}: unreadable`); continue; }
    out.prs.push(pr);
    const sha = String(data.headRefOid ?? '') || null;
    const contexts = contextsOf(data);
    const failing = new Set(ciState(data).failed.map((f) => f.name));
    for (const w of items) {
      if (!sha || w.sha !== sha || failing.has(String(detailOf(w).check ?? ''))) continue;
      (settleCheckItem(db, w, contexts, sha, at) === 'running' ? out.running : out.resolved).push(w.id);
    }
    const draft = getWork(db, `draft:${repo}/${n}`);
    if (!data.isDraft || !draft || draft.state === 'resolved' || draft.sha !== sha || !String(draft.waiting_on ?? '').startsWith('prereq:')) continue;
    const prereq = draftPrereqsOf({ repo, number: n }, data, { qaRecords: deps.qaRecords, sameEdits: deps.sameEdits, heldDraft: (deps.held ?? draftHeld)(db, data, repo, n) });
    setWork(db, draft.id, { state: 'waiting', waiting_on: prereq.length ? `prereq:${prereq.join(',')}` : 'ready_due', detail: JSON.stringify({ ...detailOf(draft), prerequisites: prereq }) },
      prereq.length ? 'draft_prerequisites' : 'draft_ready_due', at);
    out.drafts.push({ id: draft.id, prerequisites: prereq });
  }
  return out;
}

// LABEL_RETRY_MS: a label edit that failed (or was held) is tried again after this long, so a failing call never repeats each poll.
// LABEL_REPEAT_MS: after a label edit that landed, the same edit waits this long (GB-353: a label taken off, or a PR retargeted away and back, is put right
// at the next pass after it, not up to 30 minutes later; still at most one edit per PR and step per 5 minutes if something keeps taking it off).
const LABEL_RETRY_MS = 30 * 60_000, LABEL_REPEAT_MS = 5 * 60_000;
/**
 * Puts "Not Ready For Tests 🚧" on a PR not based on dev, or lifts it from one based on dev (src/not-ready.ts handsOffReason). While GitHub writes are paused
 * the hooks would hold it, so nothing is tried (the board's own state already follows the base); it happens once writes are on. A failed call is tried at
 * most every 30 minutes (LABEL_RETRY_MS), so it never repeats each poll; one that landed may repeat after 5 minutes (LABEL_REPEAT_MS) when the label is
 * missing again. One activity line, only when it lands. pr_watch_meta not_ready_label_<step>:<n> = {"at", "ok"} (a bare timestamp, from before, counts as failed).
 */
async function labelStep(db: DatabaseSync, ref: { repo: string; number: number }, step: 'add' | 'remove', label: string, data: Json, deps: PrWorkDeps, now: Date): Promise<boolean> {
  if (!readGithubWrites().on) return false;
  const key = 'not_ready_label_' + step + ':' + ref.number;
  const raw = (db.prepare('SELECT value FROM pr_watch_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  const last = ((): { at: string; ok: boolean } | null => { if (!raw) return null; try { const v = JSON.parse(raw); if (v?.at) return { at: String(v.at), ok: v.ok === true }; } catch { /* a bare timestamp */ } return { at: raw, ok: false }; })();
  if (last && now.getTime() - Date.parse(last.at) < (last.ok ? LABEL_REPEAT_MS : LABEL_RETRY_MS)) return false;
  const mark = (ok: boolean) => db.prepare('INSERT INTO pr_watch_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify({ at: now.toISOString(), ok }));
  mark(false); // recorded before the call: a call that hangs or crashes the pass still waits LABEL_RETRY_MS
  const ok = step === 'add' ? await (deps.addLabel ?? addNotReadyLabel)(ref.repo, ref.number).catch(() => false) : await (deps.unlabel ?? removeNotReadyLabel)(ref.repo, ref.number, label).catch(() => false);
  if (!ok) return false;
  mark(true);
  const pr = `${ref.repo}#${ref.number}`, base = data?.baseRefName ?? null;
  recordActivity(db, step === 'add'
    ? { kind: 'work.label_added', category: 'recovery', bot: 'Grok Bot', source: 'script', pr, text: 'Added "' + label + '" to ' + pr + ': its base is ' + base + ', not dev. Nothing is pushed, merged, rerun or woken on it until it is based on dev.', data: { pr, label, base }, at: now.toISOString() }
    : { kind: 'work.label_removed', category: 'recovery', bot: 'Grok Bot', source: 'script', pr, text: 'Removed "' + label + '" from ' + pr + ': its base is ' + base + (data?.isDraft ? ' (still a draft)' : '') + '. It is handled like any PR now. ' + NOTICE_TAIL, data: { pr, label, base }, at: now.toISOString() });
  return true;
}

/** detail.rule of a ci: item that records a superseded cancelled check (recordSupersededCancels). */
export const SUPERSEDED_CANCEL = 'superseded_cancel';
/** waiting_on of that item while GitHub's rollup is red and no other ci: item of the PR is open. */
export const SUPERSEDED_CANCEL_WAIT = 'superseded_cancel_rollup_red';

export type SupersededCancel = { name: string; url: string; runId: string | null; twin: 'passed' | 'running' };

/**
 * The CANCELLED check runs at the head that a newer run of the same check replaced (supersededCancel: it passed or still runs), the latest one per
 * check name, leaving out names that really fail at the head (`failing`). failedAtHead drops these, so they never wake anyone, but GitHub's
 * statusCheckRollup can stay FAILURE on them (rows-backend#2650 at 76b1a97, Dec 23 2026: "Flaky Test Check (Run 7)" cancelled in run 51394532976
 * while run 51394536103 passed it, so Eric saw a red PR and the ledger had no item).
 *
 * @example
 * ```ts
 * import { supersededCancelsOf } from './work-ledger.ts'
 * const run = (conclusion: string, startedAt: string, id: string) => ({ __typename: 'CheckRun', name: 'Flaky Test Check (Run 7)', status: 'COMPLETED', conclusion, startedAt, detailsUrl: 'https://github.com/o/r/actions/runs/' + id + '/job/1' })
 * const cs = [run('CANCELLED', '2026-12-23T17:30:00Z', '51394532976'), run('SUCCESS', '2026-12-23T17:31:00Z', '51394536103')]
 * assert.deepEqual(supersededCancelsOf(cs), [{ name: 'Flaky Test Check (Run 7)', url: cs[0].detailsUrl, runId: '51394532976', twin: 'passed' }])
 * assert.deepEqual(supersededCancelsOf(cs, ['Flaky Test Check (Run 7)']), [])
 * assert.deepEqual(supersededCancelsOf([cs[0]]), []) // no newer run: a failure of its own (failedAtHead)
 * ```
 */
export function supersededCancelsOf(contexts: Json[], failing: string[] = []): SupersededCancel[] {
  const started = (x: Json) => Date.parse(x?.startedAt ?? '') || 0;
  const latest = new Map<string, Json>();
  for (const c of contexts) {
    if (!isCancelled(c) || !supersededCancel(c, contexts) || failing.includes(String(c.name))) continue;
    const prev = latest.get(String(c.name));
    if (!prev || started(c) > started(prev)) latest.set(String(c.name), c);
  }
  return [...latest.values()].map((c): SupersededCancel => {
    const passed = contexts.some((o) => o !== c && o?.__typename === 'CheckRun' && o.name === c.name && started(o) > started(c) && isPassed(o));
    const url = String(c.detailsUrl ?? '');
    return { name: String(c.name), url, runId: runIdOf(url), twin: passed ? 'passed' : 'running' };
  });
}

/**
 * Records every superseded cancelled check at the head as a ci: item (`ci:<repo>/<n>:<check>`, detail.rule superseded_cancel), so the ledger
 * never shows nothing while GitHub shows a red PR. While the rollup is FAILURE or ERROR and no other ci: item of the PR is open, the item is open:
 * owned by the script, waiting on superseded_cancel_rollup_red, so `ab work` lists it; it wakes nobody (no plan, no dispatch, no GitHub write).
 * Otherwise it is kept resolved with the reason. Returns the ids left open.
 */
function recordSupersededCancels(db: DatabaseSync, ref: { repo: string; number: number }, sha: string | null, data: Json, list: SupersededCancel[], at: string): string[] {
  const pr = `${ref.repo}#${ref.number}`;
  const rollup = String(data?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? '').toUpperCase() || 'UNKNOWN';
  const red = rollup === 'FAILURE' || rollup === 'ERROR';
  const idOf = (s: SupersededCancel) => `ci:${ref.repo}/${ref.number}:${s.name}`;
  const mine = new Set(list.map(idOf));
  const otherOpen = openWork(db, { pr }).filter((w) => w.id.startsWith('ci:') && !mine.has(w.id)).map((w) => w.id);
  const opened: string[] = [], fresh: string[] = [];
  for (const s of list) {
    const id = idOf(s);
    const twin = s.twin === 'passed' ? 'passed' : 'is running';
    const detail: Json = { label: `cancelled check "${s.name}" (a newer run ${twin})`, check: s.name, run: s.url, conclusion: 'CANCELLED', superseded_cancel: true, rule: SUPERSEDED_CANCEL,
      cancelled_run: s.runId, rollup, note: `cancelled; newer run of the same check ${twin}; GitHub rollup ${rollup}` };
    const w = getWork(db, id);
    if (red && !otherOpen.length) {
      if (w?.state !== 'waiting' || w.waiting_on !== SUPERSEDED_CANCEL_WAIT) fresh.push(id);
      observeWork(db, { id, kind: 'failed_check', pr, sha, owner: 'script', wake_key: checkItemKey(ref.repo, ref.number, s.name), detail }, at);
      setWork(db, id, { owner: 'script', state: 'waiting', waiting_on: SUPERSEDED_CANCEL_WAIT, lease_until: null, next_try_at: null }, SUPERSEDED_CANCEL_WAIT, at);
      opened.push(id);
      continue;
    }
    const why = red ? `superseded_cancel: GitHub rollup ${rollup}, covered by open ${otherOpen.join(', ')}` : `superseded_cancel: GitHub rollup ${rollup} at ${(sha ?? '').slice(0, 7)}; "${s.name}" was cancelled and a newer run ${twin}`;
    if (!w) { observeWork(db, { id, kind: 'failed_check', pr, sha, owner: 'script', wake_key: checkItemKey(ref.repo, ref.number, s.name), detail }, at); resolveWork(db, id, why, at); }
    else if (w.state !== 'resolved') { setWork(db, id, { owner: 'script', sha, detail: JSON.stringify({ ...detailOf(w), ...detail }) }, SUPERSEDED_CANCEL, at); resolveWork(db, id, why, at); }
    else setWork(db, id, { sha, detail: JSON.stringify({ ...detailOf(w), ...detail }) }, SUPERSEDED_CANCEL, at); // already resolved: keep the record current, no transition
  }
  if (fresh.length) console.log(`work-ledger: ${pr} rollup ${rollup} with only superseded cancelled check(s) at ${(sha ?? '').slice(0, 7)}: ${fresh.join(', ')} open, waiting on ${SUPERSEDED_CANCEL_WAIT}; nobody woken`);
  return opened;
}

/**
 * Reconcile one of Eric's PRs after pr-watch read it. Never throws past its caller's try. Returns what it did, for tests and the pass log:
 * dispatched, resolved, reran and escalated item ids, whether it marked a draft ready, and the ids left waiting (with GB-327, Dec 28 2026, a
 * superseded cancelled check recorded open because the rollup is red: recordSupersededCancels, only with deps.ericPr). Review requests to Eric
 * on others' PRs are reconcileReviewWork's, not this function's (including its dev-only review-card gate, src/base-gate.ts). A dispatched conflict or failed check names the card Engineer can raise for it
 * (blockerCardFor / blockerCardLine: a generation after a script-closed placeholder, Engineer's own open card, or Eric's answer), and any open
 * generation Engineer re-raised as a question counts as the item's open card; a reply card whose post_comments are all posted or skipped does not
 * (rows-backend#2446). Last, the stall step (GB-337): a php-check timeout on the branch is recorded on its conflict / failed check / base-behind
 * items (detail.local_check_timeout), and an owned blocker with no push for STALLED_BLOCKER_MS wakes its owner once as stuck, then is escalated.
 * A conflict on Eric's own PR first runs the dev-merge-loop.sh --merge-one probe, which never pushes a clean merge (Eric, Dec 29 2026 5:11 PM ET):
 * exit 10 dispatches Engineer with --resolve; exit 11 (no conflict, nothing pushed) leaves the item script-owned, waiting on merge_no_conflict,
 * not dispatched and not retried at that head, until GitHub stops showing the conflict.
 * Checks are read at their newest attempt (src/ci-checks.ts latestAttempts): a rerun's first attempt that failed or was cancelled is no failure,
 * and a check item no longer failing settles through settleCheckItem, the same code ab gh-refresh uses (settleStaleChecks, board idea 113).
 * A failed check a bot diagnosed (src/ci-diagnosis.ts; by signature, or by item and head when the log named no failure line) as not_ours or
 * flaky waits as known_failure at that head with one work.known_failure line (DE-72): not_ours on Eric's own PR first gets at most one board
 * rerun (deps.runAttempt must say attempt 1), a flake is never rerun and goes to Engineer at most once per head, and a refused rerun is never
 * asked again for that head (detail.rerun_refused_sha). Escalated items of the same head settle into that wait too, and an item the earlier
 * code already left waiting on known_failure is adopted without a second activity line.
 * rawData is the PR as read; it is used through src/not-dev-ci.ts withBoardCancels. On a PR not based on dev it adds the label and (with deps.ericPr; GB-353)
 * cancels its test runs (cancelNotDevTests, deps.notDevCi); once based on dev, those cancelled runs are pending, not failures, and are rerun once (out.reran
 * "board_cancelled:<run id>").
 * DE-72 follow-up (Eric, Dec 31 2026): on Eric's own PR that wait is silent only with a fix path (the board's rerun done, or the flake path
 * handled); without one (rerun refused, run already rerun) Engineer has it. A failed check on a PR based on dev is never held on running CI
 * (only the infra rerun path waits for its own run). A check that fails after Engineer's CI wake at that head joins that wake (openCiWake).
 * A failed check on Eric's own PR is never escalated: after MAX_DISPATCHES it is followed up CI_FOLLOWUP_BACKOFF_MS apart (2 h, 4 h, then 8 h),
 * with one work.ci_followup line per PR and head, until it is green, the head changes, or a fix path is recorded; an item an earlier pass
 * left escalated at the head goes back to that follow-up.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { getWork, reconcilePrWork } from './work-ledger.ts'
 * const db = open(':memory:')
 * const run = (conclusion: string, startedAt: string, id: string) => ({ __typename: 'CheckRun', name: 'Flaky Test Check (Run 7)', status: 'COMPLETED', conclusion, startedAt, detailsUrl: 'https://github.com/ROWSHR/widgets/actions/runs/' + id + '/job/1' })
 * const data = (state: string) => ({ headRefOid: 'a'.repeat(40), headRefName: 'ericb/x', baseRefName: 'dev', mergeable: 'MERGEABLE', baseRef: { compare: { behindBy: 0 } },
 *   commits: { nodes: [{ commit: { statusCheckRollup: { state, contexts: { nodes: [run('CANCELLED', '2026-12-23T17:30:00Z', '1'), run('SUCCESS', '2026-12-23T17:31:00Z', '2')] } } } }] } })
 * const deps = { ericPr: true, rerunRun: async () => false, lastCall: () => null }
 * const id = 'ci:widgets/7:Flaky Test Check (Run 7)'
 * return reconcilePrWork(db, { repo: 'widgets', number: 7 }, data('FAILURE'), new Date('2026-12-28T00:00:00Z'), deps).then((red) => {
 *   assert.deepEqual(red.waiting, [id])
 *   assert.equal(getWork(db, id)?.waiting_on, 'superseded_cancel_rollup_red')
 *   return reconcilePrWork(db, { repo: 'widgets', number: 7 }, data('SUCCESS'), new Date('2026-12-28T00:05:00Z'), deps)
 * }).then(() => assert.equal(getWork(db, id)?.state, 'resolved'))
 * ```
 */
export async function reconcilePrWork(db: DatabaseSync, ref: { repo: string; number: number }, rawData: Json, now: Date, deps: PrWorkDeps = {}): Promise<{ dispatched: string[]; resolved: string[]; reran: string[]; escalated: string[]; readied: boolean; waiting: string[] }> {
  ensureWorkLedger(db);
  const out = { dispatched: [] as string[], resolved: [] as string[], reran: [] as string[], escalated: [] as string[], readied: false, waiting: [] as string[] };
  const at = now.toISOString();
  const pr = `${ref.repo}#${ref.number}`;
  const data = withBoardCancels(db, pr, rawData); // test runs the board cancelled while the PR was not based on dev are pending, never failures (src/not-dev-ci.ts)
  const sha = String(data?.headRefOid ?? '') || null;
  const branch = String(data?.headRefName ?? '');
  const quiet = !!deps.dryRun || !!deps.seedPass;
  // Hands-off (Eric, Dec 16 2026 11:18 AM ET; Dec 17 2:57 and 3:24 PM ET, src/not-ready.ts handsOffReason): a PR not based on dev, draft or not, gets no push,
  // merge, rerun, Pint fix, ready step or dispatch, so no CI churn; the board marks it, closes what waits on it, denies it to the hooks and adds the label.
  // A PR based on dev, draft or not, is worked whatever the label says (a draft goes through the draft review and mark-ready steps), and loses the label.
  const label = notReadyLabelOf(data);
  const handsOff = handsOffReason(data);
  if (handsOff) {
    if (!deps.dryRun) {
      noteNotReady(db, pr, true, data?.headRefName); closeNotReadyTargets(db, pr, at); syncNotReadyAccess(db);
      if (!label && handsOff === 'not_dev') await labelStep(db, ref, 'add', NOT_READY_LABEL_NAME, data, deps, now);
      // GB-353 (Eric, Dec 31 2026 10:48 AM ET): labeled or not, its test runs are cancelled, on every pr-watch read (Eric's PRs only), quietly.
      if (handsOff === 'not_dev' && deps.ericPr === true) await cancelNotDevTests(db, ref, data, now, deps.notDevCi);
    }
    return out;
  }
  if (label && !deps.dryRun) {
    noteNotReady(db, pr, false); // pr-watch already cleared it; a direct call clears it here
    syncNotReadyAccess(db);
    await labelStep(db, ref, 'remove', label, data, deps, now);
  }
  // Based on dev now: the test runs the board cancelled at this head run again (once), with no wake.
  if (deps.ericPr === true && !quiet) for (const id of await rerunBoardCancels(db, ref, data, now, deps.rerunRun ?? defaultRerunRun, deps.notDevCi?.writesOn)) out.reran.push(`board_cancelled:${id}`);
  const ci = ciState(data);
  const contexts = contextsOf(data);
  ciChecks(pr, sha, contexts); // flow telemetry: ci_begins / ci_completes once per check and sha; never throws
  // Based on dev (or another default branch): a hands-off PR returned above, so this holds for every PR of Eric's that gets here with a known base.
  const devBased = DEFAULT_BRANCHES.has(String(data?.baseRefName ?? ''));
  // A failed check on Eric's own PR is followed up until green or a fix path is recorded (never escalated into silence, DE-72 follow-up).
  const ciFollowed = (w: WorkItem) => !!deps.own && w.kind === 'failed_check';
  const byName = (name: string) => checkNamed(contexts, name); // the newest attempt: a rerun's, not the first one that failed
  const present = new Set<string>();
  applyEscalationAnswers(db, at);
  const ds = boardDecisions(db);
  const ericHas = (id: string) => { const w = getWork(db, id); return !!w && ((w.owner === 'Eric' && w.state === 'blocked') || handledAtHead(w)); };

  // 1. Observe.
  type Plan = { w: WorkItem; entry: WakeEntry; pending?: { pr: string; kind: string; ext_id: string }; placeholder?: string; waitingOn?: string | null };
  const plans: Plan[] = [];
  // A conflict or failed check names the card Engineer can raise for it, like pr-watch's item line: never a placeholder the script closed
  // (ab raise refuses it, GB-330), Engineer's own open card when it has one, or Eric's answer when he already decided.
  const withCardLine = (p: Plan): WakeEntry => {
    const sha = p.entry.sha, pend = p.pending;
    if (!p.placeholder || !pend || !sha) return p.entry;
    const [repo, n] = pend.pr.split('#');
    const ext_id = pend.kind === 'failed_check' ? `${sha}:failed_check:${pend.ext_id.slice(pend.ext_id.indexOf(':') + 1)}` : pend.ext_id;
    return { ...p.entry, ref: `${p.entry.ref} -> ${blockerCardLine(blockerCardFor(db, { repo, number: Number(n), prLink: '', kind: pend.kind, ext_id, sha, text: '', url: '' }))}` };
  };
  const checkPlans: Plan[] = [];
  const jobs = deps.jobs ?? defaultJobs;
  const n = String(ref.number);
  const patchDetail = (id: string, extra: Json, patch: WorkPatch, reason: string) => {
    const cur = getWork(db, id);
    if (cur) setWork(db, id, { ...patch, detail: JSON.stringify({ ...detailOf(cur), ...extra }) }, reason, at);
  };
  // A finished job may have pushed (dev-merge, pint-fix): the next GitHub read must be a new one.
  const jobResult = (job: Job | undefined) => {
    const r = job && job.sha === sha ? jobs.result(job, now) : null;
    if (r && r !== 'running') invalidateGhReads();
    return r;
  };
  // One run of each script box-wide: pint-fix shares one clone, and merges share dev-merge's run lock (a second would exit busy).
  const otherRunning = (waiting: string, jobField: string, self: string[]) => !!db.prepare(`SELECT 1 FROM work_items WHERE state <> 'resolved' AND waiting_on = ? AND json_extract(detail, ?) > ? AND id NOT IN (${self.map(() => '?').join(',')}) LIMIT 1`)
    .get(waiting, `$.${jobField}.started_at`, new Date(now.getTime() - JOB_MAX_MS).toISOString(), ...self);
  const failingNow = new Set(ci.failed.map((f) => `ci:${ref.repo}/${ref.number}:${f.name}`));
  // A failed check a bot classified as not caused by this PR (not_ours / platform) or as a known flake, at this head: script-owned, waiting on
  // known_failure, nobody woken, one work.known_failure activity line per item and head (the rows-backend#2027 path). Only a new head, the check
  // passing, or a later code verdict ends it (DE-72). An escalated item of the same head settles here too.
  const waitKnownFailure = (id: string, check: string, diag: Diagnosis | null) => {
    const cur = getWork(db, id)!;
    const d = detailOf(cur);
    const fresh = !!sha && d.known_failure_sha !== sha;
    if (fresh && !quiet && diag) {
      const why = diag.verdict === 'flaky' ? 'a known flaky test, not caused by this PR' : 'a known failure this PR did not cause';
      recordActivity(db, { kind: 'work.known_failure', category: 'ci', bot: 'Grok Bot', source: 'script', pr,
        text: pr + ' failed check "' + check + '" at ' + (sha ?? '').slice(0, 7) + ' is ' + why + ' (' + diag.summary + ', diagnosed by ' + diag.bot + (diag.pr ? ' on ' + diag.pr : '') + '). Nobody is woken; a new head or a changed failure checks again. ' + NOTICE_TAIL,
        data: { pr, check, signature: diag.signature, verdict: diag.verdict, per_item: !d.signature }, at });
    }
    const extra = fresh && !quiet && diag ? { known_failure_sha: sha, known_failure_at: at, known_failure_verdict: diag.verdict } : {};
    const settled = cur.owner === 'script' && cur.state === 'waiting' && cur.waiting_on === 'known_failure' && cur.kind === 'failed_check' && !cur.card_id;
    if (!settled || Object.keys(extra).length) {
      setWork(db, id, { kind: 'failed_check', owner: 'script', state: 'waiting', waiting_on: 'known_failure', card_id: null, lease_until: null, next_try_at: null, detail: JSON.stringify({ ...d, ...extra }) },
        cur.state === 'escalated' ? 'known_failure_after_escalation' : 'known_failure', at);
    }
    out.waiting.push(id);
  };
  // One board rerun of a failed check per check and head through ops/ci-rerun (the standing infra OK; Eric's own PRs only, the callers check).
  // checkAttempt: only when GitHub says the run was never rerun (run_attempt 1); a run already rerun, or an unknown attempt, is not rerun.
  // A refusal is recorded by head (rerun_refused_sha) and never asked again for that head, whatever the diagnosis says later.
  const rerunOnce = async (id: string, f: { name: string; url: string }, rule: string, checkAttempt: boolean): Promise<'busy' | 'rerun' | 'refused' | 'skipped'> => {
    const w0 = getWork(db, id)!;
    const d = detailOf(w0);
    const runId = runIdOf(f.url);
    if (!sha || d.rerun_sha === sha || d.rerun_refused_sha === sha) return 'skipped';
    // Wait for CI at the head first, as a code failure is held (checkRunningNow below), and always while the check's own run still has a job
    // started: GitHub refuses to rerun a run in progress, and a refusal would hand an infra failure to Engineer (a CANCELLED Run 8 that hit its
    // timeout while other Flaky Test Check runs still ran, rows-backend#2361).
    const ownRunBusy = !!runId && contexts.some((c) => isActivelyRunning(c) && runIdOf(String(c?.detailsUrl ?? c?.targetUrl ?? '')) === runId);
    if (ownRunBusy || (ci.active.length > 0 && now.getTime() - Date.parse(w0.first_seen_at) < CI_HOLD_CAP_MS)) {
      setWork(db, id, { owner: 'script', state: 'waiting', waiting_on: 'ci_running' }, 'infra_rerun_after_ci', at);
      out.waiting.push(id);
      return 'busy';
    }
    if (quiet || !runId) return 'skipped';
    if (checkAttempt) {
      const attempt = d.rerun_run === runId ? 2 : await (deps.runAttempt ?? defaultRunAttempt)(ref.repo, runId).catch(() => null);
      if (attempt !== 1) {
        patchDetail(id, { rerun_sha: sha, rerun_skipped: attempt === null ? 'run attempt unknown' : `run ${runId} already at attempt ${attempt}` }, {}, 'rerun_skipped_already_rerun');
        automationOp({ op: 'ci_rerun', item: id, pr, sha, startedAt: Date.parse(at), outcome: 'skipped', ai: false, meta: { check: f.name, rule, run: runId, attempt } });
        return 'skipped';
      }
    }
    const startedAt = Date.now();
    const ok = await (deps.rerun ?? defaultRerun)({ pr, runId, branch, check: f.name, sha });
    automationOp({ op: 'ci_rerun', item: id, pr, sha, startedAt, outcome: ok ? 'ok' : 'refused', retries: d.reruns ?? 0, ai: false, meta: { check: f.name, rule: rule || null, fingerprint: d.fingerprint ?? null } });
    const d1 = detailOf(getWork(db, id)!);
    if (ok) {
      // A platform rerun of a classified failure stays a failed_check (escalateInfra groups infra_check items by fingerprint across PRs).
      setWork(db, id, { ...(d1.cls === 'infra' ? { kind: 'infra_check' as const } : {}), owner: 'script', state: 'waiting', waiting_on: 'infra_rerun',
        detail: JSON.stringify({ ...d1, reruns: (d1.reruns ?? 0) + 1, rerun_at: at, rerun_run: runId, rerun_sha: sha, rerun_done_sha: sha }) }, 'infra_rerun', at);
      out.reran.push(id);
      return 'rerun';
    }
    setWork(db, id, { detail: JSON.stringify({ ...d1, rerun_sha: sha, rerun_refused_sha: sha, ...(d1.cls === 'infra' ? { cls: 'code', rule: `rerun_refused:${d1.rule ?? ''}` } : {}) }) }, 'infra_rerun_refused', at);
    return 'refused';
  };
  for (const f of ci.failed) {
    const id = `ci:${ref.repo}/${ref.number}:${f.name}`;
    present.add(id);
    const key = checkItemKey(ref.repo, ref.number, f.name);
    let w = getWork(db, id);
    // A superseded-cancel record (recordSupersededCancels) whose check now really fails: close the record and drop its marks, so the failure
    // starts fresh, classified and owned by Engineer like any other.
    if (w && detailOf(w).rule === SUPERSEDED_CANCEL) {
      const { superseded_cancel: _s, rule: _r, note: _n, rollup: _ro, cancelled_run: _c, ...rest } = detailOf(w);
      setWork(db, id, { state: 'resolved', waiting_on: null, resolved_at: w.resolved_at ?? at, evidence: w.evidence ?? `github: "${f.name}" now fails at ${(sha ?? '').slice(0, 7)}`, detail: JSON.stringify(rest) }, 'superseded_cancel_replaced', at);
      w = getWork(db, id);
    }
    const fresh = !w || w.state === 'resolved' || (sha && w.sha !== sha);
    let detail: Json = { label: `failed check "${f.name}"`, check: f.name, run: f.url, conclusion: f.conclusion };
    if (fresh && deps.own && !quiet) {
      const log = await (deps.failureLog ?? defaultFailureLog)(f.url).catch(() => null);
      const c = classifyFailure({ conclusion: f.conclusion, log });
      detail = { ...detail, cls: c.cls, category: c.category, rule: c.rule, fingerprint: failureFingerprint(f.name, c), signature: failureSignature(f.name, log), reruns: 0 };
    }
    w = observeWork(db, { id, kind: 'failed_check', pr, sha, owner: 'Engineer', wake_key: key, detail }, at);
    // A timeout cancel is a hang: route it to Engineer as a failing check, with the likely hung test.
    if (String(f.conclusion).toUpperCase() === 'CANCELLED' && detailOf(w).hang_checked !== f.url && deps.own) {
      const notes = await (deps.cancelAnnotations ?? cancelAnnotations)(f.url).catch(() => null);
      if (notes && TIMEOUT_CANCEL.test(notes)) {
        const log = await (deps.jobLog ?? jobLog)(f.url).catch(() => null);
        const hang = hangExcerpt(log);
        // A known signature takes the one infra rerun below; hanging again after it, or any unknown hang, is Engineer's.
        const reruns = Number(detailOf(w).reruns ?? 0);
        const known = reruns < MAX_INFRA_RERUNS ? knownHang(f.name, hang, log) : null;
        workflowRun({ name: 'ci_signature', outcome: known ? 'known_rerun' : 'needs_engineer', key: `${pr}@${sha}:${f.url}`, repo: ref.repo, pr: ref.number, sha: sha ?? undefined, avoidedWakes: known ? 1 : 0, needsBot: !known, reason: known?.name });
        if (known) patchDetail(id, { cls: 'infra', category: 'infra', rule: 'known_hang:' + known.name, fingerprint: failureFingerprint(f.name, { cls: 'infra', rule: 'known_hang:' + known.name }), hang, hang_checked: f.url, reruns }, {}, 'known_hang');
        else patchDetail(id, { cls: 'code', category: 'test', rule: 'timeout_hang', hang, hang_checked: f.url, kind_note: 'cancelled by the job timeout (hang)' }, { kind: 'failed_check', owner: 'Engineer' }, 'timeout_hang');
      } else patchDetail(id, { hang_checked: f.url }, {}, 'cancel_reason_checked');
      w = getWork(db, id)!;
    }
    if (ericHas(id)) continue; // Eric took it ("I'll handle it"): no rerun, no wake, until a new head
    let d = detailOf(w);
    // A diagnosis recorded for this exact failure (src/ci-diagnosis.ts), by its signature, or for a failure with none (no failure line in the
    // log) by itemDiagnosisKey(item, head). code rides along on the wake; not_ours and flaky settle into the known_failure wait below (DE-72).
    // Each reuse is counted once per item and head.
    const diagKey = d.signature ?? (sha ? itemDiagnosisKey(id, sha) : null);
    const diag = d.cls !== 'infra' || d.known_failure_sha === sha ? lookupDiagnosis(db, diagKey, at) : null;
    if (diag && d.diag_hit !== sha) {
      hitDiagnosis(db, diag.signature, at);
      patchDetail(id, { diag_hit: sha, diag_verdict: diag.verdict }, {}, 'ci_diagnosis_reused');
      automationOp({ op: 'ci_diagnosis', item: id, pr, sha, startedAt: Date.parse(at), outcome: diag.verdict, ai: false, meta: { check: f.name, signature: diag.signature, diagnosed_on: diag.pr, per_item: !d.signature } });
      w = getWork(db, id)!; d = detailOf(w);
    }
    // Known failure at this head: once settled it stays settled until a new head or the check passing (or a later code verdict) ends it.
    // Escalated items of the same head settle too: nothing acts on them again (rows-backend#2737, #2754).
    // An item the earlier code already settled as known_failure at this head (its line was written then) is adopted quietly: no second line, no rerun.
    if (sha && !d.known_failure_sha && d.diag_hit === sha && w.owner === 'script' && w.state === 'waiting' && w.waiting_on === 'known_failure' && diag && diag.verdict !== 'code') {
      patchDetail(id, { known_failure_sha: sha, known_failure_at: w.updated_at, known_failure_verdict: diag.verdict }, {}, 'known_failure_adopted');
      w = getWork(db, id)!; d = detailOf(w);
    }
    const codeSince = diag?.verdict === 'code' && Date.parse(diag.recorded_at) > Date.parse(d.known_failure_at ?? '');
    // On Eric's own PR a known failure is a silent wait only with a fix path at this head (knownFailureFixPath: the board's platform rerun done, or the
    // flake path handled). Without one (the rerun refused, or the run already rerun) Engineer keeps being followed up below, with backoff (DE-72 follow-up).
    if (sha && d.known_failure_sha === sha && !codeSince && (!deps.own || knownFailureFixPath(d, sha))) { waitKnownFailure(id, f.name, null); continue; }
    if (diag?.verdict === 'not_ours') {
      // On Eric's own PR a platform failure gets one board rerun per check and head through ops/ci-rerun, only when the run was never rerun
      // (GitHub run attempt 1). ci-rerun refuses anything that is not a platform failure; a refusal is never asked again at this head.
      if (deps.own && !quiet && sha) {
        const r = await rerunOnce(id, f, 'not_ours:' + diag.signature, true);
        if (r === 'busy' || r === 'rerun') continue;
      }
      w = getWork(db, id)!; d = detailOf(w);
      if (!deps.own || knownFailureFixPath(d, sha)) { waitKnownFailure(id, f.name, diag); continue; }
      // No platform rerun was possible (refused, already rerun, or the attempt unknown): a diagnosis with no action is no fix path. Engineer has it.
      if (sha && d.no_fix_path_sha !== sha) {
        patchDetail(id, { no_fix_path_sha: sha, no_fix_path: d.rerun_refused_sha === sha ? 'the board\'s rerun was refused' : String(d.rerun_skipped ?? 'no rerun was possible') }, {}, 'known_failure_no_fix_path');
        w = getWork(db, id)!; d = detailOf(w);
      }
    }
    if (diag?.verdict === 'flaky') {
      // A known flake is never rerun (rerun-ci reruns platform failures only). Teammates' PRs: hands off. On Eric's PR Engineer handles it once
      // per check and head (fix under the standing flaky OK, or report): once woken about it at this head and recorded flaky by a bot at this head,
      // or once dispatched for it (step 3), the flake path is handled (flake_handled_sha) and it waits.
      const recordedHere = diag.sha === sha;
      if (!deps.own) { waitKnownFailure(id, f.name, diag); continue; }
      if ((recordedHere && wokenAtHead(db, w, sha)) || (w.state === 'escalated' && w.sha === sha) || d.flake_handled_sha === sha) {
        if (d.flake_handled_sha !== sha) patchDetail(id, { flake_handled_sha: sha }, {}, 'flake_path_handled');
        waitKnownFailure(id, f.name, diag);
        continue;
      }
      if (d.flaky_sha !== sha) { patchDetail(id, { flaky_sha: sha, flaky_at: at, flaky_signature: diag.signature }, {}, 'known_flaky'); w = getWork(db, id)!; d = detailOf(w); }
    }
    if (d.cls === 'infra' && deps.own && !(sha && d.no_fix_path_sha === sha)) {
      // One rerun per check and head, whoever asked (a reopen at the same head resets reruns; rerun_sha does not), never again after a refusal
      // at that head (the refused-rerun loop on rows-backend#2737: 66 refused ci-rerun calls, one every pass).
      if (sha && d.rerun_refused_sha === sha) {
        patchDetail(id, { cls: 'code', rule: String(d.rule ?? '').startsWith('rerun_refused:') ? d.rule : `rerun_refused:${d.rule ?? ''}` }, {}, 'infra_rerun_refused_before');
        w = getWork(db, id)!; d = detailOf(w);
      } else if ((d.reruns ?? 0) >= MAX_INFRA_RERUNS || (sha && d.rerun_sha === sha)) {
        // Failed again after its rerun: an infra problem no code change fixes. Consolidated below by fingerprint.
        setWork(db, id, { kind: 'infra_check', owner: 'script', state: 'waiting', waiting_on: 'infra_escalation' }, 'infra_rerun_failed_again', at);
        continue;
      } else {
        const r = await rerunOnce(id, f, String(d.rule ?? ''), false);
        if (r === 'busy' || r === 'rerun') continue;
        w = getWork(db, id)!; d = detailOf(w);
      }
    }
    // The same failure on another check of this head (matrix runs): one item is worked, the rest wait on it and take over if it resolves first.
    const dupOf = deps.own ? duplicateOf(db, w, d.signature, failingNow) : null;
    if (dupOf) {
      setWork(db, id, { owner: 'script', state: 'waiting', waiting_on: 'duplicate_failure', detail: JSON.stringify({ ...detailOf(getWork(db, id)!), duplicate_of: dupOf }) }, 'duplicate_failure', at);
      out.waiting.push(id);
      continue;
    }
    if (w.owner === 'script' && (w.waiting_on === 'duplicate_failure' || w.waiting_on === 'known_failure')) setWork(db, id, { owner: 'Engineer', state: 'unassigned', waiting_on: null }, 'failure_wait_over', at);
    const noFix = deps.own && sha && detailOf(getWork(db, id)!).no_fix_path_sha === sha
      ? ` No fix path yet: ${detailOf(getWork(db, id)!).no_fix_path}. The board keeps waking you on it, with backoff, until it is green or a fix path is recorded (a fix pushed, or its card re-raised as a question to Eric).`
      : '';
    const diagNote = deps.own ? diagnosisWakeNote(d.signature ?? (diag ? diag.signature : null), diag) + noFix : '';
    checkPlans.push({ w: getWork(db, id)!, entry: { key, kind: 'check', ref: `${pr} failed check "${f.name}" at ${(sha ?? '').slice(0, 7)} ${f.url}${detailOf(getWork(db, id)!).hang ? ` (cancelled by the job timeout, a hang; ${String(detailOf(getWork(db, id)!).hang).slice(0, 1500)})` : ''}${diagNote}`.trim(), label: `#${ref.number} failed check "${f.name}"`, pr, sha, link: f.url || null },
      pending: { pr, kind: 'failed_check', ext_id: `${sha}:${f.name}` }, placeholder: sha ? blockerPlaceholderId({ number: ref.number, kind: 'failed_check', ext_id: `${sha}:failed_check:${f.name}`, sha }) : undefined });
  }
  // Pint-only failures on Eric's own PR: ops/pint-fix first (one run per head); Engineer only if it fails or Pint still fails at its push.
  const pintPlans = checkPlans.filter((p) => detailOf(p.w).category === 'pint');
  const pintOnly = !!deps.own && !!sha && !!branch && pintPlans.length > 0 && pintPlans.length === ci.failed.length;
  const scripted = new Set<string>();
  if (pintOnly) {
    const ids = pintPlans.map((p) => p.w.id);
    const d0 = detailOf(getWork(db, ids[0])!);
    const all = (extra: Json, patch: WorkPatch, reason: string) => { for (const id of ids) patchDetail(id, extra, patch, reason); };
    const toEngineer = (why: string) => {
      all({ pint_fix_failed: why, pint_fix_failed_sha: sha }, { owner: 'Engineer' }, 'pint_fix_to_engineer');
      for (const p of pintPlans) p.entry = { ...p.entry, ref: `${p.entry.ref} (the board's Pint fix did not clear it: ${why}; fix it by hand under the standing pint OK)` };
      if (d0.pint_fix_failed_sha !== sha) automationOp({ op: 'pint_fix', item: ids[0], pr, sha, startedAt: Date.parse(d0.pint_job?.started_at ?? at), outcome: 'failed', ai: false, escalated: 'Engineer', meta: { why, checks: ids.length } });
    };
    const r = jobResult(d0.pint_job);
    if (d0.pint_pushed_sha && d0.pint_pushed_sha === sha) toEngineer('Pint still fails at the head it pushed');
    else if (d0.pint_fix_failed_sha === sha) toEngineer(String(d0.pint_fix_failed));
    else if (r === 'running') { all({}, { owner: 'script', state: 'waiting', waiting_on: 'pint_fix' }, 'pint_fix_running'); ids.forEach((id) => scripted.add(id)); }
    else if (r && r !== 'lost' && r.rc === 0) {
      const pushed = /^pushed ([0-9a-f]{40})/m.exec(r.out)?.[1] ?? null;
      const since = Date.parse(d0.pint_done_at ?? at);
      if (now.getTime() - since > PUSH_SETTLE_MS) toEngineer(`GitHub never showed its push ${pushed?.slice(0, 7) ?? ''}`.trim());
      else {
        if (!d0.pint_done_at) automationOp({ op: 'pint_fix', item: ids[0], pr, sha, startedAt: Date.parse(d0.pint_job.started_at), outcome: 'ok', ai: false, meta: { pushed, checks: ids.length } });
        all({ pint_pushed_sha: pushed, pint_done_at: d0.pint_done_at ?? at }, { owner: 'script', state: 'waiting', waiting_on: 'pint_fix_pushed' }, 'pint_fix_pushed');
        ids.forEach((id) => scripted.add(id));
      }
    } else if (r) toEngineer(r === 'lost' ? 'the run never finished' : `ops/pint-fix exit ${r.rc}: ${PINT_EXIT[r.rc] ?? r.out.trim().split('\n').at(-1)?.slice(0, 160) ?? ''}`);
    else if (!quiet && otherRunning('pint_fix', 'pint_job', ids)) { all({}, { owner: 'script', state: 'waiting', waiting_on: 'pint_queued' }, 'pint_fix_queued'); ids.forEach((id) => scripted.add(id)); }
    else if (!quiet) {
      const job = jobs.start('pint_fix', pr, PINT_FIX_CMD(), ['--pr', n, '--branch', branch, '--sha', sha!], at, sha);
      if (job) {
        all({ pint_job: job, pint_done_at: null }, { owner: 'script', state: 'waiting', waiting_on: 'pint_fix' }, 'pint_fix_started');
        automationOp({ op: 'pint_fix_start', item: ids[0], pr, sha, startedAt: Date.parse(at), outcome: 'started', ai: false, meta: { checks: ids.length } });
        ids.forEach((id) => scripted.add(id));
      }
    } else { all({}, { owner: 'script', state: 'waiting', waiting_on: 'quiet_hours' }, 'pint_fix_quiet'); ids.forEach((id) => scripted.add(id)); }
  }
  plans.push(...checkPlans.filter((p) => !scripted.has(p.w.id)).map((p) => ({ ...p, w: getWork(db, p.w.id)! })));

  // One conflict probe through dev-merge-loop.sh --merge-one (a conflict only; a head merely behind its base is never merged, Eric Dec 18 2026 9:20 AM ET;
  // the probe never pushes a clean merge, Eric Dec 29 2026 5:11 PM ET). 'script' = the script owns it now,
  // 'engineer' = a real conflict or a failed run (Engineer resolves with --resolve), 'wait' = nothing to do yet.
  // Exit 11 = no conflict, nothing merged or pushed: concluded for this head, script-owned and waiting on GitHub (merge_no_conflict),
  // never retried for the same head and never woken to Engineer; the item resolves when GitHub stops showing the conflict.
  const mergeStep = (id: string): { to: 'script' | 'engineer' | 'wait'; why?: string } => {
    const d = detailOf(getWork(db, id)!);
    if (!deps.own || !sha || !branch) return { to: 'engineer' };
    const noConflict = () => {
      const w = getWork(db, id)!;
      if (w.owner !== 'script' || w.state !== 'waiting' || w.waiting_on !== 'merge_no_conflict') setWork(db, id, { owner: 'script', state: 'waiting', waiting_on: 'merge_no_conflict' }, 'merge_no_conflict', at);
      return { to: 'wait' as const };
    };
    if (d.merge_concluded?.sha === sha && d.merge_concluded.rc === 11) return noConflict();
    if (d.merge_concluded?.sha === sha && d.merge_concluded.rc !== 0) return { to: 'engineer', why: d.merge_concluded.why };
    const r = jobResult(d.merge_job);
    const conclude = (rc: number, why: string, to: 'engineer' | 'wait') => {
      patchDetail(id, { merge_concluded: { sha, rc, why, at }, last_merge_at: at }, to === 'engineer' ? { owner: 'Engineer' } : { owner: 'script', state: 'waiting', waiting_on: rc === 11 ? 'merge_no_conflict' : 'merge_failed' }, 'merge_concluded');
      automationOp({ op: 'merge_attempt', item: id, pr, sha, startedAt: Date.parse(d.merge_job?.started_at ?? at), outcome: rc === 10 ? 'conflict' : rc === 11 ? 'no_conflict' : 'failed', ai: false, escalated: to === 'engineer' ? 'Engineer' : null, meta: { rc, why } });
      return { to, why };
    };
    if (r === 'running') { setWork(db, id, { owner: 'script', state: 'waiting', waiting_on: 'merge_attempt' }, 'merge_running', at); return { to: 'script' }; }
    if (r && r !== 'lost') {
      if (r.rc === 0) {
        const since = Date.parse(d.merge_done_at ?? at);
        if (now.getTime() - since > PUSH_SETTLE_MS) return conclude(-1, 'GitHub still shows it after the merge ran', 'engineer');
        if (!d.merge_done_at) automationOp({ op: 'merge_attempt', item: id, pr, sha, startedAt: Date.parse(d.merge_job.started_at), outcome: 'ok', ai: false, meta: { last: r.out.trim().split('\n').slice(-2).join(' ').slice(0, 200) } });
        patchDetail(id, { merge_done_at: d.merge_done_at ?? at, last_merge_at: d.merge_done_at ?? at }, { owner: 'script', state: 'waiting', waiting_on: 'merge_pushed' }, 'merge_pushed');
        return { to: 'script' };
      }
      if (r.rc === 10) return conclude(10, 'real merge conflict', 'engineer');
      if (r.rc === 11) return conclude(11, 'no conflict: the base merges in cleanly, nothing merged or pushed', 'wait');
      if (r.rc === 75 || r.rc === 3) {
        const busy = (d.merge_busy ?? 0) + 1;
        if (busy > MAX_MERGE_BUSY) return conclude(r.rc, 'the box stayed busy', 'engineer');
        patchDetail(id, { merge_job: null, merge_busy: busy }, { owner: 'script', state: 'waiting', waiting_on: r.rc === 3 ? 'quiet_hours' : 'merge_busy' }, 'merge_busy');
        return { to: 'script' };
      }
      return conclude(r.rc, `dev-merge-loop.sh --merge-one exit ${r.rc}: ${r.out.trim().split('\n').at(-1)?.slice(0, 160) ?? ''}`, 'engineer');
    }
    if (r === 'lost') return conclude(1, 'the merge run never finished', 'engineer');
    if (quiet) { setWork(db, id, { owner: 'script', state: 'waiting', waiting_on: 'quiet_hours' }, 'merge_quiet', at); return { to: 'script' }; }
    if (otherRunning('merge_attempt', 'merge_job', [id])) { setWork(db, id, { owner: 'script', state: 'waiting', waiting_on: 'merge_queued' }, 'merge_queued', at); return { to: 'script' }; }
    const job = jobs.start('merge', pr, DEV_MERGE_CMD(), ['--merge-one', branch], at, sha);
    if (!job) return { to: 'engineer' };
    patchDetail(id, { merge_job: job, merge_done_at: null, merge_busy: d.merge_job?.sha === sha ? d.merge_busy ?? 0 : 0 }, { owner: 'script', state: 'waiting', waiting_on: 'merge_attempt' }, 'merge_started');
    automationOp({ op: 'merge_attempt_start', item: id, pr, sha, startedAt: Date.parse(at), outcome: 'started', ai: false, meta: { branch, base: data?.baseRefName ?? null } });
    return { to: 'script' };
  };
  if (isConflicting(data)) {
    const id = `conflict:${ref.repo}/${ref.number}`;
    present.add(id);
    const extId = `${sha}:conflict`;
    const key = blkKey(pr, 'conflict', extId);
    observeWork(db, { id, kind: 'conflict', pr, sha, owner: 'Engineer', wake_key: key, detail: { label: `merge conflict with ${data?.baseRefName ?? 'its base'}`, base: data?.baseRefName ?? null } }, at);
    const step = ericHas(id) ? { to: 'engineer' as const } : mergeStep(id);
    if (step.to === 'engineer') {
      const w = getWork(db, id)!;
      const tried = step.why ? ` (the board's ordinary merge stopped: ${step.why})` : '';
      plans.push({ w, entry: { key, kind: 'conflict', ref: `${pr} merge conflicts with ${baseWithTip(data)} at head ${(sha ?? '').slice(0, 7)}${tried}: resolve through /workspace/eric-skills/ops/dev-merge-loop.sh --resolve ${branch || '<branch>'}, never a hand merge`, label: `#${ref.number} merge conflict`, pr, sha, link: String(data?.url ?? prLink(pr)) },
        pending: { pr, kind: 'conflict', ext_id: extId }, placeholder: sha ? blockerPlaceholderId({ number: ref.number, kind: 'conflict', ext_id: extId, sha }) : undefined });
    }
  }
  // A head behind its base (no conflict) is FYI only (Eric, Dec 18 2026 9:20 AM ET: "We should only merge in dev when we need push in a
  // commit for something else, like merge conflict or requested changes"): the board never merges dev in just because a PR is behind, on no
  // schedule and no throttle. The item is recorded as script-owned and waiting, wakes nobody, and resolves from GitHub once the head is no
  // longer behind (or becomes a conflict, which is its own item). dev goes in only with the next commit someone pushes for another reason.
  const behind = Number(data?.baseRef?.compare?.behindBy ?? 0);
  if (deps.own && behind > 0 && !isConflicting(data)) {
    const id = `behind:${ref.repo}/${ref.number}`;
    present.add(id);
    const extId = `${sha}:base_behind`;
    const key = blkKey(pr, 'base_behind', extId);
    observeWork(db, { id, kind: 'base_behind', pr, sha, owner: 'script', wake_key: key, detail: { label: `${behind} commit${behind === 1 ? '' : 's'} behind ${data?.baseRefName ?? 'its base'}`, base: data?.baseRefName ?? null, behind } }, at);
    const w = getWork(db, id)!;
    if (w.state !== 'waiting' || w.waiting_on !== 'behind_fyi' || w.owner !== 'script') setWork(db, id, { owner: 'script', state: 'waiting', waiting_on: 'behind_fyi' }, 'behind_fyi', at);
  }
  if (data?.isDraft) {
    const id = `draft:${ref.repo}/${ref.number}`;
    present.add(id);
    const prereq = draftPrereqsOf(ref, data, deps);
    observeWork(db, { id, kind: 'draft', pr, sha, owner: 'script', detail: { label: 'draft', prerequisites: prereq } }, at);
    if (prereq.length) { setWork(db, id, { state: 'waiting', waiting_on: `prereq:${prereq.join(',')}` }, 'draft_prerequisites', at); out.waiting.push(id); }
    else if (!quiet && deps.own) {
      const startedAt = Date.now();
      const ok = await (deps.markReady ?? defaultMarkReady)(ref.repo, ref.number);
      setWork(db, id, ok ? { state: 'waiting', waiting_on: 'github_ready_pending' } : { state: 'unassigned', waiting_on: null }, ok ? 'marked_ready' : 'mark_ready_failed', at);
      automationOp({ op: 'mark_ready', item: id, pr, sha, startedAt, outcome: ok ? 'ok' : 'failed', ai: false });
      out.readied = ok;
      if (ok) {
        // QA's after-ready steps, in code: auto-merge and the label now; reviewers once the gate labels the tier (below, every pass).
        const t0 = Date.now();
        const steps = await (deps.afterReady ?? afterReady)(ref.repo, ref.number).catch(() => ({ autoMerge: false, label: false }));
        const rid = `ready:${ref.repo}/${ref.number}`;
        present.add(rid);
        observeWork(db, { id: rid, kind: 'ready_setup', pr, sha, owner: 'script', detail: { label: 'reviewers after ready', ready_at: at, auto_merge: steps.autoMerge, ready_label: steps.label, step_tries: 1 } }, at);
        setWork(db, rid, { state: 'waiting', waiting_on: 'review_tier' }, 'ready_steps', at);
        automationOp({ op: 'ready_steps', item: rid, pr, sha, startedAt: t0, outcome: steps.autoMerge && steps.label ? 'ok' : 'partial', ai: false, meta: steps });
      }
    } else setWork(db, id, { state: 'waiting', waiting_on: deps.own ? 'quiet_hours' : 'takeover_pr' }, 'draft_ready_not_own', at);
  }

  // The reviewers step after ready: retried every pass until the gate's tier label is there, then the shortfall is requested once.
  for (const w of openWork(db, { pr, kind: 'ready_setup' })) {
    present.add(w.id);
    if (w.state === 'escalated' || ericHas(w.id) || quiet || deps.own === false) continue;
    const d = detailOf(w);
    const t0 = Date.now();
    if ((!d.auto_merge || !d.ready_label) && (d.step_tries ?? 1) < 3) {
      const steps = await (deps.afterReady ?? afterReady)(ref.repo, ref.number).catch(() => ({ autoMerge: false, label: false }));
      patchDetail(w.id, { auto_merge: steps.autoMerge, ready_label: steps.label, step_tries: (d.step_tries ?? 1) + 1 }, {}, 'ready_steps_retry');
      automationOp({ op: 'ready_steps', item: w.id, pr, sha, startedAt: t0, outcome: steps.autoMerge && steps.label ? 'ok' : 'partial', retries: d.step_tries ?? 1, ai: false, recovered: steps.autoMerge && steps.label, meta: steps });
    }
    const r = await (deps.requestReviewers ?? requestTierReviewers)(ref.repo, ref.number).catch((e) => ({ done: false, requested: false, tier: null, need: 0, have: [], add: [], reason: `error: ${String((e as Error)?.message ?? e).slice(0, 120)}` }));
    if (r.done) {
      resolveWork(db, w.id, `github: tier ${r.tier ?? '?'} needs ${r.need}; had ${r.have.join(', ') || 'nobody'}; requested ${r.add.join(', ') || 'nobody'} (${r.reason})`, at);
      automationOp({ op: 'request_reviewers', item: w.id, pr, sha, startedAt: t0, outcome: 'ok', ai: false, verified: true, meta: { tier: r.tier, need: r.need, have: r.have, add: r.add, reason: r.reason } });
      out.resolved.push(w.id);
    } else if (now.getTime() - Date.parse(d.ready_at ?? w.first_seen_at) > READY_TIER_WAIT_MS) {
      const card = await escalateWork(db, 'the board', [w], now, `no reviewers requested ${READY_TIER_WAIT_MS / 3_600_000} h after ready (${r.reason})`, deps.grokSend);
      if (card) out.escalated.push(w.id);
    } else setWork(db, w.id, { state: 'waiting', waiting_on: 'review_tier' }, r.reason, at);
  }

  // A cancelled run that a newer run of the same check replaced with a pass can still leave GitHub's red X on the head (rows-backend#2122,
  // run 49568885293 at e295ef7). On Eric's own PRs and the ones he took over, the script reruns that run itself, once per run id, with no wake.
  // pr-watch reconciles only those PRs; only pr-watch sets deps.ericPr, so nothing else reruns.
  if (deps.ericPr === true && !quiet) {
    const started = (x: Json) => Date.parse(x?.startedAt ?? '') || 0;
    for (const c of contexts) {
      // A cancelled attempt that a rerun of its own run replaced is not the run's result any more (rerunReplaced): rerunning that run again is wasted CI.
      if (!isCancelled(c) || !supersededCancel(c, contexts) || rerunReplaced(c, contexts)) continue;
      const twinPassed = contexts.some((o) => o !== c && o?.__typename === 'CheckRun' && o.name === c.name && started(o) > started(c) && isPassed(o));
      const runId = runIdOf(String(c.detailsUrl ?? ''));
      if (!twinPassed || !runId) continue;
      // A rerun of this run already under way is the twin in progress: leave it.
      if (contexts.some((o) => o.status !== 'COMPLETED' && runIdOf(String(o?.detailsUrl ?? '')) === runId)) continue;
      db.exec('CREATE TABLE IF NOT EXISTS pr_watch_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      const key = `cancelled_rerun:${runId}`;
      if (db.prepare('SELECT 1 FROM pr_watch_meta WHERE key = ?').get(key)) continue;
      db.prepare('INSERT INTO pr_watch_meta (key, value) VALUES (?, ?)').run(key, at);
      const ok = await (deps.rerunRun ?? defaultRerunRun)(ref.repo, runId).catch(() => false);
      db.prepare('UPDATE pr_watch_meta SET value = ? WHERE key = ?').run(JSON.stringify({ at, pr, check: c.name, ok }), key);
      if (ok) out.reran.push(`cancelled:${runId}`);
    }
  }

  // Superseded cancels (a newer run of the same check passed or runs) are no failure for wakes, but GitHub's rollup can stay red on them: recorded below, after step 2.
  const supersededIds = deps.ericPr === true && !deps.dryRun ? supersededCancelsOf(contexts, ci.failed.map((f) => f.name)) : [];
  for (const s of supersededIds) present.add(`ci:${ref.repo}/${ref.number}:${s.name}`);

  // 2. Resolve only from GitHub state.
  for (const w of openWork(db, { pr })) {
    if (present.has(w.id) || w.kind === 'review_request' || w.kind === 'ready_setup') continue;
    const d = detailOf(w);
    if (w.kind === 'failed_check' || w.kind === 'infra_check') {
      if (settleCheckItem(db, w, contexts, sha, at) === 'running') continue;
    } else if (w.kind === 'conflict' || w.kind === 'base_behind') {
      // UNKNOWN is GitHub not done computing: no change, so the item neither resolves nor re-opens (and re-dispatches) on the next CONFLICTING.
      const contained = data?.baseRef?.compare?.behindBy === 0;
      if (w.kind === 'conflict' && data?.mergeable === 'UNKNOWN' && !contained) continue;
      resolveWork(db, w.id, w.kind === 'conflict' ? (contained && data?.mergeable !== 'MERGEABLE' ? `github: head ${(sha ?? '').slice(0, 7)} contains ${baseWithTip(data)}, so no conflict (mergeable ${String(data?.mergeable ?? 'UNKNOWN')})` : `github: mergeable ${String(data?.mergeable ?? 'UNKNOWN')} at ${(sha ?? '').slice(0, 7)}`) : (isConflicting(data) ? `github: now a conflict at ${(sha ?? '').slice(0, 7)} (its own item)` : `github: behind ${data?.baseRefName ?? 'base'} by ${Number(data?.baseRef?.compare?.behindBy ?? 0)} at ${(sha ?? '').slice(0, 7)}`), at);
      if (d.merge_done_at && w.owner === 'script') automationOp({ op: 'merge_verified', item: w.id, pr, sha, startedAt: Date.parse(d.merge_done_at), outcome: 'ok', ai: false, verified: true });
    }
    else if (w.kind === 'draft') resolveWork(db, w.id, 'github: ready for review', at);
    out.resolved.push(w.id);
  }

  if (supersededIds.length) out.waiting.push(...recordSupersededCancels(db, ref, sha, data, supersededIds, at));

  // 3. Every open item: owned, waiting, carded or dispatched.
  const exhausted: WorkItem[] = [];
  const due: Due[] = [];
  /** Failed checks that entered the follow-up this pass: one work.ci_followup statement per PR and head, below. */
  const followupStarted: { w: WorkItem; dueAt: number }[] = [];
  for (const p of plans) {
    const w = getWork(db, p.w.id)!;
    if (w.state === 'resolved') continue;
    // The owner's own card on this PR at its head overrides the escalation: the item waits on that card, and the escalation card closes once no item is on it.
    const own = w.state === 'escalated' && w.card_id && !ericHas(w.id) ? ownerCardAtHead(ds, w) : undefined;
    if (own) {
      setWork(db, w.id, { state: 'blocked', waiting_on: 'eric_card', card_id: own.id, attempts: 0 }, 'owner_card_open', at);
      if (!openWork(db).some((x) => x.card_id === w.card_id)) settleCards(db, [w.card_id!], { by: own.id }, now);
      continue;
    }
    // A failed check on Eric's own PR is never left escalated while it still fails at the head (DE-72 follow-up: #2754 and #2737 sat escalated with "the
    // items stay escalated until a new commit"): a work escalation (dispatches exhausted, or a stall) at this head goes back to the follow-up below.
    if (ciFollowed(w) && w.state === 'escalated' && w.card_id?.startsWith(ESCALATION_PREFIX) && w.sha === sha && !ericHas(w.id)) {
      setWork(db, w.id, { state: 'finished_unhandled', card_id: null, waiting_on: null }, 'ci_followup_after_escalation', at);
    }
    { const cur = getWork(db, w.id)!; if ((cur.state === 'escalated' && cur.card_id) || ericHas(w.id)) continue; }
    const t = targetFacts(db, w.wake_key, p.pending, now.getTime());
    // A check that failed after Engineer's CI wake at this head joined that wake (openCiWake; pr-watch keeps it pending): covered, not a second dispatch.
    // When that wake ended with nothing from Engineer (not finished), the joined check rides with it: it counts as woken when the wake went out, so its
    // redispatches go in the same wake as the head's other failures, and pr-watch does not send it alone. Finished by Engineer: one follow-up wake lists it.
    if (w.kind === 'failed_check' && !t.active && t.lastWoken === null && !w.dispatched_at) {
      const merged = detailOf(w).merged_ci;
      const cw = ciWakeAt(db, pr, sha);
      if (merged?.sha === sha && merged.at) t.lastWoken = Date.parse(merged.at); // joined that wake earlier at this head (kept on the item)
      else if (cw.open) t.active = true;
      else if (cw.wokenAt !== null && !cw.acted && t.unsentSince !== null && t.unsentSince >= cw.wokenAt && p.pending) {
        t.lastWoken = cw.wokenAt;
        patchDetail(w.id, { merged_ci: { sha, at: new Date(cw.wokenAt).toISOString() } }, {}, 'merged_into_ci_wake');
        db.prepare("UPDATE pr_watch_seen SET sent_at = ?, delivery = 'merged' WHERE pr = ? AND kind = ? AND ext_id = ? AND sent_at IS NULL").run(at, p.pending.pr, p.pending.kind, p.pending.ext_id);
      }
    }
    // Only started checks hold a failure (not QUEUED ones), and none for more than CI_HOLD_CAP_MS after the failure was first seen. Never on a PR based on
    // dev (all of Eric's PRs that reach here): a failed check there reaches Engineer as soon as it fails (Eric, Dec 31 2026 10:49 AM ET). The infra rerun
    // path keeps its own hold (rerunOnce: GitHub refuses to rerun a run still in progress).
    const checkRunningNow = w.kind === 'failed_check' && !devBased && ci.active.length > 0 && now.getTime() - Date.parse(w.first_seen_at) < CI_HOLD_CAP_MS;
    // A wake from pr-watch's own path counts as the first dispatch: same lease, same budget.
    const dispatchedAt = [w.dispatched_at ? Date.parse(w.dispatched_at) : null, t.lastWoken].filter((x): x is number => x !== null).reduce<number | null>((m, x) => (m === null || x > m ? x : m), null);
    const leaseUntil = Math.max(w.lease_until ? Date.parse(w.lease_until) : 0, dispatchedAt !== null ? dispatchedAt + LEASE_MS : 0) || null;
    const attempts = Math.max(w.attempts, t.lastWoken !== null ? 1 : 0);
    const facts: ExecFacts = {
      now: now.getTime(), activeTarget: t.active, dispatchedAt, leaseUntil,
      lastCall: (deps.lastCall ?? ((b) => lastAbCallAt(b)))(w.owner ?? 'Engineer'),
      lastItemCall: deps.lastItemCall ? deps.lastItemCall(w.owner ?? 'Engineer', ref.repo, ref.number) : deps.lastCall ? deps.lastCall(w.owner ?? 'Engineer') : lastAbCallForPr(w.owner ?? 'Engineer', ref.repo, ref.number),
      claudeRunning: (deps.claudeRunning ?? claudeRunningFor)(ref.number),
      waitingOn: checkRunningNow ? 'ci_running' : null,
      // Any generation of the placeholder (<id>-<n>, a blocker back after its card was closed) that Engineer re-raised as a question counts.
      cardOpen: (!!p.placeholder && ds.some((d) => typeof d.id === 'string' && (d.id === p.placeholder || new RegExp(`^${p.placeholder}-\\d+$`).test(d.id)) && openQuestion(ds, d.id))) || !!ownerCardAtHead(ds, w),
      attempts, nextTryAt: w.next_try_at ? Date.parse(w.next_try_at) : leaseUntil !== null ? leaseUntil + REDISPATCH_BACKOFF_MS[0] : null,
      ...(w.kind === 'failed_check' ? { unsentSince: t.unsentSince } : {}),
    };
    const d0 = detailOf(w);
    const stateNow = workStateHash(w);
    facts.unchangedSinceDispatch = !!d0.dispatch_state && d0.dispatch_state === stateNow;
    let dec = decideWork(facts);
    // A known flake on Eric's PR is Engineer's once per check and head: once dispatched for it (by the ledger or pr-watch's own wake) and done,
    // it waits as known_failure instead of a redispatch or an escalation (DE-72; rows-backend#2737 was dispatched again and escalated).
    if (w.kind === 'failed_check' && d0.flaky_sha && d0.flaky_sha === w.sha && dispatchedAt !== null && dispatchedAt >= Date.parse(d0.flaky_at ?? '') && (dec.action === 'dispatch' || dec.action === 'escalate')) {
      patchDetail(w.id, { flake_handled_sha: w.sha }, {}, 'flake_path_handled');
      waitKnownFailure(w.id, String(d0.check ?? w.id), lookupDiagnosis(db, d0.flaky_signature, at) ?? { signature: String(d0.flaky_signature ?? ''), check_name: null, verdict: 'flaky', summary: 'known flaky test', pr: null, sha: null, bot: 'Engineer', recorded_at: at, expires_at: at, hits: 0, last_hit_at: null });
      continue;
    }
    // Never silent after the dispatch cap (DE-72 follow-up): a failed check on Eric's own PR that would escalate (dispatches exhausted, or unchanged
    // after a redispatch) keeps being handed to Engineer, CI_FOLLOWUP_BACKOFF_MS apart from its latest wake, until it is green, the head changes or a
    // fix path is recorded. One work.ci_followup activity line per PR and head (written after this loop).
    let followupN = 0;
    if (ciFollowed(w) && dec.action === 'escalate' && !quiet) {
      const fu = d0.followup?.sha === w.sha ? d0.followup : null;
      const n = Number(fu?.n ?? 0);
      const dueAt = (dispatchedAt ?? now.getTime()) + CI_FOLLOWUP_BACKOFF_MS[Math.min(n, CI_FOLLOWUP_BACKOFF_MS.length - 1)];
      if (!fu) {
        followupStarted.push({ w, dueAt });
        patchDetail(w.id, { followup: { sha: w.sha, n: 0, since: at } }, {}, 'ci_followup_started');
      }
      if (now.getTime() < dueAt) {
        dec = { state: dec.state, action: 'none', waiting_on: 'ci_followup', reason: 'ci_followup_backoff' };
        setWork(db, w.id, { next_try_at: new Date(dueAt).toISOString() }, 'ci_followup_backoff', at);
      } else {
        dec = { state: dec.state, action: 'dispatch', waiting_on: null, reason: 'ci_followup' };
        followupN = n + 1;
      }
    }
    // No dispatch on top of a pending continuation (a php-check job on the branch wakes its bot when it ends), and an owner still cooling down
    // keeps one stable waiting_on instead of flipping null <-> owner_cooldown every pass (the redispatch_unhandled churn, t1304u).
    if (dec.action === 'dispatch' && !quiet) {
      if (branch && (deps.phpCheckBranches ?? (() => phpCheckActiveBranches()))().has(branch)) dec = { state: 'waiting', action: 'none', waiting_on: 'php_check', reason: 'pending_continuation' };
      else if (ownerCooling(db, w.owner ?? 'Engineer', now)) dec = { ...dec, action: 'none', waiting_on: 'owner_cooldown', reason: 'owner_cooldown' };
    }
    // Did the last dispatch start a Claude session, and did anything change? Recorded once per dispatch.
    if (w.dispatched_at && d0.outcome_for !== w.dispatched_at && (facts.claudeRunning || (leaseUntil !== null && now.getTime() >= leaseUntil))) {
      const ranSince = !!facts.lastCall && Date.parse(facts.lastCall) > Date.parse(w.dispatched_at);
      emit({ source: 'wake', kind: 'work.dispatch_outcome', occurred_at: at, outcome: facts.claudeRunning ? 'session_started' : ranSince ? 'ran_no_session' : 'no_session', bot: w.owner, pr: w.pr.split('#')[1] ?? null, repo: w.pr.split('#')[0], sha: w.sha, correlation_id: w.id,
        meta: { item: w.id, attempt: w.attempts, dispatched_at: w.dispatched_at, reason: d0.dispatch_reason ?? null, state_changed: d0.dispatch_state ? d0.dispatch_state !== stateNow : null } });
      setWork(db, w.id, { detail: JSON.stringify({ ...detailOf(getWork(db, w.id)!), outcome_for: w.dispatched_at }) }, 'dispatch_outcome', at); // fresh: keeps this pass's follow-up record
    }
    setWork(db, w.id, { state: dec.state, waiting_on: dec.waiting_on }, dec.reason, at);
    if (attempts !== w.attempts) setWork(db, w.id, { attempts }, 'counted_watch_wake', at);
    if (dec.action === 'dispatch' && !quiet && followupN) patchDetail(w.id, { followup: { ...(detailOf(getWork(db, w.id)!).followup ?? {}), sha: w.sha, n: followupN, at } }, {}, 'ci_followup_due');
    if (dec.action === 'escalate') exhausted.push(getWork(db, w.id)!);
    else if (dec.action === 'dispatch' && !quiet) due.push({ w: getWork(db, w.id)!, entry: withCardLine(p), reason: dec.reason, ...(p.pending ? { pending: p.pending } : {}) });
    else if (dec.waiting_on) out.waiting.push(w.id);
  }
  // One statement per PR and head for the failed checks that entered the follow-up (never one per check), once.
  for (const [head, list] of groupBy(followupStarted, (x) => x.w.sha ?? '')) {
    if (db.prepare("SELECT 1 FROM activity_log WHERE kind = 'work.ci_followup' AND pr = ? AND json_extract(data, '$.sha') = ? LIMIT 1").get(pr, head)) continue;
    const names = list.map((x) => `"${detailOf(x.w).check ?? x.w.id}"`);
    const owner = list[0].w.owner ?? 'Engineer';
    const shown = names.length <= 4 ? names.join(', ') : `${names.slice(0, 4).join(', ')} and ${names.length - 4} more`;
    const next = Math.min(...list.map((x) => x.dueAt));
    const tries = Math.max(...list.map((x) => x.w.attempts));
    recordActivity(db, { kind: 'work.ci_followup', category: 'ci', bot: 'Grok Bot', source: 'script', pr,
      text: `${pr} failed check${names.length === 1 ? '' : 's'} ${shown} at ${head.slice(0, 7)} still fail${names.length === 1 ? 's' : ''} after ${tries} wake${tries === 1 ? '' : 's'} to ${owner} and no fix path is recorded. The board keeps waking ${owner} on ${names.length === 1 ? 'it' : 'them'}, next about ${etTime(new Date(next))}, then with a longer wait each time, until green or a fix path is recorded. ${NOTICE_TAIL}`,
      data: { pr, sha: head, items: list.map((x) => x.w.id) }, at });
  }
  if (deps.deferDispatch) {
    for (const d of due) { deps.deferDispatch.push(d); if (ownerCooling(db, d.w.owner ?? 'Engineer', now)) setWork(db, d.w.id, { waiting_on: 'owner_cooldown' }, 'owner_cooldown', at); }
  } else for (const [owner, list] of groupBy(due, (d) => d.w.owner ?? 'Engineer')) {
    if (ownerCooling(db, owner, now)) { for (const d of list) setWork(db, d.w.id, { waiting_on: 'owner_cooldown' }, 'owner_cooldown', at); continue; }
    out.dispatched.push(...await dispatch(db, list, deps.send, at));
  }
  // A blocker placeholder says Engineer is on it only once the item was dispatched; until then it says it is queued.
  for (const p of plans) if (p.placeholder) setBlockerPlaceholderQueued(db, p.placeholder, !getWork(db, p.w.id)?.dispatched_at, now);
  if (!quiet) {
    for (const [owner, list] of groupBy(exhausted, (w) => w.owner ?? 'Engineer')) {
      const id = await escalateWork(db, owner, list, now, 'dispatches exhausted', deps.grokSend);
      if (id) out.escalated.push(...list.map((w) => w.id));
    }
    out.escalated.push(...await escalateInfra(db, now, deps.grokSend));
    // Owned blockers with no push for too long: a stuck wake, then Grok Bot (GB-337). Also records local php-check timeouts on the items.
    out.escalated.push(...await stallStep(db, { pr, number: ref.number, sha, branch }, boardDecisions(db), now, deps));
  }
  return out;
}

/**
 * The deferred dispatches of one pr-watch pass (PrWorkDeps.deferDispatch): per owner, one wake per cooldown window carrying every due item
 * across PRs, oldest first (first seen). While the owner cools down they wait as owner_cooldown; the next pass after the window sends them.
 */
export async function flushDeferredDispatches(db: DatabaseSync, due: Due[], now: Date, send: WorkSend | undefined): Promise<string[]> {
  const at = now.toISOString();
  const out: string[] = [];
  const seen = new Set<string>();
  const live = due.filter((d) => !seen.has(d.w.id) && seen.add(d.w.id)).map((d) => ({ ...d, w: getWork(db, d.w.id) })).filter((d): d is Due => !!d.w && d.w.state !== 'resolved')
    .sort((a, b) => a.w.first_seen_at.localeCompare(b.w.first_seen_at) || a.w.id.localeCompare(b.w.id));
  for (const [owner, list] of groupBy(live, (d) => d.w.owner ?? 'Engineer')) {
    if (ownerCooling(db, owner, now)) { for (const d of list) setWork(db, d.w.id, { waiting_on: 'owner_cooldown' }, 'owner_cooldown', at); continue; }
    out.push(...await dispatch(db, list, send, at));
    for (const d of list) {
      const w = getWork(db, d.w.id);
      const ph = w?.kind === 'conflict' && w.sha ? blockerPlaceholderId({ number: Number(w.pr.split('#')[1]), kind: 'conflict', ext_id: `${w.sha}:conflict`, sha: w.sha })
        : w?.kind === 'failed_check' && w.sha ? blockerPlaceholderId({ number: Number(w.pr.split('#')[1]), kind: 'failed_check', ext_id: `${w.sha}:failed_check:${detailOf(w).check}`, sha: w.sha }) : null;
      if (ph) setBlockerPlaceholderQueued(db, ph, !w?.dispatched_at, now);
    }
  }
  return out;
}

function groupBy<T>(xs: T[], k: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) m.set(k(x), [...(m.get(k(x)) ?? []), x]);
  return m;
}

/**
 * The PRs in the live board feed (ui_feed: My PRs and Others' PRs, as repo#number), or null until GitHub has answered the feed once.
 * A failed refresh keeps the last lists (src/feed.ts refreshFeed), so a GitHub hiccup never empties it.
 */
export function feedPrKeys(db: DatabaseSync): Set<string> | null {
  const row = db.prepare("SELECT json FROM ui_feed WHERE key = 'feed'").get() as { json: string } | undefined;
  if (!row) return null;
  let f: Record<string, any>;
  try { f = JSON.parse(row.json); } catch { return null; }
  if (!f?.github?.last_ok) return null;
  const prs = [...(Array.isArray(f.mine) ? f.mine : []), ...(Array.isArray(f.others) ? f.others : [])];
  return new Set(prs.filter((p) => p?.repo && Number.isInteger(p.number)).map((p) => p.repo + '#' + p.number));
}

/** The activity-log kind of a CI infrastructure escalation (one per cause per 2 hours). */
export const INFRA_KIND = 'wake.ci_infra';

/**
 * Infra failures that a rerun did not clear, and the same infra fingerprint on 2+ PRs: one activity-log line and one wake to Grok Bot per
 * fingerprint (cause), at most once per 2 hours, never a card on Eric's Home (Eric, Dec 14 2026 9:09 PM ET, card grok-ci-infra-75b735af7eb2:
 * "I don't want to see this"). Same path as the stuck and silent bot alerts (rewake.ts tellBotNoCard); the 2 hours is the failure hook's DEDUPE_MS.
 * The items are marked with the old card id (grok-ci-infra-<fingerprint>) so they count as escalated and are not escalated again every pass.
 */
export async function escalateInfra(db: DatabaseSync, now: Date, grokSend?: GrokSend): Promise<string[]> {
  const at = now.toISOString();
  // Cards this path wrote before are Eric's no longer: any still open is closed by the script.
  settleCards(db, openCardIds(db, 'grok-ci-infra-'), { answer: 'Not needed: CI infrastructure failures go to the activity log and Grok Bot.' }, now);
  // Only PRs in the live board feed (Eric, Dec 17 2026 2:18 PM ET, card eggbot-bots-test-wake-isolation): a merged, closed or fixture PR such as
  // rows-backend#61 never wakes Grok Bot or writes an activity line. Until the feed has loaded once, nothing is dropped.
  const feed = feedPrKeys(db);
  const inFeed = (w: WorkItem) => !feed || feed.has(w.pr);
  const infra = openWork(db, { kind: 'infra_check' }).filter((w) => !w.card_id && inFeed(w));
  const done: string[] = [];
  for (const [fp, list] of groupBy(infra, (w) => String(detailOf(w).fingerprint ?? w.id))) {
    const prs = new Set(list.map((w) => w.pr));
    const failedAgain = list.some((w) => w.waiting_on === 'infra_escalation');
    if (!failedAgain && prs.size < 2) continue;
    const id = 'grok-ci-infra-' + fp.slice(0, 12);
    const all = [...new Map([...openWork(db, { kind: 'infra_check' }).filter((w) => w.card_id === id && inFeed(w)), ...list].map((w) => [w.id, w])).values()];
    const d0 = detailOf(list[0]);
    const lines = all.map((w) => w.pr + ' "' + detailOf(w).check + '" at ' + (w.sha ?? '').slice(0, 7) + (detailOf(w).run ? ' (' + detailOf(w).run + ')' : ''));
    const what = 'CI infrastructure failure on ' + prs.size + ' PR' + (prs.size === 1 ? '' : 's') + ': the same CI failure hit ' + (prs.size === 1 ? 'this PR' : prs.size + ' PRs') + " and it is the platform's, not the code's (matched " + String(d0.rule ?? 'infra').slice(0, 80) + '). ' + (failedAgain ? 'The board reran the failed jobs once and they failed the same way again.' : 'It reran each failed job once.') + ' Engineer was not woken: no code change fixes this.';
    const key = 'ci-infra:' + fp.slice(0, 12);
    await tellBotNoCard(db, grokSender(db, grokSend), {
      kind: INFRA_KIND, key, bot: 'Grok Bot', category: 'ci', itemKey: all.length === 1 ? all[0].wake_key : null, withinMs: DEDUPE_MS,
      text: (what + ' ' + lines.join('; ') + '. Each item closes by itself once its check passes. ' + NOTICE_TAIL).slice(0, 800),
      data: { key, bot: 'Grok Bot', fingerprint: fp, prs: [...prs], items: all.map((w) => w.id) },
      items: all.map((w) => ({ key: w.wake_key ?? w.id, kind: 'pr', ref: w.pr + ' ' + detailOf(w).check, pr: w.pr, link: prLink(w.pr), state: key })),
      refs: [key, ...all.map((w) => w.id)],
      payload: { event: 'ci.infra', to_bot: 'Grok Bot', item_key: key, prs: [...prs],
        instruction: what + ' ' + lines.join('; ') + '. Eric gets no card about this. Look into the platform cause if it keeps happening; each item closes by itself once its check passes.',
        read_more: 'ab context --bot Grok Bot' },
      task: 'ci-infra', okLine: 'work-ledger: told Grok Bot about ' + id, failLine: "work-ledger: Grok Bot's webhook did not accept the CI infrastructure wake " + id,
    }, now);
    for (const w of list) { setWork(db, w.id, { state: 'escalated', card_id: id, waiting_on: null }, prs.size > 1 ? 'infra_cross_pr' : 'infra_repeat', at); done.push(w.id); }
    emit({ source: 'automation', kind: 'op.infra_escalation', occurred_at: at, outcome: 'escalated', correlation_id: id, meta: { fingerprint: fp, prs: [...prs], items: list.length, failed_again: failedAgain } });
  }
  // Retry on an infra card resets the rerun budget.
  const ds = boardDecisions(db);
  for (const w of openWork(db, { kind: 'infra_check' }).filter((x) => x.card_id?.startsWith('grok-ci-infra-'))) {
    const a = ds.find((d) => d.id === w.card_id)?.answer?.answer;
    if (a === 'retry') setWork(db, w.id, { state: 'unassigned', card_id: null, waiting_on: null, detail: JSON.stringify({ ...detailOf(w), reruns: 0 }) }, 'eric_rerun', at);
    else if (a === 'handle') markHandled(db, w, at);
  }
  return done;
}

export const _test = { randomUUID };

// ── review coverage (§9): teammate PRs Eric is asked to review ──────────
export type ReviewWorkDeps = {
  send?: WorkSend;
  lastCall?: (bot: string) => string | null | undefined;
  /** QA's recorded verdicts per sha (telemetry qa_reviews). */
  qaRecords?: (repoFull: string, n: number) => { sha: string; verdict: string | null }[];
  /** The PR's own edits are the same at two shas against origin/<base> (default src/merge-only-cards.ts ownEditsSame; tests stub it). */
  sameEdits?: (base: string, oldSha: string, newSha: string) => boolean;
  /** GitHub's facts for one PR (bin/gh-enrich.mjs prDataAsync). When given, the board raises a ready card only once every ready condition
   *  is true at the head (src/ready-upkeep.ts). */
  prFacts?: (n: number) => Promise<Json | null>;
  /** PR numbers with QA's drafted comments still waiting for Eric's approval (src/feed.ts draftedPrKeys). */
  drafted?: () => Set<number>;
  /** The PR's own edits are the same at two shas, each against the base commit it was built on (default src/merge-only-cards.ts ownEditsSameOnBase; tests stub it). */
  sameEditsOnBase?: (base: string, oldSha: string, newSha: string) => boolean;
  /** Where a work escalation wakes Grok Bot (default: Grok Bot's own board webhook). */
  grokSend?: GrokSend;
};

export const REVIEW_INSTRUCTION = `Review requests to Eric that nothing on the board covers yet. For each PR: if you have no review at head_sha, review it now (your criteria, ab qa-record, drafted findings for his approval). If you already reviewed an earlier commit of the PR, review only the changes since that commit (git diff <your last reviewed sha>..head_sha, plus whether your earlier findings are fixed), not the whole PR again. No notice or ab say is needed: the board sees your record, drafts and card. ${NOTICE_TAIL}`;

/** The board's own review-ready card for a PR QA already passed at its head: written once per head (id qa-pr-<pr>-ready-<sha7>, the stored ready-card format: an answered card is never restored, so a new head is a new card).
 *  A card gated while the PR's base was not dev (`gated`, src/base-gate.ts) does not count: the fresh card takes a longer sha prefix (readyCardIdFor). */
function raiseReadyCard(db: DatabaseSync, p: { number: number; url: string; title: string; sha: string }, now: Date, gated: (id: string) => boolean = () => false): { id: string } | { waiting: string } {
  const short = p.sha.slice(0, 9);
  // A card Eric already dealt with under the older id format must not come back under the new one.
  const legacy = `qa-${p.number}-ready-${short.slice(0, 7)}`;
  if (cardEverExisted(db, legacy) && !gated(legacy)) return { waiting: 'eric_final_review' };
  const id = readyCardIdFor((x) => cardEverExisted(db, x), gated, p.number, p.sha);
  if (!id) return { waiting: 'eric_final_review' };
  // A card title is 60 visible characters at most ("#N looks ready: " plus the PR's title, cut at a word).
  const room = 60 - `#${p.number} looks ready: `.length;
  const topic = p.title.length <= room ? p.title : `${p.title.slice(0, room - 1).replace(/\s+\S*$/, '').trimEnd()}…`;
  const r = writeCard(db, {
    id, raised_by: 'QA', priority: 'medium', tier: 'quick', group: `#${p.number}`, card_ref: p.url, sha: short,
    title: `[#${p.number}](${p.url}) looks ready${topic ? `: ${topic}` : ''}`,
    context: `I would approve, you're just waiting for your manual lookover\n\nQA passed [#${p.number}](${p.url}) at ${short.slice(0, 7)} and has nothing left to fix. You are the requested reviewer, so only you can clear the request on GitHub.\n\nThe board checks the PR again when it gets a new commit and raises a fresh card then.\n\n${NOTICE_TAIL}`,
    question: `Look over [#${p.number}](${p.url}) yourself?`,
    what_happens_after: "I'll look it over: you check the PR yourself and decide. Not yet: the card stays open and the board checks again on the next push. Nothing goes out from the board either way.",
    options: [{ id: 'look', label: "I'll look it over" }, { id: 'not-yet', label: 'Not yet' }],
  }, now);
  if (r.ok) return { id };
  if (r.reason === 'invalid') { console.error(`work-ledger: review-ready card ${id} refused: ${r.detail}`); return { waiting: 'ready_card_refused' }; }
  return { waiting: 'eric_final_review' }; // cleared or archived: Eric already dealt with this card
}

/**
 * When review-push-watch last woke QA for exactly this head (bot_wake_log refs "#<pr>@<sha7>"), ms, or null. Its wake target cannot tell: a target QA
 * already acted on keeps its old woken_at (recordWakeTarget leaves acted rows alone), so a push-watch wake for a new head went unseen and the ledger
 * dispatched QA again as redispatch_unhandled seconds later (#1942 four times on Dec 18 2026, #1963 on Dec 21 2026). Eric, Dec 21 2026.
 */
function pushWatchWokeAt(db: DatabaseSync, n: number, sha: string): number | null {
  if (!sha) return null;
  const ref = `#${n}@${sha.slice(0, 7)}`;
  try {
    const rows = db.prepare("SELECT at, refs FROM bot_wake_log WHERE task = 'review-push-watch' AND ok = 1 AND lower(bot) = 'qa' AND refs LIKE ? ORDER BY at DESC").all(`%"${ref}"%`) as { at: string; refs: string }[];
    for (const r of rows) {
      let refs: unknown = [];
      try { refs = JSON.parse(r.refs); } catch { continue; }
      if (Array.isArray(refs) && refs.includes(ref) && !Number.isNaN(Date.parse(r.at))) return Date.parse(r.at);
    }
  } catch { /* no wake log: nothing to count */ }
  return null;
}

/**
 * review-push-watch holds this exact head (review_push_held) because QA is still reviewing the PR: the push wakes QA once that review ends, so a
 * dispatch here would be the second wake the hold exists to avoid (Eric, Dec 24 2026). Only within HOLD_MAX_MS of the first hold: past it the watcher wakes anyway.
 */
function pushHeldAt(db: DatabaseSync, repo: string, n: number, sha: string, now: Date): boolean {
  try {
    const r = db.prepare("SELECT since FROM review_push_held WHERE (repo = ? OR repo LIKE ?) AND pr = ? AND sha = ? AND reason != 'delivery_failed'").get(repo, `%/${repo}`, n, sha) as { since: string } | undefined;
    return !!r && now.getTime() - Date.parse(r.since) < HOLD_MAX_MS;
  } catch { return false; }
}

/**
 * One pass over the review requests to Eric (review-push-watch runs it every pass). QA's effective verdict at each head is its newest qa-record or
 * explicit PASS / FAIL handoff there (src/item-brief.ts latestQaReview, an exact-head one before a carried one). A pass raises the ready card or
 * records the ready_conditions blockers, a fail waits on the author, and a handoff with no verdict records a qa_verdict_missing blocker (never a
 * QA dispatch, card eggbot-bots-qa-dispatch). The item's detail follows the effective verdict (qa_verdict, qa_head, qa_source, qa_verdict_at),
 * rewritten only when one of them changes. Each request's `base` is the PR's current base branch (gh pr list baseRefName, so a retarget is seen on
 * the next pass; stored as detail.base). A base other than dev gates the PR (src/base-gate.ts): no ready card and no QA dispatch, the item waits on
 * base_not_dev:<base>, its open ready cards close as system closures and every ready card it had is listed in detail.base_gated_cards, so after a
 * retarget to dev none of them counts as Eric's answer and a fresh card is raised (a longer sha prefix when the head is unchanged). Without `base`
 * nothing is gated. Returns the items dispatched to QA and the ones resolved.
 *
 * @no-example writes the work ledger and cards in the board DB, and may wake QA, covered by test/work-ledger.test.ts and test/base-gate.test.ts
 */
export async function reconcileReviewWork(db: DatabaseSync, repo: string, requested: { number: number; url: string; title: string; sha: string; base?: string }[], now: Date, deps: ReviewWorkDeps = {}): Promise<{ dispatched: string[]; resolved: string[] }> {
  ensureWorkLedger(db);
  const at = now.toISOString();
  const out = { dispatched: [] as string[], resolved: [] as string[] };
  applyEscalationAnswers(db, at);
  const records = deps.qaRecords ?? (() => []);
  const drafted = (deps.drafted ?? (() => new Set<number>()))();
  const ds = boardDecisions(db);
  const present = new Set<string>();
  const due: (Due & { recovered: boolean; need: string | null })[] = [];
  for (const p of requested) {
    const id = `review:${repo}/${p.number}`;
    present.add(id);
    const pr = `${repo}#${p.number}`;
    const key = `pr:${repo}/${p.number}`;
    const before = getWork(db, id);
    // detail.base: the PR's current base from GitHub (this pass's gh pr list), read by ab raise's base gate (src/base-gate.ts reviewPrBase).
    let w0 = observeWork(db, { id, kind: 'review_request', pr, sha: p.sha, owner: 'QA', wake_key: key, detail: { label: `review request: ${p.title}`.slice(0, 120), url: p.url, ...(p.base ? { base: p.base } : {}) } }, at);
    if (!before || before.state === 'resolved') emit({ source: 'work', kind: 'review.discovered', occurred_at: at, bot: 'QA', repo, pr: String(p.number), sha: p.sha, correlation_id: id, meta: { requested_reviewer: 'aribennett1', origin: 'review-requested search' } });
    // Eric reviews only PRs into dev (Eric, Dec 29 2026, card qa-pr-2511-ready-9a3d50d; src/base-gate.ts). While the base is not dev every ready card
    // the PR has is listed as gated and the open ones close as system closures (idempotent); a retarget to dev then raises a fresh card on the normal path.
    const notDev = baseNotDevReason(p.base);
    if (notDev) {
      const had: string[] = Array.isArray(detailOf(w0).base_gated_cards) ? detailOf(w0).base_gated_cards : [];
      const all = [...new Set([...had, ...readyCardIds(db, repo, p.number)])];
      if (all.length !== had.length) w0 = setWork(db, id, { detail: JSON.stringify({ ...detailOf(w0), base_gated_cards: all }) }, 'base_gated_cards', at) ?? w0;
      closeBaseGatedReadyCards(db, repo, p.number, p.base!, now);
    }
    // Settled for this head: on an escalation card (open, or answered here) or taken by Eric ("I'll handle it"). Only a new head sha (observeWork) reopens it.
    if ((w0.state === 'escalated' && w0.card_id) || handledAtHead(w0)) continue;
    // Silent but visible: no card, no QA dispatch from here (QA may still review it; review-push-watch wakes QA on pushes as before).
    if (notDev) { setWork(db, id, { state: 'waiting', waiting_on: notDev }, 'base_not_dev', at); continue; }
    const gatedIds = new Set<string>(Array.isArray(detailOf(w0).base_gated_cards) ? detailOf(w0).base_gated_cards : []);
    const gated = (cid: string) => gatedIds.has(cid) || isBaseGateClosed(ds.find((d) => d.id === cid));
    const base = feedBaseOf(db, p.number) ?? 'dev';
    // The newest record first (qa_reviews rows grouped by sha come back in sha order, not time order), and "same own edits" holds when either check says
    // so: ownEditsSame merges both shas onto the current base tip, which gives nothing when the old head now conflicts with that tip (#2540 e37097c
    // vs the merge-only head 9455166, Dec 21 2026: QA was dispatched to find no PR line changed).
    const mine = [...records(`ROWSHR/${repo}`, p.number)].sort((a, b) => String((a as Json).at ?? '').localeCompare(String((b as Json).at ?? '')));
    const same = (old: string) => (deps.sameEdits ?? ((b, o, n) => ownEditsSame(b, o, n)))(base, old, p.sha)
      || (deps.sameEditsOnBase ?? ((b, o, n) => ownEditsSameOnBase(b, o, n)))(base, old, p.sha);
    const { rec, carriedFrom } = qaRecordsAtHead(mine, p.sha, same);
    if (carriedFrom && detailOf(w0).qa_carried !== p.sha) {
      setWork(db, id, { detail: JSON.stringify({ ...detailOf(w0), qa_carried: p.sha, qa_carried_from: carriedFrom }) }, 'qa_verification_reused', at);
      w0 = getWork(db, id)!;
      emit({ source: 'work', kind: 'review.verification_reused', occurred_at: at, bot: 'QA', repo, pr: String(p.number), sha: p.sha, correlation_id: id, meta: { from_sha: carriedFrom, reason: 'own_edits_unchanged' } });
    }
    // QA's verdict at this head: its newest qa-record or explicit PASS / FAIL handoff (latestQaReview), else one carried from an older head with the
    // same own edits. A teammate re-review QA handed off with "PASS, 0 findings" and no qa-record sat in qa_reviewed_at_head with no card (#2780 at
    // 2216bc1, Dec 28 2026 4:17 PM ET, until QA recorded at 9:20 PM ET).
    const atHead = latestQaReview(carriedFrom ? [] : rec, qaHandoffs(db, [pr, key]), p.sha);
    const last = rec.at(-1);
    const eff: QaReview | null = atHead?.verdict ? atHead
      : carriedFrom && last ? { head: carriedFrom, verdict: last.verdict === 'approve' ? 'pass' : last.verdict ? 'fail' : null, source: 'qa-record', at: String((last as Json).at ?? '') } : null;
    const verdict = eff?.verdict === 'pass' ? 'approve' : eff?.verdict === 'fail' ? 'request_changes' : null;
    // Any QA ready card for this PR at this head, in every id format QA uses (qa-<N>-ready[-<sha>], qa-pr-<N>-ready[-<sha>]; the commit from the id,
    // else the sha field). Matching only qa-<N>-ready missed QA's own qa-pr-2684-ready (commit only in its sha field): the board then tried to raise
    // qa-2684-ready-6dc45ce, which the one-ready-card rule refused on every pass (review:rows-backend/2684 stuck in ready_card_refused, Dec 22-23 2026).
    // A card gated while the base was not dev is not Eric's answer to a PR into dev (gated).
    const readyCard = ds.find((d) => { const q = qaReadyCard(d); return !!q && q.pr === String(p.number) && (!q.sha || p.sha.startsWith(q.sha) || q.sha.startsWith(p.sha)) && !d.superseded_by && !gated(String(d.id)); });
    let waiting: string | null = null;
    let card: string | null = null;
    let need: 'review' | null = null;
    if (drafted.has(p.number)) waiting = 'eric_approve_comments';
    else if (readyCard) { card = String(readyCard.id); waiting = readyCard.answer ? 'eric_final_review' : null; }
    else if (verdict === 'approve') {
      // QA already passed this head. The request is addressed to Eric, so QA can never clear it on GitHub: the board puts the review-ready card to him
      // itself (never back to QA, never an escalation) and hands the item over.
      // Every other ready condition must hold at this head too (Eric, Dec 23 2026); the next tick looks again, no QA wake.
      const facts = deps.prFacts ? await deps.prFacts(p.number).catch(() => null) : undefined;
      const blockers = facts === undefined ? [] : facts === null ? ['facts_unavailable'] : readyBlockers(facts, p.sha);
      if (blockers.length) waiting = `ready_conditions: ${blockers.join(', ')}`;
      else {
        const r = raiseReadyCard(db, p, now, gated); card = 'id' in r ? r.id : null; waiting = 'waiting' in r ? r.waiting : null;
        if (card) workflowRun({ name: 'ready_card_raise', outcome: 'raised', key: card, repo, pr: p.number, sha: p.sha, avoidedWakes: 1 });
      }
    }
    else if (verdict) waiting = 'author_addressing';
    // QA already handed off a review at this head without a qa-record (a re-review, Dec 16 2026 5:51 PM ET: #2161 at c30680d, #1764 at 87c5fa1 escalated
    // as "failed to start after 3 dispatches"): nothing to send and nothing to escalate until a new push (Eric, Dec 17 2026, card eggbot-bots-qa-dispatch).
    // The handoff states no PASS / FAIL, so the blocker says what would clear it; every review-push-watch pass reads the handoffs and records again.
    else if (atHead) waiting = `qa_verdict_missing: QA handed off at ${p.sha.slice(0, 7)} without a PASS/FAIL verdict; QA needs to run ab qa-record --pass|--fail (rechecked on every review-push-watch pass)`;
    // review-push-watch is holding this head until QA's running review of the PR ends; it wakes QA once then (pushHeldAt).
    else if (pushHeldAt(db, repo, p.number, p.sha, now)) waiting = 'review_push_held';
    else need = 'review';
    // The verdict the item shows follows the effective one: a new verdict, head, source or review time rewrites it (once; unrelated fields kept).
    const d0 = detailOf(getWork(db, id)!);
    if (eff && verdict && (d0.qa_verdict !== verdict || d0.qa_head !== eff.head || d0.qa_source !== eff.source || d0.qa_verdict_at !== (eff.at || null))) {
      setWork(db, id, { detail: JSON.stringify({ ...d0, qa_at: at, qa_verdict: verdict, qa_head: eff.head, qa_source: eff.source, qa_verdict_at: eff.at || null }) }, 'qa_recorded', at);
      emit({ source: 'work', kind: 'review.qa_recorded', occurred_at: at, bot: 'QA', repo, pr: String(p.number), sha: p.sha, correlation_id: id, metrics: { since_discovery_ms: Date.parse(at) - Date.parse(w0.first_seen_at) }, meta: { verdict, head: eff.head, source: eff.source } });
    }
    if (card && !detailOf(getWork(db, id)!).card_at) {
      setWork(db, id, { detail: JSON.stringify({ ...detailOf(getWork(db, id)!), card_at: at }) }, 'ready_card', at);
      emit({ source: 'work', kind: 'review.human_card', occurred_at: at, bot: 'QA', repo, pr: String(p.number), sha: p.sha, correlation_id: id, metrics: { since_qa_ms: detailOf(getWork(db, id)!).qa_at ? Date.parse(at) - Date.parse(detailOf(getWork(db, id)!).qa_at) : null }, meta: { card } });
    }
    if (card) { setWork(db, id, { state: 'blocked', waiting_on: waiting ?? 'eric_card', card_id: card }, 'human_review_card', at); continue; }
    if (waiting) { setWork(db, id, { state: 'waiting', waiting_on: waiting }, waiting.split(':')[0], at); continue; }
    const w = getWork(db, id)!;
    const t = targetFacts(db, key, null, now.getTime());
    // A push-watch wake for this same head counts as a dispatch of this review (see pushWatchWokeAt).
    const pushWoke = pushWatchWokeAt(db, p.number, p.sha);
    const dispatchedAt = [w.dispatched_at ? Date.parse(w.dispatched_at) : null, t.lastWoken, pushWoke].filter((x): x is number => x !== null).reduce<number | null>((m, x) => (m === null || x > m ? x : m), null);
    const leaseUntil = Math.max(w.lease_until ? Date.parse(w.lease_until) : 0, dispatchedAt !== null ? dispatchedAt + LEASE_MS : 0) || null;
    const attempts = Math.max(w.attempts, t.lastWoken !== null || pushWoke !== null ? 1 : 0);
    const dec = decideWork({ now: now.getTime(), activeTarget: t.active, dispatchedAt, leaseUntil, lastCall: (deps.lastCall ?? ((b) => lastAbCallAt(b)))('QA'), claudeRunning: false, waitingOn: null, cardOpen: false, attempts,
      nextTryAt: w.next_try_at ? Date.parse(w.next_try_at) : leaseUntil !== null ? leaseUntil + REDISPATCH_BACKOFF_MS[0] : null });
    setWork(db, id, { state: dec.state, waiting_on: dec.waiting_on, attempts }, `${need}:${dec.reason}`, at);
    if (dec.action === 'escalate') await escalateWork(db, 'QA', [getWork(db, id)!], now, 'review requests QA did not pick up', deps.grokSend);
    else if (dec.action === 'dispatch') {
      // recovered: the normal watch never woke QA for this request
      due.push({ w: getWork(db, id)!, reason: `${need}:${dec.reason}`, recovered: dispatchedAt === null, need, entry: { key, kind: 'review_request', ref: `${pr} review request, no QA review at ${p.sha.slice(0, 7)}: review it ${p.url}`, label: `#${p.number} review`, pr, sha: p.sha, link: p.url } });
    }
  }
  if (due.length && ownerCooling(db, 'QA', now)) for (const d of due) setWork(db, d.w.id, { waiting_on: 'owner_cooldown' }, 'owner_cooldown', at);
  else if (due.length) {
    const sent = new Set(await dispatch(db, due, deps.send, at, REVIEW_INSTRUCTION));
    for (const d of due.filter((x) => sent.has(x.w.id))) {
      out.dispatched.push(d.w.id);
      if (d.recovered) emit({ source: 'work', kind: 'review.recovered', occurred_at: at, bot: 'QA', repo, pr: d.w.pr.split('#')[1], sha: d.w.sha, correlation_id: d.w.id, meta: { need: d.need } });
    }
  }
  for (const w of openWork(db, { kind: 'review_request' })) {
    if (w.pr.split('#')[0] !== repo || present.has(w.id)) continue;
    resolveWork(db, w.id, 'github: review request satisfied or withdrawn', at);
    out.resolved.push(w.id);
  }
  return out;
}
