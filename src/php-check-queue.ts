import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { phpCheckChipLabel } from '../ui/src/liveWork.ts';
import type { PhpCheckChip, PhpCheckJob, PhpCheckQueue } from '../ui/src/phpCheck.ts';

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

type Row = { id: number; branch: string; bot: string; status: string; created_at: string | null; started_at: string | null };

/** "ROWS-6810" from a branch like "ericb/ROWS-6810-refuse-dual-company-hourly-pay"; null when it names none. */
export const ticketOfBranch = (branch: string): string | null => /(?:^|[^A-Za-z0-9])([A-Z][A-Z0-9]+-\d+)(?![A-Za-z0-9])/.exec(branch)?.[1] ?? null;

type OpenPr = { number: number; branch?: string | null };

/** The jobs, mapped to PRs by the open PRs' head branches. [] when the queue cannot be read. */
export function readPhpCheckQueue(prs: readonly OpenPr[] = [], dbPath: string = phpCheckDbPath()): PhpCheckQueue {
  let rows: Row[] = [];
  try {
    if (!existsSync(dbPath)) return { jobs: [] };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      rows = db.prepare("SELECT id, branch, bot, status, created_at, started_at FROM jobs WHERE status IN ('running', 'queued') ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, id ASC").all() as Row[];
    } finally { db.close(); }
  } catch { return { jobs: [] }; }
  const byBranch = new Map<string, number>();
  for (const p of prs) if (p.branch && Number.isInteger(p.number)) byBranch.set(p.branch, p.number);
  let place = 0;
  const jobs: PhpCheckJob[] = [];
  for (const r of rows) {
    if (typeof r.branch !== 'string' || (r.status !== 'running' && r.status !== 'queued')) continue;
    const pr = byBranch.get(r.branch) ?? null;
    const ticket = ticketOfBranch(r.branch);
    const at = r.status === 'running' ? r.started_at : r.created_at;
    jobs.push({
      id: Number(r.id), status: r.status, key: pr !== null ? `#${pr}` : ticket ?? r.branch, pr, ticket, branch: r.branch, bot: String(r.bot ?? ''),
      since: typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : null, position: r.status === 'queued' ? ++place : null,
    });
  }
  return { jobs };
}

/** What identifies a row: a PR number, a branch, a ticket key. */
export type PhpCheckTarget = { number?: number | null; branch?: string | null; ticket?: string | null };

/** The chip for one row: its running job, else its first queued one; null when no job is on it. A PR matches by number or branch, a ticket by key. */
export function phpCheckChipFor(q: PhpCheckQueue, t: PhpCheckTarget, now: Date = new Date()): PhpCheckChip | null {
  const j = q.jobs.find((x) => (t.number != null && x.pr === t.number) || (!!t.branch && x.branch === t.branch) || (!!t.ticket && x.ticket === t.ticket));
  return j ? { status: j.status, label: phpCheckChipLabel(j, now.getTime()), position: j.position, since: j.since } : null;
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
