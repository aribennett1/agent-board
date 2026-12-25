// Deterministic wake disposition (PRD "Deterministic Agent Efficiency", Workstream A: A1 the pure function, A2 the rules). docs/disposition.md.
// decideDisposition(event, state, policy) says what SHOULD happen to one logical wake event: SUPPRESS (no wake), EXECUTE (wake the bot, the
// legacy behaviour), DEFER (not now; carries a durable deadline) or ESCALATE (a person / Grok Bot must look). Pure: no I/O, no clock (time is
// event.at), no LLM, no randomness; the same inputs always give the same answer. State comes from src/disposition-state.ts, which reads the
// board's CURRENT records, never the notification payload. Anything unknown or ambiguous is EXECUTE with an unknown_* reason: exactly what the
// legacy path does, so a gap in the rules can never lose a wake. Shadow only today (src/disposition-log.ts): nothing here changes what wakes.
import { createHash } from 'node:crypto';

/** Bump when a rule changes meaning: every logged row carries it, so shadow numbers from different rule sets are never mixed. */
export const POLICY_VERSION = 'a2-2026-12-25.1';

export const FAMILIES = ['claude_lifecycle', 'ci', 'pr_update', 'reminder', 'decision_answer', 'tooling_sync', 'unknown'] as const;
export type Family = (typeof FAMILIES)[number];
export const DISPOSITIONS = ['SUPPRESS', 'EXECUTE', 'DEFER', 'ESCALATE'] as const;
export type DispositionKind = (typeof DISPOSITIONS)[number];

/** The closed list of reason codes. A row's reason is always one of these (docs/disposition.md explains each). */
export const REASONS = [
  // any family
  'unknown_family', 'unknown_state', 'unknown_status', 'batch_unchanged',
  // claude_lifecycle (claude-launch results, boxq jobs)
  'claude_stuck', 'claude_stuck_superseded', 'claude_failed', 'completion_result_missing', 'completion_result_malformed', 'completion_result_ambiguous',
  'completion_blocked', 'completion_work_landed', 'completion_needs_review', 'job_exit_code_not_success', 'job_failed',
  // ci
  'ci_head_changed', 'ci_already_resolved', 'ci_retries_exhausted', 'ci_failure_unknown', 'ci_failure_known', 'ci_required_checks_pending',
  'ci_green_approval_required', 'ci_green', 'ci_pending',
  // pr_update
  'pr_closed', 'pr_pending_findings', 'pr_comment_answered', 'pr_comment_open', 'pr_gate_open', 'pr_newest_head', 'pr_already_covered',
  'pr_review_obligation', 'pr_noop_proven', 'pr_comparison_unknown', 'pr_actionable_change',
  // reminder
  'reminder_resolved', 'reminder_in_progress', 'reminder_actionable_change', 'reminder_deadline_reached', 'reminder_escalation_due',
  'reminder_dependency_unchanged', 'reminder_bot_can_act',
  // decision_answer
  'decision_mapped_action', 'decision_mapping_unauthorized', 'decision_agent_session',
  // tooling_sync
  'tooling_sync_recorded', 'tooling_sync_conflict', 'tooling_sync_repeated_failure', 'tooling_sync_failure_watch', 'tooling_sync_deploy_failed',
] as const;
export type Reason = (typeof REASONS)[number];

/** The no-op proofs src/review-push-noop.ts gives (exact git trees or QA's own record). Anything else is not a proof. */
export const NOOP_PROOFS = ['qa_recorded', 'same_tree', 'rebase_only', 'qa_passed_tree', 'non_code'] as const;
export type NoopProof = (typeof NOOP_PROOFS)[number];

/** One logical wake event: one item of a wake (or the whole wake when it carries no item). Built from the wake, never from free text. */
export type DispositionEvent = {
  /** Deterministic id (eventIdOf): the same event seen twice has the same id. */
  id: string;
  /** Payload event name ('ci.result', 'pr.review_push', ...); null when the caller sends none. */
  event: string | null;
  /** The trigger: the waking script's task name ('pr-watch', 'rewake', 'ci-wait', ...). */
  task: string;
  bot: string;
  /** When the event is decided (ISO). The only clock the rules see. */
  at: string;
  /** The wake item key ('chk:rows-backend/7:test', 'claude:<id>'), the work item the event is about; null for an itemless wake. */
  workItemId: string | null;
  /** The wake item's kind ('failed_check', 'review_push', 'comment', ...). */
  itemKind: string | null;
  /** 'rows-backend#7' when the event is about a PR. */
  pr: string | null;
  /** The head SHA the event is about, when it names one. */
  sha: string | null;
  /** The outcome the event reports: a Claude run status, a CI result, a tooling-sync problem, a decision answer. */
  status: string | null;
  /** Set by a caller that already knows the family; otherwise familyOf decides. */
  family?: Family;
};

/** What the adapter could read of the board's CURRENT state. A missing family block, or a fact left null, means "could not determine". */
export type DispositionState = {
  /** Facts the adapter tried and could not read (for the log); 'state' = nothing could be read at all. */
  unknown?: string[];
  /** This exact event (same id) at this same state was already delivered to the bot: a re-sent, unchanged batch. */
  deliveredUnchanged?: boolean;
  claude?: {
    /** result.json under CLAUDE_RUNS_DIR/<launch id>/. */
    resultFile: 'present' | 'missing' | 'malformed';
    result?: { status: string | null; exitCode: number | null; isError: boolean | null; blocked: boolean; hasResultText: boolean; commits: number | null };
    /** meta.json says running and no result.json yet. */
    running: boolean | null;
    /** The run's work already reached the PR (src/claude-item.ts claudeItemDone). */
    workLanded: 'pushed' | 'handoff' | null;
  };
  ci?: {
    /** The PR head the board's feed holds now. */
    headSha: string | null;
    /** The work item for this check was resolved after the event (src/work-ledger.ts). */
    resolved: boolean;
    /** Required (non-human-gate) checks still running at the head, per the cached feed. */
    requiredPending: boolean | null;
    /** The PR still lacks required approvals / has changes requested, per the cached feed. */
    approvalsMissing: boolean | null;
    /** Dispatches the work ledger already spent on this item. */
    attempts: number | null;
    /** A recorded diagnosis for this failure (ci_diagnoses verdict), else 'unknown'. */
    failureClass: 'code' | 'flaky' | 'not_ours' | 'unknown' | null;
  };
  pr?: {
    headSha: string | null;
    open: boolean | null;
    /** The watcher's no-op verdict: a proof, 'none' (compared, real change), or null (could not compare). */
    noop: NoopProof | 'none' | null;
    /** QA has a record at the event's head / at the newest head. */
    coveredAtEventHead: boolean | null;
    coveredAtNewestHead: boolean | null;
    /** Drafted review findings not yet posted or dropped. */
    pendingFindings: number | null;
    /** A review is owed on this PR (QA is asked to review it and has no record at the newest head). */
    reviewObligation: boolean | null;
    /** A comment / review item that has been answered (resolved thread or a reply after it). */
    commentAnswered: boolean | null;
  };
  reminder?: {
    /** wake_targets.state of the item. */
    targetState: string | null;
    /** A live Claude run on the item's PR, or a work-ledger lease held right now. */
    inProgress: boolean | null;
    /** src/wake-actionable.ts externalWait: what the item waits on outside the bot, or null when the bot can act. */
    externalWait: string | null;
    /** Hash of the item's dependency facts now, and as logged at the previous decision for the same item. */
    dependency: string | null;
    dependencyBefore: string | null;
    /** When the item was first woken for (wake_targets.woken_at): the durable start of its deadline. */
    firstWokenAt: string | null;
    retries: number | null;
  };
  decision?: {
    /** The card's kind and version as the board stores them. Null when not read (no mapping registered) or not found. */
    kind: string | null;
    version: string | null;
    /** An active authorization row covers this decision. */
    authorized: boolean;
  };
  tooling?: {
    /** tooling-sync's own consecutive push-failure count for the repo, from its state file. */
    consecutiveFailures: number | null;
  };
};

/** An explicitly registered, authorized mapping from one exact decision (kind + version) and answer to a deterministic board action. */
export type DecisionMapping = { decisionKind: string; version: string; answer: string; action: string };

export type DispositionPolicy = {
  version: string;
  /** CI dispatches before a failure escalates (the work ledger's own cap). */
  maxCiAttempts: number;
  /** How long a DEFER waits before a CI result is looked at again. */
  ciRecheckMs: number;
  /** A reminder's deadline: firstWokenAt + this. */
  reminderDeadlineMs: number;
  /** Re-wakes before a reminder escalates. */
  reminderMaxRetries: number;
  /** tooling-sync push failures in a row that count as repeated. */
  toolingRepeatThreshold: number;
  /** How long a single tooling-sync failure is watched before it counts. */
  toolingRecheckMs: number;
  /** Empty by default: every decision answer goes to a scoped agent session. */
  decisionMappings: readonly DecisionMapping[];
};

export const DEFAULT_POLICY: DispositionPolicy = Object.freeze({
  version: POLICY_VERSION,
  maxCiAttempts: 3,
  ciRecheckMs: 10 * 60_000,
  reminderDeadlineMs: 60 * 60_000,
  reminderMaxRetries: 1,
  toolingRepeatThreshold: 3,
  toolingRecheckMs: 15 * 60_000,
  decisionMappings: Object.freeze([]) as readonly DecisionMapping[],
});

export type Disposition = {
  disposition: DispositionKind;
  reason: Reason;
  eventId: string;
  workItemId: string | null;
  stateVersion: string;
  policyVersion: string;
  family: Family;
  /** DEFER only: when the event must be looked at again (durable: derived from stored times, never from "now + x" alone). */
  deferUntil: string | null;
  /** decision_mapped_action only: the registered action the board would run instead of a bot turn. */
  action: string | null;
  /** True when, enforced, this disposition would save a bot wake (SUPPRESS, DEFER, or a mapped decision). */
  avoidsWake: boolean;
};

const h = (x: unknown): string => createHash('sha256').update(x === undefined ? 'null' : JSON.stringify(x, sortedKeys)).digest('hex').slice(0, 16);
function sortedKeys(_k: string, v: unknown): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, (v as Record<string, unknown>)[k]]));
}

/**
 * A deterministic event id from the parts that identify one logical event (task, bot, item key, item state, event name, head SHA).
 * @example
 * ```ts
 * import { eventIdOf } from './disposition.ts';
 * assert.equal(eventIdOf(['ci-wait', 'engineer', 'ci:rows-backend#7', 'failed']), eventIdOf(['ci-wait', 'engineer', 'ci:rows-backend#7', 'failed']));
 * assert.notEqual(eventIdOf(['a']), eventIdOf(['b']));
 * assert.equal(eventIdOf(['a']).length, 16);
 * ```
 */
export const eventIdOf = (parts: readonly unknown[]): string => h(parts);

/**
 * The version of a state snapshot: a hash of its facts with keys sorted, so equal facts give equal versions whatever their order.
 * @example
 * ```ts
 * import { stateVersionOf } from './disposition.ts';
 * assert.equal(stateVersionOf({ ci: { headSha: 'a', resolved: false } } as any), stateVersionOf({ ci: { resolved: false, headSha: 'a' } } as any));
 * assert.notEqual(stateVersionOf({}), stateVersionOf({ deliveredUnchanged: true }));
 * ```
 */
export const stateVersionOf = (state: DispositionState | null | undefined): string => { try { return h(state ?? null); } catch { return 'unhashable'; } };

const REMINDER_TASKS = new Set(['rewake', 'stuck']);
const REMINDER_EVENTS = new Set(['ask.rewake', 'bot.rewake', 'bot.stuck']);
const DECISION_EVENTS = new Set(['decision.answered', 'item.message', 'decision.clarify', 'review.answer', 'task.answered', 'task.message', 'decision.not_relevant']);
const PR_EVENTS = new Set(['pr.review_push', 'pr.opened', 'pr.ready_check', 'pr.watch']);
const PR_ITEM_KINDS = new Set(['review_push', 'comment', 'review', 'review_comment', 'issue_comment', 'missing_approvals', 'resolved_unfixed', 'conflict', 'base_behind', 'stuck_draft', 'pr_opened', 'pr_ready']);

/**
 * The event family, from the event name, trigger task, item key prefix and item kind (never from text). A re-wake is a reminder whatever its item.
 * @example
 * ```ts
 * import { familyOf } from './disposition.ts';
 * const e = (x: object) => ({ id: 'x', event: null, task: 't', bot: 'b', at: '2026-01-01T00:00:00Z', workItemId: null, itemKind: null, pr: null, sha: null, status: null, ...x });
 * assert.equal(familyOf(e({ event: 'claude_code.result', workItemId: 'claude:r1' })), 'claude_lifecycle');
 * assert.equal(familyOf(e({ task: 'ci-wait', workItemId: 'ci:rows-backend#7' })), 'ci');
 * assert.equal(familyOf(e({ task: 'rewake', workItemId: 'chk:rows-backend/7:test' })), 'reminder');
 * assert.equal(familyOf(e({ event: 'pr.review_push', workItemId: 'pr:rows-backend/7' })), 'pr_update');
 * assert.equal(familyOf(e({ event: 'decision.answered' })), 'decision_answer');
 * assert.equal(familyOf(e({ task: 'tooling-sync', event: 'tooling_sync.alert' })), 'tooling_sync');
 * assert.equal(familyOf(e({ task: 'resource-watch', event: 'resource.alert' })), 'unknown');
 * ```
 */
export function familyOf(e: DispositionEvent): Family {
  if (e.family && (FAMILIES as readonly string[]).includes(e.family)) return e.family;
  const key = e.workItemId ?? '';
  const prefix = key.includes(':') ? key.slice(0, key.indexOf(':')) : '';
  if (REMINDER_TASKS.has(e.task) || REMINDER_EVENTS.has(e.event ?? '')) return 'reminder';
  if (DECISION_EVENTS.has(e.event ?? '')) return 'decision_answer';
  if (e.event === 'claude_code.result' || e.event === 'boxq.done' || prefix === 'claude' || prefix === 'boxq') return 'claude_lifecycle';
  if (e.event === 'tooling_sync.alert' || e.task === 'tooling-sync' || e.itemKind === 'tooling_sync') return 'tooling_sync';
  if (e.event === 'ci.result' || prefix === 'ci' || prefix === 'chk' || e.itemKind === 'failed_check' || e.itemKind === 'ci_result') return 'ci';
  if (PR_EVENTS.has(e.event ?? '') || ['pr', 'mypr', 'prc', 'rev', 'blk'].includes(prefix) || PR_ITEM_KINDS.has(e.itemKind ?? '')) return 'pr_update';
  return 'unknown';
}

const sameSha = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.length >= 7 && b.length >= 7 && (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase()));
const plus = (iso: string, ms: number): string | null => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t + ms).toISOString() : null; };

type Verdict = { d: DispositionKind; r: Reason; deferUntil?: string | null; action?: string | null };
const exec = (r: Reason): Verdict => ({ d: 'EXECUTE', r });

function claudeRule(e: DispositionEvent, s: DispositionState): Verdict {
  const status = (e.status ?? '').toLowerCase();
  if (e.event === 'boxq.done' || (e.workItemId ?? '').startsWith('boxq:')) {
    // A job's exit code is a process fact, not the business outcome: exit 0 still goes to the bot to judge.
    return status === '0' || status === 'done' ? exec('job_exit_code_not_success') : status ? exec('job_failed') : exec('unknown_status');
  }
  const c = s.claude;
  if (!c) return exec('unknown_state');
  if (status === 'stuck') return c.resultFile !== 'missing' ? { d: 'SUPPRESS', r: 'claude_stuck_superseded' } : exec('claude_stuck');
  if (['claude_failed', 'launch_failed', 'dead', 'failed', 'timed_out', 'cancelled'].includes(status)) return exec('claude_failed');
  if (status !== 'finished') return exec('unknown_status');
  if (c.resultFile === 'missing') return { d: 'ESCALATE', r: 'completion_result_missing' };
  if (c.resultFile === 'malformed' || !c.result) return { d: 'ESCALATE', r: 'completion_result_malformed' };
  const r = c.result;
  if (r.blocked) return exec('completion_blocked');
  // Business success needs the run's own structured outcome: status ok, no error, and a reported result. Exit code 0 alone is never enough.
  if (r.status !== 'ok' || r.isError !== false || !r.hasResultText) return { d: 'ESCALATE', r: 'completion_result_ambiguous' };
  if (c.workLanded) return { d: 'SUPPRESS', r: 'completion_work_landed' };
  return exec('completion_needs_review');
}

const GREEN = new Set(['green', 'success', 'passing', 'passed']);
const FAILED = new Set(['failed', 'failure', 'failing', 'red', 'error', 'timed_out', 'timeout', 'local_failed']);
const PENDING = new Set(['pending', 'queued', 'running']);

function ciRule(e: DispositionEvent, s: DispositionState, p: DispositionPolicy): Verdict {
  const c = s.ci;
  if (!c) return exec('unknown_state');
  // A failed-check item (pr-watch / work-ledger chk: keys) is a failure by what it is; its state string is a dedup fingerprint, not a result.
  const status = e.itemKind === 'failed_check' || (e.workItemId ?? '').startsWith('chk:') ? 'failed' : (e.status ?? '').toLowerCase();
  const failed = FAILED.has(status);
  if (failed && c.resolved) return { d: 'SUPPRESS', r: 'ci_already_resolved' };
  if (!c.headSha) return exec('unknown_state');
  if (e.sha && !sameSha(e.sha, c.headSha)) return { d: 'ESCALATE', r: 'ci_head_changed' };
  if (GREEN.has(status)) {
    // Green never stands in for a required check or approval: it is delivered as news, never used to skip a gate.
    if (c.requiredPending === true) return { d: 'DEFER', r: 'ci_required_checks_pending', deferUntil: plus(e.at, p.ciRecheckMs) };
    if (c.approvalsMissing === true) return exec('ci_green_approval_required');
    return exec('ci_green');
  }
  if (failed) {
    if (c.attempts !== null && c.attempts >= p.maxCiAttempts) return { d: 'ESCALATE', r: 'ci_retries_exhausted' };
    if (!c.failureClass || c.failureClass === 'unknown' || status === 'timed_out' || status === 'timeout') return { d: 'ESCALATE', r: 'ci_failure_unknown' };
    return exec('ci_failure_known');
  }
  if (PENDING.has(status)) return { d: 'DEFER', r: 'ci_pending', deferUntil: plus(e.at, p.ciRecheckMs) };
  return exec('unknown_status');
}

const COMMENT_KINDS = new Set(['comment', 'review', 'review_comment', 'issue_comment']);

function prRule(e: DispositionEvent, s: DispositionState): Verdict {
  const pr = s.pr;
  if (!pr) return exec('unknown_state');
  const key = e.workItemId ?? '';
  const comment = COMMENT_KINDS.has(e.itemKind ?? '') || key.startsWith('prc:') || key.startsWith('rev:');
  const gate = key.startsWith('blk:') || e.itemKind === 'missing_approvals' || e.itemKind === 'resolved_unfixed';
  // A comment on a merged PR may still want an answer; head-based work on a closed PR has nothing left to do.
  if (pr.open === false && !comment) return { d: 'SUPPRESS', r: 'pr_closed' };
  if (pr.pendingFindings !== null && pr.pendingFindings > 0) return exec('pr_pending_findings');
  if (comment) return pr.commentAnswered === true ? { d: 'SUPPRESS', r: 'pr_comment_answered' } : exec('pr_comment_open');
  if (gate) return exec('pr_gate_open');
  if (!pr.headSha) return exec('pr_comparison_unknown');
  if (e.sha && !sameSha(e.sha, pr.headSha)) {
    // An older head: never drop the newest one. Only a newest head QA already covered makes the old event moot.
    return pr.coveredAtNewestHead === true ? { d: 'SUPPRESS', r: 'pr_already_covered' } : exec('pr_newest_head');
  }
  if (pr.coveredAtEventHead === true) return { d: 'SUPPRESS', r: 'pr_already_covered' };
  if (pr.reviewObligation === true && (e.event === 'pr.opened' || e.event === 'pr.ready_check')) return exec('pr_review_obligation');
  if (pr.noop && (NOOP_PROOFS as readonly string[]).includes(pr.noop)) return { d: 'SUPPRESS', r: 'pr_noop_proven' };
  if (pr.noop === 'none') return exec('pr_actionable_change');
  if (pr.reviewObligation === true) return exec('pr_review_obligation');
  return exec('pr_comparison_unknown');
}

const RESOLVED_TARGET = new Set(['acted', 'closed', 'gave_up']);

function reminderRule(e: DispositionEvent, s: DispositionState, p: DispositionPolicy): Verdict {
  const r = s.reminder;
  if (!r) return exec('unknown_state');
  if (r.targetState && RESOLVED_TARGET.has(r.targetState)) return { d: 'SUPPRESS', r: 'reminder_resolved' };
  if (r.inProgress === true) return { d: 'SUPPRESS', r: 'reminder_in_progress' };
  const deadline = r.firstWokenAt ? plus(r.firstWokenAt, p.reminderDeadlineMs) : null;
  const escalate = r.retries !== null && r.retries >= p.reminderMaxRetries;
  if (r.dependency && r.dependencyBefore && r.dependency !== r.dependencyBefore) return exec('reminder_actionable_change');
  if (deadline && e.at >= deadline) return escalate ? { d: 'ESCALATE', r: 'reminder_escalation_due' } : exec('reminder_deadline_reached');
  if (escalate) return { d: 'ESCALATE', r: 'reminder_escalation_due' };
  // Only a recorded outside wait that has not moved is held; local work the bot can do is never held back.
  if (!r.externalWait) return exec('reminder_bot_can_act');
  if (!deadline || !r.dependency || !r.dependencyBefore) return exec('unknown_state');
  return { d: 'DEFER', r: 'reminder_dependency_unchanged', deferUntil: deadline };
}

function decisionRule(e: DispositionEvent, s: DispositionState, p: DispositionPolicy): Verdict {
  const d = s.decision;
  const m = d?.kind && d.version && e.status
    ? p.decisionMappings.find((x) => x.decisionKind === d.kind && x.version === d.version && x.answer === e.status)
    : undefined;
  if (!m) return exec('decision_agent_session');
  if (!d!.authorized) return exec('decision_mapping_unauthorized');
  return { d: 'EXECUTE', r: 'decision_mapped_action', action: m.action };
}

function toolingRule(e: DispositionEvent, s: DispositionState, p: DispositionPolicy): Verdict {
  const status = (e.status ?? '').toLowerCase();
  if (['success', 'ok', 'synced', 'deployed'].includes(status)) return { d: 'SUPPRESS', r: 'tooling_sync_recorded' };
  if (status === 'conflict') return { d: 'ESCALATE', r: 'tooling_sync_conflict' };
  if (status === 'deploy') return { d: 'ESCALATE', r: 'tooling_sync_deploy_failed' };
  if (status === 'push' || status === 'failure' || status === 'failed') {
    const n = s.tooling?.consecutiveFailures ?? null;
    if (n === null) return exec('unknown_state');
    if (n >= p.toolingRepeatThreshold) return { d: 'ESCALATE', r: 'tooling_sync_repeated_failure' };
    return { d: 'DEFER', r: 'tooling_sync_failure_watch', deferUntil: plus(e.at, p.toolingRecheckMs) };
  }
  return exec('unknown_status');
}

/**
 * Decides one logical wake event from the board's current state and a policy. Pure and total: it never throws on odd input (anything
 * it cannot judge is EXECUTE with an unknown_* reason, the legacy behaviour). Eric's own answers are never suppressed or deferred.
 * @example
 * ```ts
 * import { decideDisposition, DEFAULT_POLICY } from './disposition.ts';
 * const ev = { id: 'e1', event: 'ci.result', task: 'ci-wait', bot: 'engineer', at: '2026-12-25T12:00:00.000Z', workItemId: 'ci:rows-backend#7', itemKind: 'ci_result', pr: 'rows-backend#7', sha: 'a'.repeat(40), status: 'failed' };
 * const st = { ci: { headSha: 'b'.repeat(40), resolved: false, requiredPending: false, approvalsMissing: false, attempts: 0, failureClass: 'code' as const } };
 * const d = decideDisposition(ev, st, DEFAULT_POLICY);
 * assert.equal(d.disposition, 'ESCALATE');
 * assert.equal(d.reason, 'ci_head_changed');
 * assert.equal(decideDisposition(ev, null, DEFAULT_POLICY).reason, 'unknown_state');
 * assert.equal(decideDisposition({ ...ev, event: 'resource.alert', task: 'resource-watch', workItemId: 'resource:cpu', itemKind: null }, {}, DEFAULT_POLICY).reason, 'unknown_family');
 * ```
 */
export function decideDisposition(event: DispositionEvent, state: DispositionState | null | undefined, policy: DispositionPolicy = DEFAULT_POLICY): Disposition {
  let family: Family = 'unknown';
  let v: Verdict;
  try {
    family = familyOf(event);
    if (family === 'unknown') v = exec('unknown_family');
    else if (!state || state.unknown?.includes('state')) v = exec('unknown_state');
    else if (family === 'decision_answer') v = decisionRule(event, state, policy);
    // The same batch item, unchanged since it was delivered: no follow-up wake for it.
    else if (state.deliveredUnchanged === true) v = { d: 'SUPPRESS', r: 'batch_unchanged' };
    else if (family === 'claude_lifecycle') v = claudeRule(event, state);
    else if (family === 'ci') v = ciRule(event, state, policy);
    else if (family === 'pr_update') v = prRule(event, state);
    else if (family === 'reminder') v = reminderRule(event, state, policy);
    else v = toolingRule(event, state, policy);
  } catch {
    v = exec('unknown_state');
  }
  // A DEFER must carry a deadline; one that cannot be computed falls back to the legacy wake.
  if (v.d === 'DEFER' && !v.deferUntil) v = exec('unknown_state');
  return {
    disposition: v.d, reason: v.r, eventId: String(event?.id ?? ''), workItemId: event?.workItemId ?? null, stateVersion: stateVersionOf(state),
    policyVersion: policy?.version ?? POLICY_VERSION, family, deferUntil: v.d === 'DEFER' ? v.deferUntil ?? null : null, action: v.action ?? null,
    avoidsWake: v.d === 'SUPPRESS' || v.d === 'DEFER' || v.r === 'decision_mapped_action',
  };
}

export type BatchDecision = { items: Disposition[]; /** Item keys that would be delivered (EXECUTE / ESCALATE). */ deliver: string[]; /** Whether a wake would go out at all. */ wake: boolean };

/**
 * A coalesced batch: each item decided on its own; only the actionable ones (EXECUTE / ESCALATE) would be delivered, and a batch with none
 * (every item suppressed, deferred or an unchanged re-send) makes no wake at all.
 * @example
 * ```ts
 * import { decideBatch, DEFAULT_POLICY } from './disposition.ts';
 * const base = { event: 'pr.watch', task: 'pr-watch', bot: 'engineer', at: '2026-12-25T12:00:00.000Z', itemKind: 'comment', pr: 'rows-backend#7', sha: null, status: null };
 * const pr = { headSha: 'a'.repeat(40), open: true, noop: null, coveredAtEventHead: null, coveredAtNewestHead: null, pendingFindings: 0, reviewObligation: null };
 * const b = decideBatch([
 *   { ev: { ...base, id: '1', workItemId: 'prc:rows-backend/7:1' }, state: { pr: { ...pr, commentAnswered: true } } },
 *   { ev: { ...base, id: '2', workItemId: 'prc:rows-backend/7:2' }, state: { pr: { ...pr, commentAnswered: false } } },
 * ], DEFAULT_POLICY);
 * assert.deepEqual(b.deliver, ['prc:rows-backend/7:2']);
 * assert.equal(b.wake, true);
 * assert.equal(decideBatch([{ ev: { ...base, id: '1', workItemId: 'prc:rows-backend/7:1' }, state: { deliveredUnchanged: true } }], DEFAULT_POLICY).wake, false);
 * ```
 */
export function decideBatch(entries: readonly { ev: DispositionEvent; state: DispositionState | null | undefined }[], policy: DispositionPolicy = DEFAULT_POLICY): BatchDecision {
  const items = entries.map((x) => decideDisposition(x.ev, x.state, policy));
  const deliver = items.filter((d) => d.disposition === 'EXECUTE' || d.disposition === 'ESCALATE').map((d) => d.workItemId ?? d.eventId);
  return { items, deliver, wake: deliver.length > 0 };
}
