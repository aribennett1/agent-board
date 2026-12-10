import { dirname, join, resolve } from 'node:path';
import { AUTHORS, type Author } from './db.ts';

export type ServerConfig = { dbPath: string; port: number; githubWebhookSecret: string | null; webhook: WebhookConfig | null; timeZone: string };

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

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

/** The bot identity for CLI writes: --bot flag, else AGENT_BOT. */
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

export type PlannerGlanceConfig = { routedFile: string; plansDir: string; openTicketsFile: string };

/** Planner ticket glance: the planner-routed file and open-tickets.json (defaults next to the db) and the plans dir (default /workspace/plans). */
export function loadPlannerGlanceConfig(env: Env = process.env, dbPath = loadDbPath(env)): PlannerGlanceConfig {
  const dir = dirname(resolve(dbPath));
  return {
    routedFile: env.AB_PLANNER_ROUTED_FILE?.trim() || join(dir, 'planner-routed.txt'),
    openTicketsFile: env.AB_OPEN_TICKETS_FILE?.trim() || join(dir, 'open-tickets.json'),
    plansDir: env.AB_PLANS_DIR?.trim() || '/workspace/plans',
  };
}
