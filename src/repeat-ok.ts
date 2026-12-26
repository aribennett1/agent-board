// An OK Eric already gave, asked for again under a new card id (Eric, Dec 10 2026 5:47 PM ET: "If I already posted this, why are you asking me to post
// it again?"; Dec 12 9:38 PM ET: "I thought we already did that"; approved on eggbot-bots-repeat-ok-check, Dec 14 2026 10:11 AM ET). A raise whose post target
// (the PR plus its thread, comment or review; a top-level PR comment at one commit) or blocker (a -blk- card, or the item hash on a stuck or escalation
// card) already has his answer of Post, Yes or the like from the last 7 days is refused with exit 4 before it is written: the bot acts on that answer.
// repeat_of (the card names the earlier one it follows up) is the one way to ask again, as for duplicate_question (src/duplicate-question.ts).
import { threadIdOf } from './reply-target.ts';

type Json = Record<string, any>;
export const OK_WINDOW_MS = 7 * 86_400_000;
// His final answer to a card: the option id or label starts with one of these, or it is the Send of a post card. A typed note (custom) never counts.
const OK_ANSWER = /^(post|send|yes|ok|okay|approve|retry|push|rerun)\b/i;
const HUMAN = new Set(['app', 'chat']);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** True when the card holds his own OK: a Post / Yes style option, or the Send action. */
export function isOkAnswer(a: Json | null | undefined): boolean {
  if (!a || a.answer === 'custom' || !HUMAN.has(String(a.answered_by))) return false;
  return a.action === 'send' || OK_ANSWER.test(str(a.answer)) || OK_ANSWER.test(str(a.answer_label));
}

const prOf = (d: Json): string => /#(\d+)\b/.exec(str(d.group))?.[1] ?? /\/pull\/(\d+)/.exec(str(d.card_ref))?.[1] ?? String(d.answers_comment?.pr ?? '');
// The comment a url names: #discussion_r<id>, #pullrequestreview-<id> or #issuecomment-<id>; any other url stands for itself.
const commentKey = (pr: string, url: string): string => {
  const m = /#(discussion_r|pullrequestreview-|issuecomment-)(\d+)$/.exec(url);
  return m ? `pr${pr}#${m[1]}${m[2]}` : `url:${url.toLowerCase()}`;
};

/** What a card is about: the comments it posts under, the PR it comments on at one commit, the blocker it names. Empty for a card that asks about none. */
export function targetKeys(d: Json): string[] {
  const keys: string[] = [];
  const pr = prOf(d);
  if (pr) {
    if (str(d.answers_comment?.url)) keys.push(commentKey(pr, str(d.answers_comment.url)));
    const found: Json[] = Array.isArray(d.post_comments) ? d.post_comments.filter((c: Json) => c && c.status !== 'posted' && c.status !== 'skipped') : [];
    for (const c of found) { const t = threadIdOf(c); if (t) keys.push(`pr${pr}#discussion_r${t}`); }
    const posts = [d.post_text, ...(Array.isArray(d.options) ? d.options.map((o: Json) => o?.post_text) : [])].some((t) => str(t));
    if (!keys.length && posts && str(d.sha)) keys.push(`pr${pr}#top@${str(d.sha).slice(0, 7)}`);
  }
  const id = str(d.id);
  const blk = /-prc-(\d+)-blk-(.+)-([0-9a-f]{7})$/.exec(id);
  if (blk) keys.push(`blk:${blk[1]}:${blk[2]}:${blk[3]}`);
  const item = /-([0-9a-f]{10,})$/.exec(id)?.[1];
  if (item) keys.push(`item:${item}`);
  return keys;
}

export type RepeatOk = { id: string; label: string; at: string; key: string };

/**
 * The earlier card that already holds his OK for what this raise asks about, or null. Never a re-raise of the card's own id, a statement, or a raise that names repeat_of.
 * A match is a card (not superseded) whose OK answer (isOkAnswer) is from the last 7 days and that shares a targetKeys key; the newest wins.
 *
 * @example
 * ```ts
 * import { repeatOk } from './repeat-ok.ts'
 * const url = 'https://github.com/ROWSHR/rows-backend/pull/12#discussion_r5'
 * const old = { id: 'a', group: '#12', answers_comment: { url }, answer: { answer: 'post', answer_label: 'Post', answered_by: 'app', answered_at: '2026-12-01T15:00:00Z' } }
 * const hit = repeatOk([old], { id: 'b', group: '#12', answers_comment: { url } }, new Date('2026-12-02T00:00:00Z'))
 * assert.deepEqual(hit, { id: 'a', label: 'Post', at: '2026-12-01T15:00:00Z', key: 'pr12#discussion_r5' })
 * ```
 */
export function repeatOk(cards: Json[], d: Json, now: Date = new Date()): RepeatOk | null {
  if (d?.repeat_of || d?.kind === 'statement') return null;
  const mine = new Set(targetKeys(d));
  if (!mine.size) return null;
  let best: RepeatOk | null = null;
  for (const c of cards) {
    if (!c?.id || c.id === d.id || c.superseded_by || c.kind === 'statement' || !isOkAnswer(c.answer)) continue;
    const at = str(c.answer.answered_at);
    if (!(now.getTime() - Date.parse(at) <= OK_WINDOW_MS)) continue;
    const key = targetKeys(c).find((k) => mine.has(k));
    if (key && (!best || at > best.at)) best = { id: String(c.id), label: str(c.answer.answer_label) || str(c.answer.answer), at, key };
  }
  return best;
}

/**
 * The repeat_ok refusal text: which card already has his OK, his answer, and when (Eastern time).
 *
 * @example
 * ```ts
 * import { repeatOkMessage } from './repeat-ok.ts'
 * const msg = repeatOkMessage('raise', { id: 'b' }, { id: 'a', label: 'Post', at: '2026-12-01T15:00:00Z', key: 'pr12#discussion_r5' })
 * assert.match(msg, /^raise b asks for an OK Eric already gave on a: he answered "Post" on Dec 1/)
 * ```
 */
export const repeatOkMessage = (cmd: string, d: Json, hit: RepeatOk): string => {
  const when = new Date(hit.at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `${cmd} ${d.id} asks for an OK Eric already gave on ${hit.id}: he answered "${hit.label}" on ${when} ET (same ${hit.key}).`;
};
