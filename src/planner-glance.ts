import { existsSync, readFileSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { etTime } from './bot-wake.ts';
import { isCleared, isStatement } from './card-lifecycle.ts';
import { onEricsTurn } from './board-view.ts';
import type { PlannerGlanceConfig } from './config.ts';
import { BOARD_BOTS, type BoardBot } from '../ui/src/raisedBy.ts';
import { readTimeline } from './ticket-events.ts';
import { cardsOnPr, LINEAR, openPrByTicket, prBrief } from './ticket-pr-link.ts';
import { prIdentity } from './ui-modules.ts';
import { nudgeEmphasized, reportedHandoff, ticketProgress } from './ticket-progress.ts';

// A board glance per Planner ticket: its stage and how long since a bot last touched it. Built here from board data and the
// plan files, never written by a bot. boardFeed puts these rows in glance.tickets, the list the Home side panel already shows.
// - Tickets: every ROWS-n in the planner-routed file, plus tickets with a Planner card on the board (id "planner-..." or raised_by
//   Planner, its group or id naming the ticket): open ones, and answered or cleared ones up to 14 days old, read from the board doc
//   and the ui_log raise rows. The plans dir (configurable, src/config.ts) is only read for plan.md of a ticket in that set.
// - Title: plan.md's first heading if there is one, else the ticket id. With several Status lines in plan.md, the last one is the Status.
// - pr: {number, link, repo, state, ci} of the ticket's newest open PR in the live PR list (the same rows My PRs shows), when there is one.
// - Stage, first match wins:
//   0. "Merged": no live open PR names the ticket and its newest pr.* timeline event is pr.merged.
//   1. "PR open": the ticket's timeline has a pr.opened event, or the live
//      open PR list (the `prs` argument, from boardFeed) has a PR whose title or branch names the ticket (src/ticket-pr-link.ts), or
//      plan.md's Status line names a PR as this ticket's own ("PR #12", "PR 12", repo#12, a pull link) and does not
//      say "no PR" in any form (the base branch's PR named next to "no ROWS-n branch, no PR" is not this ticket's), or a card
//      in the ticket's group has a card_ref that is a pull link.
//   2. "With Engineer": a card in the group raised by Engineer, or plan.md's Status line says it was handed to Engineer.
//   3. "QA plan review": Eric answered the approve card (planner-<ticket>-approve*) with a send-to-QA answer, and no Engineer card yet.
//   4. "Waiting on Eric": an open Planner card in the group (not answered, not cleared, not superseded).
//   5. "Waiting on product": a product Slack post is recorded on a card (ab slack-posted), plan.md says pending / waiting on
//      product, or an answered slack-draft card in the group was sent and no card in the group is newer.
//   6. "Planning": otherwise.
// - Last bot touch: the newest bot write tied to the ticket (ui_log rows on its cards, ticket key or group, bot thread entries) or
//   plan.md's mtime, whichever is newer. Stalled: Eric's newest answer in the group is newer than that and over 30 minutes old.
// - Open tickets (Linear): optional open-tickets.json next to the db (config openTicketsFile, AB_OPEN_TICKETS_FILE), refreshed by another
//   bot, shape {"fetched_at": iso, "tickets": [{"id":"ROWS-1","title":"...","state":"To Do","url":"..."}]} or a bare array of tickets
//   (see openTickets below). Tickets not Done/Canceled/Duplicate are listed even when Planner never got them. Each ticket may carry
//   state_type, Linear's workflow type: triage|backlog|unstarted|started|completed|canceled (completed/canceled are left out). Without
//   it, a state matching /^(to ?do|backlog|triage)/i means not started and any other state means started. Planner never got it and
//   it is not started in Linear: stage "Not started", blocker "Not sent to Planner". Planner never got it but it is started in Linear
//   (In Progress / In Review, built outside Planner): stage "Outside Planner", no blockers. Without the file only Planner tickets are listed.
//   Closed: a Planner ticket the file leaves out (closed in Linear, Won't Do included, or no longer Eric's) gets no row at all, so no Nudge
//   and no stall, when the file's fetched_at is fresh (OPEN_TICKETS_FRESH_MS) and no bot touched, raised or routed the ticket after it.
//   A missing, bare-array, undated or stale file drops nothing.
// - Blockers: every true signal, in order: Waiting on you (open_cards), Waiting on product, Waiting on QA, Waiting on Linear info, Stalled.
//   The stage stays the one headline. Stalled is derived: Eric answered and nothing followed for 30 min; Planner was woken (wake_targets)
//   and has not replied for 30 min (both reasons are kept, joined with "; ", and the ball is in Planner's court so Waiting on QA is
//   dropped; product questions stay); or Planning / Not started with nobody else to wait on and no touch for 24 h, only while the
//   ticket is not started in Linear (or Linear state unknown).
// - Nudge (src/board-nudge.ts): `nudge` {bot, kind, emphasized} says whom the row's Nudge button wakes: a stalled row goes to Planner (or the bot
//   whose wake target stalled it), Waiting on QA to QA, With Engineer + stalled to Engineer, Not sent to Planner is a 'start'. Rows whose blockers are only
//   Waiting on you / product / Linear info (not stalled) get none. A bot's handoff notice (handoffOf, src/ticket-progress.ts) can move the stage
//   forward (stage_source "reported by <bot>"), never past a later hard event or an Eric answer. nudged_at / nudge_ready_at (10 min later) are that bot's newest board-nudge in bot_wake_log. A nudge
//   ignored for 30 min is Stalled ("<Bot> was nudged ... and hasn't replied", nudge_unanswered).
// - Plan files are read once per mtime; the ui_log is scanned once, then only the rows added since.

type Json = Record<string, any>;


export const STALLED_AFTER_MS = 30 * 60_000;
/** One nudge per ticket per 10 minutes (src/board-nudge.ts). */
export const NUDGE_COOLDOWN_MS = 10 * 60_000;
export const PLANNING_IDLE_MS = 24 * 3_600_000;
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
  const status = [...text.matchAll(/^[\s>*_#-]*status\b.*$/gim)].pop()?.[0].replace(/[*_]/g, '').trim() ?? '';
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

type OpenTicket = { id: string; title: string; state: string; state_type: string; url: string };
type OpenFile = { mtime: number; list: OpenTicket[]; fetchedAt: string | null };
const openCache = new Map<string, OpenFile>();
const CLOSED = /^(done|canceled|cancelled|duplicate|won'?t do)$/i;
const CLOSED_TYPE = /^(completed|canceled)$/i;
const NOT_STARTED = /^(to ?do|backlog|triage)/i;
/** An open-tickets file fetched longer ago than this is stale: its absences say nothing (covers a weekend without a refresh). */
export const OPEN_TICKETS_FRESH_MS = 72 * 3_600_000;
/** Started in Linear: state_type says started, or (no state_type) a state that is not To Do / Backlog / Triage. */
const isStarted = (t?: OpenTicket) => !!t && (t.state_type ? t.state_type.toLowerCase() === 'started' : !NOT_STARTED.test(t.state));

/** The open-tickets file (closed tickets left out) and its fetched_at, or null when the file is missing or unreadable. Read once per mtime. */
function readOpenTickets(file: string): OpenFile | null {
  try {
    const mtime = statSync(file).mtimeMs;
    const hit = openCache.get(file);
    if (hit && hit.mtime === mtime) return hit;
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const list = (Array.isArray(j) ? j : j?.tickets ?? [])
      .filter((t: Json) => typeof t?.id === 'string' && !CLOSED.test(String(t.state ?? '').trim()) && !CLOSED_TYPE.test(String(t.state_type ?? '')))
      .map((t: Json) => ({ id: String(t.id).toUpperCase(), title: String(t.title ?? ''), state: String(t.state ?? ''), state_type: String(t.state_type ?? '').trim(), url: String(t.url ?? '') }));
    const at = Array.isArray(j) ? null : j?.fetched_at;
    const out = { mtime, list, fetchedAt: typeof at === 'string' && Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : null };
    openCache.set(file, out);
    return out;
  } catch {
    return null;
  }
}

/** The open-tickets file's tickets that are not closed, or null when the file is missing or unreadable. */
export const openTickets = (file: string): OpenTicket[] | null => readOpenTickets(file)?.list ?? null;

/** The file's fetched_at when it is fresh (within OPEN_TICKETS_FRESH_MS, not in the future), else null: a missing, bare-array, undated or stale file. */
export function freshOpenTicketsAt(file: string, now: Date): string | null {
  const at = readOpenTickets(file)?.fetchedAt;
  if (!at) return null;
  const age = now.getTime() - Date.parse(at);
  return age >= 0 && age <= OPEN_TICKETS_FRESH_MS ? at : null;
}

const logCache = new WeakMap<DatabaseSync, { lastId: number; touch: Map<string, string>; raised: Map<string, string> }>();

/** When a bot last wrote about each key (a card as decision:<id>, ticket:<ID>, group:<g>), from the ui_log rows added since the last read. */
function logState(db: DatabaseSync) {
  const c = logCache.get(db) ?? { lastId: 0, touch: new Map<string, string>(), raised: new Map<string, string>() };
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
    const t = ticketOf(e.id);
    if (t && e.op === 'raise' && (e.bot === 'Planner' || /^planner-/i.test(e.id)) && (c.raised.get(t) ?? '') < e.at) c.raised.set(t, e.at);
    const keys = [typeof e.id === 'string' ? `decision:${e.id}` : '', typeof e.by === 'string' ? `decision:${e.by}` : '', typeof e.key === 'string' ? e.key : '', typeof e.group === 'string' ? `group:${e.group}` : ''];
    for (const k of keys) if (k && (c.touch.get(k) ?? '') < e.at) c.touch.set(k, e.at);
  }
  return c;
}

const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const isGroupOf = (g: unknown, id: string) => same(g, id) || same(g, `ticket:${id}`);
const newest = (xs: (string | undefined | null)[]) => xs.filter((x): x is string => !!x && Number.isFinite(Date.parse(x))).sort().pop() ?? null;
const isPlanner = (d: Json) => d.raised_by === 'Planner' || /^planner-/i.test(String(d.id));
/** A ticket's cards: in its group, or a planner-<ticket>-* id. */
export const ticketCards = (decisions: Json[], id: string): Json[] => decisions.filter((d) => !isStatement(d) && (isGroupOf(d.group, id) || new RegExp(`^planner-${id}-`, 'i').test(String(d.id))));
const isEngineer = (d: Json) => d.raised_by === 'Engineer' || /^engineer-/i.test(String(d.id));
export const answerText = (d: Json) => [d.answer?.answer_label, d.answer?.custom_text, d.answer?.text, d.answer?.answer].flat().filter((x) => typeof x === 'string').join(' ');
const NO_PR = /\bno\b[^.\n]*\bPRs?\b/i;
const namesPr = (s: string, id: string) => {
  if (NO_PR.test(s) || !/\bPRs?\s*#|\bPR\s*\d+|[\w.-]+#\d+|pull\/\d+/i.test(s)) return false;
  const others = (s.match(TICKET) ?? []).some((t) => !same(t, id));
  return !others || new RegExp(`\\b${id}\\b`, 'i').test(s);
};
const RECENT_MS = 14 * 86_400_000;
const ticketOf = (...xs: unknown[]) => xs.map((x) => (typeof x === 'string' ? /\brows-\d+\b/i.exec(x)?.[0].toUpperCase() : undefined)).find(Boolean);

/** "2h 10m ago", "12m ago", "1d 3h ago". */
export function ago(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return 'just now';
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  if (d) return `${d}d ${h}h ago`;
  if (h) return `${h}h ${m % 60}m ago`;
  return `${m}m ago`;
}

/** The tickets the Planner is on, in id order: the routed file, plus tickets with an open or recent (14 days) Planner card or raise. */
export function plannerTicketIds(db: DatabaseSync, cfg: PlannerGlanceConfig, b: Json, now: Date): string[] {
  const ids = new Set(routedIds(cfg.routedFile));
  const since = new Date(now.getTime() - RECENT_MS).toISOString();
  for (const d of Array.isArray(b.decisions) ? b.decisions : []) {
    if (!isPlanner(d) || isStatement(d)) continue;
    const t = ticketOf(d.group, d.id);
    if (t && (!d.answer && !d.superseded_by && !isCleared(d) || (newest([d.created_at, d.updated_at, d.answer?.answered_at]) ?? '') >= since)) ids.add(t);
  }
  for (const [t, at] of logState(db).raised) if (at >= since) ids.add(t);
  return [...ids].sort((x, y) => Number(x.slice(5)) - Number(y.slice(5)));
}

export type PlannerStage = 'Not started' | 'Outside Planner' | 'Merged' | 'PR open' | 'With Engineer' | 'QA plan review' | 'Waiting on Eric' | 'Waiting on product' | 'Planning';

const LINEAR_INFO = /(?:waiting|need|needs|missing)[^.\n]*(?:linear|ticket (?:info|details|description)|acceptance criteria)/i;
/** Blockers that only wait on a person outside the bots; a row with nothing else (and not stalled) has no Nudge. */
export const WAIT_ONLY = new Set(['Waiting on you', 'Waiting on product', 'Waiting on Linear info']);
const PRODUCT_ANSWERED = /product (?:answered|replied)|answered:|replied/i;
const isSent = (d: Json) => (d.kind === 'slack_draft' || d.slack) && (d.answer?.action === 'send' || d.answer?.answer === 'send');

/** When each bot was last nudged about each ticket from the board (an accepted nudge.requested in the ledger): `${ticket}|${bot}` -> ISO time. */
export const lastNudges = (db: DatabaseSync): Map<string, string> =>
  new Map((db.prepare("SELECT ticket, bot, max(at) AS at FROM ticket_events WHERE kind = 'nudge.requested' AND json_extract(detail, '$.ok') = 1 GROUP BY ticket, bot").all() as { ticket: string; bot: string; at: string }[]).map((r) => [`${r.ticket}|${r.bot}`, r.at]));

/** When Eric last sent Planner a note about each ticket from its row (an eric.answered with detail.event item.message): ticket -> ISO time. */
export const lastNotes = (db: DatabaseSync): Map<string, string> =>
  new Map((db.prepare("SELECT ticket, max(at) AS at FROM ticket_events WHERE kind = 'eric.answered' AND json_extract(detail, '$.event') = 'item.message' GROUP BY ticket").all() as { ticket: string; at: string }[]).map((r) => [r.ticket, r.at]));

/** One row per open ticket: the Planner's tickets plus the open-tickets file's. Keeps the Home panel fields ({id, title, link, status},
 *  stage, last_bot_touch, stalled, product_link) and adds name, received, blockers, open_cards, stalled_reason and linear_state. */
export function plannerGlance(db: DatabaseSync, cfg: PlannerGlanceConfig, b: Json, now: Date, prs: Json[] = []): Json[] {
  const decisions: Json[] = Array.isArray(b.decisions) ? b.decisions : [];
  const { touch: touches, raised } = logState(db);
  const routed = new Set(routedIds(cfg.routedFile));
  const planner = new Set(plannerTicketIds(db, cfg, b, now));
  const linear = new Map((openTickets(cfg.openTicketsFile) ?? []).map((t) => [t.id, t]));
  const fetchedAt = freshOpenTicketsAt(cfg.openTicketsFile, now);
  const replySeen = new Set((db.prepare('SELECT card_id FROM slack_reply_seen').all() as { card_id: string }[]).map((r) => r.card_id));
  const woken: Json[] = (db.prepare("SELECT bot, item_key, woken_at, retries FROM wake_targets WHERE state = 'waiting'").all() as Json[]).map((w) => ({ ...w, bot: BOARD_BOTS.find((b) => b.toLowerCase() === String(w.bot).toLowerCase()) ?? w.bot }));
  const nudges = lastNudges(db);
  const notes = lastNotes(db);
  const livePr = openPrByTicket(prs);
  let routedAt: string | null = null;
  try {
    routedAt = new Date(statSync(cfg.routedFile).mtimeMs).toISOString();
  } catch { /* no routed file */ }
  const out: Json[] = [];
  for (const id of [...new Set([...planner, ...linear.keys()])].sort((x, y) => Number(x.slice(5)) - Number(y.slice(5)))) {
    const received = planner.has(id);
    const lin = linear.get(id);
    const planFile = `${cfg.plansDir}/${id}/plan.md`;
    const plan = received && existsSync(planFile) ? readPlan(planFile) : null;
    const cards = received ? ticketCards(decisions, id) : [];
    const engineer = cards.some(isEngineer);
    const approve = cards.find((d) => new RegExp(`^planner-${id}-approve`, 'i').test(String(d.id)));
    const sentToQa = !!approve?.answer && /\bqa\b/i.test(answerText(approve)) && !/\b(don'?t|do not|not)\b/i.test(answerText(approve));
    const pr = livePr.get(id);
    // Planner's cards in the group, plus any other bot's card on the ticket's PR (Engineer's question about it): all wait on Eric by the one rule Home uses (src/board-view.ts).
    const onPr = pr ? cardsOnPr(decisions, prIdentity(`${pr.repo}#${pr.number}`)!).filter((d) => !isPlanner(d)) : [];
    const openCards = [...new Map([...cards.filter(isPlanner), ...onPr].map((d) => [d.id, d])).values()].filter((d) => onEricsTurn(d, b));
    const posted = cards.filter((d) => d.slack_posted?.ts).sort((x, y) => Number(y.slack_posted.ts) - Number(x.slack_posted.ts))[0]?.slack_posted;
    const threadOf = (d: Json) => ((b.details?.[`decision:${d.id}`]?.thread ?? []) as Json[]).filter((t) => t?.from === 'bot');
    const sentWaiting = cards.filter(isSent).some((d) => {
      const last = threadOf(d).sort((x, y) => String(x.at).localeCompare(String(y.at))).pop();
      return !replySeen.has(String(d.id)) && !PRODUCT_ANSWERED.test(String(last?.text ?? last?.message ?? ''));
    });
    const status = plan?.status ?? '';
    const onProduct = !!posted || /(?:pending|waiting)[^.\n]*product|product[^.\n]*(?:pending|waiting)/i.test(status) || sentWaiting;

    const threads = [`ticket:${id}`, ...cards.map((d) => `decision:${d.id}`)].flatMap((k) => (b.details?.[k]?.thread ?? []) as Json[]).filter((t) => t?.from === 'bot').map((t) => t.at);
    const keys = [`ticket:${id}`, `group:${id}`, ...cards.map((d) => `decision:${d.id}`)];
    const touch = newest([...keys.map((k) => touches.get(k)), ...threads, plan ? new Date(plan.mtime).toISOString() : null]);
    // Closed in Linear (or no longer Eric's): a fresh open-tickets file leaves it out and no bot touched, raised or routed it since that fetch.
    // No row, so no Nudge or Stalled.
    if (!lin && fetchedAt && (newest([touch, raised.get(id), routed.has(id) ? routedAt : null]) ?? '') < fetchedAt) continue;

    const events = readTimeline(db, id);
    let stage: PlannerStage = 'Planning';
    const started = isStarted(lin);
    if (!received) stage = started ? 'Outside Planner' : 'Not started';
    else if (!plan && !cards.length && !touch) stage = 'Not started';
    const merged = !pr && [...events].reverse().find((e) => e.kind.startsWith('pr.'))?.kind === 'pr.merged';
    if (merged) stage = 'Merged';
    else if (pr || events.some((e) => e.kind === 'pr.opened') || namesPr(status, id) || cards.some((d) => PULL.test(String(d.card_ref ?? '')))) stage = 'PR open';
    else if (engineer || /hand(?:ed|ing)?\s*(?:off\s*)?(?:over\s*)?to\s+engineer/i.test(status)) stage = 'With Engineer';
    else if (sentToQa) stage = 'QA plan review';
    else if (openCards.length) stage = 'Waiting on Eric';
    else if (onProduct) stage = 'Waiting on product';

    // A bot's own handoff notice (ledger bot.notify, src/ticket-progress.ts reportedHandoff) can only move the stage forward.
    const rep = received ? reportedHandoff(events) : null;
    const RANK: Record<string, number> = { 'QA plan review': 1, 'With Engineer': 2, 'PR open': 3, Merged: 4 };
    const repStage: PlannerStage | null = rep ? (rep.handoff === 'qa_review' ? 'QA plan review' : 'With Engineer') : null;
    let stageSource: string | null = null;
    if (rep && repStage && (RANK[repStage] ?? 0) > (RANK[stage] ?? 0)) {
      stage = repStage;
      stageSource = `reported by ${rep.bot}`;
    }

    const blockers: string[] = [];
    if (!received && !started) blockers.push('Not sent to Planner');
    if (openCards.length) blockers.push('Waiting on you');
    if (onProduct) blockers.push('Waiting on product');
    if (stage === 'QA plan review') blockers.push('Waiting on QA');
    if (LINEAR_INFO.test(status)) blockers.push('Waiting on Linear info');

    const ericAt = newest([...cards.map((d) => d.answer?.answered_at), ...(b.asks ?? []).filter((a: Json) => keys.includes(String(a.item_key))).map((a: Json) => a.at)]);
    const over = (at: string | null, ms: number) => !!at && now.getTime() - Date.parse(at) > ms;
    const wake = woken.find((w) => (w.bot === 'Planner' ? keys.includes(String(w.item_key)) : w.item_key === `ticket:${id}`) && over(w.woken_at, STALLED_AFTER_MS) && (!touch || touch <= w.woken_at));
    const idleSince = touch ?? routedAt;
    const reasons: string[] = [];
    if (ericAt && (!touch || ericAt > touch) && over(ericAt, STALLED_AFTER_MS)) reasons.push(`You answered ${etTime(new Date(ericAt))}, no Planner action since`);
    // A wake of the ticket itself (item_key ticket:<id>) is Eric's nudge from the board; any bot's counts.
    const nudgeUnanswered = !!wake && wake.item_key === `ticket:${id}` && nudges.has(`${id}|${wake.bot}`);
    if (wake) reasons.push(`${wake.bot} was ${nudgeUnanswered ? 'nudged' : 'woken'} ${etTime(new Date(wake.woken_at))} and hasn't replied${wake.retries > 0 ? ` (reminder ${wake.retries})` : ''}`);
    // Planner's court: QA is not what the ticket waits on right now (product threads are separate and stay).
    if (reasons.length) blockers.splice(0, blockers.length, ...blockers.filter((x) => x !== 'Waiting on QA'));
    else if (received && !started && (stage === 'Planning' || stage === 'Not started') && !blockers.length && over(idleSince, PLANNING_IDLE_MS)) reasons.push(`No Planner progress for ${ago(now.getTime() - Date.parse(idleSince!)).replace(/ ago$/, '')}`);
    const reason = reasons.join('; ') || null;
    if (reason) blockers.push('Stalled');
    const stalled = !!reason;

    const asked = posted ? etTime(new Date(Number(posted.ts) * 1000)) : null;
    const label = stage === 'Waiting on product' && asked ? `Waiting on product (asked ${asked})` : stage;
    const name = plan?.title || lin?.title || id;
    const parts = [name, touch ? `last bot touch ${ago(now.getTime() - Date.parse(touch))}` : 'no bot touch yet'];
    if (reason) parts.push(reason);
    // Whom the Nudge button wakes (null: waiting on Eric, product or Linear, or nothing to wake).
    // Rule: no nudge when every blocker is Waiting on you / product / Linear info and the row is not stalled (the endpoint accepts a picked bot anyway).
    const waitsOnly = blockers.length > 0 && !stalled && blockers.every((x) => WAIT_ONLY.has(x));
    const nudge: { bot: BoardBot; kind: 'nudge' | 'start' } | null = waitsOnly ? null : stalled
      ? { bot: stage === 'With Engineer' ? 'Engineer' : ((wake?.bot ?? 'Planner') as BoardBot), kind: 'nudge' }
      : blockers.includes('Not sent to Planner') ? { bot: 'Planner', kind: 'start' }
      : blockers.includes('Waiting on QA') ? { bot: 'QA', kind: 'nudge' } : null;
    const nudgedAt = (nudge && nudges.get(`${id}|${nudge.bot}`)) || null;
    const open_cards = openCards.map((d) => ({ id: d.id, title: d.title ?? d.question ?? d.id }));
    out.push({
      nudge: nudge && { ...nudge, emphasized: nudgeEmphasized(events, { stalled, nudge }, now) }, progress: ticketProgress(events, { blockers, stalled }, now),
      nudged: Object.fromEntries(BOARD_BOTS.flatMap((b) => (nudges.has(`${id}|${b}`) ? [[b, nudges.get(`${id}|${b}`)]] : []))), nudged_at: nudgedAt, nudge_ready_at: nudgedAt ? new Date(Date.parse(nudgedAt) + NUDGE_COOLDOWN_MS).toISOString() : null, nudge_unanswered: nudgeUnanswered, noted_at: notes.get(id) ?? null,
      ...(pr ? { pr: prBrief(pr) } : {}),
      id, name, title: parts.join(' · '), link: lin?.url || `${LINEAR}${id}`, status: stalled ? `${label} · stalled` : label, stage, ...(stageSource ? { stage_source: stageSource } : {}), received, blockers,
      open_cards, last_bot_touch: touch, stalled, stalled_reason: reason,
      ...(lin ? { linear_state: lin.state } : {}), ...(onProduct && posted?.permalink ? { product_link: posted.permalink } : {}),
    });
  }
  return out;
}

/** Whether the open-tickets file exists (the view says so when it does not). */
export const hasOpenTickets = (cfg: PlannerGlanceConfig) => openTickets(cfg.openTicketsFile) !== null;
