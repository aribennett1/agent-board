import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BoxqJob, BoxqQueue } from '../ui/src/boxqTypes.ts';

// The box's boxq queue (eric-skills ops/boxq, Eric t1465u, Dec 21 2026), read on each board read and only ever read: <board dir>/boxq.db, table jobs
// (id, bot, label, cmd JSON, priority, weight, status queued|running|done|failed|timed_out|cancelled|interrupted, created_at, started_at, wait_reason).
// Running jobs first, then queued ones in the runner's order (priority DESC, id ASC). Same shape of care as src/php-check-queue.ts: it never throws;
// no file, a locked or unreadable file, or an odd row all mean "nothing to show", so the board always renders.

export const DEFAULT_BOXQ_DB = '/workspace/agent-board-data/boxq.db';

/** BOXQ_DB, else boxq.db beside the board database, else the box's default. */
export function boxqDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const own = env.BOXQ_DB?.trim();
  if (own) return own;
  const board = env.AGENT_BOARD_DB?.trim();
  return board ? join(dirname(resolve(board)), 'boxq.db') : DEFAULT_BOXQ_DB;
}

/** The runner's weight budget (eric-skills boxq BOXQ_MAX_WEIGHT, default 4). */
export const boxqMaxWeight = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number(env.BOXQ_MAX_WEIGHT ?? 4); return Number.isInteger(n) && n >= 1 ? n : 4; };

type Row = { id: number; bot: string | null; label: string | null; cmd: string | null; priority: number; weight: number; status: string; created_at: string | null; started_at: string | null; wait_reason: string | null };

const cmdText = (v: unknown): string => {
  if (typeof v !== 'string') return '';
  try { const a = JSON.parse(v); return Array.isArray(a) ? a.map(String).join(' ') : v; } catch { return v; }
};
function readNumber(path: string, re: RegExp, scale = 1): number | null {
  try { const m = re.exec(readFileSync(path, 'utf8')); return m ? Math.round((Number(m[1]) / scale) * 100) / 100 : null; } catch { return null; }
}

/** Running and queued jobs plus the weight and pressure summary. { jobs: [] ... } when the queue cannot be read. */
export function readBoxqQueue(dbPath: string = boxqDbPath(), proc: string = '/proc'): BoxqQueue {
  const max = boxqMaxWeight();
  const empty: BoxqQueue = { jobs: [], weight_used: 0, weight_max: max, cpu_some_avg10: null, mem_available_mib: null };
  let rows: Row[] = [];
  try {
    if (!existsSync(dbPath)) return empty;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      rows = db.prepare("SELECT id, bot, label, cmd, priority, weight, status, created_at, started_at, wait_reason FROM jobs WHERE status IN ('running', 'queued') ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, priority DESC, id ASC").all() as Row[];
    } finally { db.close(); }
  } catch { return empty; }
  if (!rows.length) return empty;
  const iso = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
  let place = 0;
  const jobs: BoxqJob[] = [];
  for (const r of rows) {
    if (r.status !== 'running' && r.status !== 'queued') continue;
    const cmd = cmdText(r.cmd);
    jobs.push({
      id: Number(r.id), status: r.status, bot: String(r.bot ?? ''), label: String(r.label ?? '') || cmd, cmd,
      priority: Number(r.priority) || 50, weight: Number(r.weight) || 2,
      since: r.status === 'running' ? iso(r.started_at) : iso(r.created_at), position: r.status === 'queued' ? ++place : null,
      wait_reason: r.status === 'queued' && typeof r.wait_reason === 'string' && r.wait_reason ? r.wait_reason : null,
    });
  }
  return {
    jobs, weight_used: jobs.filter((j) => j.status === 'running').reduce((s, j) => s + Math.min(j.weight, max), 0), weight_max: max,
    cpu_some_avg10: readNumber(join(proc, 'pressure', 'cpu'), /^some avg10=([\d.]+)/m), mem_available_mib: readNumber(join(proc, 'meminfo'), /^MemAvailable:\s+(\d+) kB/m, 1024),
  };
}
