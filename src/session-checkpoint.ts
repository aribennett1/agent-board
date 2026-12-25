import type { DatabaseSync } from 'node:sqlite';
import { recordActivity } from './activity.ts';
import { nextOperation, type BriefFacts } from './item-brief.ts';
import { redactSecrets } from './session-item.ts';
import { ensureSessionRegistry, handOver, markEscalated, type TaskSession } from './session-registry.ts';
import { emit } from './telemetry.ts';

// Checkpoints (Workstream B6, docs/session-routing.md): what the next generation of a task session needs, built only from structured state
// the board already keeps (handoff notes, the work ledger, cards and Eric's answers, the PR head from the feed, the registry's job ownership).
// No model reads a transcript to make one. A checkpoint is validated before ownership moves; an incomplete one keeps the original session and
// its pending events, escalates once per session (markEscalated), and never retries in a loop.

export type Checkpoint = {
  role: string;
  work_item: string;
  from_scope: string;
  head: string | null;
  completed_actions: string[];
  outstanding_obligations: string[];
  decisions: { card: string; answer: string }[];
  evidence_links: string[];
  next_action: string;
  job_ownership: { job: string; owner: string }[];
};

const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))];

/**
 * Build a checkpoint from the item's brief facts (src/session-item.ts itemFacts) and the session row. Deterministic for the same input.
 * @example
 * ```ts
 * import { buildCheckpoint } from './session-checkpoint.ts'
 * const facts = { item: { kind: 'card', id: 'planner-a' }, bot: 'Planner', card_text: null, pr: null, pr_missing: null, wait: null, ledger: [], status_note: null, files: null, feed_at: null,
 *   cards: [{ id: 'planner-a', title: 'Plan it?', open: false, at: '2026-12-25T09:00:00.000Z', answer: { label: 'Yes', at: '2026-12-25T09:30:00.000Z', words: 'Yes, two tickets' } }],
 *   notes: [{ id: 1, item: 'decision:planner-a', bot: 'Planner', note: 'Drafted the plan', head_sha: null, at: '2026-12-25T09:40:00.000Z' }] }
 * const session = { scope: 'Planner|decision:planner-a|g1', role: 'Planner', work_item: 'decision:planner-a', active_jobs: ['job-1'], pending: { decisions: [], dependencies: [] } }
 * const cp = buildCheckpoint(facts, session)
 * assert.deepEqual(cp.decisions, [{ card: 'planner-a', answer: 'Yes, two tickets' }])
 * assert.deepEqual(cp.job_ownership, [{ job: 'job-1', owner: 'Planner|decision:planner-a|g1' }])
 * assert.match(cp.completed_actions[0], /Drafted the plan/)
 * ```
 */
export function buildCheckpoint(facts: BriefFacts | null, session: Pick<TaskSession, 'scope' | 'role' | 'work_item' | 'active_jobs' | 'pending'>): Checkpoint {
  const f = facts;
  const completed = (f?.notes ?? []).map((n) => `${n.at} ${n.bot}${n.head_sha ? ' at ' + n.head_sha.slice(0, 9) : ''}: ${redactSecrets(n.note)}`);
  const ledgerOpen = (f?.ledger ?? []).filter((w) => w.state !== 'resolved').map((w) => `${w.kind} ${w.id}: ${w.state}${w.owner ? ' (owner ' + w.owner + ')' : ''}${w.waiting_on ? ' waiting on ' + w.waiting_on : ''}`);
  const openCards = (f?.cards ?? []).filter((c) => c.open).map((c) => `card ${c.id} waits on Eric: ${redactSecrets(c.title)}`);
  const pending = [...session.pending.decisions.map((d) => 'pending decision ' + d), ...session.pending.dependencies.map((d) => 'dependency ' + d)];
  const decisions = (f?.cards ?? []).filter((c) => c.answer).map((c) => ({ card: c.id, answer: redactSecrets(c.answer!.words ?? c.answer!.label) }));
  const evidence = uniq([f?.pr?.link ?? '', ...(f?.ledger ?? []).map((w) => w.evidence ?? w.run ?? ''), ...(f?.cards ?? []).map((c) => 'card:' + c.id)]).map((e) => redactSecrets(e));
  return {
    role: session.role, work_item: session.work_item, from_scope: session.scope, head: f?.pr?.head_sha ?? null,
    completed_actions: completed, outstanding_obligations: uniq([...ledgerOpen, ...openCards, ...pending]), decisions, evidence_links: evidence,
    next_action: f ? nextOperation(f) : '', job_ownership: [...session.active_jobs].sort().map((job) => ({ job, owner: session.scope })),
  };
}

/**
 * What a checkpoint lacks before ownership may move: next_action, a head for a PR item, at least one completed action (a handoff note: the
 * proof the session reached a safe point), an owner for every active job, and words for every recorded decision. Empty means complete.
 * @example
 * ```ts
 * import { validateCheckpoint } from './session-checkpoint.ts'
 * const ok = { role: 'Planner', work_item: 'widgets#7', from_scope: 's', head: 'abc', completed_actions: ['did it'], outstanding_obligations: [], decisions: [], evidence_links: [], next_action: 'review', job_ownership: [] }
 * assert.deepEqual(validateCheckpoint(ok, []), [])
 * assert.deepEqual(validateCheckpoint({ ...ok, head: null, completed_actions: [] }, ['job-9']), ['head', 'completed_actions', 'job_ownership:job-9'])
 * ```
 */
export function validateCheckpoint(cp: Checkpoint, activeJobs: string[]): string[] {
  const missing: string[] = [];
  if (!cp.next_action.trim()) missing.push('next_action');
  if (/^[\w.-]+#\d+$/.test(cp.work_item) && !cp.head) missing.push('head');
  if (!cp.completed_actions.length) missing.push('completed_actions');
  for (const j of [...activeJobs].sort()) if (!cp.job_ownership.some((o) => o.job === j && o.owner)) missing.push('job_ownership:' + j);
  for (const d of cp.decisions) if (!d.answer.trim()) missing.push('decision:' + d.card);
  return missing;
}

export type SwitchResult =
  | { ok: true; session: TaskSession; checkpoint_id: number }
  | { ok: false; session: TaskSession; checkpoint_id: number; missing: string[]; escalated: boolean };

/** Escalate a failed checkpoint: one activity line Eric sees and one telemetry event. Never throws. */
function defaultEscalate(db: DatabaseSync, s: TaskSession, missing: string[], at: string): void {
  recordActivity(db, { kind: 'session.checkpoint_failed', category: 'internal', bot: s.role, itemKey: s.work_item, source: 'script', at,
    text: `${s.role}'s session on ${s.work_item} (generation ${s.generation}) could not rotate: its checkpoint lacks ${missing.join(', ')}. It keeps its session and pending events.`,
    data: { scope: s.scope, missing } });
  emit({ source: 'wake', kind: 'session.checkpoint_failed', outcome: 'escalated', bot: s.role, occurred_at: at, meta: { scope: s.scope, generation: s.generation, missing } });
}

/**
 * Store the checkpoint and, when it is complete, hand the session to its next generation (src/session-registry.ts handOver). When it is not,
 * the original session stays active with its jobs and pending items, the failure is escalated once (escalate: default writes one activity
 * line and one telemetry event), and the caller gets ok false.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { claimSession } from './session-registry.ts'
 * import { switchOwnership } from './session-checkpoint.ts'
 * const db = new DatabaseSync(':memory:')
 * const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * const cp = { role: 'Planner', work_item: 'decision:a', from_scope: session.scope, head: null, completed_actions: [], outstanding_obligations: [], decisions: [], evidence_links: [], next_action: 'x', job_ownership: [] }
 * let calls = 0
 * const r1 = switchOwnership(db, session, cp, { at: '2026-12-25T10:01:00.000Z', reason: 'rotate', escalate: () => { calls++ } })
 * const r2 = switchOwnership(db, session, cp, { at: '2026-12-25T10:02:00.000Z', reason: 'rotate', escalate: () => { calls++ } })
 * assert.deepEqual([r1.ok, r2.ok, r1.session.id === session.id, calls], [false, false, true, 1])
 * const r3 = switchOwnership(db, session, { ...cp, completed_actions: ['wrote the plan'] }, { at: '2026-12-25T10:03:00.000Z', reason: 'rotate' })
 * assert.deepEqual([r3.ok, r3.session.generation, r3.session.checkpoint_ref], [true, 2, r3.checkpoint_id])
 * ```
 */
export function switchOwnership(db: DatabaseSync, session: TaskSession, cp: Checkpoint, o: { at: string; reason: string; escalate?: (db: DatabaseSync, s: TaskSession, missing: string[], at: string) => void }): SwitchResult {
  ensureSessionRegistry(db);
  const missing = validateCheckpoint(cp, session.active_jobs);
  const id = Number(db.prepare('INSERT INTO task_session_checkpoints (session_id, role, work_item, created_at, valid, missing, json) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(session.id, session.role, session.work_item, o.at, missing.length ? 0 : 1, JSON.stringify(missing), JSON.stringify(cp)).lastInsertRowid);
  if (missing.length) {
    const first = markEscalated(db, session.id, o.at);
    if (first) { try { (o.escalate ?? defaultEscalate)(db, session, missing, o.at); } catch (e) { console.error(`session checkpoint escalation failed: ${(e as Error).message}`); } }
    return { ok: false, session, checkpoint_id: id, missing, escalated: first };
  }
  return { ok: true, session: handOver(db, session.id, { at: o.at, checkpointRef: id, reason: o.reason }), checkpoint_id: id };
}
