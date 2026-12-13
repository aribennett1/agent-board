import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { failureSummary, phpCheckChipFor, phpCheckDbPath, phpCheckStep, readFailureStreaks, readLogTail, readPhpCheckQueue, ticketOfBranch, withPhpCheckPrs, withPhpCheckRows } from '../src/php-check-queue.ts';
import { phpCheckChipLabel, phpCheckPhrase } from '../ui/src/liveWork.ts';

// The php-check queue reader, its chips, and its place in the board payload. Synthetic data only; never the box's real queue.

const NOW = new Date('2026-12-13T03:50:00.000Z'); // 10:50 PM ET on Dec 12
const T = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
type Job = { branch: string; status: string; created?: string; started?: string | null; bot?: string; summary?: string | null; log?: string };

function queueDb(jobs: Job[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'pcq-'));
  const path = join(dir, 'queue.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, branch TEXT NOT NULL, bot TEXT NOT NULL, checkout TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
    wake INTEGER NOT NULL DEFAULT 1, exit_code INTEGER, summary TEXT, delivery TEXT, log_path TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, fingerprint TEXT, skip_tests INTEGER NOT NULL DEFAULT 0)`);
  const ins = db.prepare('INSERT INTO jobs (branch, bot, checkout, status, created_at, started_at, summary, log_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const j of jobs) {
    let log: string | null = null;
    if (j.log !== undefined) { log = join(dir, `job-${jobs.indexOf(j)}.log`); writeFileSync(log, j.log); }
    ins.run(j.branch, j.bot ?? 'hook', '/w/x', j.status, j.created ?? T(30), j.started ?? null, j.summary ?? null, log);
  }
  db.close();
  return path;
}
const PRS = [{ number: 2315, branch: 'ericb/ROWS-6001-first' }, { number: 2025, branch: 'ericb/ROWS-5900-second' }];
const BASE: Job[] = [
  { branch: 'ericb/ROWS-6001-first', status: 'running', started: T(3) },
  { branch: 'ericb/ROWS-5900-second', status: 'queued', created: T(20) },
  { branch: 'ericb/ROWS-6810-refuse-dual-company-hourly-pay', status: 'queued', created: T(10) },
  { branch: 'ericb/ROWS-1-old', status: 'passed', started: T(90) },
  { branch: 'ericb/ROWS-2-old', status: 'failed', started: T(80) },
  { branch: 'ericb/ROWS-3-old', status: 'cancelled' },
];

test('reads only running and queued jobs, running first, then by id, with 1-based queue positions', () => {
  const q = readPhpCheckQueue(PRS, queueDb([...BASE.slice(1, 3), BASE[0], ...BASE.slice(3)]));
  assert.deepEqual(q.jobs.map((j) => [j.key, j.status, j.position]), [['#2315', 'running', null], ['#2025', 'queued', 1], ['ROWS-6810', 'queued', 2]]);
  assert.equal(q.jobs[0].since, T(3));
  assert.equal(q.jobs[1].since, T(20));
  assert.equal(q.jobs[0].pr, 2315);
  assert.equal(q.jobs[2].pr, null);
  assert.equal(q.jobs[2].ticket, 'ROWS-6810');
});

test('a branch with no open PR and no ticket key is named by the branch', () => {
  const q = readPhpCheckQueue([], queueDb([{ branch: 'scratch/lint-only', status: 'queued' }]));
  assert.equal(q.jobs[0].key, 'scratch/lint-only');
  assert.equal(q.jobs[0].ticket, null);
});

test('ticketOfBranch finds the key in the branch and ignores lookalikes', () => {
  assert.equal(ticketOfBranch('ericb/ROWS-6810-refuse-dual-company-hourly-pay'), 'ROWS-6810');
  assert.equal(ticketOfBranch('ROWS-12'), 'ROWS-12');
  assert.equal(ticketOfBranch('feature/rows-6810-lowercase'), null);
  assert.equal(ticketOfBranch('hotfix/XROWS-1y'), null);
});

test('never throws: no file, an empty file, a file that is not a database, a database with no jobs table, an unreadable file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pcq-bad-'));
  assert.deepEqual(readPhpCheckQueue(PRS, '/nonexistent/php-check.db'), { jobs: [] });
  writeFileSync(join(dir, 'empty.db'), '');
  assert.deepEqual(readPhpCheckQueue(PRS, join(dir, 'empty.db')), { jobs: [] });
  writeFileSync(join(dir, 'junk.db'), 'this is not sqlite at all, not even close');
  assert.deepEqual(readPhpCheckQueue(PRS, join(dir, 'junk.db')), { jobs: [] });
  const other = join(dir, 'other.db');
  const o = new DatabaseSync(other); o.exec('CREATE TABLE things (a)'); o.close();
  assert.deepEqual(readPhpCheckQueue(PRS, other), { jobs: [] });
  mkdirSync(join(dir, 'a-directory.db'));
  assert.deepEqual(readPhpCheckQueue(PRS, join(dir, 'a-directory.db')), { jobs: [] });
  const locked = queueDb(BASE); chmodSync(locked, 0o000);
  assert.doesNotThrow(() => readPhpCheckQueue(PRS, locked));
});

test('opens the queue read-only: a read leaves the file byte for byte as it was', async () => {
  const { readFileSync } = await import('node:fs');
  const path = queueDb(BASE);
  const before = readFileSync(path);
  readPhpCheckQueue(PRS, path);
  assert.ok(before.equals(readFileSync(path)));
});

test('a row with an odd value is skipped, not fatal', () => {
  const path = queueDb(BASE);
  const db = new DatabaseSync(path);
  db.exec("INSERT INTO jobs (branch, bot, checkout, status, created_at, started_at) VALUES ('ericb/ROWS-77-x', 'hook', '/w', 'queued', 'not a date', NULL)");
  db.close();
  const q = readPhpCheckQueue(PRS, path);
  assert.equal(q.jobs.length, 4);
  assert.equal(q.jobs[3].since, null);
  assert.equal(q.jobs[3].position, 3);
});

test('the database path: PHP_CHECK_DB, else beside the board database, else the box default', () => {
  assert.equal(phpCheckDbPath({ PHP_CHECK_DB: '/x/q.db', AGENT_BOARD_DB: '/b/board.db' }), '/x/q.db');
  assert.equal(phpCheckDbPath({ AGENT_BOARD_DB: '/b/board.db' }), '/b/php-check/queue.db');
  assert.equal(phpCheckDbPath({}), '/workspace/agent-board-data/php-check/queue.db');
});

test('the chip and box words: a running job counts from started_at, a queued one its wait from created_at', () => {
  const q = readPhpCheckQueue(PRS, queueDb(BASE));
  assert.deepEqual(q.jobs.map((j) => [j.created_at, j.started_at]), [[T(30), T(3)], [T(20), null], [T(10), null]]);
  assert.equal(phpCheckChipLabel(q.jobs[0], NOW.getTime()), 'php-check: running 3m');
  assert.equal(phpCheckChipLabel(q.jobs[1], NOW.getTime()), 'php-check: #1 in queue (20m)');
  assert.equal(phpCheckChipLabel(q.jobs[2], NOW.getTime() + 60_000), 'php-check: #2 in queue (11m)');
  assert.equal(phpCheckChipLabel({ ...q.jobs[0], step: 'tests 4/8 files, 210 passed' }, NOW.getTime()), 'php-check: tests 4/8 files, 210 passed (3m)');
  assert.equal(phpCheckPhrase(q.jobs[0], NOW.getTime()), 'running 3m');
  assert.equal(phpCheckPhrase({ ...q.jobs[0], step: 'phpstan' }, NOW.getTime()), 'phpstan · 3m');
  assert.equal(phpCheckPhrase(q.jobs[2], NOW.getTime()), '#2, waiting 10m');
});

const E = String.fromCharCode(27);
const HEAD = 'php-check job 7 branch=b bot=hook checkout=/w started 2026-12-13T03:49:14.078Z\nbase origin/dev; 3 changed files\n  app/A.php\n';
const PINT = '===== 1/3 pint (21 file(s)) =====\n$ php vendor/bin/pint app/A.php\n  .....\n';
const STAN = PINT + '[exit 0 after 4s]\n===== 2/3 phpstan (12 file(s) in app/) =====\n$ php vendor/bin/phpstan analyse --no-progress\n';
const TESTS = STAN + '[exit 1 after 22s]\n===== 3/3 tests (8 file(s)) =====\n$ php artisan test:modified a b\nFound 8 modified test file(s):\n  - tests/A.php\n'
  + '  ' + E + '[90mTests:' + E + '[39m    ' + E + '[32;1m69 passed' + E + '[39;22m' + E + '[90m (415 assertions)' + E + '[39m\nRun PASSED for tests/A.php (44.47s)\n'
  + '  ' + E + '[90mTests:' + E + '[39m    ' + E + '[31;1m1 failed' + E + '[39;22m, ' + E + '[32;1m60 passed' + E + '[39;22m (286 assertions)\nRun FAILED for tests/B.php (15.39s)\n'
  + '  ' + E + '[90;1m.' + E + '[39;22m' + E + '[90;1m.' + E + '[39;22m\n';

test('the step a running job is on, from the php-check log: setup, pint, phpstan, then tests with files done and tests passed / failed', () => {
  assert.equal(phpCheckStep(''), null);
  assert.equal(phpCheckStep(HEAD), null);
  assert.equal(phpCheckStep(HEAD + PINT), 'pint');
  assert.equal(phpCheckStep(HEAD + STAN), 'phpstan');
  assert.equal(phpCheckStep(HEAD + STAN.replace('===== 2/3 phpstan', '===== 2/3 phpstan') + '[exit 0 after 3s]\n'), 'phpstan');
  assert.equal(phpCheckStep(HEAD + TESTS), 'tests 2/8 files, 129 passed, 1 failed');
  assert.equal(phpCheckStep(HEAD + STAN + '===== 3/3 tests (5 file(s)) =====\n$ php artisan test:modified\n'), 'tests 0/5 files');
  assert.equal(phpCheckStep('===== 3/3 tests (3 file(s)) =====\nskipped (merge commit: --skip-tests)\n'), 'tests 0/3 files');
});

test('a running job carries its step from its log_path; a queued job, a missing log or an unreadable one carry none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pcq-log-'));
  const log = join(dir, '1.log');
  writeFileSync(log, HEAD + TESTS);
  const path = queueDb([{ branch: 'ericb/ROWS-6001-first', status: 'running', started: T(2) }, { branch: 'ericb/ROWS-5900-second', status: 'queued', created: T(6) }]);
  const db = new DatabaseSync(path);
  db.prepare('UPDATE jobs SET log_path = ?').run(log);
  db.close();
  const q = readPhpCheckQueue(PRS, path);
  assert.deepEqual(q.jobs.map((j) => j.step), ['tests 2/8 files, 129 passed, 1 failed', null]);
  assert.equal(phpCheckChipFor(q, { number: 2315 }, NOW)?.label, 'php-check: tests 2/8 files, 129 passed, 1 failed (2m)');
  assert.equal(phpCheckChipFor(q, { number: 2025 }, NOW)?.label, 'php-check: #1 in queue (6m)');
  assert.equal(readLogTail(join(dir, 'missing.log')), '');
  assert.equal(readLogTail(log, 10).length, 10);
  const db2 = new DatabaseSync(path); db2.prepare("UPDATE jobs SET log_path = '/nonexistent/x.log'").run(); db2.close();
  assert.equal(readPhpCheckQueue(PRS, path).jobs[0].step, null);
});

test('a chip goes to the PR by number or branch and to a ticket row by key; rows with no job get none', () => {
  const q = readPhpCheckQueue(PRS, queueDb(BASE));
  assert.equal(phpCheckChipFor(q, { number: 2315 }, NOW)?.label, 'php-check: running 3m');
  assert.equal(phpCheckChipFor(q, { number: 9, branch: 'ericb/ROWS-5900-second' }, NOW)?.label, 'php-check: #1 in queue (20m)');
  assert.equal(phpCheckChipFor(q, { ticket: 'ROWS-6810' }, NOW)?.label, 'php-check: #2 in queue (10m)');
  assert.equal(phpCheckChipFor(q, { number: 999, branch: 'other', ticket: 'ROWS-1' }, NOW), null);
  assert.equal(phpCheckChipFor(q, {}, NOW), null);
  const prs = withPhpCheckPrs([{ number: 2315, branch: 'ericb/ROWS-6001-first' }, { number: 7, branch: 'x' }], q, NOW);
  assert.equal(prs[0].php_check?.status, 'running');
  assert.equal(prs[1].php_check, undefined);
  const rows = withPhpCheckRows([
    { ref: '#2025', link: null }, { ref: 'ROWS-6810', link: null }, { ref: null, link: 'https://github.com/acme/app/pull/2315' }, { ref: '#5', link: null }, { ref: null, link: null },
  ], q, NOW);
  assert.deepEqual(rows.map((r) => r.php_check?.label ?? null), ['php-check: #1 in queue (20m)', 'php-check: #2 in queue (10m)', 'php-check: running 3m', null, null]);
});

test('a PR with a running job and a PR with only a queued job each get their own chip; a running job beats a queued one on the same PR', () => {
  const q = readPhpCheckQueue(PRS, queueDb([{ branch: 'ericb/ROWS-5900-second', status: 'queued', created: T(9) }, { branch: 'ericb/ROWS-5900-second', status: 'running', started: T(1) }]));
  assert.equal(phpCheckChipFor(q, { number: 2025 }, NOW)?.status, 'running');
});

function boardWith(jobsDb: string, mine: unknown[]) {
  const prev = process.env.PHP_CHECK_DB;
  process.env.PHP_CHECK_DB = jobsDb;
  try {
    const db = open(':memory:');
    db.prepare("INSERT OR REPLACE INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ github: { ok: true }, mine, others: [], tickets: [] }), NOW.toISOString());
    return boardFeed(db, undefined, NOW);
  } finally { if (prev === undefined) delete process.env.PHP_CHECK_DB; else process.env.PHP_CHECK_DB = prev; }
}
const mineRow = (n: number, branch: string) => ({ repo: 'app', repo_full: 'acme/app', number: n, title: `Change ${n}`, link: `https://github.com/acme/app/pull/${n}`, state: 'ready', ci: 'passing', branch, base: 'main', head_sha: 'aaa1111', updated_at: T(600), checks: { passed: 1, failed: 0, pending: 0, failing: [] }, unresolved_count: 0, mergeable: 'MERGEABLE' });

test('the board payload carries php_check_queue and the My PRs chips; a PR with no job has none', () => {
  const b = boardWith(queueDb(BASE), [mineRow(2315, 'ericb/ROWS-6001-first'), mineRow(2025, 'ericb/ROWS-5900-second'), mineRow(5, 'ericb/ROWS-5-idle')]);
  assert.deepEqual(b.php_check_queue.jobs.map((j: { key: string }) => j.key), ['#2315', '#2025', 'ROWS-6810']);
  const by = Object.fromEntries(b.glance.mine.map((p: { number: number; php_check?: { label: string } }) => [p.number, p.php_check?.label ?? null]));
  assert.deepEqual(by, { 2315: 'php-check: running 3m', 2025: 'php-check: #1 in queue (20m)', 5: null });
});

test('with nothing running or queued, or no queue file at all, the payload has no php_check_queue', () => {
  assert.equal('php_check_queue' in boardWith(queueDb([BASE[3]]), [mineRow(1, 'b')]), false);
  assert.equal('php_check_queue' in boardWith('/nonexistent/php-check.db', [mineRow(1, 'b')]), false);
});

// Why a branch is taking long (Eric t1287u): its failed php-check jobs in a row since the last pass, and the last failure's one line.
const B = 'ericb/ROWS-6810-refuse-dual-company-hourly-pay';
const FAIL = 'pint: 0 files fixed | phpstan: 1 error (12 files) | tests: failed (8 files, exit 1) [base origin/dev (git config branch.x.eric-base)]';
const failed = (min: number, summary: string | null = FAIL, o: Partial<Job> = {}): Job => ({ branch: B, status: 'failed', created: T(min), summary, ...o });

test('counts the failed jobs in a row since the last pass, and a pass resets the streak', () => {
  const db = queueDb([failed(200), { branch: B, status: 'passed', created: T(150) }, failed(120), failed(90), failed(60)]);
  const s = readFailureStreaks(db, NOW);
  assert.equal(s.get(B)?.fails, 3);
  const passedLast = queueDb([failed(120), failed(90), { branch: B, status: 'passed', created: T(30) }]);
  assert.equal(readFailureStreaks(passedLast, NOW).has(B), false);
});

test('only the last 4 hours count, a cancelled job neither counts nor resets, and each branch has its own streak', () => {
  const db = queueDb([failed(300), failed(250), failed(100), { branch: B, status: 'cancelled', created: T(80) }, failed(60), { branch: 'ericb/ROWS-1-other', status: 'failed', created: T(10), summary: 'phpstan: 2 errors' }]);
  const s = readFailureStreaks(db, NOW);
  assert.equal(s.get(B)?.fails, 2);
  assert.equal(s.get('ericb/ROWS-1-other')?.fails, 1);
  assert.equal(s.get('ericb/ROWS-1-other')?.last_failure, 'phpstan: 2 errors');
});

test('last_failure is the latest failed job\'s line without the [base ...] note; the log\'s RESULT: FAILED: line stands in when the summary is empty', () => {
  const s = readFailureStreaks(queueDb([failed(90, 'pint: 9 files fixed | tests: failed'), failed(60)]), NOW);
  assert.equal(s.get(B)?.last_failure, 'pint: 0 files fixed | phpstan: 1 error (12 files) | tests: failed (8 files, exit 1)');
  const log = 'noise\n\x1b[31mRun FAILED for x\x1b[0m\n[exit 1 after 265s]\n\nRESULT: FAILED: pint: 0 files fixed | phpstan: 0 errors (12 files) | tests: failed (8 files, exit 1) [base origin/dev]\nwake: skipped\n';
  const fromLog = readFailureStreaks(queueDb([failed(60, null, { log })]), NOW);
  assert.equal(fromLog.get(B)?.last_failure, 'pint: 0 files fixed | phpstan: 0 errors (12 files) | tests: failed (8 files, exit 1)');
  assert.equal(failureSummary(null, 'RESULT: FAILED: tests: failed\nRESULT: FAILED: phpstan: 3 errors'), 'phpstan: 3 errors');
  assert.equal(failureSummary('FAILED: pint: 1', ''), 'pint: 1');
  assert.equal(failureSummary(null, ''), null);
  assert.equal(failureSummary('x'.repeat(500)), 'x'.repeat(200));
});

test('the failure read never throws: no file, a missing log, a garbage file', () => {
  assert.equal(readFailureStreaks('/nonexistent/queue.db', NOW).size, 0);
  const noLog = readFailureStreaks(queueDb([failed(60, null)]), NOW);
  assert.deepEqual(noLog.get(B), { fails: 1, last_failure: null });
  const dir = mkdtempSync(join(tmpdir(), 'pcq-bad-'));
  const bad = join(dir, 'queue.db');
  writeFileSync(bad, 'not a database');
  assert.equal(readFailureStreaks(bad, NOW).size, 0);
  assert.deepEqual(readPhpCheckQueue([], bad, NOW), { jobs: [] });
  assert.equal(readFailureStreaks(queueDb([failed(60, null, { log: 'x' })]), NOW).get(B)?.last_failure, null);
});

test('the failure count and last failure ride on the jobs and on a history for branches with no job right now', () => {
  const db = queueDb([
    failed(100), failed(80), failed(60),
    { branch: B, status: 'running', created: T(5), started: T(3) },
    { branch: 'ericb/ROWS-5900-second', status: 'failed', created: T(20), summary: 'tests: failed (2 files, exit 1)' },
  ]);
  const q = readPhpCheckQueue(PRS, db, NOW);
  assert.equal(q.jobs.length, 1);
  assert.equal(q.jobs[0].recent_failures, 3);
  assert.equal(q.jobs[0].last_failure, 'pint: 0 files fixed | phpstan: 1 error (12 files) | tests: failed (8 files, exit 1)');
  const h = Object.fromEntries((q.history ?? []).map((x) => [x.branch, x]));
  assert.equal(h[B].recent_failures, 3);
  assert.equal(h[B].ticket, 'ROWS-6810');
  assert.equal(h['ericb/ROWS-5900-second'].pr, 2025);
  assert.equal(h['ericb/ROWS-5900-second'].last_failure, 'tests: failed (2 files, exit 1)');
  assert.equal(readPhpCheckQueue(PRS, queueDb([{ branch: B, status: 'queued' }]), NOW).history, undefined);
  assert.equal(readPhpCheckQueue(PRS, queueDb([{ branch: B, status: 'queued' }]), NOW).jobs[0].recent_failures, 0);
});

test('a branch that only has recent failures (no job now) still reaches the payload, in php_check_queue.history', () => {
  const b = boardWith(queueDb([failed(90), failed(60)]), [mineRow(1, 'b')]);
  assert.deepEqual(b.php_check_queue.jobs, []);
  assert.deepEqual(b.php_check_queue.history.map((h: { ticket: string; recent_failures: number }) => [h.ticket, h.recent_failures]), [['ROWS-6810', 2]]);
});
