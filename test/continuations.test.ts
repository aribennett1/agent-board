// Typed continuation registry (PRD A3; src/continuations.ts, docs/disposition.md "Continuations (A3)"). Table-driven: allowlist rejection, bad
// params, changed head, stale generation, missing / expired approval, duplicate callback, restart, malformed result; plus the wake hook (shadow
// changes nothing), the kill switch and the `ab continuation` CLI. Synthetic run dirs and fake git worktrees in a temp dir; never the live
// board.db, never a real command: every row must say mode 'shadow', executed 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { open as openDb } from '../src/db.ts';
import { wakeBot } from '../src/bot-wake.ts';
import { grantAuthorization, revokeAuthorization } from '../src/authorization.ts';
import { MAX_DISPATCHES, MAX_INFRA_RERUNS } from '../src/work-ledger.ts';
import {
  completeContinuation, continuationSeams, continuationStatus, CONTINUATION_WORKFLOWS, registerContinuation, registeredDecisionMappings, REUSED_BOUNDS,
  validateRegistration, VALIDATIONS, type RegistrationInput,
} from '../src/continuations.ts';

type Json = Record<string, any>;
const T0 = '2026-12-25T12:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const SEAMS = { ...continuationSeams };

/** A fake git worktree (HEAD + one loose ref), readable by readWorktreeHead without git. */
function fakeWorktree(root: string, name: string, branch: string, sha: string): { wt: string; move: (sha: string) => void; checkout: (b: string) => void } {
  const wt = join(root, name);
  const refDir = join(wt, '.git', 'refs', 'heads', ...branch.split('/').slice(0, -1));
  mkdirSync(refDir, { recursive: true });
  const write = (b: string, s: string) => { mkdirSync(join(wt, '.git', 'refs', 'heads', ...b.split('/').slice(0, -1)), { recursive: true }); writeFileSync(join(wt, '.git', 'refs', 'heads', ...b.split('/')), s + '\n'); };
  writeFileSync(join(wt, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  write(branch, sha);
  let cur = branch;
  return { wt, move: (s) => write(cur, s), checkout: (b) => { cur = b; writeFileSync(join(wt, '.git', 'HEAD'), `ref: refs/heads/${b}\n`); write(b, sha); } };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ab-cont-'));
  const dbPath = join(dir, 'board.db');
  const db = openDb(dbPath);
  const runs = join(dir, 'runs');
  mkdirSync(runs);
  process.env.CLAUDE_RUNS_DIR = runs;
  Object.assign(continuationSeams, SEAMS, { mode: () => ({ mode: 'shadow' as const, requested: 'shadow' }) });
  const run = (id: string, meta: Json | null, result: Json | string | null) => {
    mkdirSync(join(runs, id), { recursive: true });
    if (meta) writeFileSync(join(runs, id, 'meta.json'), JSON.stringify(meta));
    if (result !== null) writeFileSync(join(runs, id, 'result.json'), typeof result === 'string' ? result : JSON.stringify(result));
  };
  const rows = (job?: string) => (job ? db.prepare('SELECT * FROM continuation_results WHERE job_id = ? ORDER BY id').all(job) : db.prepare('SELECT * FROM continuation_results ORDER BY id').all()) as Json[];
  return { dir, dbPath, db, runs, run, rows };
}

const metaOf = (wt: string, x: Json = {}): Json => ({ status: 'done', worktree: wt, branch: 'arib/ROWS-7-fix', head_before: A, bot: 'Engineer', pr: '7', command: 'claude-launch', ...x });
const okResult = (x: Json = {}): Json => ({ status: 'ok', exit_code: 0, result: 'Done: fixed the test.', head_after: B, commits: 1, blocked: false, ...x });
const policies = {
  success: { workflow: 'php-check', params: { bot: 'Engineer', only: ['tests/Unit/FooTest.php'] } },
  retryable_failure: { workflow: 'ci-rerun', params: { run_id: '123456' } },
  needs_decision: { workflow: 'targeted-wake', params: { bot: 'Engineer', reason: 'needs_decision' } },
};

test('REUSED_BOUNDS are the work ledger\'s own bounds', () => {
  assert.deepEqual(REUSED_BOUNDS, { MAX_INFRA_RERUNS, MAX_DISPATCHES });
});

test('the allowlist holds only existing workflows, and every validation code is closed', () => {
  assert.deepEqual([...CONTINUATION_WORKFLOWS.keys()], ['php-check', 'standing-push', 'ci-rerun', 'pint-fix', 'targeted-wake']);
  assert.equal(new Set(VALIDATIONS).size, VALIDATIONS.length);
});

test('registration: allowlist rejection and bad params (table)', () => {
  const base: RegistrationInput = { job_id: 'job-0001', launcher: 'claude-launch', worktree: '/tmp/pr-7', branch: 'arib/ROWS-7-fix', expected_head: A, bot: 'Engineer', repo: 'rows-backend', pr: 7, policies };
  const cases: [string, Json, RegExp | null][] = [
    ['valid', {}, null],
    ['workflow not allowlisted', { policies: { success: { workflow: 'bash', params: {} } } }, /not in the allowlist/],
    ['shell string as workflow', { policies: { success: { workflow: 'php-check; rm -rf /' } } }, /not in the allowlist/],
    ['free-form command field', { policies: { success: { workflow: 'php-check', params: { bot: 'Engineer' }, command: 'make test' } } }, /unknown field command/],
    ['unknown param', { policies: { success: { workflow: 'php-check', params: { bot: 'Engineer', args: '--force' } } } }, /unknown parameter args/],
    ['missing required param', { policies: { success: { workflow: 'php-check', params: {} } } }, /bot is required/],
    ['enum outside values', { policies: { success: { workflow: 'standing-push', params: { kind: 'force' } } } }, /kind must be one of/],
    ['metacharacters in a path param', { policies: { success: { workflow: 'php-check', params: { bot: 'Engineer', only: ['tests/a.php && curl x'] } } } }, /only must be/],
    ['path traversal in a param', { policies: { success: { workflow: 'php-check', params: { bot: 'Engineer', only: ['tests/../../etc/x.php'] } } } }, /only must be/],
    ['non-numeric run id', { policies: { retryable_failure: { workflow: 'ci-rerun', params: { run_id: '1 || true' } } } }, /run_id/],
    ['workflow not available to the launcher', { launcher: 'claude-tool', policies: { success: { workflow: 'standing-push', params: { kind: 'test' } } } }, /not available to claude-tool/],
    ['unknown slot', { policies: { always: { workflow: 'targeted-wake', params: { bot: 'QA', reason: 'needs_decision' } } } }, /unknown policy slot/],
    ['no policy', { policies: {} }, /at least one/],
    ['bad approval ref', { approval_ref: 'standing:anything' }, /approval_ref/],
    ['bad head', { expected_head: 'HEAD' }, /expected_head/],
    ['relative worktree', { worktree: 'pr-7' }, /worktree/],
    ['decision mapping to a non-allowlisted action', { decision_mappings: [{ decisionKind: 'push', version: '1', answer: 'yes', action: 'deploy' }] }, /not in the allowlist/],
    ['decision mapping with extra fields', { decision_mappings: [{ decisionKind: 'push', version: '1', answer: 'yes', action: 'php-check', cmd: 'x' }] }, /exactly/],
  ];
  for (const [name, patch, want] of cases) {
    const errs = validateRegistration({ ...base, ...patch });
    if (!want) assert.deepEqual(errs, [], name);
    else assert.ok(errs.some((e) => want.test(e)), `${name}: ${JSON.stringify(errs)}`);
  }
  // Nothing invalid is ever written.
  const e = setup();
  const r = registerContinuation(e.db, { ...base, policies: { success: { workflow: 'bash', params: {} } } as any }, T0, { runsDir: e.runs });
  assert.equal(r.ok, false);
  assert.equal(continuationStatus(e.db, 'job-0001').registration, null);
});

test('registration fills from meta.json, refuses a clash, is idempotent, conflicts on different content, and numbers generations per worktree', () => {
  const e = setup();
  const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', A);
  e.run('job-0001', metaOf(w.wt), null);
  const r1 = registerContinuation(e.db, { job_id: 'job-0001', policies }, T0);
  assert.ok(r1.ok);
  assert.equal(r1.ok && r1.registration.worktree, w.wt);
  assert.equal(r1.ok && r1.registration.expected_head, A);
  assert.equal(r1.ok && r1.registration.pr, 7);
  assert.equal(r1.ok && r1.registration.repo, 'rows-backend');
  assert.equal(r1.ok && r1.registration.generation, 1);
  const again = registerContinuation(e.db, { job_id: 'job-0001', policies }, at(1));
  assert.ok(again.ok && again.already);
  const diff = registerContinuation(e.db, { job_id: 'job-0001', policies: { success: policies.success } }, at(1));
  assert.equal(!diff.ok && diff.code, 'conflict');
  const clash = registerContinuation(e.db, { job_id: 'job-0001', expected_head: C, policies }, at(1));
  assert.equal(clash.ok, false);
  assert.match(!clash.ok ? clash.errors[0] : '', /differs from the run's meta.json/);
  e.run('job-0002', metaOf(w.wt, { head_before: B }), null);
  const r2 = registerContinuation(e.db, { job_id: 'job-0002', policies }, at(2));
  assert.equal(r2.ok && r2.registration.generation, 2);
});

type Case = {
  name: string;
  /** Registration fields beyond meta.json. */
  reg?: Partial<RegistrationInput>;
  meta?: Json; result?: Json | string | null;
  /** Mutate the world after registration, before the callback. */
  after?: (x: { e: ReturnType<typeof setup>; w: ReturnType<typeof fakeWorktree> }) => void;
  status?: string; generation?: number;
  want: { validation: string; outcome?: string; slot?: string | null; workflow?: string | null; wouldRun?: boolean; detail?: RegExp };
};

const CASES: Case[] = [
  { name: 'success -> php-check would run', want: { validation: 'ok', outcome: 'success', slot: 'success', workflow: 'php-check', wouldRun: true } },
  { name: 'exit 0 with no reported result is not success', result: okResult({ result: '' }), want: { validation: 'result_invalid', outcome: 'result_invalid', wouldRun: false } },
  { name: 'malformed result.json', result: '{not json', want: { validation: 'result_invalid', outcome: 'result_invalid' } },
  { name: 'missing result.json', result: null, want: { validation: 'result_invalid', outcome: 'result_invalid' } },
  { name: 'status ok but agent reported an error', meta: { claude_reported: { is_error: true } }, want: { validation: 'result_invalid' } },
  { name: 'progress callback is not terminal', status: 'running', want: { validation: 'not_terminal', outcome: 'not_terminal' } },
  { name: 'dead run -> retryable -> bounded ci-rerun', status: 'claude_failed', result: { status: 'claude_failed', dead: true, exit_code: null, head_after: B, commits: 1 },
    reg: { approval_ref: 'standing:infra' }, want: { validation: 'ok', outcome: 'retryable_failure', slot: 'retryable_failure', workflow: 'ci-rerun', wouldRun: true } },
  { name: 'retryable without its standing approval', status: 'claude_failed', result: { status: 'claude_failed', dead: true, head_after: B },
    want: { validation: 'approval_missing', workflow: 'ci-rerun', wouldRun: false } },
  { name: 'wrong standing kind', status: 'claude_failed', result: { status: 'claude_failed', dead: true, head_after: B }, reg: { approval_ref: 'standing:pint' },
    want: { validation: 'approval_mismatch' } },
  { name: 'failed run (not dead) -> needs_decision slot -> targeted Engineer wake', status: 'claude_failed', result: { status: 'claude_failed', exit_code: 1, head_after: B },
    want: { validation: 'ok', outcome: 'unexpected_failure', slot: 'needs_decision', workflow: 'targeted-wake', wouldRun: true } },
  { name: 'uncommitted work left -> needs_decision', result: okResult({ blocked: true }), want: { validation: 'ok', outcome: 'needs_decision', workflow: 'targeted-wake' } },
  { name: 'head moved after the run', after: ({ w }) => w.move(C), want: { validation: 'head_changed', detail: /moved after the run/ } },
  { name: 'run did not start at the registered head', after: ({ e, w }) => e.run('job-0001', metaOf(w.wt, { head_before: C }), okResult()), want: { validation: 'head_changed', detail: /did not start/ } },
  { name: 'branch switched', after: ({ w }) => w.checkout('arib/other'), want: { validation: 'worktree_changed' } },
  { name: 'stale generation: a newer job registered on the same worktree', after: ({ e, w }) => { e.run('job-0009', metaOf(w.wt, { head_before: B }), null); registerContinuation(e.db, { job_id: 'job-0009', policies }, at(1)); },
    want: { validation: 'stale_generation' } },
  { name: 'stale generation: callback names an older generation', generation: 0, want: { validation: 'stale_generation' } },
  { name: 'no policy for the slot', reg: { policies: { needs_decision: policies.needs_decision } }, want: { validation: 'no_policy' } },
  { name: 'standing-push: approval missing', reg: { policies: { success: { workflow: 'standing-push', params: { kind: 'test' } } } }, want: { validation: 'approval_missing', workflow: 'standing-push' } },
  { name: 'standing-push: registered approval expired', reg: { approval_ref: 'standing:test', approval_expires_at: at(1), policies: { success: { workflow: 'standing-push', params: { kind: 'test' } } } },
    want: { validation: 'approval_expired' } },
  { name: 'standing-push: standing OK', reg: { approval_ref: 'standing:test', approval_expires_at: at(60), policies: { success: { workflow: 'standing-push', params: { kind: 'test' } } } },
    want: { validation: 'ok', workflow: 'standing-push', wouldRun: true } },
  { name: 'standing-push: prerequisite (no commit)', result: okResult({ commits: 0, head_after: A }), after: ({ w }) => w.move(A),
    reg: { approval_ref: 'standing:test', policies: { success: { workflow: 'standing-push', params: { kind: 'test' } } } }, want: { validation: 'prerequisite_failed', detail: /run_committed/ } },
  { name: 'php-check prerequisite: not rows-backend', meta: { repo: 'agent-board' }, want: { validation: 'prerequisite_failed', detail: /repo_rows_backend/ } },
];

for (const c of CASES) {
  test(`completion: ${c.name}`, () => {
    const e = setup();
    const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
    e.run('job-0001', metaOf(w.wt, c.meta ?? {}), null);
    const r = registerContinuation(e.db, { job_id: 'job-0001', policies, ...c.reg }, T0);
    assert.ok(r.ok, JSON.stringify(r));
    if (c.result !== null) e.run('job-0001', null, c.result ?? okResult());
    c.after?.({ e, w });
    const res = completeContinuation(e.db, { jobId: 'job-0001', status: c.status ?? 'finished', generation: c.generation ?? null, at: at(5), source: 'cli' });
    assert.equal(res.ack, true, res.error);
    assert.equal(res.evaluation?.validation, c.want.validation, JSON.stringify(res.evaluation));
    if (c.want.outcome) assert.equal(res.evaluation?.outcome, c.want.outcome);
    if (c.want.slot !== undefined) assert.equal(res.evaluation?.slot, c.want.slot);
    if (c.want.workflow !== undefined) assert.equal(res.evaluation?.workflow, c.want.workflow);
    if (c.want.wouldRun !== undefined) assert.equal(res.evaluation?.wouldRun, c.want.wouldRun);
    if (c.want.detail) assert.match(String(res.evaluation?.detail), c.want.detail);
    for (const row of e.rows()) { assert.equal(row.mode, 'shadow'); assert.equal(row.executed, 0); }
    if (c.want.validation === 'not_terminal') assert.equal(e.rows().length, 0, 'progress is not recorded');
    else assert.equal(e.rows('job-0001').length, 1);
  });
}

test('completion: the would-run is recorded as data (exec + argv array), never executed', () => {
  const e = setup();
  const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
  e.run('job-0001', metaOf(w.wt), okResult());
  registerContinuation(e.db, { job_id: 'job-0001', policies }, T0);
  const res = completeContinuation(e.db, { jobId: 'job-0001', at: at(5), source: 'cli' });
  assert.equal(res.state, 'recorded');
  const row = e.rows()[0];
  assert.match(String(row.exec), /php-check\/php-check$/);
  assert.deepEqual(JSON.parse(String(row.argv)), ['enqueue', 'arib/ROWS-7-fix', '--bot', 'Engineer', '--checkout', w.wt, '--only', 'tests/Unit/FooTest.php']);
  assert.equal(row.would_avoid_wake, 1);
  assert.equal(row.event_status, 'finished', 'status derived from result.json');
});

test('approval: authorization rows (active, revoked, missing, out of scope)', () => {
  const cases: [string, (db: DatabaseSync) => string, string][] = [
    ['active, covers the PR', (db) => grantAuthorization(db, { sourceKind: 'decision', sourceId: 'card-1', quote: 'ok', grantedAt: T0, scope: 'fix', repo: 'rows-backend', pr: 7 }).id, 'ok'],
    ['revoked', (db) => { const a = grantAuthorization(db, { sourceKind: 'decision', sourceId: 'card-2', quote: 'ok', grantedAt: T0, scope: 'fix', pr: 7 }); revokeAuthorization(db, a.id, { reason: 'no', at: at(1) }); return a.id; }, 'approval_expired'],
    ['missing', () => 'auth-000000000000', 'approval_missing'],
    ['another PR', (db) => grantAuthorization(db, { sourceKind: 'decision', sourceId: 'card-3', quote: 'ok', grantedAt: T0, scope: 'fix', repo: 'rows-backend', pr: 8 }).id, 'approval_out_of_scope'],
  ];
  for (const [name, mk, want] of cases) {
    const e = setup();
    const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
    e.run('job-0001', metaOf(w.wt), okResult());
    const id = mk(e.db);
    const r = registerContinuation(e.db, { job_id: 'job-0001', approval_ref: `auth:${id}`, policies: { success: { workflow: 'standing-push', params: { kind: 'test' } } } }, T0);
    assert.ok(r.ok, name);
    assert.equal(completeContinuation(e.db, { jobId: 'job-0001', at: at(5), source: 'cli' }).evaluation?.validation, want, name);
  }
});

test('duplicate and late callbacks change nothing; a restart (new DB handle) sees the same record', () => {
  const e = setup();
  const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
  e.run('job-0001', metaOf(w.wt), okResult());
  registerContinuation(e.db, { job_id: 'job-0001', policies }, T0);
  const first = completeContinuation(e.db, { jobId: 'job-0001', status: 'finished', at: at(5), source: 'wake' });
  assert.equal(first.state, 'recorded');
  const dup = completeContinuation(e.db, { jobId: 'job-0001', status: 'finished', at: at(6), source: 'cli' });
  assert.equal(dup.state, 'duplicate');
  assert.equal(dup.evaluation, null);
  // A late, out-of-order callback with another status does not overwrite the terminal record.
  const late = completeContinuation(e.db, { jobId: 'job-0001', status: 'stuck', at: at(7), source: 'wake' });
  assert.equal(late.state, 'duplicate');
  const late2 = completeContinuation(e.db, { jobId: 'job-0001', status: 'claude_failed', at: at(8), source: 'wake' });
  assert.equal(late2.state, 'duplicate');
  // Even when the world changed since (head moved), the stored record stands: the side effect is decided once.
  w.move(C);
  // Restart: the process died after persisting, before acknowledging; the launcher retries against a fresh handle.
  e.db.close();
  const db2 = openDb(e.dbPath);
  const again = completeContinuation(db2, { jobId: 'job-0001', status: 'finished', at: at(9), source: 'cli' });
  assert.equal(again.state, 'duplicate');
  assert.equal(again.ack, true);
  const rows = db2.prepare('SELECT * FROM continuation_results').all() as Json[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].validation, 'ok');
  assert.equal(rows[0].seen, 5);
  assert.equal(rows[0].executed, 0);
  db2.close();
});

test('two DB handles racing the same callback record it once', () => {
  const e = setup();
  const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
  e.run('job-0001', metaOf(w.wt), okResult());
  registerContinuation(e.db, { job_id: 'job-0001', policies }, T0);
  const db2 = openDb(e.dbPath);
  const states = [completeContinuation(e.db, { jobId: 'job-0001', at: at(5), source: 'wake' }).state, completeContinuation(db2, { jobId: 'job-0001', at: at(5), source: 'cli' }).state];
  assert.deepEqual(states.sort(), ['duplicate', 'recorded']);
  assert.equal(e.rows().length, 1);
  db2.close();
});

test('a malformed result is replaced once a valid one exists; never the other way round', () => {
  const e = setup();
  const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
  e.run('job-0001', metaOf(w.wt), '{"status": "ok", truncated');
  registerContinuation(e.db, { job_id: 'job-0001', policies }, T0);
  assert.equal(completeContinuation(e.db, { jobId: 'job-0001', status: 'finished', at: at(5), source: 'wake' }).evaluation?.validation, 'result_invalid');
  assert.equal(completeContinuation(e.db, { jobId: 'job-0001', status: 'finished', at: at(6), source: 'wake' }).state, 'duplicate', 'still invalid: re-evaluated, nothing new');
  e.run('job-0001', null, okResult());
  const up = completeContinuation(e.db, { jobId: 'job-0001', status: 'finished', at: at(7), source: 'cli' });
  assert.equal(up.state, 'upgraded');
  assert.equal(up.evaluation?.validation, 'ok');
  e.run('job-0001', null, '{broken');
  assert.equal(completeContinuation(e.db, { jobId: 'job-0001', status: 'finished', at: at(8), source: 'cli' }).state, 'duplicate');
  assert.equal(e.rows().length, 1);
  assert.equal(e.rows()[0].validation, 'ok');
});

test('bounded retry: a second would-run of ci-rerun at the same worktree head is retries_exhausted', () => {
  const e = setup();
  const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
  const dead = { status: 'claude_failed', dead: true, head_after: B, commits: 0 };
  e.run('job-0001', metaOf(w.wt, { head_before: B }), dead);
  registerContinuation(e.db, { job_id: 'job-0001', approval_ref: 'standing:infra', policies }, T0);
  assert.equal(completeContinuation(e.db, { jobId: 'job-0001', status: 'claude_failed', at: at(5), source: 'wake' }).evaluation?.validation, 'ok');
  e.run('job-0002', metaOf(w.wt, { head_before: B }), dead);
  registerContinuation(e.db, { job_id: 'job-0002', approval_ref: 'standing:infra', policies }, at(6));
  assert.equal(completeContinuation(e.db, { jobId: 'job-0002', status: 'claude_failed', at: at(9), source: 'wake' }).evaluation?.validation, 'retries_exhausted');
});

test('unregistered jobs and the kill switch record nothing', () => {
  const e = setup();
  assert.equal(completeContinuation(e.db, { jobId: 'job-0404', at: T0, source: 'wake' }).state, 'unregistered');
  const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
  e.run('job-0001', metaOf(w.wt), okResult());
  registerContinuation(e.db, { job_id: 'job-0001', policies }, T0);
  continuationSeams.mode = () => ({ mode: 'off', requested: 'off' });
  assert.equal(completeContinuation(e.db, { jobId: 'job-0001', at: at(5), source: 'wake' }).state, 'off');
  assert.equal(e.rows().length, 0);
  Object.assign(continuationSeams, SEAMS);
});

test('registered decision mappings come back in decideDisposition\'s DecisionMapping shape', () => {
  const e = setup();
  const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
  e.run('job-0001', metaOf(w.wt), null);
  const m = { decisionKind: 'push', version: '3', answer: 'run_php_check', action: 'php-check' };
  assert.ok(registerContinuation(e.db, { job_id: 'job-0001', policies, decision_mappings: [m] }, T0).ok);
  assert.deepEqual(registeredDecisionMappings(e.db), [m]);
});

test('wake hook: a Claude run wake records the continuation and the wake is byte-for-byte the same, even when the registry crashes', async () => {
  const e = setup();
  const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
  e.run('job-0001', metaOf(w.wt), okResult());
  registerContinuation(e.db, { job_id: 'job-0001', policies }, T0);
  const wake = async (db: DatabaseSync, key: string) => {
    const sent: Json[] = [];
    const ok = await wakeBot({ db, kind: 'act', bot: 'engineer', send: async (x: Json) => { sent.push(x); return true; }, task: 'claude-launch', at: at(5), refs: [key],
      items: [{ key, kind: 'claude_code', ref: 'claude', link: null, state: 'finished' }] as any, payload: { event: 'claude_code.result', status: 'finished', to_bot: 'Engineer' }, okLine: 'ok', failLine: 'no' });
    return { ok, sent };
  };
  const a = await wake(e.db, 'claude:job-0001');
  assert.equal(a.ok, true);
  assert.equal(a.sent.length, 1);
  const rows = e.rows('job-0001');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'wake');
  assert.equal(rows[0].validation, 'ok');
  // Same wake on a second board with the registry crashing at every read: same delivery, same payload.
  const e2 = setup();
  const w2 = fakeWorktree(e2.dir, 'pr-7', 'arib/ROWS-7-fix', B);
  e2.run('job-0001', metaOf(w2.wt), okResult());
  registerContinuation(e2.db, { job_id: 'job-0001', policies }, T0);
  continuationSeams.head = () => { throw new Error('boom'); };
  const b = await wake(e2.db, 'claude:job-0001');
  Object.assign(continuationSeams, SEAMS);
  assert.equal(b.ok, true);
  assert.deepEqual(b.sent, a.sent);
  assert.equal(e2.rows().length, 0);
});

test('ab continuation: register / complete / show / workflows from the CLI', () => {
  const e = setup();
  const w = fakeWorktree(e.dir, 'pr-7', 'arib/ROWS-7-fix', B);
  e.run('job-0001', metaOf(w.wt), okResult());
  e.db.close();
  const ab = (args: string[], input = '') => {
    const r = spawnSync(process.execPath, ['bin/ab.mjs', 'continuation', ...args], { input, encoding: 'utf8', env: { ...process.env, AGENT_BOARD_DB: e.dbPath, CLAUDE_RUNS_DIR: e.runs }, timeout: 60_000 });
    return { code: r.status, out: (() => { try { return JSON.parse(r.stdout.trim().split('\n').pop() ?? ''); } catch { return { raw: r.stdout, err: r.stderr }; } })() };
  };
  const wf = ab(['workflows']);
  assert.equal(wf.code, 0);
  assert.deepEqual(wf.out.workflows.map((x: Json) => x.id), ['php-check', 'standing-push', 'ci-rerun', 'pint-fix', 'targeted-wake']);
  const bad = ab(['register', '--job', 'job-0001'], JSON.stringify({ policies: { success: { workflow: 'sh', params: { c: 'make' } } } }));
  assert.equal(bad.code, 2);
  assert.equal(bad.out.ok, false);
  const reg = ab(['register', '--job', 'job-0001'], JSON.stringify({ policies }));
  assert.equal(reg.code, 0, JSON.stringify(reg.out));
  assert.deepEqual([reg.out.ok, reg.out.generation, reg.out.mode], [true, 1, 'shadow']);
  assert.equal(ab(['register', '--job', 'job-0001'], JSON.stringify({ policies: { success: policies.success } })).code, 4);
  const done = ab(['complete', '--job', 'job-0001']);
  assert.equal(done.code, 0);
  assert.deepEqual([done.out.ack, done.out.state, done.out.evaluation.validation, done.out.evaluation.workflow], [true, 'recorded', 'ok', 'php-check']);
  assert.equal(ab(['complete', '--job', 'job-0001']).out.state, 'duplicate');
  const show = ab(['show', '--job', 'job-0001']);
  assert.equal(show.out.registration.job_id, 'job-0001');
  assert.equal(show.out.results.length, 1);
  assert.equal(ab(['complete']).code, 2);
  const db = openDb(e.dbPath);
  assert.equal(continuationStatus(db, 'job-0001').results[0].executed, 0);
  db.close();
});
