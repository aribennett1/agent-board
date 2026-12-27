import type { DatabaseSync } from 'node:sqlite';
import { BOARD_BOTS, raisedByFromId, raisedByOf } from '../ui/src/raisedBy.ts';

// The ticket ledger: one append-only table, ticket_events, written by code at every call site that touches a ticket, never by a bot.
// recordEvent is the only writer. It never throws (a ledger problem must not block the action it describes) and is idempotent through
// source_key, so the one-time backfill (backfillTicketEvents) and any replay never double-write. The progress timeline reads only from here.
//
// kinds: card.raised card.answered card.cleared card.superseded eric.answered answer.delivered bot.reply bot.notify bot.acted slack.drafted
//   slack.posted plan.written ticket.written detail.updated wake.sent wake.acked nudge.requested pr.opened pr.commit checks.failed checks.passed pr.merged

type Json = Record<string, any>;

export type TicketEvent = { id: number; ticket: string; bot: string | null; kind: string; at: string; detail: Json };
export type EventIn = { ticket: unknown; bot?: unknown; kind: string; at: string; detail?: Json; source_key?: string };

export const CLIP = 500;
export const clip = (s: unknown, n = CLIP): string => String(s ?? '').slice(0, n);

/** Every ROWS-n named in the values (ids, groups, keys, titles, links, branch names), upper case, once each. */
export function ticketsIn(...values: unknown[]): string[] {
  const found = values.flatMap((v) => (typeof v === 'string' ? v.match(/(?<![A-Za-z0-9])ROWS-\d+(?!\d)/gi) ?? [] : Array.isArray(v) ? ticketsIn(...v) : []));
  return [...new Set(found.map((t) => t.toUpperCase()))];
}

/** A board bot's proper name from any case ("planner", "qa"), or Eric / script; null for anything else. */
export const botName = (b: unknown): string | null => {
  const s = typeof b === 'string' ? b.trim().toLowerCase() : '';
  return BOARD_BOTS.find((x) => x.toLowerCase() === s) ?? (s === 'eric' ? 'Eric' : s === 'script' ? 'script' : null);
};

/** The bot a card id names ("planner-rows-1-q" → Planner), looking through "decision:<id>" keys and "<card>:<suffix>" ask ids. Null when no part of any value has a bot prefix. */
export const botFromKeys = (...values: unknown[]): string | null => {
  for (const v of values) for (const tok of typeof v === 'string' ? v.split(/[:|]/) : []) { const b = raisedByFromId(tok); if (b) return b; }
  return null;
};

const NOT_A_BOT_KIND = /^(pr|checks)\./;

/** The one resolver for who did an event: the named bot (AGENT_BOT), else raised_by, else the bot in the card id prefix. A script's notice is 'script'. Null when unknowable (the UI then says Board; GitHub only for pr.*, checks.*). */
export function resolveBot(kind: string, bot: unknown, ...ids: unknown[]): string | null {
  const named = botName(bot);
  if (named) return named;
  if (NOT_A_BOT_KIND.test(kind)) return null;
  const d = ids.find((x) => x && typeof x === 'object') as Json | undefined;
  return botName(d?.raised_by) ?? botFromKeys(...ids.filter((x) => typeof x === 'string'), ...(d ? [d.card, d.key, d.item, d.ask] : []));
}

/** Adds one row per ticket named in `ticket` (a string, or a list of anything that names tickets). Never throws; a repeat source_key is ignored. */
export function recordEvent(db: DatabaseSync, e: EventIn): void {
  try {
    const add = db.prepare('INSERT OR IGNORE INTO ticket_events (ticket, bot, kind, at, detail, source_key) VALUES (?, ?, ?, ?, ?, ?)');
    for (const t of ticketsIn(e.ticket)) add.run(t, resolveBot(e.kind, e.bot, e.detail), e.kind, e.at, JSON.stringify(e.detail ?? {}), e.source_key ? `${e.source_key}|${t}` : null);
  } catch { /* the ledger never blocks the action it records */ }
}

/** A ticket's events, oldest first. A row with no bot gets the one its card names, and the same reply recorded twice (the ab log line, then the details thread)
 *  shows once, as the richer row: same kind and card/key within 5 seconds, texts that do not disagree. Nothing is deleted from the table. */
export function readTimeline(db: DatabaseSync, ticket: string): TicketEvent[] {
  const events = (db.prepare('SELECT id, ticket, bot, kind, at, detail FROM ticket_events WHERE ticket = ? ORDER BY at, id').all(ticket.toUpperCase()) as Json[])
    .map((r) => { const detail = JSON.parse(r.detail); return { ...r, bot: r.bot ?? resolveBot(r.kind, null, detail), detail } as TicketEvent; });
  const out: TicketEvent[] = [];
  const score = (e: TicketEvent) => (e.bot ? 1 : 0) + (e.detail.text ? 1 : 0);
  for (const e of events) {
    const who = e.detail.key ?? e.detail.card;
    const t = Date.parse(e.at);
    const twin = who && !Number.isNaN(t) ? [...out].reverse().find((o) => o.kind === e.kind && (o.detail.key ?? o.detail.card) === who && Math.abs(Date.parse(o.at) - t) <= 5000) : undefined;
    if (!twin || (twin.detail.text && e.detail.text && twin.detail.text !== e.detail.text)) { out.push(e); continue; }
    if (score(e) > score(twin)) out[out.indexOf(twin)] = { ...e, bot: e.bot ?? twin.bot };
    else if (!twin.bot) twin.bot = e.bot;
  }
  return out;
}

// ---- what each writer knows ----

const doc = (db: DatabaseSync): Json => { try { return JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined)?.json ?? '{}'); } catch { return {}; } };

/** The card with this id, live or archived. */
function cardOf(db: DatabaseSync, id: string, b: Json = doc(db)): Json | null {
  const live = (b.decisions ?? []).find((d: Json) => d?.id === id);
  if (live) return live;
  try { return JSON.parse((db.prepare('SELECT json FROM archive_cards WHERE card_id = ?').get(id) as { json: string } | undefined)?.json ?? 'null'); } catch { return null; }
}

/** The tickets a card names (its id, group, title, link) and who raised it. */
function cardFacts(db: DatabaseSync, id: unknown, b?: Json): { tickets: string[]; bot: string | null; card: Json | null } {
  const c = typeof id === 'string' ? cardOf(db, id, b) : null;
  return { tickets: ticketsIn(id, c?.id, c?.group, c?.title, c?.card_ref, c?.link), bot: c ? raisedByOf(c) ?? null : null, card: c };
}

/** The card a board payload or ask is about, and every ticket it names (through the card too). */
export function payloadTickets(db: DatabaseSync, p: Json): { card?: string; tickets: string[] } {
  const card: string | undefined = [p.decision_id, p.card_id].find((x) => typeof x === 'string') ?? /^decision:(.+)$/.exec(String(p.item_key ?? ''))?.[1];
  return { card, tickets: [...cardFacts(db, card).tickets, ...ticketsIn(p.item_id, p.item_key, p.label, p.link, p.card_ref, p.group)] };
}

/** What Eric said, from any ask or webhook payload; `text` is clipped to CLIP. */
export function ericEvent(db: DatabaseSync, p: Json, text: string, at: string, key: string): void {
  const { card, tickets } = payloadTickets(db, p);
  recordEvent(db, { ticket: tickets, bot: 'Eric', kind: 'eric.answered', at, detail: { card, text: clip(text), event: p.event, ...(p.kind ? { ask: p.kind } : {}) }, source_key: key });
}

/**
 * One ui_log line ({at, bot?, op, ...}), written by bin/ab.mjs log() and read back by the backfill: the same mapping both times.
 * Records one ticket event for the ops it maps (raise, slack-draft, assistant, answer, clear, supersede, slack-posted, reply, plan, ticket,
 * detail, review-status); any other op is ignored. `b` is the board document to find the card in (default: the board in `db`); a card not
 * on it is looked up in archive_cards.
 * @no-example writes a ticket event row, covered by test/ticket-events.test.ts
 */
export function logEvent(db: DatabaseSync, o: Json, b?: Json): void {
  const KIND: Record<string, string> = { raise: 'card.raised', 'slack-draft': 'slack.drafted', assistant: 'card.raised', answer: 'eric.answered', clear: 'card.cleared', supersede: 'card.superseded',
    'slack-posted': 'slack.posted', reply: 'bot.reply', plan: 'plan.written', ticket: 'ticket.written', detail: 'detail.updated', 'review-status': 'review.status' };
  const kind = KIND[o.op];
  if (!kind) return;
  const id = o.id ?? /^decision:(.+)$/.exec(String(o.key ?? ''))?.[1];
  const f = cardFacts(db, id, b);
  const bot = o.op === 'answer' ? 'Eric' : resolveBot(kind, o.bot, { raised_by: f.bot }, id, o.key);
  recordEvent(db, {
    ticket: [...f.tickets, ...ticketsIn(o.key, o.group, o.by, o.pr, o.comment, o.text, o.link)], bot, kind, at: o.at,
    detail: { ...(id ? { card: id } : {}), ...(o.key ? { key: o.key } : {}), ...(o.by ? { by: o.by } : {}), ...(o.text ? { text: clip(o.text) } : {}), ...(o.status ? { status: o.status } : {}), ...(o.permalink ? { link: o.permalink } : {}), ...(f.card?.title ? { title: clip(f.card.title, 120) } : {}) },
    source_key: o.op === 'answer' ? `ask:${id}:answer` : `log:${o.op}:${o.at}:${id ?? o.key ?? ''}`,
  });
}

/** A wakes row: wake.sent at sent_at and, once the bot checked in, wake.acked (the task's ticket). Called live (board.ts) and by the backfill. */
export function wakeRowEvents(db: DatabaseSync, wakeId: number): void {
  try {
    const w = db.prepare('SELECT w.id, w.bot, w.reason, w.sent_at, w.send_ok, w.checkin_at, t.ticket, t.title FROM wakes w JOIN tasks t ON t.id = w.task_id WHERE w.id = ?').get(wakeId) as Json | undefined;
    if (!w) return;
    const ticket = ticketsIn(w.ticket, w.title);
    recordEvent(db, { ticket, bot: w.bot, kind: 'wake.sent', at: w.sent_at, detail: { reason: w.reason, ok: w.send_ok !== 0 }, source_key: `wakes:${w.id}:sent` });
    if (w.checkin_at) recordEvent(db, { ticket, bot: w.bot, kind: 'wake.acked', at: w.checkin_at, detail: { wake: w.id }, source_key: `wakes:${w.id}:acked` });
  } catch { /* the ledger never blocks the action it records */ }
}

// ---- one-time backfill ----

const BACKFILL = 'backfilled';

/** Fills the ledger from what the board already kept. Runs once (ticket_events_meta), and is idempotent through source_key anyway. */
export function backfillTicketEvents(db: DatabaseSync, force = false): void {
  if (!force && db.prepare('SELECT 1 FROM ticket_events_meta WHERE key = ?').get(BACKFILL)) return;
  try {
    db.exec('BEGIN');
    const b = doc(db);
    const rows = (sql: string) => { try { return db.prepare(sql).all() as Json[]; } catch { return []; } };
    const json = (r: Json) => { try { return JSON.parse(r.json); } catch { return {}; } };
    // The log first: a card's raise is the log's line when there is one, and its created_at only when the log never saw it.
    for (const r of [...rows('SELECT json FROM ui_log ORDER BY id'), ...rows('SELECT json FROM archive_ui_log ORDER BY id')]) logEvent(db, json(r), b);
    const cards = [...(b.decisions ?? []), ...rows('SELECT json FROM archive_cards').map(json)];
    for (const d of cards) {
      const f = cardFacts(db, d.id, { decisions: [d] });
      const logged = db.prepare("SELECT 1 FROM ticket_events WHERE kind = 'card.raised' AND json_extract(detail, '$.card') = ?").get(d.id);
      if (d.created_at && !logged) recordEvent(db, { ticket: f.tickets, bot: raisedByOf(d), kind: 'card.raised', at: d.created_at, detail: { card: d.id, title: clip(d.title, 120) }, source_key: `card:${d.id}:raised:${d.created_at}` });
    }
    const asks = [...(b.asks ?? []), ...rows('SELECT json FROM archive_asks').map(json)];
    for (const a of asks) if (a?.id && a.at) ericEvent(db, { item_key: a.item_key, label: a.label, link: a.link, kind: a.kind, event: 'ask' }, a.text, a.at, `ask:${a.id}`);
    for (const d of cards) if (d.answer?.answered_at) ericEvent(db, { decision_id: d.id, event: 'decision.answered' }, [d.answer.answer_label, d.answer.custom_text, d.answer.text].flat().filter((x) => typeof x === 'string').join(' '), d.answer.answered_at, `ask:${d.id}:answer`);
    for (const [key, det] of Object.entries<Json>(b.details ?? {})) for (const t of det?.thread ?? []) {
      if (t?.from !== 'bot' || !t.at) continue;
      const id = /^decision:(.+)$/.exec(key)?.[1];
      recordEvent(db, { ticket: [...cardFacts(db, id, b).tickets, ...ticketsIn(key)], bot: t.bot ?? raisedByOf({ id }), kind: 'bot.reply', at: t.at, detail: { key, text: clip(t.text) }, source_key: `log:reply:${t.at}:${key}` });
    }
    for (const r of rows('SELECT task, bot, at, ok, refs FROM bot_wake_log')) recordEvent(db, { ticket: ticketsIn(r.refs), bot: r.bot, kind: 'wake.sent', at: r.at, detail: { task: r.task, ok: r.ok === 1 }, source_key: `wake:${r.task}:${r.bot}:${r.at}` });
    for (const r of rows('SELECT json FROM ui_delivery_log').concat(rows('SELECT json FROM archive_ui_delivery_log'))) {
      const e = json(r);
      const card = e.decision_id ?? /^decision:(.+)$/.exec(String(e.item_key ?? ''))?.[1];
      recordEvent(db, { ticket: [e.item_key, ...cardFacts(db, e.decision_id, b).tickets], bot: e.bot, kind: 'answer.delivered', at: e.at, detail: { event: e.event, http: e.http, status: e.status, ...(card ? { card } : {}) }, source_key: `dlog:${e.event}:${e.at}:${e.item_key ?? e.decision_id ?? ''}` });
    }
    for (const r of rows('SELECT ask_id, delivered_at FROM ui_ask_delivered')) recordEvent(db, { ticket: cardFacts(db, r.ask_id.replace(/:[^:]*$/, ''), b).tickets, kind: 'answer.delivered', at: r.delivered_at, detail: { ask: r.ask_id, card: r.ask_id.replace(/:[^:]*$/, '') }, source_key: `deliv:${r.ask_id}` });
    for (const r of rows('SELECT id FROM wakes')) wakeRowEvents(db, r.id);
    for (const r of rows("SELECT key, bot, item_key, label, link, updated_at FROM wake_targets WHERE state = 'acted'")) recordEvent(db, { ticket: [r.item_key, r.label, r.link], bot: r.bot, kind: 'bot.acted', at: r.updated_at, detail: { item: r.item_key }, source_key: `acted:${r.key}:${r.updated_at}` });
    for (const r of [...rows('SELECT id, bot, text, link, created_at FROM ui_notifications'), ...rows('SELECT id, bot, text, link, created_at FROM archive_ui_notifications')]) notifyEvent(db, r);
    db.prepare('INSERT OR IGNORE INTO ticket_events_meta (key, value) VALUES (?, ?)').run(BACKFILL, new Date().toISOString());
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
  }
}

const REPAIR = 'bots-resolved';

/** One-time repair of rows written before every writer resolved the bot: where bot is NULL, take it from the card the row names (detail, or its source_key),
 *  or 'script' for a scheduled script's notice. pr.* and checks.* stay NULL (the UI says GitHub). Runs once under its own meta key. */
export function repairEventBots(db: DatabaseSync, force = false): void {
  if (!force && db.prepare('SELECT 1 FROM ticket_events_meta WHERE key = ?').get(REPAIR)) return;
  try {
    db.exec('BEGIN');
    const set = db.prepare('UPDATE ticket_events SET bot = ? WHERE id = ?');
    for (const r of db.prepare('SELECT id, kind, detail, source_key FROM ticket_events WHERE bot IS NULL').all() as Json[]) {
      let d: Json = {};
      try { d = JSON.parse(r.detail); } catch { /* resolve from the key alone */ }
      const bot = r.kind === 'bot.notify' && /scheduled script, not a bot/.test(String(d.text)) ? 'script' : resolveBot(r.kind, null, d, String(r.source_key ?? '').replace(/^(dlog|deliv|log|ask):/, ''));
      if (bot) set.run(bot, r.id);
    }
    db.prepare('INSERT OR IGNORE INTO ticket_events_meta (key, value) VALUES (?, ?)').run(REPAIR, new Date().toISOString());
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
  }
}

/** A ui_notifications row ({id, bot, text, link, created_at}) as bot.notify on each ticket its text or link names. A script's notice is attributed to script. */
export function notifyEvent(db: DatabaseSync, r: Json): void {
  recordEvent(db, { ticket: [r.text, r.link], bot: /scheduled script, not a bot/.test(r.text) ? 'script' : r.bot, kind: 'bot.notify', at: r.created_at, detail: { text: clip(r.text), ...(r.link ? { link: r.link } : {}) }, source_key: `notify:${r.id}` });
}

const NOTIFY_REPAIR = 'notify-events';

/** One-time repair: re-reads ui_notifications and archive_ui_notifications and adds any bot.notify event still missing (INSERT OR IGNORE on source_key), with the bot set,
 *  and fills the bot of an earlier bot.notify row that has none. Runs once under its own meta key. */
export function repairNotifyEvents(db: DatabaseSync, force = false): void {
  if (!force && db.prepare('SELECT 1 FROM ticket_events_meta WHERE key = ?').get(NOTIFY_REPAIR)) return;
  try {
    db.exec('BEGIN');
    const rows = (sql: string) => { try { return db.prepare(sql).all() as Json[]; } catch { return []; } };
    const fill = db.prepare("UPDATE ticket_events SET bot = ? WHERE kind = 'bot.notify' AND bot IS NULL AND source_key LIKE ?");
    for (const r of [...rows('SELECT id, bot, text, link, created_at FROM ui_notifications'), ...rows('SELECT id, bot, text, link, created_at FROM archive_ui_notifications')]) {
      notifyEvent(db, r);
      const bot = /scheduled script, not a bot/.test(r.text) ? 'script' : botName(r.bot);
      if (bot) fill.run(bot, `notify:${r.id}|%`);
    }
    db.prepare('INSERT OR IGNORE INTO ticket_events_meta (key, value) VALUES (?, ?)').run(NOTIFY_REPAIR, new Date().toISOString());
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
  }
}
