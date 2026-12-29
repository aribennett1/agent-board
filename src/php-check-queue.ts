import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { phpCheckChipLabel } from '../ui/src/liveWork.ts';
import { phpCheckProgressStep, type PhpCheckChip, type PhpCheckHistory, type PhpCheckJob, type PhpCheckProgress, type PhpCheckQueue } from '../ui/src/phpCheck.ts';

// The box's php-check queue, read on each board read and only ever read: <board dir>/php-check/queue.db, table jobs (id, branch, bot,
// checkout, status queued|running|passed|failed|cancelled, created_at, started_at). Running jobs first, then queued ones in id order.
// It never throws: no file, a locked or unreadable file, or an odd row all mean "nothing to show", so the board always renders.

export const DEFAULT_PHP_CHECK_DB = '/workspace/agent-board-data/php-check/queue.db';

/** PHP_CHECK_DB, else php-check/queue.db beside the board database, else the box's default. */
export function phpCheckDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const own = env.PHP_CHECK_DB?.trim();
  if (own) return own;
  const board = env.AGENT_BOARD_DB?.trim();
  return board ? join(dirname(resolve(board)), 'php-check', 'queue.db') : DEFAULT_PHP_CHECK_DB;
}

/** How far back a failure streak looks, by a job's created_at. */
export const FAILURE_WINDOW_MS = 4 * 60 * 60_000;
const FAILURE_LOG_TAIL_BYTES = 16 * 1024;
const FAILURE_MAX_CHARS = 200;

type Row = { id: number; branch: string; bot: string; status: string; created_at: string | null; started_at: string | null; log_path: string | null; progress?: string | null };

/** The runner's slots (eric-skills php-check PHP_CHECK_SLOTS, default 4). */
export const phpCheckSlotCount = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number(env.PHP_CHECK_SLOTS ?? 4); return Number.isInteger(n) && n >= 1 ? Math.min(n, 4) : 4; };
const parseProgress = (v: unknown): PhpCheckProgress | null => { if (typeof v !== 'string' || !v) return null; try { const p = JSON.parse(v); return p && typeof p === 'object' ? p as PhpCheckProgress : null; } catch { return null; } };

/** "ROWS-6810" from a branch like "ericb/ROWS-6810-refuse-dual-company-hourly-pay"; null when it names none. */
export const ticketOfBranch = (branch: string): string | null => /(?:^|[^A-Za-z0-9])([A-Z][A-Z0-9]+-\d+)(?![A-Za-z0-9])/.exec(branch)?.[1] ?? null;

type OpenPr = { number: number; branch?: string | null };

/** How much of a log's end a board read looks at. */
export const LOG_TAIL_BYTES = 512 * 1024;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** The last LOG_TAIL_BYTES of a file, read-only; '' when it cannot be read. */
export function readLogTail(path: string, max: number = LOG_TAIL_BYTES): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } catch { return ''; } finally { if (fd !== null) try { closeSync(fd); } catch { /* closed */ } }
}

/**
 * A running job's step from its log (eric-skills ops/php-check prints "===== 2/3 phpstan (12 file(s) in app/) =====" before each step).
 * pint and phpstan print no running count, so they are just named. For tests the header gives the file count ("Found 8 modified test
 * file(s)" when present), each finished file prints "Run <RESULT> for <file>", and each file's Pest summary prints "Tests: 1 failed, 60 passed":
 * "tests 3/8 files, 270 passed, 1 failed". null before the first step (setup) or for an empty log.
 */
export function phpCheckStep(log: string): string | null {
  const lines = log.replace(ANSI, '').split(/\r?\n/);
  let at = -1;
  let m: RegExpExecArray | null = null;
  for (let i = lines.length - 1; i >= 0 && at < 0; i--) if ((m = /^=====\s*\d+\/\d+\s+([a-z][\w-]*)(?:\s+\((\d+)\s+file)?/i.exec(lines[i]))) at = i;
  if (at < 0 || !m) return null;
  const step = m[1].toLowerCase();
  if (step !== 'tests') return step;
  const rest = lines.slice(at + 1);
  const found = rest.map((l) => /^Found (\d+) modified test file/.exec(l)).find(Boolean);
  const total = found ? Number(found[1]) : m[2] ? Number(m[2]) : null;
  const done = rest.filter((l) => /^Run \S+ for /.test(l)).length;
  let passed = 0;
  let failed = 0;
  for (const l of rest) {
    const t = /^\s*Tests:\s+(.*)$/.exec(l);
    if (!t) continue;
    passed += Number(/(\d+) passed/.exec(t[1])?.[1] ?? 0);
    failed += Number(/(\d+) failed/.exec(t[1])?.[1] ?? 0);
  }
  return [`tests ${done}/${total ?? '?'} files`, ...(passed ? [`${passed} passed`] : []), ...(failed ? [`${failed} failed`] : [])].join(', ');
}

/**
 * One line for a failed job: its summary column ("pint: 0 files fixed | phpstan: 1 error (12 files) | tests: failed (8 files, exit 1)"), else the
 * last "RESULT: FAILED: ..." line of its log tail. The "[base origin/dev ...]" note at the end and a leading "FAILED:" are dropped. null when neither says anything.
 */
export function failureSummary(summary: unknown, logTail: string = ''): string | null {
  const fromLog = [...logTail.replace(ANSI, '').matchAll(/^RESULT:\s*FAILED:?\s*(.*)$/gm)].pop()?.[1] ?? '';
  const raw = typeof summary === 'string' && summary.trim() ? summary : fromLog;
  const t = raw.replace(/^\s*(?:RESULT:\s*)?FAILED:?\s*/i, '').replace(/\s*\[(?:base|scope) [^\]]*\]\s*$/, '').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, FAILURE_MAX_CHARS) : null;
}

type Finished = { id: number; branch: string; status: string; summary: string | null; log_path: string | null };

/**
 * Per branch, the failed jobs in a row since its last pass, among jobs created in the last 4 hours (a pass resets the streak; a cancelled job
 * neither counts nor resets), with the latest failure's one line. Only branches with at least one failure appear. Never throws.
 * (Timeouts on one branch for the work ledger: phpCheckTimeout below.)
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { mkdtempSync } from 'node:fs'
 * import { tmpdir } from 'node:os'
 * import { join } from 'node:path'
 * import { readFailureStreaks } from './php-check-queue.ts'
 * const path = join(mkdtempSync(join(tmpdir(), 'phpq-')), 'queue.db')
 * const q = new DatabaseSync(path)
 * q.exec('CREATE TABLE jobs (id INTEGER PRIMARY KEY, branch TEXT, status TEXT, summary TEXT, log_path TEXT, created_at TEXT)')
 * const add = q.prepare('INSERT INTO jobs (id, branch, status, summary, created_at) VALUES (?, ?, ?, ?, ?)')
 * add.run(1, 'ericb/a', 'passed', null, '2026-12-29T15:00:00Z')
 * add.run(2, 'ericb/a', 'failed', 'tests: failed (2 files, exit 1)', '2026-12-29T15:10:00Z')
 * add.run(3, 'ericb/a', 'failed', 'FAILED: tests: timed out (194 files) [base origin/dev abc]', '2026-12-29T15:20:00Z')
 * add.run(4, 'ericb/b', 'passed', null, '2026-12-29T15:20:00Z')
 * q.close()
 * const s = readFailureStreaks(path, new Date('2026-12-29T16:00:00Z'))
 * assert.deepEqual(s.get('ericb/a'), { fails: 2, last_failure: 'tests: timed out (194 files)' })
 * assert.equal(s.has('ericb/b'), false)
 * ```
 */
export function readFailureStreaks(dbPath: string = phpCheckDbPath(), now: Date = new Date()): Map<string, { fails: number; last_failure: string | null }> {
  const out = new Map<string, { fails: number; last_failure: string | null }>();
  try {
    if (!existsSync(dbPath)) return out;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    let rows: Finished[] = [];
    try {
      rows = db.prepare("SELECT id, branch, status, summary, log_path FROM jobs WHERE status IN ('passed', 'failed') AND created_at >= ? ORDER BY id DESC LIMIT 5000").all(new Date(now.getTime() - FAILURE_WINDOW_MS).toISOString()) as Finished[];
    } finally { db.close(); }
    const ended = new Set<string>();
    for (const r of rows) {
      if (typeof r.branch !== 'string' || ended.has(r.branch)) continue;
      if (r.status === 'passed') { ended.add(r.branch); continue; }
      const cur = out.get(r.branch);
      if (cur) { cur.fails++; continue; }
      const log = typeof r.summary === 'string' && r.summary.trim() ? '' : typeof r.log_path === 'string' && r.log_path ? readLogTail(r.log_path, FAILURE_LOG_TAIL_BYTES) : '';
      out.set(r.branch, { fails: 1, last_failure: failureSummary(r.summary, log) });
    }
  } catch { /* nothing to show */ }
  return out;
}

/** The jobs, mapped to PRs by the open PRs' head branches, and each branch's recent failures. { jobs: [] } when the queue cannot be read. */
export function readPhpCheckQueue(prs: readonly OpenPr[] = [], dbPath: string = phpCheckDbPath(), now: Date = new Date()): PhpCheckQueue {
  let rows: Row[] = [];
  try {
    if (!existsSync(dbPath)) return { jobs: [] };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      rows = db.prepare("SELECT * FROM jobs WHERE status IN ('running', 'queued') ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, id ASC").all() as Row[];
    } finally { db.close(); }
  } catch { return { jobs: [] }; }
  const streaks = readFailureStreaks(dbPath, now);
  const byBranch = new Map<string, number>();
  for (const p of prs) if (p.branch && Number.isInteger(p.number)) byBranch.set(p.branch, p.number);
  let place = 0;
  const jobs: PhpCheckJob[] = [];
  for (const r of rows) {
    if (typeof r.branch !== 'string' || (r.status !== 'running' && r.status !== 'queued')) continue;
    const pr = byBranch.get(r.branch) ?? null;
    const ticket = ticketOfBranch(r.branch);
    const iso = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
    const created_at = iso(r.created_at);
    const started_at = iso(r.started_at);
    const progress = parseProgress(r.progress);
    const step = r.status !== 'running' ? null : phpCheckProgressStep(progress, now.getTime()) ?? (typeof r.log_path === 'string' && r.log_path ? phpCheckStep(readLogTail(r.log_path)) : null);
    jobs.push({
      id: Number(r.id), status: r.status, key: pr !== null ? `#${pr}` : ticket ?? r.branch, pr, ticket, branch: r.branch, bot: String(r.bot ?? ''),
      since: r.status === 'running' ? started_at : created_at, created_at, started_at, step, position: r.status === 'queued' ? ++place : null,
      recent_failures: streaks.get(r.branch)?.fails ?? 0, last_failure: streaks.get(r.branch)?.last_failure ?? null, ...(progress ? { progress } : {}),
    });
  }
  const history: PhpCheckHistory[] = [...streaks].map(([branch, s]) => ({
    branch, pr: byBranch.get(branch) ?? null, ticket: ticketOfBranch(branch), recent_failures: s.fails, last_failure: s.last_failure,
  }));
  return { jobs, ...(history.length ? { history } : {}), ...(jobs.length ? { slots: { configured: phpCheckSlotCount(), occupied: jobs.filter((j) => j.status === 'running').length } } : {}) };
}

/** Branches with a php-check job queued or running: their owner gets a php_check.done wake when it ends, so the work ledger never dispatches on top
 * of one (a pending continuation). Empty when the queue cannot be read. */
export function phpCheckActiveBranches(dbPath: string = phpCheckDbPath()): Set<string> {
  try {
    if (!existsSync(dbPath)) return new Set();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return new Set((db.prepare("SELECT DISTINCT branch FROM jobs WHERE status IN ('queued', 'running')").all() as { branch: string }[]).map((r) => String(r.branch))); } finally { db.close(); }
  } catch { return new Set(); }
}

/** A php-check job that ran out of time (result_class 'timeout' or exit 124). */
export type PhpCheckTimeout = { job: number; at: string; summary: string | null; origin: string | null };

/**
 * The latest php-check job on `branch` that timed out (result_class 'timeout' or exit_code 124) and finished after `since` (ISO), any origin
 * (the pre-commit hook's jobs have bot 'hook' and wake nobody, so the work ledger records these itself, GB-337). Read-only; null when there is
 * none, or the queue (or its result_class / exit_code / finished_at columns) cannot be read.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { mkdtempSync } from 'node:fs'
 * import { tmpdir } from 'node:os'
 * import { join } from 'node:path'
 * import { phpCheckTimeout } from './php-check-queue.ts'
 * const path = join(mkdtempSync(join(tmpdir(), 'phpq-')), 'queue.db')
 * const q = new DatabaseSync(path)
 * q.exec('CREATE TABLE jobs (id INTEGER PRIMARY KEY, branch TEXT, status TEXT, exit_code INTEGER, summary TEXT, result_class TEXT, origin TEXT, finished_at TEXT)')
 * q.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(2586, 'ericb/x', 'failed', 124, 'tests: timed out (194 files)', 'timeout', 'pre_commit', '2026-12-29T15:40:00Z')
 * q.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(2587, 'ericb/x', 'failed', 124, 'tests: timed out (194 files)', null, 'pre_commit', '2026-12-29T15:46:00Z')
 * q.close()
 * assert.deepEqual(phpCheckTimeout('ericb/x', '2026-12-29T00:00:00Z', path), { job: 2587, at: '2026-12-29T15:46:00Z', summary: 'tests: timed out (194 files)', origin: 'pre_commit' })
 * assert.equal(phpCheckTimeout('ericb/x', '2026-12-29T16:00:00Z', path), null)
 * assert.equal(phpCheckTimeout('ericb/other', '2026-12-29T00:00:00Z', path), null)
 * ```
 */
export function phpCheckTimeout(branch: string, since: string, dbPath: string = phpCheckDbPath()): PhpCheckTimeout | null {
  try {
    if (!branch || !existsSync(dbPath)) return null;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const r = db.prepare("SELECT id, finished_at, summary, origin FROM jobs WHERE branch = ? AND (result_class = 'timeout' OR exit_code = 124) AND finished_at > ? ORDER BY finished_at DESC, id DESC LIMIT 1")
        .get(branch, since) as { id: number; finished_at: string; summary: string | null; origin: string | null } | undefined;
      return r ? { job: Number(r.id), at: String(r.finished_at), summary: typeof r.summary === 'string' ? r.summary : null, origin: typeof r.origin === 'string' ? r.origin : null } : null;
    } finally { db.close(); }
  } catch { return null; }
}

/** What identifies a row: a PR number, a branch, a ticket key. */
export type PhpCheckTarget = { number?: number | null; branch?: string | null; ticket?: string | null };

/** The chip for one row: its running job, else its first queued one; null when no job is on it. A PR matches by number or branch, a ticket by key. */
export function phpCheckChipFor(q: PhpCheckQueue, t: PhpCheckTarget, now: Date = new Date()): PhpCheckChip | null {
  const j = q.jobs.find((x) => (t.number != null && x.pr === t.number) || (!!t.branch && x.branch === t.branch) || (!!t.ticket && x.ticket === t.ticket));
  return j ? { status: j.status, label: phpCheckChipLabel(j, now.getTime()), position: j.position, since: j.since, step: j.step } : null;
}

type Row2 = { ref?: string | null; link?: string | null; php_check?: PhpCheckChip };
/** In flight rows with their chip: a row names a PR by "#N" (or its pull link) and a ticket by its key. */
export function withPhpCheckRows<T extends Row2>(rows: readonly T[], q: PhpCheckQueue, now: Date = new Date()): (T & { php_check?: PhpCheckChip })[] {
  if (!q.jobs.length) return rows as T[];
  return rows.map((r) => {
    const n = /^#(\d+)$/.exec(r.ref ?? '')?.[1] ?? /\/pull\/(\d+)/.exec(r.link ?? '')?.[1];
    const chip = phpCheckChipFor(q, { number: n ? Number(n) : null, ticket: r.ref && !n ? ticketOfBranch(r.ref) : null }, now);
    return chip ? { ...r, php_check: chip } : r;
  });
}

/** My PRs rows with their chip, by PR number or head branch. */
export function withPhpCheckPrs<T extends { number?: unknown; branch?: unknown }>(prs: readonly T[], q: PhpCheckQueue, now: Date = new Date()): (T & { php_check?: PhpCheckChip })[] {
  if (!q.jobs.length) return prs as T[];
  return prs.map((p) => {
    const chip = phpCheckChipFor(q, { number: Number(p.number), branch: typeof p.branch === 'string' ? p.branch : null }, now);
    return chip ? { ...p, php_check: chip } : p;
  });
}
