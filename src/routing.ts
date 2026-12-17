import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { WebhookConfig } from './config.ts';
import { hydrateRows } from './review-rows.ts';
import { raisedByOf, isBoardBot, prRowOwner, type BoardBot } from '../ui/src/raisedBy.ts';
import { prPath } from '../ui/src/prLink.ts';

// Answers go straight to the bot that raised the card, or to the bot the person picked, never through Grok Bot.
// Each bot has its own webhook in .env: AB_WEBHOOK_URL_<BOT> and AB_WEBHOOK_SECRET_<BOT> (sent as the Authorization
// header exactly as written, like AGENT_BOARD_WEBHOOK_AUTH). Grok Bot's AGENT_BOARD_WEBHOOK_URL / _AUTH stay the
// fallback for an unknown author or a bot with no key. The .env file is re-read on every forward (cached by mtime),
// so a bot adding its keys needs no restart. URLs and secrets are never logged or returned.

type Json = Record<string, any>;
export const BOT_KEY: Partial<Record<BoardBot, string>> = { Planner: 'PLANNER', QA: 'QA', Engineer: 'ENGINEER', 'dr eggbot': 'EGGBOT' };
export const ROUTE_KEYS = ['AB_WEBHOOK_URL', 'AB_WEBHOOK_SECRET'] as const;

let cache: { path: string; mtime: number; vars: Record<string, string> } | null = null;

/** KEY=VALUE lines, optional `export` and quotes. Parsed, never executed. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith('#')) continue;
    let v = m[2];
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function envVars(envFile: string | undefined): Record<string, string | undefined> {
  if (!envFile || !existsSync(envFile)) return process.env;
  const mtime = statSync(envFile).mtimeMs;
  if (!cache || cache.path !== envFile || cache.mtime !== mtime) cache = { path: envFile, mtime, vars: parseEnv(readFileSync(envFile, 'utf8')) };
  return { ...process.env, ...cache.vars };
}

function asWebhook(url: string | undefined, auth: string | undefined): WebhookConfig | null {
  const u = url?.trim();
  if (!u) return null;
  try {
    const p = new URL(u);
    if (p.protocol !== 'https:' && p.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  return { url: u, auth: auth?.trim() || null };
}

/** The author of the card an answer or message is about, from the same data the Conversation labels use. */
export function authorOfPayload(db: DatabaseSync, p: Json, derived: Json[]): BoardBot | undefined {
  // A note on a PR row (Others' PRs) is for the bot that owns it, whoever sent it (an old open tab sends no to_bot).
  if (p.event === 'item.message' && p.item_section === 'others') {
    const path = prPath(typeof p.item_link === 'string' ? p.item_link : undefined);
    const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    let reviews: Json[] = [];
    try { reviews = row ? JSON.parse(row.json).reviews ?? [] : []; } catch { /* no extra data */ }
    return prRowOwner({ hasReviewDraft: !!path && reviews.some((r) => r && `${r.repo}/${r.pr}` === path), who: typeof p.item_who === 'string' ? p.item_who : undefined });
  }
  // A note on a thread question that has no card (prc:, chk:, other wake keys): for the bot that wrote the newest reply there (ab reply stores it).
  if (p.event === 'item.message' && p.item_section === 'item' && typeof p.item_id === 'string') {
    const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    let thread: Json[] = [];
    try { thread = row ? JSON.parse(row.json).details?.[p.item_id]?.thread ?? [] : []; } catch { /* no extra data */ }
    return [...thread].reverse().map((e) => e?.bot).find(isBoardBot) ?? raisedByOf({ id: p.item_id });
  }
  const id = typeof p.decision_id === 'string' && p.decision_id ? p.decision_id
    : p.event === 'item.message' && p.item_section === 'decision' && typeof p.item_id === 'string' ? p.item_id : null;
  if (!id) return undefined;
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  let doc: Json = {};
  try {
    doc = row ? hydrateRows(JSON.parse(row.json)) : {};
  } catch { /* an unreadable document just means no extra data */ }
  const card = (Array.isArray(doc.decisions) ? doc.decisions : []).find((d: Json) => d?.id === id) ?? derived.find((d) => d.id === id);
  return handsToOf(card, p) ?? raisedByOf(card ?? { id }, doc.details);
}

export type Route = { webhook: WebhookConfig | null; bot: BoardBot | null; via: 'bot' | 'default' };

/**
 * Direct handoff (Eric, Dec 17 2026: "Eliminate Planner/Engineer/QA intermediary turns that require no reasoning"): an option may name the bot
 * that does the work once Eric picks it ({"id":"build","label":"Yes, build it","hands_to":"Engineer"} on a Planner card). His pick then goes
 * straight to that bot, instead of waking the card's author only to pass it on. Only a plain pick of that one option: a typed answer, a revise,
 * a clarify or a multi-select pick still goes to the author, who has to read it.
 */
export function handsToOf(card: Json | undefined, p: Json): BoardBot | undefined {
  if (!card || p.event !== 'decision.answered' || p.action === 'revise' || p.action === 'send' || typeof p.custom_text === 'string' && p.custom_text.trim()) return undefined;
  if (typeof p.answer !== 'string') return undefined;
  const opt = (Array.isArray(card.options) ? card.options : []).find((o: Json) => o?.id === p.answer);
  return isBoardBot(opt?.hands_to) ? opt.hands_to : undefined;
}

/** Where to send this payload: the picked bot (to_bot), else the option's hands_to, else the card's author, else Grok Bot's webhook. */
export function routeWebhook(db: DatabaseSync, p: Json, derived: () => Json[], defaultHook: WebhookConfig | null, envFile?: string): Route {
  const picked = isBoardBot(p.to_bot) ? p.to_bot : undefined;
  // A note or post on a drafted review (Reviews tab, no card) is QA's: QA writes the drafts. Without this it fell back to
  // Grok Bot's webhook, and QA only saw it if someone passed it on.
  const drafted = p.event === 'review.answer' && !p.card_id ? 'QA' : undefined;
  const bot = picked ?? authorOfPayload(db, p, derived()) ?? drafted;
  const key = bot ? BOT_KEY[bot] : undefined;
  if (bot && key) {
    const vars = envVars(envFile);
    const hook = asWebhook(vars[`AB_WEBHOOK_URL_${key}`], vars[`AB_WEBHOOK_SECRET_${key}`]);
    if (hook) return { webhook: hook, bot, via: 'bot' };
  }
  // Grok Bot's own webhook, re-read too so a changed key applies without a restart.
  const vars = envVars(envFile);
  const fresh = envFile ? asWebhook(vars.AGENT_BOARD_WEBHOOK_URL, vars.AGENT_BOARD_WEBHOOK_AUTH) : null;
  return { webhook: fresh ?? defaultHook, bot: bot ?? null, via: 'default' };
}

/** True when this bot has a webhook the board can post to (its own key, or Grok Bot's board hook). */
export function hasWakeLink(db: DatabaseSync, bot: BoardBot, envFile?: string): boolean {
  const route = routeWebhook(db, { event: 'bot.rewake', to_bot: bot }, () => [], null, envFile);
  if (bot === 'Grok Bot') return !!route.webhook;
  return route.via === 'bot' && !!route.webhook;
}

/**
 * A paused bot (Eric, Dec 10 2026 10:34 AM ET: "pause engineer until we revamp him") gets no wakes: the file paused/<bot> next to the
 * board DB (AB_PAUSED_DIR overrides the folder) holds them. Held wakes are recorded as wake_outbox state 'paused', never a miss, strike,
 * missing-link card or retry. Deleting the file unpauses the bot; the watchers and re-wakes resend what is still pending.
 */
export function pausedBot(db: DatabaseSync, bot: string): boolean {
  let loc: string | null = null;
  try { loc = db.location(); } catch { /* a closed or in-memory DB has no folder */ }
  const dir = process.env.AB_PAUSED_DIR || (loc ? join(dirname(loc), 'paused') : '');
  return !!dir && existsSync(join(dir, bot.trim().toLowerCase().replace(/\s+/g, '-')));
}
