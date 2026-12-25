import type { DatabaseSync } from 'node:sqlite';
import { BOT_KEY, routeWebhook } from './routing.ts';
import { alertNoWakeLink } from './wake-alert.ts';
import { slimPayload } from './context.ts';
import type { Fetch } from './webhook.ts';
import { webhookDelivery } from './telemetry-board.ts';
import { wakeFetch } from './test-run.ts';
import { routeSessionLazy } from './session-route-lazy.ts';

type Json = Record<string, any>;

const isStr = (v: unknown): v is string => typeof v === 'string';
const isId = (v: unknown): v is string => isStr(v) && v.length > 0;
const isStrOrList = (v: unknown) => isStr(v) || (Array.isArray(v) && v.every(isStr));

/** The delivery log line: only known fields in a fixed order, so a URL, auth value or message text is never stored. */
export function deliveryLogEntry(body: unknown): Json | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Json;
  const outcome = (b.http === null || Number.isInteger(b.http)) && (b.via === null || b.via === 'direct' || b.via === 'fallback') &&
    Number.isInteger(b.attempt) && b.attempt >= 0 && ['delivered', 'failed', 'retrying'].includes(b.status) && isStr(b.at);
  if (!outcome) return null;
  const { http, via, attempt, status, at } = b;
  if (b.event === 'pr.attention') {
    if (!Number.isInteger(b.pr) || b.pr <= 0) return null;
    return { event: 'pr.attention', pr: b.pr, http, via, attempt, status, at };
  }
  if (b.event === 'ask.rewake' || b.event === 'bot.rewake' || b.event === 'board.nudge' || b.event === 'slack.reply') {
    if (!isId(b.item_key)) return null;
    return { event: b.event, item_key: b.item_key, http, via, attempt, status, at };
  }
  if (b.event === 'pr.watch') return { event: 'pr.watch', http, via, attempt, status, at };
  if (b.event === 'item.message') {
    if (!isId(b.message_id) || !isId(b.item_id) || !isId(b.item_section)) return null;
    return { event: 'item.message', message_id: b.message_id, item_id: b.item_id, item_section: b.item_section, http, via, attempt, status, at };
  }
  if (b.event === 'decision.clarify' || b.event === 'decision.not_relevant' || b.event === 'review.answer') {
    if (!isId(b.decision_id)) return null;
    return { event: b.event, decision_id: b.decision_id, http, via, attempt, status, at };
  }
  if (b.event !== undefined && b.event !== 'decision.answered') return null;
  if (!isId(b.decision_id) || !isStrOrList(b.answer) || !isStrOrList(b.answer_label)) return null;
  return { event: 'decision.answered', decision_id: b.decision_id, answer: b.answer, answer_label: b.answer_label, http, via, attempt, status, at };
}

export type DeliverOpts = {
  envFile?: string;
  fetchImpl?: Fetch;
  timeoutMs?: number;
  now?: () => Date;
  /** This bot may use Grok Bot's board webhook (AGENT_BOARD_WEBHOOK_URL in .env), the only hook Grok Bot has. */
  allowDefaultFor?: 'Grok Bot';
};

/**
 * POST a payload to the bot named in to_bot (or the card author) using the same routing as /__ab/webhook.
 * Never falls back to Grok Bot: if that bot has no hook, nothing is sent. Writes ui_delivery_log and never logs a URL or secret.
 * The body passes through task-session routing (src/session-route-lazy.ts), which leaves it unchanged unless AB_SESSION_ROUTING=fresh.
 * @no-example posts to a bot's webhook and writes the delivery log; covered by test/session-routing.test.ts and the deliver tests
 */
export async function deliverToBot(db: DatabaseSync, payload: Json, opts: DeliverOpts = {}): Promise<'delivered' | 'failed'> {
  const at = (opts.now ?? (() => new Date()))().toISOString();
  const route = routeWebhook(db, payload, () => [], null, opts.envFile);
  const ownDefault = route.via === 'default' && !!opts.allowDefaultFor && route.bot === opts.allowDefaultFor;
  const hook = (route.via === 'bot' || ownDefault) && route.webhook ? route.webhook : null;
  const startedAt = Date.now();
  const write = (http: number | null, status: 'delivered' | 'failed') => {
    webhookDelivery({
      kind: `deliver.${typeof payload.event === 'string' ? payload.event : 'unknown'}`, event: payload.event, recipient: route.bot, via: route.via,
      http, ok: status === 'delivered', startedAt, outcome: hook ? undefined : 'no_route', refs: [payload.item_key, payload.link],
      meta: { item_key: typeof payload.item_key === 'string' ? payload.item_key : null, job_id: Number.isInteger(payload.job_id) ? payload.job_id : null, pr_number: Number.isInteger(payload.pr) ? payload.pr : null },
    });
    const entry = deliveryLogEntry({ event: payload.event, pr: payload.pr, item_key: payload.item_key, http, via: hook ? 'direct' : null, attempt: 1, status, at });
    if (entry) db.prepare('INSERT INTO ui_delivery_log (json) VALUES (?)').run(JSON.stringify(entry));
  };
  if (!hook) {
    write(null, 'failed');
    // Missing config is loud: card + notice (rate limited inside). No fallback to Grok Bot's hook for wakes (pr-watch, attention, rewake,
    // review-push): it would be tracked as if the target bot got it.
    if (route.bot && BOT_KEY[route.bot]) {
      try { alertNoWakeLink(db, route.bot, new Date(at)); } catch (e) { console.error(`wake-alert failed: ${(e as Error).message}`); }
    }
    return 'failed';
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (hook.auth) headers.Authorization = hook.auth;
  const fetchImpl = opts.fetchImpl ?? wakeFetch(fetch as unknown as Fetch);
  // Task-scoped session routing (docs/session-routing.md): unchanged unless AB_SESSION_ROUTING=fresh; never throws.
  const body = JSON.stringify(await routeSessionLazy(db, slimPayload(payload, route.bot), route.via === 'bot' ? route.bot : null));
  try {
    const r = await fetchImpl(hook.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
    write(r.status, r.ok ? 'delivered' : 'failed');
    return r.ok ? 'delivered' : 'failed';
  } catch {
    write(null, 'failed');
    return 'failed';
  }
}
