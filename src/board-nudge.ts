import type { DatabaseSync } from 'node:sqlite';
import type { BoardBot } from '../ui/src/raisedBy.ts';
import { etTime, makeBotSend, sendWake, shabbosGate, type WakeTarget } from './bot-wake.ts';
import type { DeliverOpts } from './deliver.ts';
import { answerText, ticketCards } from './planner-glance.ts';

// Eric's Nudge button: wake the bot a ticket row waits on (the row's server-computed `nudge`, src/planner-glance.ts) with the ticket, its
// stage, why it waits or stalled, and his newest answer on the ticket's cards that the bot has not acted on, verbatim.
// One wake path (sendWake -> the bot's own webhook) and a wake target ticket:<id>, so the backstop in src/rewake.ts follows it.
// Nothing is posted outside the board. One nudge per ticket and bot per 10 minutes (the row's nudge_ready_at).

type Json = Record<string, any>;

export type NudgePayload = {
  event: 'board.nudge';
  to_bot: BoardBot;
  item_key: string;
  item: string;
  link: string | null;
  stage: string;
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

export function nudgePayload(row: Json, answer: string | null): NudgePayload {
  const { bot, kind } = row.nudge;
  const why = row.stalled_reason ?? (kind === 'start' ? 'Not sent to Planner yet' : row.stage);
  return {
    event: 'board.nudge', to_bot: bot, item_key: `ticket:${row.id}`, item: `${row.id} ${row.name}`, link: row.link, stage: row.stage, kind, reason: why, eric_answer: answer,
    instruction: kind === 'start'
      ? `Eric sent ${row.id} to you from the board. Start planning it the usual way.`
      : `Eric nudged you from the board: ${row.id} is ${row.stage}${row.stalled_reason ? ` (${row.stalled_reason})` : ''}. Act on it now: act on his answer below if there is one, or post an update or the next card on the board.`,
    read_more: `ab context --bot ${bot}`,
  };
}

/** Runs one nudge for `ticket` against the glance rows and board. Returns the HTTP status and body. */
export async function nudgeTicket(db: DatabaseSync, board: Json, ticket: unknown, now: Date, opts: DeliverOpts = {}): Promise<{ status: number; body: Json }> {
  if (shabbosGate(now)) return { status: 423, body: { error: 'Shabbos: nudges resume Saturday 9 PM ET' } };
  const row = typeof ticket === 'string' ? (board.glance?.planner ?? []).find((r: Json) => r.id === ticket.toUpperCase()) : undefined;
  if (!row) return { status: 404, body: { error: 'No such ticket' } };
  if (!row.nudge) return { status: 409, body: { error: `${row.id} is not waiting on a bot` } };
  if (row.nudge_ready_at && row.nudge_ready_at > now.toISOString()) return { status: 429, body: { error: `You can nudge ${row.nudge.bot} again at ${etTime(new Date(row.nudge_ready_at))}`, retry_at: row.nudge_ready_at } };
  const payload = nudgePayload(row, unactedAnswer(board.decisions ?? [], row.id, row.last_bot_touch));
  const bot: BoardBot = row.nudge.bot;
  const target: WakeTarget = { kind: 'ask', bot, item_key: payload.item_key, label: payload.item, link: row.link };
  const ok = await sendWake({
    db, send: makeBotSend<NudgePayload>(db, { ...opts, now: () => now }), payload, task: 'board-nudge', bot: bot.toLowerCase(), at: now.toISOString(), refs: [row.id, row.nudge.kind, bot], targets: [target],
    okLine: `board-nudge: woke ${bot} on ${row.id}`, failLine: `board-nudge: ${bot}'s webhook did not accept the nudge on ${row.id}`,
  });
  return ok ? { status: 200, body: { ok: true, bot, kind: row.nudge.kind, nudged_at: now.toISOString() } } : { status: 502, body: { error: `${bot}'s webhook did not accept the nudge` } };
}
