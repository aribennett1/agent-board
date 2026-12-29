// The board posts an approved Slack draft itself. When Eric taps Send to Slack on a slack_draft card, the server posts HIS text
// (the edited text from the card, not the bot's original draft) to Slack as him, and the bot is only told afterwards that it is done.
// - Needs SLACK_USER_TOKEN (an xoxp user token with chat:write, channels:history, groups:history; channels:write lets it auto-join). It is sent only to slack.com and never logged
//   or stored. Without it Send fails with a plain message on the card and the bot is not told to post.
// - The text always starts with SLACK_PREFIX (added if he removed it), goes in the card's thread when it has thread_ts, and is sent as
//   markdown_text (standard markdown: **bold**, [links](url)), never together with text.
// - Safe to repeat: a card with slack_posted via board is never posted again; one send per card at a time (in-process lock). A failure after
//   Slack may have taken the message (timeout, network, 5xx) is stored on the card as slack_error.maybe_posted, and the next Send first looks at
//   the thread (conversations.replies) or channel (conversations.history) for a recent message by the token's user with the same text and adopts it.
// - State lives on the card, written through `ab`: slack_posted {channel, ts, permalink, by, via: board, text} on success (src/slack-replies.ts then
//   watches the thread), slack_error {message, at, maybe_posted?} on failure (the card stays open and answerable).
// - not_in_channel: the board joins the channel as Eric (conversations.join) and retries the post once. A failed join is shown with Slack's exact
//   reason (not_in_channel (auto-join failed: missing_scope)); at most one join and one retry per Send (Eric, dr eggbot chat t120u, Dec 12 2026 9:37 PM ET).
//   When the join fails, the board raises <card id>-slack-join: a slack_draft card with the same channel, thread and approved text that asks Eric
//   to join the channel himself and tap Send to Slack (the normal Send path), or Don't send. The original card is superseded by it, so the
//   background retry never posts it a second time. A failing Send on the join card leaves it open with the error (Eric, dr eggbot chat t125u,
//   Dec 12 2026 9:47 PM ET: 'put up another card saying that I should manually join the channel, then try again').
// - Success returns the notice for the bot (slack.sent): already posted as Eric, with the permalink, and not to be posted again.

import { approvedFor, changedAfterApproval, dueRetries, markAttempt } from './message-approval.ts';
import type { DatabaseSync } from 'node:sqlite';
import { errText } from './gh.ts';
import { runAbRetrying } from './ab-retry.ts';
import { hydrateRows } from './review-rows.ts';
import { SLACK_PREFIX, isSlackDraft } from './slack-draft.ts';
import { reportFailure } from './failure-hook.ts';
import { cardEverExisted, forgetClosedCard, openCard, settleCards, writeCard as writeScriptCard } from './card-write.ts';
import type { BoardBot } from '../ui/src/raisedBy.ts';

type Json = Record<string, any>;

const MAX_TEXT = 12_000; // chat.postMessage markdown_text limit
const ADOPT_WINDOW_S = 15 * 60; // an unknown-outcome post is looked for among messages this recent
const SLACK_TIMEOUT_MS = 15_000;

/** One Slack Web API call. Resolves the parsed JSON (ok may be false); rejects with SlackCallError for HTTP and network failures. Injectable for tests. */
export type SlackCall = (method: string, params: Json, token: string) => Promise<Json>;

export class SlackCallError extends Error {
  /** unknown: Slack may have processed the request (network, timeout, 5xx). */
  unknown: boolean;
  constructor(message: string, unknown: boolean) {
    super(message);
    this.unknown = unknown;
  }
}

export const realSlack: SlackCall = async (method, params, token) => {
  const get = method !== 'chat.postMessage' && method !== 'conversations.join';
  const url = `https://slack.com/api/${method}${get ? `?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}` : ''}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: get ? 'GET' : 'POST', signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${token}`, ...(get ? {} : { 'Content-Type': 'application/json; charset=utf-8' }) },
      ...(get ? {} : { body: JSON.stringify(params) }),
    });
  } catch (e) {
    throw new SlackCallError(`could not reach Slack (${(e as Error)?.name === 'TimeoutError' ? 'timed out' : 'network error'})`, true);
  }
  if (!res.ok) throw new SlackCallError(`Slack returned HTTP ${res.status}`, res.status >= 500);
  try {
    return await res.json();
  } catch {
    throw new SlackCallError('Slack sent an unreadable reply', true);
  }
};

export const NO_TOKEN = 'Slack Send is off: SLACK_USER_TOKEN is not set';

/** The text to post: his text with the standing attribution line first. */
export function withPrefix(text: string): string {
  const t = text.trim();
  return t.startsWith(SLACK_PREFIX) ? t : `${SLACK_PREFIX}\n\n${t}`;
}

/** The join card's id is the original's plus this suffix, so it keeps the author's id prefix (raise-core). */
export const JOIN_CARD_SUFFIX = '-slack-join';
const JOIN_FAILED = /^Slack refused it: not_in_channel \((?:auto-join failed: ([^)]*)|after auto-joining the channel)\)/;

/** Why the board could not get Eric into the channel, in plain words. */
function joinReason(error: string): string | null {
  const m = JOIN_FAILED.exec(error);
  if (!m) return null;
  const code = m[1];
  if (code === undefined) return 'Slack still said you are not in the channel after the board joined it';
  if (code === 'missing_scope') return 'the Slack token is missing the channels:write scope, so it cannot join channels (missing_scope)';
  if (code === 'method_not_supported_for_channel_type') return 'it is a private channel, so someone in it has to invite you (method_not_supported_for_channel_type)';
  return `Slack refused the join: ${code}`;
}

export type SendOutcome =
  | { ok: true; ts: string; permalink: string | null; text: string; channel: string; thread_ts: string | null; adopted: boolean; duplicate: boolean; bot: string | null; card_id: string }
  | { ok: false; error: string }
  | { ok: null; skipped: 'inflight' };

export type SlackSendDeps = {
  db: DatabaseSync;
  /** Runs `ab` (the same runner the UI routes use); slack-posted and slack-error write the card. */
  runAb: (args: string[], stdin?: string) => Promise<{ code: number | null; timedOut?: boolean }>;
  /** Waits between retries of a card write that found the board busy (src/ab-retry.ts); default 1 s, 3 s. */
  abRetryDelaysMs?: readonly number[];
  slack?: SlackCall;
  env?: Record<string, string | undefined>;
  now?: () => Date;
};

class Fail extends Error {
  maybePosted: boolean;
  constructor(message: string, maybePosted = false) {
    super(message);
    this.maybePosted = maybePosted;
  }
}

export function makeSlackSend(deps: SlackSendDeps) {
  const slack = deps.slack ?? realSlack;
  const now = deps.now ?? (() => new Date());
  const inflight = new Set<string>();
  let me: { token: string; id: string } | null = null;

  const cardOf = (id: string): Json | undefined => {
    const row = deps.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    try { return row ? (hydrateRows(JSON.parse(row.json)).decisions ?? []).find((d: Json) => d?.id === id) : undefined; } catch { return undefined; }
  };
  const call = async (method: string, params: Json, token: string) => {
    let j: Json;
    try { j = await slack(method, params, token); } catch (e) {
      throw new Fail(e instanceof SlackCallError ? e.message : `could not reach Slack (${errText(e)})`, e instanceof SlackCallError ? e.unknown : true);
    }
    if (!j?.ok) throw new Fail(`Slack refused it: ${typeof j?.error === 'string' ? j.error : 'unknown error'}`);
    return j;
  };
  /** chat.postMessage; on not_in_channel joins the channel and retries exactly once. */
  async function postMessage(params: Json, token: string): Promise<Json> {
    try {
      return await call('chat.postMessage', params, token);
    } catch (e) {
      if (!(e instanceof Fail) || e.message !== 'Slack refused it: not_in_channel') throw e;
    }
    let joined: Json;
    try { joined = await slack('conversations.join', { channel: params.channel }, token); } catch (e) {
      throw new Fail(`Slack refused it: not_in_channel (auto-join failed: ${e instanceof SlackCallError ? e.message : errText(e)})`);
    }
    if (!joined?.ok && joined?.error !== 'already_in_channel') {
      throw new Fail(`Slack refused it: not_in_channel (auto-join failed: ${typeof joined?.error === 'string' ? joined.error : 'unknown error'})`);
    }
    try {
      return await call('chat.postMessage', params, token);
    } catch (e) {
      if (e instanceof Fail) throw new Fail(`${e.message} (after auto-joining the channel)`, e.maybePosted);
      throw e;
    }
  }
  async function whoami(token: string): Promise<string> {
    if (me?.token !== token) me = { token, id: String((await call('auth.test', {}, token)).user_id ?? '') };
    if (!me.id) throw new Fail('Slack did not say whose token this is');
    return me.id;
  }
  /** A recent message by the token's user with exactly this text, in the card's thread or the channel. */
  async function findPosted(token: string, channel: string, threadTs: string | null, text: string): Promise<{ ts: string } | null> {
    const user = await whoami(token);
    const oldest = String(Math.floor(now().getTime() / 1000) - ADOPT_WINDOW_S);
    const j = threadTs ? await call('conversations.replies', { channel, ts: threadTs, oldest, limit: 100 }, token) : await call('conversations.history', { channel, oldest, limit: 100 }, token);
    const same = (m: Json) => m.text === text || (Array.isArray(m.blocks) && m.blocks.some((b: Json) => b?.type === 'markdown' && b.text === text));
    const m = (Array.isArray(j.messages) ? j.messages : []).find((x: Json) => x?.user === user && typeof x.ts === 'string' && x.ts !== threadTs && same(x));
    return m ? { ts: m.ts } : null;
  }
  /**
   * After a failed auto-join: raises <id>-slack-join (once per original card; an open one is reused) and supersedes the original with it.
   * Returns the join card id, or null when this is not a join failure, the card is already a join card, or the raise was refused.
   */
  function raiseJoinCard(card: Json, text: string, error: string): string | null {
    const reason = joinReason(error);
    if (!reason || String(card.id).endsWith(JOIN_CARD_SUFFIX)) return null;
    const id = card.id + JOIN_CARD_SUFFIX;
    const at = now();
    if (!openCard(deps.db, id)) {
      if (cardEverExisted(deps.db, id)) forgetClosedCard(deps.db, id, at);
      const name = String(card.slack.channel ?? '').trim();
      const chan = name ? `${name.startsWith('#') ? name : '#' + name} (${card.slack.channel_id})` : String(card.slack.channel_id);
      const short = name ? (name.startsWith('#') ? name : '#' + name) : String(card.slack.channel_id);
      const thread = typeof card.slack.thread_ts === 'string' && card.slack.thread_ts ? card.slack.thread_ts : undefined;
      const r = writeScriptCard(deps.db, {
        id, kind: 'slack_draft', raised_by: (typeof card.raised_by === 'string' ? card.raised_by : 'Grok Bot') as BoardBot, priority: 'medium',
        title: `Join ${short} in Slack, then send again`,
        context: `Your Slack message to ${chan} didn't go out: you're not in that channel, and the board couldn't join it for you because ${reason}.`,
        question: `Join ${short} in Slack yourself, then tap Send to Slack to try again?`,
        what_happens_after: `Send to Slack posts the message below as you${thread ? ' in the same thread' : ''}. If you're still not in the channel, the error shows here and this card stays open. Don't send drops it.`,
        slack: { channel_id: String(card.slack.channel_id), channel: short, text, ...(thread ? { thread_ts: thread } : {}), ...(typeof card.slack.permalink === 'string' && card.slack.permalink ? { permalink: card.slack.permalink } : {}) },
        ...(typeof card.group === 'string' && card.group ? { group: card.group } : {}),
        ...(typeof card.card_ref === 'string' && card.card_ref ? { card_ref: card.card_ref } : {}),
      }, at);
      if (!r.ok) { void reportFailure(deps.db, { kind: 'slack-send', ref: id, error: `join card not raised: ${r.reason}${r.detail ? ` (${r.detail})` : ''}` }); return null; }
    }
    settleCards(deps.db, [String(card.id)], { by: id }, at);
    return id;
  }
  // slack-posted / slack-error: a busy board (lock, timeout) is retried, and a write still lost is logged loudly (src/ab-retry.ts, GB-340).
  const writeCard = (args: string[]) => runAbRetrying(deps.runAb, args, { delays: deps.abRetryDelaysMs, db: deps.db, what: `${args[0]} on ${args[1]}`, now });

  /** Posts the answer's text for a Send on a slack_draft card. Never throws. */
  async function post(cardId: string, answerText: string): Promise<SendOutcome> {
    if (inflight.has(cardId)) return { ok: null, skipped: 'inflight' };
    inflight.add(cardId);
    try {
      const card = cardOf(cardId);
      if (!card || !card.slack) return { ok: false, error: 'This Slack draft is no longer on the board' };
      const bot: string | null = typeof card.slack_posted?.by === 'string' ? card.slack_posted.by : typeof card.raised_by === 'string' ? card.raised_by : null;
      const channel: string = card.slack.channel_id;
      const thread: string | null = typeof card.slack.thread_ts === 'string' && card.slack.thread_ts ? card.slack.thread_ts : null;
      const p = card.slack_posted;
      if (p?.via === 'board' && p.ts) {
        return { ok: true, ts: p.ts, permalink: p.permalink ?? null, text: p.text ?? '', channel, thread_ts: thread, adopted: false, duplicate: true, bot, card_id: cardId };
      }
      const text = withPrefix(answerText);
      const appr = approvedFor(deps.db, cardId, answerText);
      if (!appr) { changedAfterApproval(cardId, `slack:${channel}`, answerText); return { ok: false, error: 'This text is not the text Eric approved; it was not sent' }; }
      try {
        const token = (deps.env ?? process.env).SLACK_USER_TOKEN?.trim();
        if (!token) throw new Fail(NO_TOKEN);
        if (text.length > MAX_TEXT) throw new Fail(`The message is ${text.length} characters; Slack takes at most ${MAX_TEXT}`);
        let ts: string | null = null, adopted = false;
        if (card.slack_error?.maybe_posted) {
          ts = (await findPosted(token, channel, thread, text))?.ts ?? null;
          adopted = ts !== null;
        }
        if (!ts) {
          const res = await postMessage({ channel, markdown_text: text, ...(thread ? { thread_ts: thread } : {}) }, token);
          ts = typeof res.ts === 'string' ? res.ts : null;
          if (!ts) throw new Fail('Slack accepted the message but returned no timestamp', true);
        }
        // The message is in Slack from here on. A failed permalink lookup is not worth failing the send.
        let permalink: string | null = null;
        try { permalink = String((await call('chat.getPermalink', { channel, message_ts: ts }, token)).permalink ?? '') || null; } catch { /* the card links the thread instead */ }
        const saved = await writeCard(['slack-posted', cardId, '--channel', channel, '--ts', ts, ...(permalink ? ['--permalink', permalink] : []), ...(bot ? ['--bot', bot] : []), '--board', '--text', text]);
        // Not recorded: the next Send finds the message in Slack (maybe_posted) and records it then.
        if (!saved) throw new Fail('Posted to Slack, but the board could not record it. Tap Send again to finish', true);
        markAttempt(deps.db, appr.id, { ok: true, url: permalink ?? undefined });
        return { ok: true, ts, permalink, text, channel, thread_ts: thread, adopted, duplicate: false, bot, card_id: cardId };
      } catch (e) {
        const f = e instanceof Fail ? e : new Fail(errText(e));
        const msg = f.maybePosted ? `${f.message}. It may have been posted; tap Send again and the board will check Slack first.` : f.message;
        markAttempt(deps.db, appr.id, { ok: false, error: msg });
        await writeCard(['slack-error', cardId, '--message', msg, ...(f.maybePosted ? ['--maybe-posted'] : [])]);
        const joinCard = f.maybePosted ? null : raiseJoinCard(card, text, f.message);
        void reportFailure(deps.db, { kind: 'slack-send', ref: cardId, error: msg });
        return { ok: false, error: joinCard ? `${msg}. Join the channel in Slack, then tap Send to Slack on card ${joinCard}.` : msg };
      }
    } catch (e) {
      return { ok: false, error: errText(e) };
    } finally {
      inflight.delete(cardId);
    }
  }

  return {
    /**
     * Whether a payload is a Send on a Slack draft the board handles, and the card's id and the text to post
     * (his submitted text; the draft's own text only when the Send carries none).
     */
    target(p: Json): { cardId: string; text: string } | null {
      if (p?.event !== 'decision.answered' || p.action !== 'send' || typeof p.decision_id !== 'string') return null;
      const card = cardOf(p.decision_id);
      if (!card || !isSlackDraft(card) || !card.slack) return null;
      const said = String(p.text ?? p.custom_text ?? '').trim();
      return { cardId: card.id, text: said || String(card.slack.text ?? '') };
    },
    post,
    /** Retries approved messages whose delivery failed, with backoff (src/message-approval.ts dueRetries): unchanged text never asks Eric again. */
    async retryFailed(): Promise<number> {
      let n = 0;
      for (const r of dueRetries(deps.db, 'slack', now())) {
        const card = cardOf(r.card_id);
        if (!card || card.superseded_by || card.answer?.action === 'decline' || card.slack_posted) { deps.db.prepare("UPDATE message_approvals SET status = 'superseded' WHERE id = ?").run(r.id); continue; }
        const o = await post(r.card_id, r.text); if (o.ok) n++;
      }
      return n;
    },
    /** What the bot is told after the board posted: already done, do not post it again. His text is word for word. */
    notice(o: Extract<SendOutcome, { ok: true }>, p: Json): Json {
      const said = String(p.text ?? p.custom_text ?? '').trim() || o.text;
      return {
        event: 'slack.sent', decision_id: o.card_id, ...(o.bot ? { to_bot: o.bot } : {}), channel: o.channel, ...(o.thread_ts ? { thread_ts: o.thread_ts } : {}),
        ts: o.ts, permalink: o.permalink, text: said, posted_text: o.text, answered_at: p.answered_at,
        instruction: `The board already posted this to Slack as Eric${o.permalink ? ` (${o.permalink})` : ''}. Do NOT post it to Slack yourself, and do not run ab slack-posted for it. Eric's text, word for word: ${said}`,
      };
    },
  };
}

export type SlackSend = ReturnType<typeof makeSlackSend>;
