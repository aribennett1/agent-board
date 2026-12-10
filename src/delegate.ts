// Coding-agent delegate: start claude or cursor-agent in a worktree, monitor deterministically, wake the parent bot once (Eric, Dec 10 2026 ecost-admin).
import { randomUUID } from 'node:crypto';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { open } from './db.ts';
import { hashOf, emit, fromEnv } from './telemetry.ts';
import { wakeBot, makeBotSend, type WakeEntry } from './bot-wake.ts';
import type { BoardBot } from '../ui/src/raisedBy.ts';
import { delegateEvent } from './telemetry-board.ts';

export const DELEGATE_TASK = 'delegate';
export const DELEGATE_MAX_MS = Number(process.env.AB_DELEGATE_MAX_MS) || 4 * 3_600_000;
export const DELEGATE_IDLE_MS = Number(process.env.AB_DELEGATE_IDLE_MS) || 15 * 60_000;
export const DELEGATE_POLL_MS = Number(process.env.AB_DELEGATE_POLL_MS) || 5_000;

export type DelegateAgent = 'claude' | 'cursor';
export type DelegateOutcome = 'running' | 'success' | 'failed' | 'stuck' | 'timeout';

export type LaunchOpts = {
  db: DatabaseSync;
  dbPath: string;
  bot: BoardBot;
  worktree: string;
  agent: DelegateAgent;
  model?: string | null;
  brief: string;
  pr?: string | null;
  ticket?: string | null;
  parentInvocation?: string | null;
  at?: string;
  /** Override agent executable (tests). */
  agentBin?: string;
  agentArgs?: string[];
  /** Skip detached monitor (tests call monitorRun directly). */
  noMonitor?: boolean;
};

export type DelegateRow = {
  run_id: string;
  parent_invocation_id: string | null;
  bot: string;
  agent: string;
  model: string | null;
  worktree: string;
  pr: string | null;
  ticket: string | null;
  brief_sha256: string;
  start_sha: string | null;
  pid: number | null;
  started_at: string;
  ended_at: string | null;
  exit_status: number | null;
  outcome: DelegateOutcome;
  files_changed: number | null;
  commits: number | null;
  cost_cents: number | null;
  tokens_json: string | null;
  wake_sent: number;
  log_path: string;
};

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

const gitHead = (worktree: string): string | null => {
  try { return execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return null; }
};

const gitStats = (worktree: string, startSha: string | null): { commits: number; files_changed: number } => {
  if (!startSha) return { commits: 0, files_changed: 0 };
  try {
    const commits = Number(execFileSync('git', ['-C', worktree, 'rev-list', '--count', `${startSha}..HEAD`], { encoding: 'utf8' }).trim()) || 0;
    const stat = execFileSync('git', ['-C', worktree, 'diff', '--shortstat', startSha], { encoding: 'utf8' }).trim();
    const m = /(\d+) files? changed/.exec(stat);
    return { commits, files_changed: m ? Number(m[1]) : 0 };
  } catch {
    return { commits: 0, files_changed: 0 };
  }
};

/** Parse provider-reported cost/tokens from the tail of a log when present; never estimate. */
export function parseAgentMetrics(log: string): { cost_cents: number | null; tokens: Record<string, number> | null } {
  let cost_cents: number | null = null;
  const tokens: Record<string, number> = {};
  for (const line of log.split('\n').slice(-80)) {
    const usd = /"total_cost_usd"\s*:\s*([\d.]+)/.exec(line) ?? /total[_ ]cost[_ ]usd[=:]\s*([\d.]+)/i.exec(line);
    if (usd) cost_cents = Math.round(Number(usd[1]) * 100);
    const tj = /"tokenUsage"\s*:\s*\{([^}]+)\}/.exec(line);
    if (tj) {
      for (const m of tj[1].matchAll(/"(inputTokens|outputTokens|cacheReadTokens|cacheWriteTokens)"\s*:\s*(\d+)/g)) tokens[m[1]] = Number(m[2]);
    }
  }
  return { cost_cents, tokens: Object.keys(tokens).length ? tokens : null };
}

export function agentCommand(agent: DelegateAgent, model: string | null | undefined, briefPath: string): { bin: string; args: string[] } {
  if (agent === 'claude') return { bin: 'claude', args: ['-p', briefPath] };
  const args = ['-p', briefPath];
  if (model) args.push('--model', model);
  return { bin: 'cursor-agent', args };
}

export function logPathFor(dbPath: string, runId: string): string {
  const d = join(dirname(dbPath), 'delegate-logs');
  mkdirSync(d, { recursive: true });
  return join(d, `${runId}.log`);
}

export function loadRun(db: DatabaseSync, runId: string): DelegateRow | null {
  return db.prepare('SELECT * FROM delegate_runs WHERE run_id = ?').get(runId) as DelegateRow | null;
}

export function launchDelegate(o: LaunchOpts): { run_id: string; pid: number } {
  const at = o.at ?? new Date().toISOString();
  const run_id = randomUUID();
  const brief_sha256 = hashOf(o.brief);
  const start_sha = gitHead(o.worktree);
  const log_path = logPathFor(o.dbPath, run_id);
  const briefPath = log_path + '.brief.md';
  writeFileSync(briefPath, o.brief, { mode: 0o600 });
  const parentInvocation = o.parentInvocation ?? fromEnv().invocation_id ?? null;
  const { bin, args } = o.agentBin ? { bin: o.agentBin, args: o.agentArgs ?? [] } : agentCommand(o.agent, o.model, briefPath);
  const logFd = openSync(log_path, 'w');
  const child = spawn(bin, args, { cwd: o.worktree, stdio: ['ignore', logFd, logFd], env: process.env });
  closeSync(logFd);
  const pid = child.pid ?? null;
  child.on('exit', (code) => {
    try { o.db.prepare('UPDATE delegate_runs SET exit_status = ? WHERE run_id = ? AND outcome = ?').run(code, run_id, 'running'); } catch { /* best effort */ }
  });
  o.db.prepare(`INSERT INTO delegate_runs (run_id, parent_invocation_id, bot, agent, model, worktree, pr, ticket, brief_sha256, start_sha, pid, started_at, outcome, log_path, wake_sent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, 0)`).run(run_id, parentInvocation, o.bot, o.agent, o.model ?? null, o.worktree, o.pr ?? null, o.ticket ?? null, brief_sha256, start_sha, pid, at, log_path);
  delegateEvent('delegate.started', { run_id, bot: o.bot, agent: o.agent, parentInvocation, pr: o.pr, ticket: o.ticket, at });
  child.unref();
  if (!o.noMonitor) {
    const monitor = spawn(process.execPath, [fileURLToPath(import.meta.url), '--monitor', run_id], {
      detached: true, stdio: 'ignore', env: { ...process.env, AGENT_BOARD_DB: o.dbPath },
    });
    monitor.unref();
  }
  return { run_id, pid: pid ?? 0 };
}

const pidAlive = (pid: number | null): boolean => {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

export type MonitorOpts = { now?: () => number; send?: (p: Record<string, unknown>) => Promise<boolean> };

/** Blocks until the child exits, hits idle or max time; finishes the run and wakes the bot once. */
export async function monitorRun(db: DatabaseSync, runId: string, opts: MonitorOpts = {}): Promise<DelegateRow> {
  const now = opts.now ?? Date.now;
  const row = loadRun(db, runId);
  if (!row || row.outcome !== 'running') return row!;
  const start = Date.parse(row.started_at);
  let lastOut = existsSync(row.log_path) ? statSync(row.log_path).mtimeMs : start;
  while (true) {
    const t = now();
    if (t - start > DELEGATE_MAX_MS) return finishDelegate(db, runId, 'timeout', null, opts);
    if (existsSync(row.log_path) && statSync(row.log_path).mtimeMs > lastOut) lastOut = statSync(row.log_path).mtimeMs;
    else if (t - lastOut > DELEGATE_IDLE_MS && pidAlive(row.pid)) return finishDelegate(db, runId, 'stuck', null, opts);
    if (!pidAlive(row.pid)) {
      const fresh = loadRun(db, runId);
      const code = fresh?.exit_status ?? 1;
      return finishDelegate(db, runId, code === 0 ? 'success' : 'failed', code, opts);
    }
    await new Promise((r) => setTimeout(r, DELEGATE_POLL_MS));
  }
}

export async function finishDelegate(db: DatabaseSync, runId: string, outcome: DelegateOutcome, exitStatus: number | null, opts: MonitorOpts = {}): Promise<DelegateRow> {
  const row = loadRun(db, runId);
  if (!row) throw new Error('delegate run missing');
  if (row.outcome !== 'running') return row;
  const at = new Date(opts.now?.() ?? Date.now()).toISOString();
  if (row.pid && pidAlive(row.pid) && (outcome === 'stuck' || outcome === 'timeout')) {
    try { process.kill(row.pid, 'SIGTERM'); } catch { /* gone */ }
  }
  const log = existsSync(row.log_path) ? readFileSync(row.log_path, 'utf8') : '';
  const { commits, files_changed } = gitStats(row.worktree, row.start_sha);
  const { cost_cents, tokens } = parseAgentMetrics(log);
  db.prepare(`UPDATE delegate_runs SET ended_at = ?, exit_status = ?, outcome = ?, commits = ?, files_changed = ?, cost_cents = ?, tokens_json = ? WHERE run_id = ?`)
    .run(at, exitStatus, outcome, commits, files_changed, cost_cents, tokens ? JSON.stringify(tokens) : null, runId);
  const updated = loadRun(db, runId)!;
  delegateEvent('delegate.finished', {
    run_id: runId, bot: row.bot, agent: row.agent, parentInvocation: row.parent_invocation_id, outcome, exitStatus, commits, files_changed, cost_cents, at,
  });
  if (!updated.wake_sent) {
    const summary = norm(`Delegate ${row.agent} ${outcome}${exitStatus != null ? ` exit ${exitStatus}` : ''}: ${commits} commit(s), ${files_changed} file(s) changed.`);
    const itemKey = `delegate:${runId}`;
    const items: WakeEntry[] = [{ key: itemKey, kind: 'delegate', ref: summary, link: null }];
    const send = opts.send ?? makeBotSend(db);
    const woke = await wakeBot({
      db, send, task: DELEGATE_TASK, bot: row.bot, at, kind: 'act', track: false,
      items,
      okLine: `delegate: woke ${row.bot} for run ${runId.slice(0, 8)} (${outcome})`,
      failLine: `delegate: could not wake ${row.bot} for run ${runId.slice(0, 8)}`,
      refs: [runId.slice(0, 8), outcome],
      payload: {
        event: 'delegate.result', to_bot: row.bot, run_id: runId, agent: row.agent, model: row.model, outcome,
        exit_status: exitStatus, commits, files_changed, pr: row.pr, ticket: row.ticket, summary,
        instruction: `${summary}\n\nReport with ab reply or ab say --ref ${itemKey} what you will do next.`,
      },
    });
    if (woke) db.prepare('UPDATE delegate_runs SET wake_sent = 1 WHERE run_id = ?').run(runId);
  }
  return loadRun(db, runId)!;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--monitor') {
  const runId = process.argv[3];
  const db = open(process.env.AGENT_BOARD_DB || 'agent-board.db');
  await monitorRun(db, runId);
}