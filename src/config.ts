import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AUTHORS, type Author } from './db.ts';
import { FAMILIES } from './disposition.ts';

export type ServerConfig = { dbPath: string; port: number; githubWebhookSecret: string | null; webhook: WebhookConfig | null; timeZone: string };

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/**
 * The board database path: AGENT_BOARD_DB (trimmed), else ./agent-board.db. Throws ConfigError when AGENT_BOARD_DB is set but blank.
 *
 * @example
 * ```ts
 * import { loadDbPath } from './config.ts'
 * assert.equal(loadDbPath({ AGENT_BOARD_DB: ' /tmp/x.db ' }), '/tmp/x.db')
 * assert.equal(loadDbPath({}), './agent-board.db')
 * assert.throws(() => loadDbPath({ AGENT_BOARD_DB: ' ' }), /must not be empty/)
 * ```
 */
export function loadDbPath(env: Env = process.env): string {
  const dbPath = (env.AGENT_BOARD_DB ?? './agent-board.db').trim();
  if (!dbPath) throw new ConfigError('AGENT_BOARD_DB must not be empty');
  return dbPath;
}

/** Read and validate the server env. Throws ConfigError naming the bad variable. */
export function loadServerConfig(env: Env = process.env): ServerConfig {
  const dbPath = loadDbPath(env);
  const rawPort = env.PORT?.trim() || '8787';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) throw new ConfigError(`PORT must be an integer from 1 to 65535, got "${rawPort}"`);

  const secret = env.GITHUB_WEBHOOK_SECRET;
  if (secret !== undefined && secret.trim() === '') throw new ConfigError('GITHUB_WEBHOOK_SECRET is set but empty; unset it or give it a value');

  const timeZone = env.AGENT_BOARD_TIMEZONE?.trim() || 'America/New_York';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new ConfigError(`AGENT_BOARD_TIMEZONE must be an IANA time zone like America/New_York, got "${timeZone}"`);
  }
  return { dbPath, port, githubWebhookSecret: secret ?? null, webhook: loadWebhookConfig(env), timeZone };
}

/**
 * The bot identity for CLI writes (bin/board.ts): --bot flag, else AGENT_BOT. Must be one of AUTHORS (planner, engineer, qa, ops, chief,
 * human, script: lower case, not the board bot names ab uses). Throws ConfigError when missing or unknown.
 *
 * @example
 * ```ts
 * import { resolveAuthor } from './config.ts'
 * assert.equal(resolveAuthor('qa', {}), 'qa')
 * assert.equal(resolveAuthor(undefined, { AGENT_BOT: 'engineer' }), 'engineer')
 * assert.throws(() => resolveAuthor(undefined, {}), /--bot or AGENT_BOT is required/)
 * assert.throws(() => resolveAuthor('QA', {}), /bot must be one of/)
 * ```
 */
export function resolveAuthor(flag: string | undefined, env: Env = process.env): Author {
  const b = flag ?? env.AGENT_BOT;
  if (!b) throw new ConfigError(`--bot or AGENT_BOT is required (one of ${AUTHORS.join(', ')})`);
  if (!(AUTHORS as readonly string[]).includes(b)) throw new ConfigError(`bot must be one of ${AUTHORS.join(', ')}, got "${b}"`);
  return b as Author;
}

export type WebhookConfig = { url: string; auth: string | null };

/**
 * Optional outbound webhook that wakes the assistant when a person types in the board.
 * Unset means disabled. The URL and auth value are secrets: they stay server-side and are never logged or sent to the browser.
 */
export function loadWebhookConfig(env: Env = process.env): WebhookConfig | null {
  const url = env.AGENT_BOARD_WEBHOOK_URL?.trim();
  const auth = env.AGENT_BOARD_WEBHOOK_AUTH?.trim() || null;
  if (!url) {
    if (auth) throw new ConfigError('AGENT_BOARD_WEBHOOK_AUTH is set but AGENT_BOARD_WEBHOOK_URL is not');
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError('AGENT_BOARD_WEBHOOK_URL is not a valid URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new ConfigError('AGENT_BOARD_WEBHOOK_URL must be http or https');
  return { url, auth };
}

export type ReviewPushConfig = { enabled: boolean; /** src/pr-opened-watch.ts: AB_PR_OPENED_WATCH=0 turns it off. */ openedEnabled: boolean; /** src/pr-ready-watch.ts: AB_PR_READY_WATCH=0 turns it off. */ readyEnabled: boolean; repo: string; login: string; everyMs: number; agentId: string };

/** Teammate-PR push watcher: AB_REVIEW_PUSH_WATCH=0 turns it off; repo, reviewer login, interval (minutes) and QA agent id are overridable. */
export function loadReviewPushConfig(env: Env = process.env): ReviewPushConfig {
  const mins = Number(env.AB_REVIEW_PUSH_EVERY_MIN?.trim() || '3');
  if (!(mins > 0)) throw new ConfigError(`AB_REVIEW_PUSH_EVERY_MIN must be a positive number, got "${env.AB_REVIEW_PUSH_EVERY_MIN}"`);
  return {
    enabled: env.AB_REVIEW_PUSH_WATCH?.trim() !== '0',
    openedEnabled: env.AB_PR_OPENED_WATCH?.trim() !== '0',
    readyEnabled: env.AB_PR_READY_WATCH?.trim() !== '0',
    repo: env.AB_REVIEW_PUSH_REPO?.trim() || 'ROWSHR/rows-backend',
    login: env.AB_REVIEW_PUSH_LOGIN?.trim() || 'aribennett1',
    everyMs: Math.round(mins * 60_000),
    agentId: env.AB_REVIEW_PUSH_QA_AGENT_ID?.trim() || '9ef730c6-f2e1-46dc-9166-01b512119927',
  };
}

export type AttentionConfig = { engineerAgentId: string };

/** The Engineer agent id the PR watcher wakes (src/pr-watch.ts); overridable with AB_ATTENTION_ENGINEER_AGENT_ID. */
export function loadAttentionConfig(env: Env = process.env): AttentionConfig {
  return {
    engineerAgentId: env.AB_ATTENTION_ENGINEER_AGENT_ID?.trim() || '1814d0ca-75e4-437a-82ec-7ca392aa207c',
  };
}

const DISPOSITION_FAMILIES = FAMILIES;
export type DispositionMode = 'off' | 'shadow' | 'enforce';
export type DispositionModes = {
  /** false = AB_DISPOSITION=off: the kill switch, legacy routing only and no disposition rows. */ enabled: boolean;
  families: Record<(typeof DISPOSITION_FAMILIES)[number], DispositionMode>;
  /** Families rolled back to legacy routing by their kill file (`disposition.<family>.off`); their pending rows are reconciled to legacy. */
  rolledBack: (typeof DISPOSITION_FAMILIES)[number][];
};

/**
 * Wake disposition modes (docs/disposition.md), the one config surface. Global kill switch (nothing computed or logged, legacy only):
 * AB_DISPOSITION=off, or the file `disposition.off` next to the board DB (AB_DISPOSITION_KILL_FILE overrides the path), which also reaches the
 * ops scripts that wake through ops/wake-bot.mjs in their own processes. AB_DISPOSITION_<FAMILY>=off|shadow|enforce per family (e.g.
 * AB_DISPOSITION_CI); every family defaults to shadow and an unknown value is shadow, never enforce. `enforce` is inert until that family has an
 * enforcement hook (src/disposition-log.ts ENFORCEMENT_HOOKS, empty today): it still logs as shadow.
 * Per-family rollback without a restart or code change (PRD A4 / section 6): the file `disposition.<family>.off` in the same directory
 * (e.g. `disposition.ci.off`) turns that family off in every process on its next wake and wins over its env value; the family is listed in
 * `rolledBack` so src/disposition-queue.ts hands its pending rows back to legacy routing.
 * @example
 * ```ts
 * import { mkdtempSync, writeFileSync } from 'node:fs';
 * import { tmpdir } from 'node:os';
 * import { join } from 'node:path';
 * import { loadDispositionModes } from './config.ts';
 * const m = loadDispositionModes({ AGENT_BOARD_DB: '/nonexistent/board.db' });
 * assert.equal(m.enabled, true);
 * assert.equal(m.families.ci, 'shadow');
 * const dir = mkdtempSync(join(tmpdir(), 'ab-flags-'));
 * writeFileSync(join(dir, 'disposition.ci.off'), '');
 * const r = loadDispositionModes({ AGENT_BOARD_DB: join(dir, 'board.db'), AB_DISPOSITION_CI: 'shadow' });
 * assert.equal(r.families.ci, 'off');
 * assert.deepEqual(r.rolledBack, ['ci']);
 * assert.equal(r.families.reminder, 'shadow');
 * assert.equal(loadDispositionModes({ AB_DISPOSITION_CI: 'off' }).families.ci, 'off');
 * assert.equal(loadDispositionModes({ AB_DISPOSITION_CI: 'bogus' }).families.ci, 'shadow');
 * assert.equal(loadDispositionModes({ AB_DISPOSITION: 'off' }).enabled, false);
 * assert.equal(loadDispositionModes({ AB_DISPOSITION_KILL_FILE: process.execPath }).enabled, false);
 * ```
 */
export function loadDispositionModes(env: Env = process.env): DispositionModes {
  const mode = (v: string | undefined): DispositionMode => { const s = v?.trim().toLowerCase(); return s === 'off' || s === 'enforce' ? s : 'shadow'; };
  const families = Object.fromEntries(DISPOSITION_FAMILIES.map((f) => [f, mode(env[`AB_DISPOSITION_${f.toUpperCase()}`])])) as DispositionModes['families'];
  let killed = false;
  // With no AGENT_BOARD_DB (an ops script), the live data dir: ops/wake-bot.mjs opens the live board.db by the same default.
  const db = env.AGENT_BOARD_DB?.trim();
  const dataDir = db ? dirname(resolve(db)) : '/workspace/agent-board-data';
  try { killed = existsSync(env.AB_DISPOSITION_KILL_FILE?.trim() || join(dataDir, 'disposition.off')); } catch { /* unreadable: not killed */ }
  const rolledBack: DispositionModes['rolledBack'] = [];
  for (const f of DISPOSITION_FAMILIES) {
    try { if (existsSync(join(dataDir, `disposition.${f}.off`))) { families[f] = 'off'; rolledBack.push(f); } } catch { /* unreadable: env value stands */ }
  }
  return { enabled: env.AB_DISPOSITION?.trim().toLowerCase() !== 'off' && !killed, families, rolledBack };
}

export type ContinuationMode = 'off' | 'shadow';

/**
 * The typed continuation registry's mode (src/continuations.ts, PRD A3; docs/disposition.md "Continuations (A3)"). `shadow` (default) records
 * what a registered continuation WOULD run; `off` records nothing (registration and completion return at once, the wake is unaffected).
 * There is no enforce mode: any other value, `enforce` included, is shadow, and `requested` keeps what was asked for. Off also when the
 * file `continuations.off` sits next to the board DB, or the disposition kill switch is on (AB_DISPOSITION=off / `disposition.off`).
 * @example
 * ```ts
 * import { loadContinuationMode } from './config.ts';
 * assert.deepEqual(loadContinuationMode({ AGENT_BOARD_DB: '/nonexistent/board.db' }), { mode: 'shadow', requested: 'shadow' });
 * assert.deepEqual(loadContinuationMode({ AGENT_BOARD_DB: '/nonexistent/board.db', AB_CONTINUATIONS: 'enforce' }), { mode: 'shadow', requested: 'enforce' });
 * assert.equal(loadContinuationMode({ AGENT_BOARD_DB: '/nonexistent/board.db', AB_CONTINUATIONS: 'off' }).mode, 'off');
 * assert.equal(loadContinuationMode({ AGENT_BOARD_DB: '/nonexistent/board.db', AB_DISPOSITION: 'off' }).mode, 'off');
 * ```
 */
export function loadContinuationMode(env: Env = process.env): { mode: ContinuationMode; requested: string } {
  const v = env.AB_CONTINUATIONS?.trim().toLowerCase() || 'shadow';
  const requested = /^[a-z]{1,20}$/.test(v) ? v : 'shadow';
  const db = env.AGENT_BOARD_DB?.trim();
  const dataDir = db ? dirname(resolve(db)) : '/workspace/agent-board-data';
  let killed = false;
  try { killed = existsSync(join(dataDir, 'continuations.off')); } catch { /* unreadable: not killed */ }
  const off = requested === 'off' || killed || !loadDispositionModes(env).enabled;
  return { mode: off ? 'off' : 'shadow', requested };
}

export type PlannerGlanceConfig ={ routedFile: string; plansDir: string; openTicketsFile: string };

/**
 * Planner ticket glance: the planner-routed file and open-tickets.json (defaults next to the db) and the plans dir (default /workspace/plans).
 * Overrides: AB_PLANNER_ROUTED_FILE, AB_OPEN_TICKETS_FILE, AB_PLANS_DIR. Reads no files.
 *
 * @example
 * ```ts
 * import { loadPlannerGlanceConfig } from './config.ts'
 * assert.deepEqual(loadPlannerGlanceConfig({}, '/data/board.db'), { routedFile: '/data/planner-routed.txt', openTicketsFile: '/data/open-tickets.json', plansDir: '/workspace/plans' })
 * assert.equal(loadPlannerGlanceConfig({ AB_PLANS_DIR: '/tmp/plans' }, '/data/board.db').plansDir, '/tmp/plans')
 * ```
 */
export function loadPlannerGlanceConfig(env: Env = process.env, dbPath = loadDbPath(env)): PlannerGlanceConfig {
  const dir = dirname(resolve(dbPath));
  return {
    routedFile: env.AB_PLANNER_ROUTED_FILE?.trim() || join(dir, 'planner-routed.txt'),
    openTicketsFile: env.AB_OPEN_TICKETS_FILE?.trim() || join(dir, 'open-tickets.json'),
    plansDir: env.AB_PLANS_DIR?.trim() || '/workspace/plans',
  };
}
