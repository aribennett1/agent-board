import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BoxqJob, BoxqPool, BoxqQueue } from '../ui/src/boxqTypes.ts';

// The box's boxq queue (eric-skills ops/boxq, Eric t1465u, Dec 21 2026), read on each board read and only ever read: <board dir>/boxq.db, table jobs
// (id, bot, label, cmd JSON, priority, weight, status queued|running|done|failed|timed_out|cancelled|interrupted, created_at, started_at, wait_reason,
// and on newer DBs pool claude|heavy: Claude Code sessions count against claude_slots, everything else against the weight budget).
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

const posInt = (v: unknown, fallback: number): number => { const n = Number(v); return Number.isInteger(n) && n >= 1 ? n : fallback; };

/**
 * The runner's two budgets (eric-skills boxq): `max_weight` for the heavy pool, `claude_slots` (concurrent Claude Code sessions) for the claude
 * pool. `<dir of boxq.db>/boxq-limits.json` wins per key when it holds a whole number >= 1; else BOXQ_MAX_WEIGHT / BOXQ_CLAUDE_SLOTS; else 4 / 5.
 * A missing or unreadable file is fine.
 * @example
 * ```ts
 * import { mkdtempSync, writeFileSync } from 'node:fs';
 * import { tmpdir } from 'node:os';
 * import { join } from 'node:path';
 * import { boxqLimits } from './boxq-queue.ts';
 * assert.deepEqual(boxqLimits('/nonexistent/boxq.db', {}), { max_weight: 4, claude_slots: 5 });
 * assert.deepEqual(boxqLimits('/nonexistent/boxq.db', { BOXQ_MAX_WEIGHT: '6', BOXQ_CLAUDE_SLOTS: 'x' }), { max_weight: 6, claude_slots: 5 });
 * const dir = mkdtempSync(join(tmpdir(), 'bxq-lim-'));
 * writeFileSync(join(dir, 'boxq-limits.json'), JSON.stringify({ claude_slots: 3 }));
 * assert.deepEqual(boxqLimits(join(dir, 'boxq.db'), { BOXQ_MAX_WEIGHT: '6', BOXQ_CLAUDE_SLOTS: '8' }), { max_weight: 6, claude_slots: 3 });
 * ```
 */
export function boxqLimits(dbPath: string = boxqDbPath(), env: NodeJS.ProcessEnv = process.env): { max_weight: number; claude_slots: number } {
  const out = { max_weight: posInt(env.BOXQ_MAX_WEIGHT ?? 4, 4), claude_slots: posInt(env.BOXQ_CLAUDE_SLOTS ?? 5, 5) };
  try {
    const f = JSON.parse(readFileSync(join(dirname(resolve(dbPath)), 'boxq-limits.json'), 'utf8')) as Record<string, unknown> | null;
    if (f && typeof f === 'object') {
      out.max_weight = posInt(f.max_weight, out.max_weight);
      out.claude_slots = posInt(f.claude_slots, out.claude_slots);
    }
  } catch { /* no file, or not JSON: env and defaults */ }
  return out;
}

const CLAUDE_SCRIPT = /(^|\/)ops\/claude-(tool|launch)$/;
/**
 * Which boxq pool a job runs in. The `pool` column when it says 'claude' or 'heavy'; when the column is missing (an older boxq.db) or NULL, a
 * claude-tool / claude-launch monitor (ops/claude-tool or ops/claude-launch run with --_monitor, or a label starting "claude-tool " /
 * "claude-launch ") is claude, and everything else (test suites, planner-video, ...) is heavy.
 * @example
 * ```ts
 * import { boxqPool } from './boxq-queue.ts';
 * assert.equal(boxqPool('heavy', '["node","/x/ops/claude-tool","--_monitor","/r"]', null), 'heavy');
 * assert.equal(boxqPool(null, '["node","/x/ops/claude-tool","--_monitor","/r"]', null), 'claude');
 * assert.equal(boxqPool(undefined, '["node","/x/ops/claude-launch"]', null), 'heavy');
 * assert.equal(boxqPool(null, '["npm","test"]', 'claude-launch t12 #5'), 'claude');
 * assert.equal(boxqPool(null, '["/x/ops/planner-video","render"]', 'planner-video t9'), 'heavy');
 * ```
 */
export function boxqPool(pool: unknown, cmd: unknown, label: unknown): BoxqPool {
  if (pool === 'claude' || pool === 'heavy') return pool;
  if (typeof label === 'string' && /^claude-(tool|launch) /.test(label)) return 'claude';
  let argv: string[] = [];
  if (typeof cmd === 'string') {
    try { const a: unknown = JSON.parse(cmd); argv = Array.isArray(a) ? a.map(String) : cmd.split(/\s+/); } catch { argv = cmd.split(/\s+/); }
  }
  return argv.includes('--_monitor') && argv.some((a) => CLAUDE_SCRIPT.test(a)) ? 'claude' : 'heavy';
}

type Row = { id: number; bot: string | null; label: string | null; cmd: string | null; priority: number; weight: number; status: string; created_at: string | null; started_at: string | null; wait_reason: string | null; pool?: string | null };

const cmdText = (v: unknown): string => {
  if (typeof v !== 'string') return '';
  try { const a = JSON.parse(v); return Array.isArray(a) ? a.map(String).join(' ') : v; } catch { return v; }
};
function readNumber(path: string, re: RegExp, scale = 1): number | null {
  try { const m = re.exec(readFileSync(path, 'utf8')); return m ? Math.round((Number(m[1]) / scale) * 100) / 100 : null; } catch { return null; }
}

/**
 * Running and queued jobs, each with its pool, plus both pools' use (claude: running sessions of claude_slots; heavy: weight of running heavy
 * jobs of weight_max) and the box's pressure. { jobs: [] ... } when the queue cannot be read; never throws.
 * @no-example reads a boxq.db and /proc; covered by test/boxq-queue.test.ts
 */
export function readBoxqQueue(dbPath: string = boxqDbPath(), proc: string = '/proc'): BoxqQueue {
  const { max_weight: max, claude_slots } = boxqLimits(dbPath);
  const empty: BoxqQueue = { jobs: [], weight_used: 0, weight_max: max, claude_used: 0, claude_slots, cpu_some_avg10: null, mem_available_mib: null };
  let rows: Row[] = [];
  try {
    if (!existsSync(dbPath)) return empty;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      // pool is newer than the table: an older boxq.db has no such column, and then every row is classified from its command.
      const hasPool = (db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).some((c) => c.name === 'pool');
      rows = db.prepare("SELECT id, bot, label, cmd, priority, weight, status, created_at, started_at, wait_reason" + (hasPool ? ', pool' : '') + " FROM jobs WHERE status IN ('running', 'queued') ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, priority DESC, id ASC").all() as Row[];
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
      priority: Number(r.priority) || 50, weight: Number(r.weight) || 2, pool: boxqPool(r.pool, r.cmd, r.label),
      since: r.status === 'running' ? iso(r.started_at) : iso(r.created_at), position: r.status === 'queued' ? ++place : null,
      wait_reason: r.status === 'queued' && typeof r.wait_reason === 'string' && r.wait_reason ? r.wait_reason : null,
    });
  }
  const running = jobs.filter((j) => j.status === 'running');
  return {
    jobs, weight_used: running.filter((j) => j.pool === 'heavy').reduce((s, j) => s + Math.min(j.weight, max), 0), weight_max: max,
    claude_used: running.filter((j) => j.pool === 'claude').length, claude_slots,
    cpu_some_avg10: readNumber(join(proc, 'pressure', 'cpu'), /^some avg10=([\d.]+)/m), mem_available_mib: readNumber(join(proc, 'meminfo'), /^MemAvailable:\s+(\d+) kB/m, 1024),
  };
}
