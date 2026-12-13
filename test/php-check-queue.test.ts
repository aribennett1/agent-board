import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { phpCheckChipFor, phpCheckDbPath, readPhpCheckQueue, ticketOfBranch, withPhpCheckPrs, withPhpCheckRows } from '../src/php-check-queue.ts';
import { phpCheckChipLabel, phpCheckStripText } from '../ui/src/liveWork.ts';

// The php-check queue reader, its chips, and its place in the board payload. Synthetic data only; never the box's real queue.

const NOW = new Date('2026-12-13T03:50:00.000Z'); // 10:50 PM ET on Dec 12
const T = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
type Job = { branch: string; status: string; created?: string; started?: string | null; bot?: string };

function queueDb(jobs: Job[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'pcq-'));
  const path = join(dir, 'queue.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, branch TEXT NOT NULL, bot TEXT NOT NULL, checkout TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
    wake INTEGER NOT NULL DEFAULT 1, exit_code INTEGER, summary TEXT, delivery TEXT, log_path TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, fingerprint TEXT, skip_tests INTEGER NOT NULL DEFAULT 0)`);
  const ins = db.prepare('INSERT INTO jobs (branch, bot, checkout, status, created_at, started_at) VALUES (?, ?, ?, ?, ?, ?)');
  for (const j of jobs) ins.run(j.branch, j.bot ?? 'hook', '/w/x', j.status, j.created ?? T(30), j.started ?? null);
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

test('the strip and chip words', () => {
  const q = readPhpCheckQueue(PRS, queueDb(BASE));
  assert.equal(phpCheckStripText(q.jobs, NOW.getTime()), 'php-check: #2315 running (3m) · queued: #2025, ROWS-6810');
  assert.equal(phpCheckStripText(q.jobs.slice(1), NOW.getTime()), 'php-check: queued: #2025, ROWS-6810');
  assert.equal(phpCheckStripText(q.jobs.slice(0, 1), NOW.getTime()), 'php-check: #2315 running (3m)');
  assert.equal(phpCheckStripText([], NOW.getTime()), '');
  assert.equal(phpCheckChipLabel(q.jobs[0], NOW.getTime()), 'php-check: running since 10:47 PM');
  assert.equal(phpCheckChipLabel(q.jobs[1], NOW.getTime()), 'php-check: #1 in queue');
  assert.equal(phpCheckChipLabel(q.jobs[2], NOW.getTime()), 'php-check: #2 in queue');
});

test('a chip goes to the PR by number or branch and to a ticket row by key; rows with no job get none', () => {
  const q = readPhpCheckQueue(PRS, queueDb(BASE));
  assert.equal(phpCheckChipFor(q, { number: 2315 }, NOW)?.label, 'php-check: running since 10:47 PM');
  assert.equal(phpCheckChipFor(q, { number: 9, branch: 'ericb/ROWS-5900-second' }, NOW)?.label, 'php-check: #1 in queue');
  assert.equal(phpCheckChipFor(q, { ticket: 'ROWS-6810' }, NOW)?.label, 'php-check: #2 in queue');
  assert.equal(phpCheckChipFor(q, { number: 999, branch: 'other', ticket: 'ROWS-1' }, NOW), null);
  assert.equal(phpCheckChipFor(q, {}, NOW), null);
  const prs = withPhpCheckPrs([{ number: 2315, branch: 'ericb/ROWS-6001-first' }, { number: 7, branch: 'x' }], q, NOW);
  assert.equal(prs[0].php_check?.status, 'running');
  assert.equal(prs[1].php_check, undefined);
  const rows = withPhpCheckRows([
    { ref: '#2025', link: null }, { ref: 'ROWS-6810', link: null }, { ref: null, link: 'https://github.com/acme/app/pull/2315' }, { ref: '#5', link: null }, { ref: null, link: null },
  ], q, NOW);
  assert.deepEqual(rows.map((r) => r.php_check?.label ?? null), ['php-check: #1 in queue', 'php-check: #2 in queue', 'php-check: running since 10:47 PM', null, null]);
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
  assert.deepEqual(by, { 2315: 'php-check: running since 10:47 PM', 2025: 'php-check: #1 in queue', 5: null });
});

test('with nothing running or queued, or no queue file at all, the payload has no php_check_queue', () => {
  assert.equal('php_check_queue' in boardWith(queueDb([BASE[3]]), [mineRow(1, 'b')]), false);
  assert.equal('php_check_queue' in boardWith('/nonexistent/php-check.db', [mineRow(1, 'b')]), false);
});
