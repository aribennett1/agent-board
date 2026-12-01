import type { DatabaseSync } from 'node:sqlite';
import { hydrateRows } from './review-rows.ts';
import { makeBotSend, sendWake, shabbosGate } from './bot-wake.ts';
import type { DeliverOpts } from './deliver.ts';
import { isBoardBot, type BoardBot } from '../ui/src/raisedBy.ts';
import { startPoller } from './gh.ts';

// Wakes the bot that posted a product Slack message when someone replies in its thread.
// - The board has no Slack login. This is off unless AB_SLACK_BOT_TOKEN (a Slack app bot token) is set; with no token it does nothing
//   and says so once. The token is only sent to slack.com and never logged.
// - Threads come from cards with slack_posted (ab slack-posted <card-id> --channel C… --ts …). Every 10 minutes each one posted in
//   the last 14 days is read with conversations.replies; a reply that is not from a bot and is newer than the last one handed over
//   wakes the posting bot through sendWake (so wake-until-acted in src/rewake.ts follows it). slack_reply_seen holds the newest ts handed over.
// - A failed read or a refused wake leaves the reply for the next check. Nothing runs Friday 1 PM to Saturday 9 PM ET.

type Json = Record<string, any>;

export const SLACK_CHECK_MS = 10 * 60_000;
const MAX_AGE_MS = 14 * 24 * 3_600_000;
const TEXT_CLIP = 500;
export const SLACK_TASK = 'slack-replies';

export type SlackResponse = { ok: boolean; status: number; json: () => Promise<any> };
export type SlackFetch = (url: string, init: { method: string; headers: Record<string, string> }) => Promise<SlackResponse>;
export type SlackReplyPayload = {
  event: 'slack.reply';
  to_bot: BoardBot;
  item_key: string;
  card_id: string;
  channel: string;
  thread_ts: string;
  permalink: string | null;
  replies: { ts: string; user: string; text: string }[];
  instruction: string;
  read_more: string;
};
export type SlackReplyDeps = { token: string | null; fetchImpl?: SlackFetch; send: (p: SlackReplyPayload) => Promise<boolean> };

export const loadSlackToken = (env: Record<string, string | undefined> = process.env): string | null => env.AB_SLACK_BOT_TOKEN?.trim() || null;

let saidOff = false;

const clip = (s: unknown) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= TEXT_CLIP ? t : `${t.slice(0, TEXT_CLIP - 1).trimEnd()}…`;
};

/** One check of every recorded thread. Returns the card ids whose bot was woken. Never throws. */
export async function checkSlackReplies(db: DatabaseSync, now: Date, deps: SlackReplyDeps): Promise<string[]> {
  if (!deps.token) {
    if (!saidOff) console.log('slack-replies: off (AB_SLACK_BOT_TOKEN is not set); product thread replies are not watched');
    saidOff = true;
    return [];
  }
  if (shabbosGate(now)) return [];
  const fetchImpl = deps.fetchImpl ?? (fetch as unknown as SlackFetch);
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  let cards: Json[] = [];
  try {
    cards = row ? (hydrateRows(JSON.parse(row.json)).decisions ?? []) : [];
  } catch { /* an unreadable board means nothing to check */ }
  const woke: string[] = [];
  for (const d of cards) {
    const p = d?.slack_posted;
    const bot = p?.by ?? d?.raised_by;
    if (!p?.ts || !p.channel || !isBoardBot(bot) || now.getTime() - Number(p.ts) * 1000 > MAX_AGE_MS) continue;
    const seen = (db.prepare('SELECT last_ts FROM slack_reply_seen WHERE card_id = ?').get(d.id) as { last_ts: string } | undefined)?.last_ts ?? p.ts;
    let msgs: Json[] = [];
    try {
      const url = `https://slack.com/api/conversations.replies?channel=${encodeURIComponent(p.channel)}&ts=${encodeURIComponent(p.ts)}&oldest=${encodeURIComponent(seen)}&limit=50`;
      const r = await fetchImpl(url, { method: 'GET', headers: { Authorization: `Bearer ${deps.token}` } });
      const j = r.ok ? await r.json() : null;
      if (!j?.ok) {
        console.error(`slack-replies: could not read the thread for ${d.id}: ${j?.error ?? `HTTP ${r.status}`}`);
        continue;
      }
      msgs = j.messages ?? [];
    } catch {
      console.error(`slack-replies: could not read the thread for ${d.id}`);
      continue;
    }
    const fresh = msgs.filter((m) => typeof m?.ts === 'string' && Number(m.ts) > Number(seen) && m.ts !== p.ts && !m.bot_id && m.subtype !== 'bot_message');
    if (!fresh.length) continue;
    const payload: SlackReplyPayload = {
      event: 'slack.reply', to_bot: bot, item_key: `decision:${d.id}`, card_id: d.id, channel: p.channel, thread_ts: p.ts, permalink: p.permalink ?? null,
      replies: fresh.map((m) => ({ ts: m.ts, user: String(m.user ?? ''), text: clip(m.text) })),
      instruction: 'Someone replied in the Slack thread you posted. Read it, act on it, then write on the board (ab reply or ab raise).',
      read_more: `ab context --bot ${bot}`,
    };
    const at = now.toISOString();
    const ok = await sendWake({
      db, send: deps.send, payload, task: SLACK_TASK, bot: bot.toLowerCase(), at, refs: [d.id, ...fresh.map((m) => m.ts)],
      targets: [{ kind: 'ask', bot, item_key: payload.item_key, label: `a product reply in Slack on "${clip(d.title).slice(0, 80)}"`, link: p.permalink ?? null }],
      okLine: `slack-replies: woke ${bot} for ${fresh.length} new reply(ies) on ${d.id}`, failLine: `slack-replies: ${bot}'s webhook did not accept the wake for ${d.id}; retry next check`,
    });
    if (!ok) continue;
    db.prepare('INSERT INTO slack_reply_seen (card_id, last_ts, updated_at) VALUES (?, ?, ?) ON CONFLICT(card_id) DO UPDATE SET last_ts = excluded.last_ts, updated_at = excluded.updated_at').run(d.id, fresh[fresh.length - 1].ts, at);
    woke.push(d.id);
  }
  return woke;
}

/** Sends through the posting bot's own webhook only. */
export const makeSlackReplySend = (db: DatabaseSync, opts: DeliverOpts = {}) => makeBotSend<SlackReplyPayload>(db, opts);

/** Runs every SLACK_CHECK_MS inside the server. With no token it only says once that it is off. */
export function startSlackReplyTimer(db: DatabaseSync, deps: SlackReplyDeps, everyMs = SLACK_CHECK_MS): () => void {
  if (!deps.token) {
    void checkSlackReplies(db, new Date(), deps);
    return () => {};
  }
  return startPoller(SLACK_TASK, () => checkSlackReplies(db, new Date(), deps), everyMs);
}
