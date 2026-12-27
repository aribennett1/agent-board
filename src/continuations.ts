// Typed continuation registry (PRD "Deterministic Agent Efficiency" A3; docs/disposition.md "Continuations (A3)"). SHADOW ONLY.
// At job launch a launcher (eric-skills ops/claude-launch or ops/claude-tool, through `ab continuation register`) registers what should
// follow the job per outcome: success / retryable failure / needs decision (or unexpected failure). Each policy names one workflow from an
// ALLOWLIST of workflows that already exist (CONTINUATION_WORKFLOWS) with parameters checked against that workflow's schema: never a
// free-form command or shell string, never a new permission. When the job ends, the completion callback (the claude-launch wake through
// src/disposition-log.ts, or `ab continuation complete`) validates the run's result, re-checks head, worktree, job generation,
// prerequisites and approval against CURRENT state, and persists the result and what it WOULD run before it acknowledges. It executes
// nothing: the table's CHECK constraints keep `mode = 'shadow'` and `executed = 0`, so no flag can make this build run a continuation.
// Exit code 0 alone is never business success: the outcome comes from src/disposition.ts's completion rules (status ok, no error, a
// reported result); a missing / malformed / ambiguous result is `result_invalid` and never completes.
// Every entry point catches its own errors; nothing here blocks, delays or changes a wake.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tx } from './board.ts';
import { claudeRunsDir } from './claude-item.ts';
import { loadContinuationMode, type ContinuationMode } from './config.ts';
import { decideDisposition, DEFAULT_POLICY, eventIdOf, idemKeyOf, type DecisionMapping, type DispositionState } from './disposition.ts';
import { gatherState } from './disposition-state.ts';
import { authorizationsFor } from './authorization.ts';
import { emit } from './telemetry.ts';

/** Bump when the allowlist or a schema changes meaning: every registration and result row carries it. */
export const REGISTRY_VERSION = 'a3-2026-12-25.1';

/** The three policy slots a registration may fill (PRD A3). `needs_decision` also covers an unexpected failure. */
export const POLICY_SLOTS = ['success', 'retryable_failure', 'needs_decision'] as const;
export type PolicySlot = (typeof POLICY_SLOTS)[number];

/** A job outcome, from the run's own result (never its exit code alone). */
export type Outcome = 'success' | 'retryable_failure' | 'needs_decision' | 'unexpected_failure' | 'result_invalid' | 'not_terminal';

const LAUNCHERS = ['claude-launch', 'claude-tool'] as const;
const BOTS = ['Engineer', 'QA', 'Planner', 'Grok Bot'] as const;
const STANDING_PUSH_KINDS = ['merge', 'conflict', 'test', 'flaky', 'coverage', 'phpstan', 'pint'] as const;
const STANDING = [...STANDING_PUSH_KINDS, 'infra'] as const;
/** Why a targeted wake goes out: a closed list, never free text. */
const WAKE_REASONS = ['needs_decision', 'unexpected_failure', 'retryable_failure', 'review_result'] as const;
const OPS = process.env.AB_ERIC_SKILLS_OPS || '/workspace/eric-skills/ops';
/**
 * The existing bounds these workflows reuse, copied from src/work-ledger.ts (MAX_INFRA_RERUNS: one platform rerun per failure and head;
 * MAX_DISPATCHES: dispatches of one work item). Not imported: work-ledger.ts imports bot-wake.ts, which imports this module through the
 * shadow hook, and the ops/wake-bot.mjs process must not load the whole ledger. test/continuations.test.ts asserts they stay equal.
 */
export const REUSED_BOUNDS = Object.freeze({ MAX_INFRA_RERUNS: 1, MAX_DISPATCHES: 3 });
const { MAX_INFRA_RERUNS, MAX_DISPATCHES } = REUSED_BOUNDS;

// ── Parameter schemas ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

type ParamSpec =
  | { type: 'enum'; values: readonly string[]; required?: boolean }
  | { type: 'string'; pattern: RegExp; max: number; required?: boolean }
  | { type: 'string[]'; pattern: RegExp; max: number; maxItems: number; required?: boolean };
export type Params = Record<string, string | string[]>;

/** Everything a prerequisite or command may look at: the registration's own fields plus what the run reported. */
export type JobContext = {
  jobId: string; launcher: string; worktree: string; branch: string; repo: string | null; pr: number | null; bot: string;
  headAfter: string | null; commits: number | null; blocked: boolean | null; currentBranch: string | null; worktreeExists: boolean;
};

type Prereq = { name: string; ok: (c: JobContext, p: Params) => boolean };
type Approval = { kind: 'none' } | { kind: 'standing'; standing: (p: Params) => string; authorizationOk: boolean };

/** One allowlisted workflow: an existing command or board call, its parameter schema, prerequisites, authorization and bounds. */
export type Workflow = {
  id: string;
  /** What already exists and is reused, for the docs and `ab continuation workflows`. */
  existing: string;
  launchers: readonly string[];
  params: Record<string, ParamSpec>;
  prerequisites: readonly Prereq[];
  approval: Approval;
  /** Would-runs of this workflow per scope and head before it is `retries_exhausted` (the existing bound it reuses). */
  maxAttempts: number;
  /** True when running it would replace the generic completion wake (a targeted wake is itself a wake). */
  avoidsWake: boolean;
  /** The exact call it would make: an executable path from this table and an argv array (data, never a shell string). */
  command: (c: JobContext, p: Params) => { exec: string; argv: string[] };
};

const isRows = (c: JobContext) => (c.repo ?? '').replace(/^[^/]+\//, '').toLowerCase() === 'rows-backend';
const P = {
  worktreeOnBranch: { name: 'worktree_on_branch', ok: (c: JobContext) => c.worktreeExists && c.currentBranch === c.branch } as Prereq,
  rowsBackend: { name: 'repo_rows_backend', ok: isRows } as Prereq,
  prPresent: { name: 'pr_present', ok: (c: JobContext) => Number.isInteger(c.pr) && (c.pr ?? 0) > 0 } as Prereq,
  committed: { name: 'run_committed', ok: (c: JobContext) => (c.commits ?? 0) > 0 } as Prereq,
  clean: { name: 'nothing_uncommitted', ok: (c: JobContext) => c.blocked === false } as Prereq,
  engineer: { name: 'bot_engineer', ok: (c: JobContext) => c.bot === 'Engineer' } as Prereq,
};
const str = (p: Params, k: string): string => (typeof p[k] === 'string' ? (p[k] as string) : '');
const list = (p: Params, k: string): string[] => (Array.isArray(p[k]) ? (p[k] as string[]) : []);

/**
 * The allowlist: only workflows that already exist. php-check (the box's PHP check queue), standing-push (claude-launch's own
 * `--then standing-push:<kind>` follow-up), ci-rerun (the work ledger's one bounded platform rerun), pint-fix (the ledger's deterministic Pint
 * fix) and targeted-wake (src/bot-wake.ts wakeBot via ops/wake-bot.mjs to one named bot about this job). Nothing else can be registered.
 */
export const CONTINUATION_WORKFLOWS: ReadonlyMap<string, Workflow> = new Map<string, Workflow>([
  ['php-check', {
    id: 'php-check', existing: 'eric-skills ops/php-check/php-check enqueue (the box-wide PHP check queue)', launchers: ['claude-launch'],
    params: { bot: { type: 'enum', values: ['Engineer', 'QA'], required: true }, only: { type: 'string[]', pattern: /^tests\/[A-Za-z0-9_/.-]+\.php$/, max: 200, maxItems: 20 } },
    prerequisites: [P.rowsBackend, P.worktreeOnBranch], approval: { kind: 'none' }, maxAttempts: 1, avoidsWake: true,
    command: (c, p) => ({ exec: join(OPS, 'php-check', 'php-check'), argv: ['enqueue', c.branch, '--bot', str(p, 'bot'), '--checkout', c.worktree, ...list(p, 'only').flatMap((f) => ['--only', f])] }),
  }],
  ['standing-push', {
    id: 'standing-push', existing: "eric-skills ops/standing-push (claude-launch's --then standing-push:<kind>)", launchers: ['claude-launch'],
    params: { kind: { type: 'enum', values: STANDING_PUSH_KINDS, required: true } },
    prerequisites: [P.rowsBackend, P.prPresent, P.engineer, P.worktreeOnBranch, P.committed, P.clean],
    approval: { kind: 'standing', standing: (p) => str(p, 'kind'), authorizationOk: true }, maxAttempts: 1, avoidsWake: true,
    command: (c, p) => ({ exec: join(OPS, 'standing-push'), argv: ['--pr', String(c.pr), '--worktree', c.worktree, '--standing', str(p, 'kind'), '--branch', c.branch] }),
  }],
  ['ci-rerun', {
    id: 'ci-rerun', existing: "eric-skills ops/ci-rerun (src/work-ledger.ts defaultRerun: one platform rerun per failure and head)", launchers: ['claude-launch'],
    params: { run_id: { type: 'string', pattern: /^\d{1,20}$/, max: 20, required: true }, check: { type: 'string', pattern: /^[A-Za-z0-9 _.:/()-]{1,100}$/, max: 100 } },
    prerequisites: [P.rowsBackend, P.prPresent], approval: { kind: 'standing', standing: () => 'infra', authorizationOk: false }, maxAttempts: MAX_INFRA_RERUNS, avoidsWake: true,
    command: (c, p) => ({ exec: join(OPS, 'ci-rerun'), argv: ['--pr', String(c.pr), '--run-id', str(p, 'run_id'), '--branch', c.branch, '--sha', c.headAfter ?? '', ...(str(p, 'check') ? ['--check', str(p, 'check')] : [])] }),
  }],
  ['pint-fix', {
    id: 'pint-fix', existing: 'eric-skills ops/pint-fix (src/work-ledger.ts PINT_FIX_CMD)', launchers: ['claude-launch'],
    params: {}, prerequisites: [P.rowsBackend, P.prPresent], approval: { kind: 'standing', standing: () => 'pint', authorizationOk: false }, maxAttempts: 1, avoidsWake: true,
    command: (c) => ({ exec: join(OPS, 'pint-fix'), argv: ['--pr', String(c.pr), '--branch', c.branch, '--sha', c.headAfter ?? ''] }),
  }],
  ['targeted-wake', {
    id: 'targeted-wake', existing: 'src/bot-wake.ts wakeBot through eric-skills ops/wake-bot.mjs (one bot, this job\'s claude:<id> item)', launchers: LAUNCHERS,
    params: { bot: { type: 'enum', values: BOTS, required: true }, reason: { type: 'enum', values: WAKE_REASONS, required: true } },
    prerequisites: [], approval: { kind: 'none' }, maxAttempts: MAX_DISPATCHES, avoidsWake: false,
    command: (c, p) => ({ exec: join(OPS, 'wake-bot.mjs'), argv: [JSON.stringify({ bot: str(p, 'bot'), task: c.launcher, kind: 'act', items: [{ key: `claude:${c.jobId}`, kind: 'claude_code', state: str(p, 'reason') }] })] }),
  }],
]);

/**
 * Checks one workflow's parameters against its schema: unknown keys, missing required keys, wrong types, values outside the enum or the
 * anchored pattern (no whitespace tricks, no shell metacharacters outside what the pattern allows) are refused. Returns the errors (empty = valid).
 * @example
 * ```ts
 * import { validateParams } from './continuations.ts';
 * assert.deepEqual(validateParams('php-check', { bot: 'Engineer', only: ['tests/FooTest.php'] }), []);
 * assert.match(validateParams('php-check', { bot: 'Engineer', only: ['tests/x.php; rm -rf /'] })[0], /only/);
 * assert.match(validateParams('php-check', { bot: 'Engineer', cmd: 'x' })[0], /unknown parameter cmd/);
 * assert.match(validateParams('rm-rf', {})[0], /not in the allowlist/);
 * ```
 */
export function validateParams(workflowId: string, params: unknown): string[] {
  const w = CONTINUATION_WORKFLOWS.get(workflowId);
  if (!w) return [`workflow ${JSON.stringify(String(workflowId).slice(0, 60))} is not in the allowlist (${[...CONTINUATION_WORKFLOWS.keys()].join(', ')})`];
  if (params === undefined || params === null) params = {};
  if (typeof params !== 'object' || Array.isArray(params)) return [`${workflowId}: params must be an object`];
  const p = params as Record<string, unknown>;
  const errs: string[] = [];
  for (const k of Object.keys(p)) if (!(k in w.params)) errs.push(`${workflowId}: unknown parameter ${k}`);
  for (const [k, s] of Object.entries(w.params)) {
    const v = p[k];
    if (v === undefined) { if (s.required) errs.push(`${workflowId}: ${k} is required`); continue; }
    if (s.type === 'enum') { if (typeof v !== 'string' || !s.values.includes(v)) errs.push(`${workflowId}: ${k} must be one of ${s.values.join('|')}`); continue; }
    const one = (x: unknown) => typeof x === 'string' && x.length <= s.max && s.pattern.test(x) && !x.split('/').includes('..');
    if (s.type === 'string') { if (!one(v)) errs.push(`${workflowId}: ${k} does not match ${s.pattern}`); continue; }
    if (!Array.isArray(v) || v.length > s.maxItems || !v.every(one)) errs.push(`${workflowId}: ${k} must be at most ${s.maxItems} values matching ${s.pattern}`);
  }
  return errs;
}

// ── Registration ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type PolicyRef = { workflow: string; params?: Params };
export type RegistrationInput = {
  job_id: string; launcher: string; worktree: string; branch: string; expected_head: string; bot: string;
  repo?: string | null; pr?: number | null; approval_ref?: string | null; approval_expires_at?: string | null;
  policies: Partial<Record<PolicySlot, PolicyRef>>;
  /** Decision answers: the exact decision kind + version + answer -> allowlisted workflow (the DecisionMapping shape decideDisposition uses). */
  decision_mappings?: DecisionMapping[];
};
export type Registration = Required<Omit<RegistrationInput, 'decision_mappings'>> & {
  decision_mappings: DecisionMapping[]; scope: string; generation: number; content_hash: string; registry_version: string; registered_at: string;
};

const RE = {
  job: /^[A-Za-z0-9-]{6,80}$/,
  path: /^\/[A-Za-z0-9_./-]{1,300}$/,
  branch: /^(?!-)[A-Za-z0-9_./-]{1,200}$/,
  sha: /^[0-9a-f]{40}$/,
  repo: /^[A-Za-z0-9_.-]{1,100}(\/[A-Za-z0-9_.-]{1,100})?$/,
  approval: new RegExp(`^(auth:auth-[0-9a-f]{12}|standing:(${STANDING.join('|')}))$`),
  token: /^[A-Za-z0-9_.:-]{1,120}$/,
};

/**
 * Validates a registration (pure): job id, launcher, absolute worktree path without `..`, branch, 40-hex expected head, bot, approval
 * reference (`auth:<authorization id>` or `standing:<kind>`), at least one policy, each naming an allowlisted workflow this launcher may
 * use with valid params, and decision mappings whose action is an allowlisted workflow. Returns the errors (empty = valid).
 * @example
 * ```ts
 * import { validateRegistration } from './continuations.ts';
 * const ok = { job_id: 'abc12345', launcher: 'claude-launch', worktree: '/tmp/pr-1', branch: 'arib/ROWS-1', expected_head: 'a'.repeat(40), bot: 'Engineer',
 *   repo: 'rows-backend', pr: 7, policies: { success: { workflow: 'php-check', params: { bot: 'Engineer' } } } };
 * assert.deepEqual(validateRegistration(ok), []);
 * assert.ok(validateRegistration({ ...ok, policies: { success: { workflow: 'bash', params: { cmd: 'make' } } } }).length > 0);
 * assert.ok(validateRegistration({ ...ok, worktree: '/tmp/../etc' }).length > 0);
 * assert.ok(validateRegistration({ ...ok, policies: {} }).length > 0);
 * ```
 */
export function validateRegistration(r: unknown): string[] {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['registration must be a JSON object'];
  const x = r as Record<string, any>;
  const errs: string[] = [];
  const allowed = new Set(['job_id', 'launcher', 'worktree', 'branch', 'expected_head', 'bot', 'repo', 'pr', 'approval_ref', 'approval_expires_at', 'policies', 'decision_mappings']);
  for (const k of Object.keys(x)) if (!allowed.has(k)) errs.push(`unknown field ${k}`);
  const need = (k: string, re: RegExp, what: string) => { if (typeof x[k] !== 'string' || !re.test(x[k])) errs.push(`${k} must be ${what}`); };
  need('job_id', RE.job, 'a launch id (6-80 letters, digits, dashes)');
  need('worktree', RE.path, 'an absolute path');
  if (typeof x.worktree === 'string' && x.worktree.split('/').includes('..')) errs.push('worktree must not contain ..');
  need('branch', RE.branch, 'a branch name');
  need('expected_head', RE.sha, 'a 40-character lower-case hex SHA');
  if (!LAUNCHERS.includes(x.launcher)) errs.push(`launcher must be one of ${LAUNCHERS.join('|')}`);
  if (!BOTS.includes(x.bot)) errs.push(`bot must be one of ${BOTS.join('|')}`);
  if (x.repo != null && (typeof x.repo !== 'string' || !RE.repo.test(x.repo))) errs.push('repo must be owner/name or name');
  if (x.pr != null && !(Number.isInteger(x.pr) && x.pr > 0)) errs.push('pr must be a positive integer');
  if (x.approval_ref != null && (typeof x.approval_ref !== 'string' || !RE.approval.test(x.approval_ref))) errs.push('approval_ref must be auth:<authorization id> or standing:<kind>');
  if (x.approval_expires_at != null && (typeof x.approval_expires_at !== 'string' || !Number.isFinite(Date.parse(x.approval_expires_at)))) errs.push('approval_expires_at must be an ISO time');
  const pol = x.policies;
  if (!pol || typeof pol !== 'object' || Array.isArray(pol) || !Object.keys(pol).length) errs.push(`policies must name at least one of ${POLICY_SLOTS.join('|')}`);
  else for (const [slot, ref] of Object.entries(pol as Record<string, any>)) {
    if (!(POLICY_SLOTS as readonly string[]).includes(slot)) { errs.push(`unknown policy slot ${slot}`); continue; }
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) { errs.push(`${slot}: must be {workflow, params}`); continue; }
    for (const k of Object.keys(ref)) if (k !== 'workflow' && k !== 'params') errs.push(`${slot}: unknown field ${k}`);
    const v = validateParams(ref.workflow, ref.params);
    errs.push(...v.map((e) => `${slot}: ${e}`));
    const w = CONTINUATION_WORKFLOWS.get(ref.workflow);
    if (w && LAUNCHERS.includes(x.launcher) && !w.launchers.includes(x.launcher)) errs.push(`${slot}: ${w.id} is not available to ${x.launcher}`);
  }
  if (x.decision_mappings != null) {
    if (!Array.isArray(x.decision_mappings) || x.decision_mappings.length > 20) errs.push('decision_mappings must be an array of at most 20');
    else for (const m of x.decision_mappings) {
      if (!m || typeof m !== 'object' || ['decisionKind', 'version', 'answer', 'action'].some((k) => typeof m[k] !== 'string' || !RE.token.test(m[k])) || Object.keys(m).length !== 4) {
        errs.push('decision_mappings: each must be exactly {decisionKind, version, answer, action} (short tokens)');
      } else if (!CONTINUATION_WORKFLOWS.has(m.action)) errs.push(`decision_mappings: action ${m.action} is not in the allowlist`);
    }
  }
  return errs;
}

/**
 * Creates the registry's two tables if missing (board DB; additive and idempotent like ensureDispositionLog). continuation_results is
 * shadow-only by construction: CHECK (mode = 'shadow') and CHECK (executed = 0).
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { ensureContinuations } from './continuations.ts';
 * const db = new DatabaseSync(':memory:'); ensureContinuations(db); ensureContinuations(db);
 * assert.throws(() => db.exec("INSERT INTO continuation_results (idem_key, job_id, generation, scope, outcome, validation, would_run, would_avoid_wake, mode, requested_mode, executed, source, registry_version, at) VALUES ('k', 'j', 1, 's', 'success', 'ok', 1, 1, 'shadow', 'shadow', 1, 'cli', 'v', 't')"));
 * ```
 */
export function ensureContinuations(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS continuation_registrations (
    job_id TEXT PRIMARY KEY, scope TEXT NOT NULL, generation INTEGER NOT NULL, launcher TEXT NOT NULL, worktree TEXT NOT NULL, branch TEXT NOT NULL,
    expected_head TEXT NOT NULL, bot TEXT NOT NULL, repo TEXT, pr INTEGER, approval_ref TEXT, approval_expires_at TEXT, policies TEXT NOT NULL,
    decision_mappings TEXT NOT NULL DEFAULT '[]', content_hash TEXT NOT NULL, registry_version TEXT NOT NULL, registered_at TEXT NOT NULL,
    UNIQUE (scope, generation));
  CREATE TABLE IF NOT EXISTS continuation_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT, idem_key TEXT NOT NULL UNIQUE, job_id TEXT NOT NULL, generation INTEGER NOT NULL, callback_generation INTEGER,
    scope TEXT NOT NULL, event_status TEXT, outcome TEXT NOT NULL, policy_slot TEXT, workflow TEXT, params TEXT, exec TEXT, argv TEXT,
    validation TEXT NOT NULL, detail TEXT, would_run INTEGER NOT NULL, would_avoid_wake INTEGER NOT NULL,
    mode TEXT NOT NULL CHECK (mode = 'shadow'), requested_mode TEXT NOT NULL, executed INTEGER NOT NULL DEFAULT 0 CHECK (executed = 0),
    head_after TEXT, result_digest TEXT, source TEXT NOT NULL, registry_version TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 1, at TEXT NOT NULL, updated_at TEXT);
  CREATE INDEX IF NOT EXISTS continuation_results_job ON continuation_results (job_id);
  CREATE INDEX IF NOT EXISTS continuation_results_scope ON continuation_results (scope, workflow, head_after);`);
}

const h = (x: unknown): string => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 16);
const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as any)[k])])) : v);
const scopeOf = (worktree: string): string => resolve(worktree);
const readJson = (f: string): { kind: 'missing' | 'malformed' } | { kind: 'ok'; v: Record<string, any> } => {
  if (!existsSync(f)) return { kind: 'missing' };
  try { const v = JSON.parse(readFileSync(f, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? { kind: 'ok', v } : { kind: 'malformed' }; } catch { return { kind: 'malformed' }; }
};

const rowToReg = (r: any): Registration => ({
  job_id: r.job_id, launcher: r.launcher, worktree: r.worktree, branch: r.branch, expected_head: r.expected_head, bot: r.bot, repo: r.repo, pr: r.pr,
  approval_ref: r.approval_ref, approval_expires_at: r.approval_expires_at, policies: JSON.parse(r.policies), decision_mappings: JSON.parse(r.decision_mappings ?? '[]'),
  scope: r.scope, generation: r.generation, content_hash: r.content_hash, registry_version: r.registry_version, registered_at: r.registered_at,
});

/**
 * The registration of one job, or null.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { getRegistration } from './continuations.ts';
 * assert.equal(getRegistration(new DatabaseSync(':memory:'), 'abc12345'), null);
 * ```
 */
export function getRegistration(db: DatabaseSync, jobId: string): Registration | null {
  ensureContinuations(db);
  const r = db.prepare('SELECT * FROM continuation_registrations WHERE job_id = ?').get(jobId);
  return r ? rowToReg(r) : null;
}

export type RegisterResult = { ok: true; registration: Registration; already: boolean } | { ok: false; code: 'invalid' | 'conflict' | 'error'; errors: string[] };

/**
 * Registers a job's continuation policies (durable, board DB). Fields the launcher leaves out (worktree, branch, expected_head, bot, pr,
 * launcher) are filled from the run's meta.json (CLAUDE_RUNS_DIR/<job>/meta.json: what the launcher recorded at launch); a field given
 * that disagrees with meta.json is refused. The generation is the next one for this worktree (scope): a later job on the same worktree
 * makes this one's continuation stale. Registering the same content again is idempotent (`already`); different content for the same
 * job is a conflict. A new registration emits a continuation.registered telemetry event. Never throws.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { registerContinuation } from './continuations.ts';
 * const db = new DatabaseSync(':memory:');
 * const r = { job_id: 'abc12345', launcher: 'claude-tool', worktree: '/tmp/ab-wt-x', branch: 'arib/x', expected_head: 'a'.repeat(40), bot: 'Grok Bot',
 *   policies: { needs_decision: { workflow: 'targeted-wake', params: { bot: 'Grok Bot', reason: 'needs_decision' } } } };
 * const a = registerContinuation(db, r, '2026-12-25T12:00:00.000Z', { runsDir: '/nonexistent' });
 * assert.ok(a.ok && a.registration.generation === 1 && !a.already);
 * const b = registerContinuation(db, r, '2026-12-25T12:01:00.000Z', { runsDir: '/nonexistent' });
 * assert.ok(b.ok && b.already);
 * assert.equal(registerContinuation(db, { ...r, policies: {} }, '2026-12-25T12:02:00.000Z', { runsDir: '/nonexistent' }).ok, false);
 * ```
 */
export function registerContinuation(db: DatabaseSync, input: Partial<RegistrationInput>, at: string, o: { runsDir?: string } = {}): RegisterResult {
  try {
    const x: Record<string, any> = { ...input };
    const jobOk = typeof x.job_id === 'string' && RE.job.test(x.job_id);
    const meta = jobOk ? readJson(join(o.runsDir ?? claudeRunsDir(), x.job_id, 'meta.json')) : { kind: 'missing' as const };
    if (meta.kind === 'ok') {
      const m = meta.v;
      const fromMeta: Record<string, unknown> = { worktree: m.worktree, branch: m.branch, expected_head: m.head_before, bot: m.bot, launcher: m.command ?? 'claude-launch',
        pr: m.pr != null && /^\d+$/.test(String(m.pr)) ? Number(m.pr) : undefined, repo: m.repo ?? (m.command === 'claude-tool' ? undefined : 'rows-backend') };
      const clash: string[] = [];
      for (const [k, v] of Object.entries(fromMeta)) {
        if (v === undefined || v === null) continue;
        if (x[k] === undefined || x[k] === null) x[k] = v;
        else if (String(x[k]) !== String(v)) clash.push(`${k} ${JSON.stringify(x[k])} differs from the run's meta.json (${JSON.stringify(v)})`);
      }
      if (clash.length) return { ok: false, code: 'invalid', errors: clash };
    }
    for (const k of Object.keys(x)) if (x[k] === undefined) delete x[k];
    const errs = validateRegistration(x);
    if (errs.length) return { ok: false, code: 'invalid', errors: errs };
    const policies = canon(x.policies) as Registration['policies'];
    const mappings = (x.decision_mappings ?? []) as DecisionMapping[];
    const content = { job_id: x.job_id, launcher: x.launcher, worktree: x.worktree, branch: x.branch, expected_head: x.expected_head, bot: x.bot, repo: x.repo ?? null,
      pr: x.pr ?? null, approval_ref: x.approval_ref ?? null, approval_expires_at: x.approval_expires_at ?? null, policies, decision_mappings: mappings };
    const hash = h(canon(content));
    ensureContinuations(db);
    const res = tx(db, (): RegisterResult => {
      const old = db.prepare('SELECT * FROM continuation_registrations WHERE job_id = ?').get(x.job_id);
      if (old) {
        return (old as any).content_hash === hash ? { ok: true, registration: rowToReg(old), already: true }
          : { ok: false, code: 'conflict', errors: [`job ${x.job_id} is already registered with different policies (generation ${(old as any).generation}); a new launch registers under its own launch id`] };
      }
      const scope = scopeOf(x.worktree);
      const g = ((db.prepare('SELECT max(generation) AS g FROM continuation_registrations WHERE scope = ?').get(scope) as { g: number | null }).g ?? 0) + 1;
      db.prepare(`INSERT INTO continuation_registrations (job_id, scope, generation, launcher, worktree, branch, expected_head, bot, repo, pr, approval_ref, approval_expires_at,
        policies, decision_mappings, content_hash, registry_version, registered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(x.job_id, scope, g, x.launcher, x.worktree, x.branch, x.expected_head, x.bot, content.repo, content.pr, content.approval_ref, content.approval_expires_at,
          JSON.stringify(policies), JSON.stringify(mappings), hash, REGISTRY_VERSION, at);
      return { ok: true, registration: rowToReg(db.prepare('SELECT * FROM continuation_registrations WHERE job_id = ?').get(x.job_id)), already: false };
    });
    if (res.ok && !res.already) {
      try {
        emit({ event_uid: `continuation-registered:${x.job_id}`, occurred_at: at, source: 'disposition', kind: 'continuation.registered', outcome: 'registered', bot: x.bot,
          trigger: x.launcher, correlation_id: x.job_id, sha: x.expected_head,
          meta: { job_id: x.job_id, generation: res.registration.generation, registry_version: REGISTRY_VERSION, slots: Object.keys(policies), workflows: Object.values(policies).map((p) => p?.workflow ?? null), mode: 'shadow' } });
      } catch { /* telemetry never matters */ }
    }
    return res;
  } catch (e) {
    return { ok: false, code: 'error', errors: [String((e as Error)?.message ?? e).slice(0, 300)] };
  }
}

/**
 * Every decision mapping registered by a job, in the exact DecisionMapping shape src/disposition.ts decideDisposition matches on (decision
 * kind + version + answer -> action). Not wired into the shadow policy in this build (DEFAULT_POLICY keeps none); the hook for the first
 * enforced decision rule. Never throws.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { registeredDecisionMappings } from './continuations.ts';
 * assert.deepEqual(registeredDecisionMappings(new DatabaseSync(':memory:')), []);
 * ```
 */
export function registeredDecisionMappings(db: DatabaseSync): DecisionMapping[] {
  try {
    ensureContinuations(db);
    const out: DecisionMapping[] = [];
    for (const r of db.prepare("SELECT decision_mappings FROM continuation_registrations WHERE decision_mappings != '[]' ORDER BY registered_at").all() as { decision_mappings: string }[]) {
      for (const m of JSON.parse(r.decision_mappings) as DecisionMapping[]) if (CONTINUATION_WORKFLOWS.has(m.action)) out.push(m);
    }
    return out;
  } catch { return []; }
}

// ── Completion: classify, revalidate, record (shadow) ─────────────────────────────────────────────────────────────────────────────────

/**
 * A run's outcome from the board's own completion rules (src/disposition.ts claude rule, the same state the disposition log reads): success
 * needs status ok, no error AND a reported result; exit code 0 alone is never success. A dead run (box restart, result.json dead: true) is a
 * retryable failure; uncommitted work left is needs_decision; any other failure is unexpected; a missing, malformed or ambiguous result is
 * result_invalid; launch / queue / progress / stuck are not terminal. Pure.
 * @example
 * ```ts
 * import { classifyOutcome } from './continuations.ts';
 * const ok = { resultFile: 'present' as const, running: false, workLanded: null, result: { status: 'ok', exitCode: 0, isError: false, blocked: false, hasResultText: true, commits: 1 } };
 * assert.equal(classifyOutcome('finished', ok, false), 'success');
 * assert.equal(classifyOutcome('finished', { ...ok, result: { ...ok.result, hasResultText: false } }, false), 'result_invalid', 'exit 0 with no reported result');
 * assert.equal(classifyOutcome('finished', { ...ok, resultFile: 'malformed' as const, result: undefined }, false), 'result_invalid');
 * assert.equal(classifyOutcome('claude_failed', ok, true), 'retryable_failure');
 * assert.equal(classifyOutcome('running', ok, false), 'not_terminal');
 * ```
 */
export function classifyOutcome(status: string | null, claude: DispositionState['claude'] | undefined, dead: boolean): Outcome {
  const d = decideDisposition({ id: 'continuation', event: 'claude_code.result', task: 'continuation', bot: 'continuation', at: '1970-01-01T00:00:00.000Z',
    workItemId: 'claude:continuation', itemKind: null, pr: null, sha: null, status, family: 'claude_lifecycle' }, claude ? { claude } : {}, DEFAULT_POLICY);
  switch (d.reason) {
    case 'completion_needs_review': case 'completion_work_landed': return 'success';
    case 'completion_blocked': return 'needs_decision';
    case 'claude_failed': return dead ? 'retryable_failure' : 'unexpected_failure';
    case 'claude_launch_failed': return 'unexpected_failure';
    case 'completion_result_missing': case 'completion_result_malformed': case 'completion_result_ambiguous': return 'result_invalid';
    case 'unknown_state': return status === 'finished' ? 'result_invalid' : 'not_terminal';
    default: return 'not_terminal';
  }
}

/** The policy slot an outcome uses (PRD A3: "needs decision / unexpected failure" share one). */
const slotOf = (o: Outcome): PolicySlot | null => (o === 'success' ? 'success' : o === 'retryable_failure' ? 'retryable_failure' : o === 'needs_decision' || o === 'unexpected_failure' ? 'needs_decision' : null);

/** Closed list of validation outcomes a result row records. `ok` = it would run. */
export const VALIDATIONS = ['ok', 'not_terminal', 'result_invalid', 'unregistered', 'stale_generation', 'worktree_changed', 'head_unknown', 'head_changed', 'no_policy',
  'workflow_not_allowed', 'params_invalid', 'prerequisite_failed', 'approval_missing', 'approval_expired', 'approval_mismatch', 'approval_out_of_scope', 'retries_exhausted'] as const;
export type Validation = (typeof VALIDATIONS)[number];

/** CURRENT facts read at callback time (gatherCompletionFacts); the evaluation sees nothing else. */
export type CompletionFacts = {
  outcome: Outcome;
  /** The newest generation registered for this job's worktree. */
  newestGeneration: number;
  /** meta.json as the launcher wrote it (null when unreadable). */
  meta: { worktree: string | null; branch: string | null; headBefore: string | null } | null;
  headAfter: string | null; commits: number | null; blocked: boolean | null;
  /** The worktree's HEAD read from its git files now (null = could not read). */
  current: { exists: boolean; branch: string | null; sha: string | null };
  /** Approval state of approval_ref now. */
  approval: 'active' | 'missing' | 'expired' | 'out_of_scope' | null;
  /** Earlier would-runs of the chosen workflow for this scope and head. */
  attemptsUsed: number;
};

export type Evaluation = {
  outcome: Outcome; slot: PolicySlot | null; workflow: string | null; params: Params | null; exec: string | null; argv: string[] | null;
  validation: Validation; detail: string | null; wouldRun: boolean; wouldAvoidWake: boolean;
};

/**
 * Revalidates a registered continuation against current facts and says what it WOULD run (pure; executes nothing). Order: the result must be
 * terminal and valid, the callback's generation must be the newest for the worktree, the worktree and branch unchanged, the run must have
 * started at the registered head and the worktree still be at the run's own end head, then the slot's policy must exist, its workflow still
 * be allowlisted with valid params, its prerequisites hold, its approval be present, matching, unexpired and in scope, and its bound not used up.
 * @example
 * ```ts
 * import { evaluateContinuation } from './continuations.ts';
 * const A = 'a'.repeat(40), B = 'b'.repeat(40);
 * const reg = { job_id: 'abc12345', launcher: 'claude-tool', worktree: '/w', branch: 'arib/x', expected_head: A, bot: 'Grok Bot', repo: null, pr: null, approval_ref: null,
 *   approval_expires_at: null, generation: 1, policies: { success: { workflow: 'targeted-wake', params: { bot: 'Grok Bot', reason: 'review_result' } } } } as any;
 * const f = { outcome: 'success' as const, newestGeneration: 1, meta: { worktree: '/w', branch: 'arib/x', headBefore: A }, headAfter: B, commits: 1, blocked: false,
 *   current: { exists: true, branch: 'arib/x', sha: B }, approval: null, attemptsUsed: 0 };
 * assert.equal(evaluateContinuation(reg, f, '2026-12-25T12:00:00.000Z', null).validation, 'ok');
 * assert.equal(evaluateContinuation(reg, { ...f, current: { ...f.current, sha: A } }, '2026-12-25T12:00:00.000Z', null).validation, 'head_changed');
 * assert.equal(evaluateContinuation(reg, { ...f, newestGeneration: 2 }, '2026-12-25T12:00:00.000Z', null).validation, 'stale_generation');
 * ```
 */
export function evaluateContinuation(reg: Registration, f: CompletionFacts, now: string, callbackGeneration: number | null): Evaluation {
  const slot = slotOf(f.outcome);
  const base: Evaluation = { outcome: f.outcome, slot, workflow: null, params: null, exec: null, argv: null, validation: 'ok', detail: null, wouldRun: false, wouldAvoidWake: false };
  const no = (validation: Validation, detail: string | null = null): Evaluation => ({ ...base, validation, detail });
  if (f.outcome === 'not_terminal') return no('not_terminal');
  if (f.outcome === 'result_invalid') return no('result_invalid', 'a missing, malformed or ambiguous result never completes');
  if ((callbackGeneration !== null && callbackGeneration !== reg.generation) || f.newestGeneration > reg.generation) {
    return no('stale_generation', `job generation ${callbackGeneration ?? reg.generation}, newest for the worktree ${Math.max(f.newestGeneration, reg.generation)}`);
  }
  if (!f.current.exists || (f.meta?.worktree && resolve(f.meta.worktree) !== resolve(reg.worktree))) return no('worktree_changed', f.current.exists ? 'the run ran in another worktree' : 'the worktree is gone');
  if (f.current.branch !== reg.branch || (f.meta?.branch && f.meta.branch !== reg.branch)) return no('worktree_changed', `branch is ${f.current.branch ?? '(unreadable or detached)'}, registered ${reg.branch}`);
  if (!f.meta?.headBefore || !f.current.sha) return no('head_unknown');
  if (f.meta.headBefore !== reg.expected_head) return no('head_changed', 'the run did not start at the registered head');
  const endHead = f.headAfter ?? reg.expected_head;
  if (f.current.sha !== endHead) return no('head_changed', 'the worktree moved after the run ended');
  const ref = slot ? reg.policies[slot] : undefined;
  if (!ref) return no('no_policy', `no ${slot} policy registered`);
  const w = CONTINUATION_WORKFLOWS.get(ref.workflow);
  const sel = { ...base, workflow: ref.workflow, params: ref.params ?? {} };
  const fail = (validation: Validation, detail: string | null = null): Evaluation => ({ ...sel, validation, detail });
  if (!w || !w.launchers.includes(reg.launcher)) return fail('workflow_not_allowed');
  const pe = validateParams(ref.workflow, ref.params ?? {});
  if (pe.length) return fail('params_invalid', pe.join('; '));
  const params = ref.params ?? {};
  const ctx: JobContext = { jobId: reg.job_id, launcher: reg.launcher, worktree: reg.worktree, branch: reg.branch, repo: reg.repo, pr: reg.pr, bot: reg.bot,
    headAfter: endHead, commits: f.commits, blocked: f.blocked, currentBranch: f.current.branch, worktreeExists: f.current.exists };
  const bad = w.prerequisites.find((p) => !p.ok(ctx, params));
  if (bad) return fail('prerequisite_failed', bad.name);
  if (w.approval.kind === 'standing') {
    const want = `standing:${w.approval.standing(params)}`;
    const ref0 = reg.approval_ref;
    if (!ref0) return fail('approval_missing', `needs ${want}${w.approval.authorizationOk ? ' or auth:<id>' : ''}`);
    if (reg.approval_expires_at && now >= reg.approval_expires_at) return fail('approval_expired', 'registered approval expired');
    if (ref0.startsWith('standing:')) { if (ref0 !== want) return fail('approval_mismatch', `has ${ref0}, needs ${want}`); }
    else if (!w.approval.authorizationOk) return fail('approval_mismatch', `needs ${want}`);
    else if (f.approval === 'missing' || f.approval === null) return fail('approval_missing', 'authorization not found');
    else if (f.approval === 'expired') return fail('approval_expired', 'authorization revoked or completed');
    else if (f.approval === 'out_of_scope') return fail('approval_out_of_scope', 'authorization does not cover this PR / branch');
  }
  if (f.attemptsUsed >= w.maxAttempts) return fail('retries_exhausted', `${f.attemptsUsed} of ${w.maxAttempts}`);
  const cmd = w.command(ctx, params);
  return { ...sel, exec: cmd.exec, argv: cmd.argv, validation: 'ok', detail: null, wouldRun: true, wouldAvoidWake: w.avoidsWake };
}

/**
 * Reads a worktree's current branch and HEAD SHA from its git files (no git subprocess): `.git` dir or `gitdir:` file, HEAD, the ref
 * in the worktree's or the common dir, then packed-refs. Null fields when unreadable.
 * @example
 * ```ts
 * import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
 * import { tmpdir } from 'node:os';
 * import { join } from 'node:path';
 * import { readWorktreeHead } from './continuations.ts';
 * const wt = mkdtempSync(join(tmpdir(), 'wt-'));
 * mkdirSync(join(wt, '.git', 'refs', 'heads', 'arib'), { recursive: true });
 * writeFileSync(join(wt, '.git', 'HEAD'), 'ref: refs/heads/arib/x\n');
 * writeFileSync(join(wt, '.git', 'refs', 'heads', 'arib', 'x'), 'a'.repeat(40) + '\n');
 * assert.deepEqual(readWorktreeHead(wt), { exists: true, branch: 'arib/x', sha: 'a'.repeat(40) });
 * assert.deepEqual(readWorktreeHead('/nonexistent/wt'), { exists: false, branch: null, sha: null });
 * ```
 */
export function readWorktreeHead(worktree: string): CompletionFacts['current'] {
  const none = { exists: false, branch: null, sha: null };
  try {
    if (!isAbsolute(worktree) || !statSync(worktree).isDirectory()) return none;
    const dot = join(worktree, '.git');
    let gitDir: string;
    const st = statSync(dot);
    if (st.isDirectory()) gitDir = dot;
    else { const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8')); if (!m) return { exists: true, branch: null, sha: null }; gitDir = resolve(worktree, m[1].trim()); }
    let common = gitDir;
    try { common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()); } catch { /* not a linked worktree */ }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*(refs\/heads\/.+)$/.exec(head)?.[1];
    if (!ref) return { exists: true, branch: null, sha: /^[0-9a-f]{40}$/.test(head) ? head : null };
    const branch = ref.slice('refs/heads/'.length);
    for (const d of [gitDir, common]) { try { const s = readFileSync(join(d, ref), 'utf8').trim(); if (/^[0-9a-f]{40}$/.test(s)) return { exists: true, branch, sha: s }; } catch { /* next */ } }
    try {
      for (const line of readFileSync(join(common, 'packed-refs'), 'utf8').split('\n')) { const [sha, name] = line.trim().split(' '); if (name === ref && /^[0-9a-f]{40}$/.test(sha)) return { exists: true, branch, sha }; }
    } catch { /* none */ }
    return { exists: true, branch, sha: null };
  } catch {
    return existsSync(worktree) ? { exists: true, branch: null, sha: null } : none;
  }
}

/** Test seams: the worktree head reader (tests point it at fixtures instead of real git checkouts). */
export const continuationSeams: { head: (worktree: string) => CompletionFacts['current']; mode: () => { mode: ContinuationMode; requested: string } } = {
  head: readWorktreeHead,
  mode: () => loadContinuationMode(),
};

/**
 * Reads the CURRENT facts for one registered job (never the callback payload): the run's result.json + meta.json (CLAUDE_RUNS_DIR), the
 * outcome by classifyOutcome, the worktree head from its git files, the newest generation for the worktree, the approval row, and earlier
 * would-runs of the slot's workflow for this scope and head. Never throws (an unreadable source is a null fact, which fails closed).
 * @no-example reads run files, the worktree and the board DB; covered by test/continuations.test.ts
 */
export function gatherCompletionFacts(db: DatabaseSync, reg: Registration, status: string | null, now: string, o: { runsDir?: string } = {}): CompletionFacts {
  const dir = o.runsDir ?? claudeRunsDir();
  const res = readJson(join(dir, reg.job_id, 'result.json'));
  const meta = readJson(join(dir, reg.job_id, 'meta.json'));
  const r = res.kind === 'ok' ? res.v : null;
  const m = meta.kind === 'ok' ? meta.v : null;
  const ev = { id: 'continuation', event: 'claude_code.result', task: reg.launcher, bot: reg.bot.toLowerCase(), at: now, workItemId: `claude:${reg.job_id}`, itemKind: null,
    pr: reg.pr ? `${(reg.repo ?? 'rows-backend').replace(/^[^/]+\//, '')}#${reg.pr}` : null, sha: null, status, family: 'claude_lifecycle' as const };
  const claude = gatherState(db, ev, DEFAULT_POLICY, { runsDir: dir }).claude;
  const outcome = classifyOutcome(status, claude, r?.dead === true);
  const sha = (v: unknown) => (typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) ? v : null);
  let newest = reg.generation;
  try { newest = (db.prepare('SELECT max(generation) AS g FROM continuation_registrations WHERE scope = ?').get(reg.scope) as { g: number }).g ?? reg.generation; } catch { /* own */ }
  let approval: CompletionFacts['approval'] = null;
  if (reg.approval_ref?.startsWith('auth:')) {
    const id = reg.approval_ref.slice(5);
    try {
      const row = db.prepare('SELECT status FROM authorizations WHERE id = ?').get(id) as { status: string } | undefined;
      if (!row) approval = 'missing';
      else if (row.status !== 'active') approval = 'expired';
      else approval = authorizationsFor(db, { repo: reg.repo, pr: reg.pr, branch: reg.branch }).some((a) => a.id === id) ? 'active' : 'out_of_scope';
    } catch { approval = 'missing'; }
  }
  const slot = slotOf(outcome);
  const wf = slot ? reg.policies[slot]?.workflow ?? null : null;
  const headAfter = sha(r?.head_after);
  let attemptsUsed = 0;
  if (wf) {
    try {
      attemptsUsed = (db.prepare('SELECT count(*) AS n FROM continuation_results WHERE scope = ? AND workflow = ? AND would_run = 1 AND coalesce(head_after, \'\') = ? AND job_id != ?')
        .get(reg.scope, wf, headAfter ?? reg.expected_head, reg.job_id) as { n: number }).n;
    } catch { /* none */ }
  }
  return {
    outcome, newestGeneration: newest,
    meta: m ? { worktree: typeof m.worktree === 'string' ? m.worktree : null, branch: typeof m.branch === 'string' ? m.branch : null, headBefore: sha(m.head_before) } : null,
    headAfter, commits: typeof r?.commits === 'number' ? r.commits : null, blocked: r ? !!r.blocked : null,
    current: continuationSeams.head(reg.worktree), approval, attemptsUsed,
  };
}

export type CompletionResult = {
  /** True only once the result and evaluation are committed: the caller may acknowledge delivery. */
  ack: boolean;
  /** 'recorded' (new), 'duplicate' (this job + generation already has a terminal record; nothing changed), 'upgraded' (an invalid result replaced by a valid one), 'not_terminal', 'unregistered', 'off', 'error'. */
  state: 'recorded' | 'duplicate' | 'upgraded' | 'not_terminal' | 'unregistered' | 'off' | 'error';
  evaluation: Evaluation | null;
  row: Record<string, unknown> | null;
  error?: string;
};

/**
 * The completion callback (shadow): revalidates the job's registered continuation against current state and persists the result and what it
 * WOULD run, in one transaction, BEFORE returning ack. Idempotent on the durable queue's key (src/disposition.ts idemKeyOf over the job's
 * event id, its `claude:<id>` work item and its generation): a duplicate or late callback (any status, after the first terminal record)
 * returns the stored record and changes nothing but that row's `seen` count; only a stored result_invalid may be replaced once a valid result
 * exists. Non-terminal callbacks are not recorded. With the continuation mode off it returns state 'off' (ack true) and touches nothing.
 * An unregistered job is state 'unregistered' (ack true); a bad job id or a crash is state 'error' with ack false. Without `status` it is read
 * from the run's result.json (default finished). A recorded or upgraded result emits continuation.evaluated telemetry. Executes nothing. Never throws.
 * @no-example writes the board DB and reads run files; covered by test/continuations.test.ts
 */
export function completeContinuation(db: DatabaseSync, a: { jobId: string; status?: string | null; generation?: number | null; at: string; source: 'wake' | 'cli'; runsDir?: string }): CompletionResult {
  try {
    const m = continuationSeams.mode();
    if (m.mode === 'off') return { ack: true, state: 'off', evaluation: null, row: null };
    if (!RE.job.test(String(a.jobId ?? ''))) return { ack: false, state: 'error', evaluation: null, row: null, error: 'job id must be a launch id' };
    ensureContinuations(db);
    const reg = getRegistration(db, a.jobId);
    if (!reg) return { ack: true, state: 'unregistered', evaluation: null, row: null };
    const dir = a.runsDir ?? claudeRunsDir();
    let status = a.status ?? null;
    if (!status) { const r = readJson(join(dir, a.jobId, 'result.json')); status = r.kind === 'ok' ? ({ ok: 'finished', claude_failed: 'claude_failed', launch_failed: 'launch_failed' } as Record<string, string>)[String(r.v.status)] ?? 'finished' : 'finished'; }
    const idem = idemKeyOf(eventIdOf(['continuation.complete', reg.job_id]), `claude:${reg.job_id}`, String(reg.generation));
    const prior = db.prepare('SELECT * FROM continuation_results WHERE idem_key = ?').get(idem) as Record<string, any> | undefined;
    if (prior && prior.outcome !== 'result_invalid') {
      db.prepare('UPDATE continuation_results SET seen = seen + 1 WHERE id = ?').run(prior.id);
      return { ack: true, state: 'duplicate', evaluation: null, row: prior };
    }
    const facts = gatherCompletionFacts(db, reg, status, a.at, { runsDir: dir });
    const ev = evaluateContinuation(reg, facts, a.at, a.generation ?? null);
    if (ev.outcome === 'not_terminal') return { ack: true, state: prior ? 'duplicate' : 'not_terminal', evaluation: ev, row: prior ?? null };
    // A stale callback is recorded under its own key so it never occupies the current generation's slot.
    const key = ev.validation === 'stale_generation' && a.generation != null && a.generation !== reg.generation ? idemKeyOf(eventIdOf(['continuation.complete', reg.job_id]), `claude:${reg.job_id}`, String(a.generation)) : idem;
    const digest = h(canon({ status, outcome: ev.outcome, head_after: facts.headAfter, commits: facts.commits, blocked: facts.blocked }));
    const vals = [reg.job_id, reg.generation, a.generation ?? null, reg.scope, status, ev.outcome, ev.slot, ev.workflow, ev.params ? JSON.stringify(ev.params) : null, ev.exec,
      ev.argv ? JSON.stringify(ev.argv) : null, ev.validation, ev.detail, ev.wouldRun ? 1 : 0, ev.wouldAvoidWake ? 1 : 0, m.requested, facts.headAfter, digest, a.source, REGISTRY_VERSION, a.at];
    const out = tx(db, (): { state: CompletionResult['state']; row: Record<string, unknown> } => {
      const cur = db.prepare('SELECT * FROM continuation_results WHERE idem_key = ?').get(key) as Record<string, any> | undefined;
      if (cur && !(cur.outcome === 'result_invalid' && ev.outcome !== 'result_invalid')) {
        db.prepare('UPDATE continuation_results SET seen = seen + 1 WHERE id = ?').run(cur.id);
        return { state: 'duplicate', row: cur };
      }
      if (cur) {
        db.prepare(`UPDATE continuation_results SET job_id = ?, generation = ?, callback_generation = ?, scope = ?, event_status = ?, outcome = ?, policy_slot = ?, workflow = ?, params = ?, exec = ?,
          argv = ?, validation = ?, detail = ?, would_run = ?, would_avoid_wake = ?, requested_mode = ?, head_after = ?, result_digest = ?, source = ?, registry_version = ?, updated_at = ?,
          seen = seen + 1 WHERE id = ? AND outcome = 'result_invalid'`).run(...vals, cur.id);
        return { state: 'upgraded', row: db.prepare('SELECT * FROM continuation_results WHERE id = ?').get(cur.id) as Record<string, unknown> };
      }
      db.prepare(`INSERT INTO continuation_results (job_id, generation, callback_generation, scope, event_status, outcome, policy_slot, workflow, params, exec, argv, validation, detail,
        would_run, would_avoid_wake, requested_mode, head_after, result_digest, source, registry_version, at, idem_key, mode, executed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'shadow', 0)`).run(...vals, key);
      return { state: 'recorded', row: db.prepare('SELECT * FROM continuation_results WHERE idem_key = ?').get(key) as Record<string, unknown> };
    });
    if (out.state !== 'duplicate') {
      try {
        emit({ event_uid: `continuation-evaluated:${key}:${ev.outcome}`, occurred_at: a.at, source: 'disposition', kind: 'continuation.evaluated', outcome: ev.validation, bot: reg.bot,
          trigger: reg.launcher, correlation_id: reg.job_id, sha: facts.headAfter, value_kind: 'estimated', metrics: { would_run: ev.wouldRun ? 1 : 0, would_avoid_wake: ev.wouldAvoidWake ? 1 : 0 },
          meta: { job_id: reg.job_id, generation: reg.generation, outcome: ev.outcome, slot: ev.slot, workflow: ev.workflow, validation: ev.validation, mode: 'shadow', requested_mode: m.requested, registry_version: REGISTRY_VERSION, source: a.source } });
      } catch { /* telemetry never matters */ }
    }
    return { ack: true, state: out.state, evaluation: out.state === 'duplicate' ? null : ev, row: out.row };
  } catch (e) {
    return { ack: false, state: 'error', evaluation: null, row: null, error: String((e as Error)?.message ?? e).slice(0, 300) };
  }
}

/**
 * The shadow hook the wake path calls for a Claude run's wake (src/disposition-log.ts shadowFinish, after the legacy send): runs
 * completeContinuation for a `claude:<launch id>` item when a registration exists. Catches everything; returns nothing the wake uses.
 * @no-example writes the board DB; covered by test/continuations.test.ts
 */
export function continuationShadowFromWake(db: DatabaseSync, a: { workItemId: string | null; status: string | null; at: string }): void {
  try {
    const id = /^claude:([A-Za-z0-9-]{6,80})$/.exec(a.workItemId ?? '')?.[1];
    if (!id) return;
    const r = completeContinuation(db, { jobId: id, status: a.status, at: a.at, source: 'wake' });
    if (r.state === 'error') console.error('continuations: shadow evaluation failed (wake unaffected): ' + r.error);
  } catch (e) {
    console.error('continuations: shadow hook failed (wake unaffected): ' + String((e as Error)?.message ?? e).slice(0, 200));
  }
}

/**
 * The registration and its result rows for one job (ids, codes, params; never a prompt or result text). Never throws.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { continuationStatus } from './continuations.ts';
 * assert.deepEqual(continuationStatus(new DatabaseSync(':memory:'), 'abc12345'), { registration: null, results: [] });
 * ```
 */
export function continuationStatus(db: DatabaseSync, jobId: string): { registration: Registration | null; results: Record<string, unknown>[]; error?: string } {
  try {
    ensureContinuations(db);
    return { registration: getRegistration(db, jobId), results: db.prepare('SELECT * FROM continuation_results WHERE job_id = ? ORDER BY id').all(jobId) as Record<string, unknown>[] };
  } catch (e) {
    return { registration: null, results: [], error: String((e as Error)?.message ?? e).slice(0, 300) };
  }
}

/**
 * The allowlist as data (for `ab continuation workflows` and the docs): id, what it reuses, launchers, parameter schema, prerequisites,
 * approval and bound.
 * @example
 * ```ts
 * import { describeWorkflows } from './continuations.ts';
 * const ids = describeWorkflows().map((w) => w.id);
 * assert.deepEqual(ids, ['php-check', 'standing-push', 'ci-rerun', 'pint-fix', 'targeted-wake']);
 * ```
 */
export function describeWorkflows(): Record<string, unknown>[] {
  return [...CONTINUATION_WORKFLOWS.values()].map((w) => ({
    id: w.id, existing: w.existing, launchers: w.launchers,
    params: Object.fromEntries(Object.entries(w.params).map(([k, s]) => [k, s.type === 'enum' ? { type: 'enum', values: s.values, required: !!s.required } : { type: s.type, pattern: String(s.pattern), required: !!s.required }])),
    prerequisites: w.prerequisites.map((p) => p.name),
    approval: w.approval.kind === 'none' ? 'none' : `standing:<${w.id === 'standing-push' ? 'kind' : w.approval.standing({})}>${w.approval.authorizationOk ? ' or auth:<id>' : ''}`,
    max_attempts: w.maxAttempts, avoids_wake: w.avoidsWake,
  }));
}
