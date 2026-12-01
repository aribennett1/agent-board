import type { DatabaseSync } from 'node:sqlite';
import { isBoardBot, type BoardBot } from '../ui/src/raisedBy.ts';
import { elapsed } from '../ui/src/elapsed.ts';
import { etTime, makeBotSend, shabbosGate, wakeBot } from './bot-wake.ts';
import type { DeliverOpts } from './deliver.ts';
import { answerText, lastNudges, NUDGE_COOLDOWN_MS, ticketCards } from './planner-glance.ts';
import { recordEvent } from './ticket-events.ts';

// Eric's Nudge button: wake a bot about a ticket row with the ticket, its stage, the current step and how long it has run, why it waits or
// stalled, and his newest answer on the ticket's cards that the bot has not acted on, verbatim. The bot is the one he picked (any board bot),
// else the row's server-computed `nudge.bot` (src/planner-glance.ts); with no pick, a row that waits on Eric, product or Linear is refused.
// An act wake (wakeBot, src/bot-wake.ts) with the item ticket:<id>: src/rewake.ts follows it to proof and re-wakes after 10 minutes.
// Nothing is posted outside the board. One nudge per ticket and bot per 10 minutes (the row's nudge_ready_at).

type Json = Record<string, any>;

export type NudgePayload = {
  event: 'board.nudge';
  to_bot: BoardBot;
  item_key: string;
  item: string;
  link: string | null;
  stage: string;
  step: { label: string; elapsed: string } | null;
  kind: 'nudge' | 'start';
  reason: string;
  eric_answer: string | null;
  instruction: string;
  read_more: string;
};

/** Eric's newest answer on the ticket's cards that is newer than the row's last bot touch; null if none. Never clipped. */
export function unactedAnswer(decisions: Json[], id: string, touch: string | null): string | null {
  const a = ticketCards(decisions, id).filter((d) => d.answer && (!touch || String(d.answer.answered_at ?? '') > touch))
    .sort((x, y) => String(y.answer.answered_at ?? '').localeCompare(String(x.answer.answered_at ?? '')))[0];
  return a ? answerText(a) || null : null;
}

export function nudgePayload(row: Json, bot: BoardBot, answer: string | null): NudgePayload {
  const kind = row.nudge?.kind === 'start' && bot === 'Planner' ? 'start' : 'nudge';
  const cur = (row.progress?.steps ?? []).find((s: Json) => s.state === 'current');
  const why = row.stalled_reason ?? (kind === 'start' ? 'Not sent to Planner yet' : row.stage);
  return {
    event: 'board.nudge', to_bot: bot, item_key: `ticket:${row.id}`, item: `${row.id} ${row.name}`, link: row.link, stage: row.stage, step: cur ? { label: cur.label, elapsed: elapsed(cur.elapsed_ms) } : null, kind, reason: why, eric_answer: answer,
    instruction: kind === 'start'
      ? `Eric sent ${row.id} to you from the board. Start planning it the usual way.`
      : `Eric nudged you from the board: ${row.id} is ${row.stage}${cur ? `, at "${cur.label}" for ${elapsed(cur.elapsed_ms)}` : ''}${row.stalled_reason ? ` (${row.stalled_reason})` : ''}. Act on it now: act on his answer below if there is one, or post an update or the next card on the board.`,
    read_more: `ab context --bot ${bot}`,
  };
}

/** Runs one nudge of `ticket` (to `pick`, else the row's nudge bot) against the glance rows and board. Returns the HTTP status and body. */
export async function nudgeTicket(db: DatabaseSync, board: Json, ticket: unknown, pick: unknown, now: Date, opts: DeliverOpts = {}): Promise<{ status: number; body: Json }> {
  if (shabbosGate(now)) return { status: 423, body: { error: 'Shabbos: nudges resume Saturday 9 PM ET' } };
  if (pick !== undefined && !isBoardBot(pick)) return { status: 400, body: { error: 'Unknown bot' } };
  const row = typeof ticket === 'string' ? (board.glance?.planner ?? []).find((r: Json) => r.id === ticket.toUpperCase()) : undefined;
  if (!row) return { status: 404, body: { error: 'No such ticket' } };
  const bot: BoardBot | undefined = pick ?? row.nudge?.bot;
  if (!bot) return { status: 409, body: { error: `${row.id} is not waiting on a bot` } };
  const last = lastNudges(db).get(`${row.id}|${bot}`);
  const readyAt = last ? new Date(Date.parse(last) + NUDGE_COOLDOWN_MS) : null;
  if (readyAt && readyAt > now) return { status: 429, body: { error: `You can nudge ${bot} again at ${etTime(readyAt)}`, retry_at: readyAt.toISOString() } };
  const payload = nudgePayload(row, bot, unactedAnswer(board.decisions ?? [], row.id, row.last_bot_touch));
  const item = { key: payload.item_key, kind: 'nudge', ref: `${payload.item_key} – Eric nudged you: ${payload.item} is ${row.stage}`, link: row.link ?? null, label: payload.item };
  const at = now.toISOString();
  const ok = await wakeBot({
    db, kind: 'act', items: [item], send: makeBotSend<NudgePayload>(db, { ...opts, now: () => now }), payload, task: 'board-nudge', bot: bot.toLowerCase(), at, refs: [row.id, payload.kind, bot],
    okLine: `board-nudge: woke ${bot} on ${row.id}`, failLine: `board-nudge: ${bot}'s webhook did not accept the nudge on ${row.id}`,
  });
  recordEvent(db, { ticket: row.id, bot, kind: 'nudge.requested', at, detail: { ok, kind: payload.kind, picked: pick !== undefined, ...(payload.step ? { step: payload.step.label } : {}) }, source_key: `nudge:${bot}:${at}` });
  return ok ? { status: 200, body: { ok: true, bot, kind: payload.kind, nudged_at: at } } : { status: 502, body: { error: `${bot}'s webhook did not accept the nudge` } };
}
