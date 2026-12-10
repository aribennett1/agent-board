import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { hydrateRows } from './review-rows.ts';
import { makeBotSend, shabbosGate, wakeBot } from './bot-wake.ts';
import type { DeliverOpts } from './deliver.ts';
import { isBoardBot, type BoardBot } from '../ui/src/raisedBy.ts';
import { errText, retryTransientRead, startPoller } from './gh.ts';
import { reportFailure } from './failure-hook.ts';

// Wakes the bot that posted a product Slack message when someone replies in its thread.
// - It reads with SLACK_USER_TOKEN (Eric's user token, the one Slack Send posts with) when set, else AB_SLACK_BOT_TOKEN (a Slack app bot token);
//   with neither it is off, does nothing and says so once. The token is only sent to slack.com and never logged.
//   With a user token the messages Eric sent himself (auth.test says who the token is) are not replies: only other people's wake the bot.
// - Threads come from cards with slack_posted (ab slack-posted <card-id> --channel C… --ts …). Every 10 minutes each one posted in
//   the last 14 days is read with conversations.replies (asked by the thread's root: a post that went into an existing thread, card.slack.thread_ts,
//   is a reply itself, and Slack answers thread_not_found when asked by a reply's ts); a reply that is not from a bot and is newer than the last one handed over
//   wakes the thread's owner (slackThreads: the newest open card posted there; closed cards never wake) once per thread, through wakeBot as an act wake (so src/rewake.ts follows the item decision:<card> to proof). slack_reply_seen holds the newest ts handed over.
// - A failed read or a refused wake leaves the reply for the next check. A read that throws (a network blip, not a Slack error answer) is tried again
//   after 2 s and 5 s; if it still throws, the pass stops there with one failure report (ref network) and the next check reads every thread again
//   (Dec 8 2026 2:12 PM ET: one blip failed three threads in one pass and woke triage with no cause in the error). Nothing runs Friday 1 PM to Saturday 9 PM ET.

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
export type SlackReplyDeps = { token: string | null; fetchImpl?: SlackFetch; send: (p: SlackReplyPayload) => Promise<boolean>; retryDelaysMs?: number[] };

export const loadSlackToken = (env: Record<string, string | undefined> = process.env): string | null => env.SLACK_USER_TOKEN?.trim() || env.AB_SLACK_BOT_TOKEN?.trim() || null;

const selfIds = new Map<string, string>();
/** The Slack user a user token belongs to (cached); null for a bot token, whose own messages carry bot_id, or when Slack cannot say. */
async function selfOf(token: string, fetchImpl: SlackFetch): Promise<string | null | undefined> {
  if (token.startsWith('xoxb-')) return null;
  const known = selfIds.get(token);
  if (known) return known;
  try {
    const r = await fetchImpl('https://slack.com/api/auth.test', { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
    const j = r.ok ? await r.json() : null;
    if (j?.ok && typeof j.user_id === 'string' && j.user_id) return selfIds.set(token, j.user_id).get(token);
  } catch { /* undefined below */ }
  return undefined;
}

let saidOff = false;

// A token without the history scope for a channel kind (DMs need im:history, group DMs mpim:history) gets missing_scope on every
// read there. One report names the scope to add, then that kind is skipped for SCOPE_RETRY_MS so it stops failing every check;
// after the scope is added (and the Slack app reinstalled) the next retry reads those threads again (Dec 9 2026: Planner's DM to
// Alex Glover, planner-rows-6296-slack-alex-dev-merge, failed because SLACK_USER_TOKEN has channels/groups:history but not im:history).
export const SCOPE_RETRY_MS = 6 * 3_600_000;
// Kept in slack_scope_gaps, not memory: every push restarts the live server, and an in-memory gap re-reported the same known
// missing scope after each restart (the failure hook only dedupes for 10 minutes) (Dec 9 2026, scope:im:history woke Grok Bot again at 4:41 PM ET).
const gapKey = (token: string, scope: string) => `${createHash('sha256').update(token).digest('hex').slice(0, 16)}|${scope}`;
const gapAt = (db: DatabaseSync, key: string) => (db.prepare('SELECT at_ms FROM slack_scope_gaps WHERE gap = ?').get(key) as { at_ms: number } | undefined)?.at_ms;
const scopeFor = (channel: string) => (channel.startsWith('D') ? 'im:history' : channel.startsWith('G') ? 'mpim:history' : 'channels:history');

const clip = (s: unknown) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= TEXT_CLIP ? t : `${t.slice(0, TEXT_CLIP - 1).trimEnd()}…`;
};

/** One check of every recorded thread. Returns the card ids whose bot was woken. Never throws. */
export async function checkSlackReplies(db: DatabaseSync, now: Date, deps: SlackReplyDeps): Promise<string[]> {
  if (!deps.token) {
    if (!saidOff) console.log('slack-replies: off (SLACK_USER_TOKEN and AB_SLACK_BOT_TOKEN are not set); product thread replies are not watched');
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
  const self = cards.some((d) => d?.slack_posted?.ts) ? await selfOf(deps.token, fetchImpl) : null;
  if (self === undefined) {
    console.error('slack-replies: could not tell whose token this is; checking again next time');
    void reportFailure(db, { kind: 'slack-replies', ref: 'token', error: 'could not tell whose token this is' });
    return [];
  }
  for (const { owner: d, all: inThread } of slackThreads(db, cards, now)) {
    const p = d.slack_posted;
    const bot = p.by ?? d.raised_by;
    const root = String(d?.slack?.thread_ts || p.thread_ts || p.ts);
    const scope = scopeFor(String(p.channel));
    const gap = gapKey(deps.token, scope);
    const lastGap = gapAt(db, gap);
    if (lastGap !== undefined && now.getTime() - lastGap < SCOPE_RETRY_MS) continue;
    const seenOf = db.prepare('SELECT last_ts FROM slack_reply_seen WHERE card_id = ?');
    // The newest reply already handed over for ANY card in this thread: a reply is handed over once per thread, not once per card.
    const seen = inThread.map((c) => (seenOf.get(c.id) as { last_ts: string } | undefined)?.last_ts ?? c.slack_posted.ts).reduce((x, y) => (Number(y) > Number(x) ? y : x));
    let msgs: Json[] = [];
    try {
      const url = `https://slack.com/api/conversations.replies?channel=${encodeURIComponent(p.channel)}&ts=${encodeURIComponent(root)}&oldest=${encodeURIComponent(seen)}&limit=50`;
      const { r, j } = await retryTransientRead(async () => {
        const r = await fetchImpl(url, { method: 'GET', headers: { Authorization: `Bearer ${deps.token}` } });
        return { r, j: r.ok ? await r.json() : null };
      }, deps.retryDelaysMs, () => true);
      if (j?.error === 'missing_scope') {
        const first = lastGap === undefined;
        db.prepare('INSERT INTO slack_scope_gaps (gap, at_ms) VALUES (?, ?) ON CONFLICT(gap) DO UPDATE SET at_ms = excluded.at_ms').run(gap, now.getTime());
        console.error(`slack-replies: the Slack token lacks ${scope}, so replies in ${d.id}'s thread (and others like it) are not watched; retrying in 6 h`);
        if (first) void reportFailure(db, { kind: 'slack-replies', ref: `scope:${scope}`, error: `missing_scope: the Slack token needs ${scope} to watch replies there; add it to the Slack app's user scopes and reinstall`, detail: `first card: ${d.id}` });
        continue;
      }
      if (!j?.ok) {
        console.error(`slack-replies: could not read the thread for ${d.id}: ${j?.error ?? `HTTP ${r.status}`}`);
        void reportFailure(db, { kind: 'slack-replies', ref: d.id, error: j?.error ?? `HTTP ${r.status}` });
        continue;
      }
      msgs = j.messages ?? [];
      if (lastGap !== undefined) db.prepare('DELETE FROM slack_scope_gaps WHERE gap = ?').run(gap);
    } catch (e) {
      console.error(`slack-replies: could not reach Slack reading ${d.id}, even after retries: ${errText(e)}; every thread is read again next check`);
      void reportFailure(db, { kind: 'slack-replies', ref: 'network', error: `could not reach Slack after retries: ${errText(e)}`, detail: `first card: ${d.id}` });
      break;
    }
    const posted = new Set(inThread.map((c) => String(c.slack_posted.ts)));
    const fresh = msgs.filter((m) => typeof m?.ts === 'string' && Number(m.ts) > Number(seen) && !posted.has(m.ts) && !m.bot_id && m.subtype !== 'bot_message' && !(self && m.user === self));
    if (!fresh.length) continue;
    const payload: SlackReplyPayload = {
      event: 'slack.reply', to_bot: bot, item_key: `decision:${d.id}`, card_id: d.id, channel: p.channel, thread_ts: root, permalink: p.permalink ?? null,
      replies: fresh.map((m) => ({ ts: m.ts, user: String(m.user ?? ''), text: clip(m.text) })),
      instruction: 'Someone replied in the Slack thread you posted. Read it, act on it, then write on the board (ab reply or ab raise).',
      read_more: `ab context --bot ${bot}`,
    };
    const at = now.toISOString();
    const label = `a product reply in Slack on "${clip(d.title).slice(0, 80)}"`;
    const ok = await wakeBot({
      db, kind: 'act', send: deps.send, payload, task: SLACK_TASK, bot: bot.toLowerCase(), at, refs: [d.id, ...fresh.map((m) => m.ts)],
      items: [{ key: payload.item_key, kind: 'slack_reply', ref: `${payload.item_key} – ${label}`, label, link: p.permalink ?? null, state: `${p.channel}:${root}:${fresh[fresh.length - 1].ts}` }],
      okLine: `slack-replies: woke ${bot} for ${fresh.length} new reply(ies) on ${d.id}`, failLine: `slack-replies: ${bot}'s webhook did not accept the wake for ${d.id}; retry next check`,
    });
    if (!ok) continue;
    const mark = db.prepare('INSERT INTO slack_reply_seen (card_id, last_ts, updated_at) VALUES (?, ?, ?) ON CONFLICT(card_id) DO UPDATE SET last_ts = excluded.last_ts, updated_at = excluded.updated_at');
    for (const c of inThread) mark.run(c.id, fresh[fresh.length - 1].ts, at);
    woke.push(d.id);
  }
  return woke;
}

/** Closed: replaced by another card, or cleared off the board (a tombstone not restored). Its thread replies wake nobody for it. */
function closedCard(db: DatabaseSync, d: Json): boolean {
  if (d.superseded_by) return true;
  const t = db.prepare('SELECT json FROM ui_tombstones WHERE card_id = ? ORDER BY id DESC LIMIT 1').get(String(d.id)) as { json: string } | undefined;
  try { return !!t && !JSON.parse(t.json).restored; } catch { return false; }
}

/**
 * One owner per Slack thread (dr eggbot, Dec 10 2026: Planner and Engineer were both woken on one PTO-times thread, for cards already closed).
 * Cards posted in the last 14 days are grouped by channel + thread root; the owner is the newest open card, and its bot is the only one woken.
 * A thread whose cards are all closed is not read at all.
 */
export function slackThreads(db: DatabaseSync, cards: Json[], now: Date): { owner: Json; all: Json[] }[] {
  const threads = new Map<string, Json[]>();
  for (const d of cards) {
    const p = d?.slack_posted;
    if (!p?.ts || !p.channel || !isBoardBot(p.by ?? d?.raised_by) || now.getTime() - Number(p.ts) * 1000 > MAX_AGE_MS) continue;
    const k = `${p.channel}|${String(d?.slack?.thread_ts || p.thread_ts || p.ts)}`;
    threads.set(k, [...(threads.get(k) ?? []), d]);
  }
  const out: { owner: Json; all: Json[] }[] = [];
  for (const all of threads.values()) {
    const open = all.filter((d) => !closedCard(db, d)).sort((x, y) => Number(y.slack_posted.ts) - Number(x.slack_posted.ts));
    if (open.length) out.push({ owner: open[0], all });
  }
  return out;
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
