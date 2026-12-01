import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { etTime } from './bot-wake.ts';
import { isCleared } from './card-lifecycle.ts';
import type { PlannerGlanceConfig } from './config.ts';

// A board glance per Planner ticket: its stage and how long since a bot last touched it. Built here from board data and the
// plan files, never written by a bot. boardFeed puts these rows in glance.tickets, the list the Home side panel already shows.
// - Tickets: every ROWS-n in the planner-routed file, plus every ROWS-* directory in the plans dir (both configurable, src/config.ts).
// - Stage, first match wins:
//   1. "PR open": plan.md's Status line names a PR ("PR #12", "PR 12", repo#12, a pull link; "No branch, no PR" does not count),
//      or a card in the ticket's group has a card_ref that is a pull link.
//   2. "With Engineer": a card in the group raised by Engineer, or plan.md's Status line says it was handed to Engineer.
//   3. "QA plan review": Eric answered the approve card (planner-<ticket>-approve*) with a send-to-QA answer, and no Engineer card yet.
//   4. "Waiting on Eric": an open Planner card in the group (not answered, not cleared, not superseded).
//   5. "Waiting on product": a product Slack post is recorded on a card (ab slack-posted), plan.md says pending / waiting on
//      product, or an answered slack-draft card in the group was sent and no card in the group is newer.
//   6. "Planning": otherwise.
// - Last bot touch: the newest bot write tied to the ticket (ui_log rows on its cards, ticket key or group, bot thread entries) or
//   plan.md's mtime, whichever is newer. Stalled: Eric's newest answer in the group is newer than that and over 30 minutes old.
// - Plan files are read once per mtime; the ui_log is scanned once, then only the rows added since.

type Json = Record<string, any>;


export const STALLED_AFTER_MS = 30 * 60_000;
const LINEAR = 'https://linear.app/rows/issue/';
const TICKET = /\bROWS-\d+\b/g;
const PULL = /github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;
// Log rows that are a bot writing about a card, a ticket or a group (Eric's answers, clears and priorities are not).
const BOT_OPS = new Set(['raise', 'assistant', 'slack-draft', 'slack-posted', 'reply', 'ticket', 'plan', 'detail', 'supersede', 'brief']);

type Plan = { mtime: number; title: string; status: string };
const planCache = new Map<string, Plan | null>();

function readPlan(file: string): Plan | null {
  let mtime: number;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    planCache.delete(file);
    return null;
  }
  const hit = planCache.get(file);
  if (hit && hit.mtime === mtime) return hit;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch { /* an unreadable plan is treated as no plan */ }
  const title = /^#\s+(.+)$/m.exec(text)?.[1].trim() ?? '';
  const status = /^[\s>*_#-]*status\b.*$/im.exec(text)?.[0].replace(/[*_]/g, '').trim() ?? '';
  const plan = { mtime, title, status };
  planCache.set(file, plan);
  return plan;
}

const routedCache = new Map<string, { mtime: number; ids: string[] }>();

function routedIds(file: string): string[] {
  try {
    const mtime = statSync(file).mtimeMs;
    const hit = routedCache.get(file);
    if (hit && hit.mtime === mtime) return hit.ids;
    const ids = readFileSync(file, 'utf8').match(TICKET) ?? [];
    routedCache.set(file, { mtime, ids });
    return ids;
  } catch {
    return [];
  }
}

/** Every ticket the Planner is on, in id order. */
export function plannerTicketIds(cfg: PlannerGlanceConfig): string[] {
  const ids = new Set(routedIds(cfg.routedFile));
  try {
    for (const e of readdirSync(cfg.plansDir, { withFileTypes: true })) if (e.isDirectory() && /^ROWS-\d+$/.test(e.name)) ids.add(e.name);
  } catch { /* no plans dir */ }
  return [...ids].sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
}

const logCache = new WeakMap<DatabaseSync, { lastId: number; touch: Map<string, string> }>();

/** When a bot last wrote about each key (a card as decision:<id>, ticket:<ID>, group:<g>), from the ui_log rows added since the last read. */
function logTouches(db: DatabaseSync): Map<string, string> {
  const c = logCache.get(db) ?? { lastId: 0, touch: new Map<string, string>() };
  logCache.set(db, c);
  for (const r of db.prepare('SELECT id, json FROM ui_log WHERE id > ? ORDER BY id').all(c.lastId) as { id: number; json: string }[]) {
    c.lastId = r.id;
    let e: Json;
    try {
      e = JSON.parse(r.json);
    } catch {
      continue;
    }
    if (!BOT_OPS.has(e.op) || typeof e.at !== 'string') continue;
    const keys = [typeof e.id === 'string' ? `decision:${e.id}` : '', typeof e.by === 'string' ? `decision:${e.by}` : '', typeof e.key === 'string' ? e.key : '', typeof e.group === 'string' ? `group:${e.group}` : ''];
    for (const k of keys) if (k && (c.touch.get(k) ?? '') < e.at) c.touch.set(k, e.at);
  }
  return c.touch;
}

const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const isGroupOf = (g: unknown, id: string) => same(g, id) || same(g, `ticket:${id}`);
const newest = (xs: (string | undefined | null)[]) => xs.filter((x): x is string => !!x && Number.isFinite(Date.parse(x))).sort().pop() ?? null;
const isPlanner = (d: Json) => d.raised_by === 'Planner' || /^planner-/i.test(String(d.id));
const isEngineer = (d: Json) => d.raised_by === 'Engineer' || /^engineer-/i.test(String(d.id));
const answerText = (d: Json) => [d.answer?.answer_label, d.answer?.custom_text, d.answer?.text, d.answer?.answer].flat().filter((x) => typeof x === 'string').join(' ');
const namesPr = (s: string) => !/no branch,?\s*no pr/i.test(s) && /\bPRs?\s*#|\bPR\s*\d+|[\w.-]+#\d+|pull\/\d+/i.test(s);

/** "2h 10m ago", "12m ago", "1d 3h ago". */
export function ago(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return 'just now';
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  if (d) return `${d}d ${h}h ago`;
  if (h) return `${h}h ${m % 60}m ago`;
  return `${m}m ago`;
}

export type PlannerStage = 'PR open' | 'With Engineer' | 'QA plan review' | 'Waiting on Eric' | 'Waiting on product' | 'Planning';

/** The glance rows for the Home side panel: {id, title, link, status} like any ticket row, plus stage, last_bot_touch, stalled and product_link. */
export function plannerGlance(db: DatabaseSync, cfg: PlannerGlanceConfig, b: Json, now: Date): Json[] {
  const decisions: Json[] = Array.isArray(b.decisions) ? b.decisions : [];
  const touches = logTouches(db);
  const out: Json[] = [];
  for (const id of plannerTicketIds(cfg)) {
    const planFile = `${cfg.plansDir}/${id}/plan.md`;
    const plan = existsSync(planFile) ? readPlan(planFile) : null;
    const cards = decisions.filter((d) => isGroupOf(d.group, id) || new RegExp(`^planner-${id}-`, 'i').test(String(d.id)));
    const engineer = cards.some(isEngineer);
    const approve = cards.find((d) => new RegExp(`^planner-${id}-approve`, 'i').test(String(d.id)));
    const sentToQa = !!approve?.answer && /\bqa\b/i.test(answerText(approve)) && !/\b(don'?t|do not|not)\b/i.test(answerText(approve));
    const open = cards.some((d) => isPlanner(d) && !d.answer && !d.superseded_by && !isCleared(d));
    const posted = cards.filter((d) => d.slack_posted?.ts).sort((x, y) => Number(y.slack_posted.ts) - Number(x.slack_posted.ts))[0]?.slack_posted;
    const sent = cards.filter((d) => (d.kind === 'slack_draft' || d.slack) && d.answer?.action === 'send');
    const sentAt = newest(sent.map((d) => d.answer.answered_at));
    const newerCard = !!sentAt && cards.some((d) => !sent.includes(d) && (newest([d.created_at, d.updated_at]) ?? '') > sentAt);
    const status = plan?.status ?? '';

    let stage: PlannerStage = 'Planning';
    if (namesPr(status) || cards.some((d) => PULL.test(String(d.card_ref ?? '')))) stage = 'PR open';
    else if (engineer || /hand(?:ed|ing)?\s*(?:off\s*)?(?:over\s*)?to\s+engineer/i.test(status)) stage = 'With Engineer';
    else if (sentToQa) stage = 'QA plan review';
    else if (open) stage = 'Waiting on Eric';
    else if (posted || /(?:pending|waiting)[^.\n]*product|product[^.\n]*(?:pending|waiting)/i.test(status) || (sent.length && !newerCard)) stage = 'Waiting on product';

    const threads = [`ticket:${id}`, ...cards.map((d) => `decision:${d.id}`)].flatMap((k) => (b.details?.[k]?.thread ?? []) as Json[]).filter((t) => t?.from === 'bot').map((t) => t.at);
    const keys = [`ticket:${id}`, `group:${id}`, ...cards.map((d) => `decision:${d.id}`)];
    const touch = newest([...keys.map((k) => touches.get(k)), ...threads, plan ? new Date(plan.mtime).toISOString() : null]);
    const ericAt = newest([...cards.map((d) => d.answer?.answered_at), ...(b.asks ?? []).filter((a: Json) => keys.includes(String(a.item_key))).map((a: Json) => a.at)]);
    const stalled = !!ericAt && (!touch || ericAt > touch) && now.getTime() - Date.parse(ericAt) > STALLED_AFTER_MS;

    const asked = posted ? etTime(new Date(Number(posted.ts) * 1000)) : null;
    const label = stage === 'Waiting on product' && asked ? `Waiting on product (asked ${asked})` : stage;
    const parts = [plan?.title || 'Planner ticket', touch ? `last bot touch ${ago(now.getTime() - Date.parse(touch))}` : 'no bot touch yet'];
    if (stalled) parts.push(`Eric answered ${etTime(new Date(ericAt!))}, no bot action since`);
    out.push({ id, title: parts.join(' · '), link: `${LINEAR}${id}`, status: stalled ? `${label} · stalled` : label, stage, last_bot_touch: touch, stalled, ...(stage === 'Waiting on product' && posted?.permalink ? { product_link: posted.permalink } : {}) });
  }
  return out;
}
