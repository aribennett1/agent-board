// Phase 2 pilot (src/claude-dispatch.ts): with AB_CLAUDE_DISPATCH=on, a classified phpstan failure on Eric's own PR goes from the work ledger
// straight to claude-launch --then standing-push:phpstan (no Engineer wake), marked dispatched like a wake; off, refused or a redispatch wakes
// Engineer as before. A real temp git repo gives the worktree on the PR branch; the launcher is a fake that records its arguments.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { _resetCiPatterns } from '../src/ci-checks.ts';
import { getWork, reconcilePrWork, type PrWorkDeps } from '../src/work-ledger.ts';

type Json = Record<string, any>;
const MIN = 60_000;
const T0 = Date.parse('2026-12-29T15:00:00.000Z');
const PR = 2780;
const BRANCH = 'ericb/ROWS-7701-phpstan-fix';
const HEAD = 'abc1234' + '0'.repeat(33);
const url = `https://github.com/ROWSHR/rows-backend/pull/${PR}`;
const ID = `ci:rows-backend/${PR}:phpstan`;
const SAVED = ['AB_CLAUDE_DISPATCH', 'AB_CLAUDE_DISPATCH_CMD', 'ROWS_BACKEND_DIR', 'AB_CLAUDE_DISPATCH_TASKS_DIR', 'AB_CI_PATTERNS'];
let saved: Record<string, string | undefined>;
let dir: string;

const prData = (): Json => ({
  url, number: PR, headRefOid: HEAD, headRefName: BRANCH, baseRefName: 'dev', baseRefOid: 'b'.repeat(40), isDraft: false, title: 'PHPStan fix', author: { login: 'aribennett1' },
  mergeable: 'MERGEABLE', baseRef: { compare: { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
    { __typename: 'CheckRun', name: 'phpstan', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/ROWSHR/rows-backend/actions/runs/91/job/92', startedAt: '2026-12-29T14:50:00Z', completedAt: '2026-12-29T14:55:00Z' },
  ] } } } }] },
});

function board() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'now')").run(JSON.stringify({ mine: [{ repo: 'rows-backend', repo_full: 'ROWSHR/rows-backend', number: PR, branch: BRANCH, head_sha: HEAD }], others: [] }));
  const sent: Json[] = [];
  let now = T0;
  const deps: PrWorkDeps = {
    send: async (p) => (sent.push(p), true), grokSend: async () => true, own: true, failureLog: async () => '[ERROR] Found 3 errors',
    lastCall: () => null, lastItemCall: () => null, claudeRunning: () => false, phpCheckBranches: () => new Set(), localCheckTimeout: () => null,
  } as PrWorkDeps;
  const pass = (ms: number) => { now = T0 + ms; return reconcilePrWork(db, { repo: 'rows-backend', number: PR }, prData(), new Date(now), deps); };
  return { db, sent, pass, dispatches: () => sent.filter((p) => p.event === 'work.dispatch') };
}
const launches = () => (existsSync(join(dir, 'launches.jsonl')) ? readFileSync(join(dir, 'launches.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

beforeEach(() => {
  saved = Object.fromEntries(SAVED.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), 'claude-dispatch-'));
  const repo = join(dir, 'rows-backend'), wt = join(dir, 'pr-2780');
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
  execFileSync('git', ['init', '-q', '-b', 'dev', repo]);
  writeFileSync(join(repo, 'a.txt'), 'x\n');
  g(repo, 'add', 'a.txt'); g(repo, 'commit', '-q', '-m', 'init');
  g(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt);
  writeFileSync(join(dir, 'patterns.json'), JSON.stringify({ categories: { phpstan: ['\\[ERROR\\] Found \\d+ errors?'] }, real: [], platform: [] }));
  const fake = join(dir, 'fake-launch.mjs');
  writeFileSync(fake, `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(join(dir, 'launches.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n');\n` +
    `if (process.env.FAKE_REFUSE) { console.log(JSON.stringify({ status: 'refused', reason: 'preflight failed' })); process.exit(3); }\nconsole.log(JSON.stringify({ status: 'started', launch_id: 'L-1' }));\n`);
  chmodSync(fake, 0o755);
  Object.assign(process.env, { AB_CLAUDE_DISPATCH: 'on', AB_CLAUDE_DISPATCH_CMD: fake, ROWS_BACKEND_DIR: repo, AB_CLAUDE_DISPATCH_TASKS_DIR: join(dir, 'tasks'), AB_CI_PATTERNS: join(dir, 'patterns.json') });
  _resetCiPatterns();
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  delete process.env.FAKE_REFUSE;
  _resetCiPatterns();
});

test('on: a classified phpstan failure on an own PR goes to claude-launch with a standing push, no Engineer wake; the item is leased as dispatched', async () => {
  const e = board();
  const r = await e.pass(0);
  assert.deepEqual(r.dispatched, [ID]);
  assert.equal(e.dispatches().length, 0, 'Engineer was not woken');
  const [args] = launches();
  assert.deepEqual(args.slice(0, 2), ['--ticket', 'ROWS-7701']);
  assert.equal(args[3], join(dir, 'pr-2780'), 'the clean worktree on the PR branch');
  assert.deepEqual(args.slice(6), ['--pr', String(PR), '--bot', 'Engineer', '--then', 'standing-push:phpstan']);
  assert.match(readFileSync(args[5], 'utf8'), /^# Fix the failing check "phpstan" on rows-backend#2780 \(ROWS-7701\)/);
  const w = getWork(e.db, ID)!;
  assert.equal(w.state, 'assigned');
  assert.equal(w.attempts, 1);
  assert.deepEqual([JSON.parse(w.detail!).claude_dispatch_sha, JSON.parse(w.detail!).claude_launch_id], [HEAD, 'L-1']);
  // Still red after the lease and its backoff: the redispatch goes to Engineer, never a second launch.
  for (let m = 15; m <= 240; m += 15) await e.pass(m * MIN);
  assert.equal(launches().length, 1, 'one launch per head');
  assert.ok(e.dispatches().length >= 1, 'Engineer gets the redispatch');
});

test('off (the default) or a launcher refusal: Engineer is woken in the same pass, exactly as before', async () => {
  delete process.env.AB_CLAUDE_DISPATCH;
  const off = board();
  await off.pass(0);
  assert.equal(launches().length, 0);
  assert.equal(off.dispatches().length, 1);
  assert.match(off.dispatches()[0].text, /phpstan/);
  process.env.AB_CLAUDE_DISPATCH = 'on';
  process.env.FAKE_REFUSE = '1';
  const refused = board();
  const r = await refused.pass(0);
  assert.equal(launches().length, 1, 'tried once');
  assert.equal(refused.dispatches().length, 1, 'refused: Engineer handles it');
  assert.deepEqual(r.dispatched, [ID]);
  assert.equal(JSON.parse(getWork(refused.db, ID)!.detail!).claude_dispatch_sha, undefined);
});

test('no clean worktree on the branch: Engineer is woken; nothing is created or changed in the repo', async () => {
  writeFileSync(join(dir, 'pr-2780', 'dirty.txt'), 'uncommitted\n');
  const e = board();
  await e.pass(0);
  assert.equal(launches().length, 0);
  assert.equal(e.dispatches().length, 1);
  assert.ok(existsSync(join(dir, 'pr-2780', 'dirty.txt')), 'the worktree is untouched');
});
