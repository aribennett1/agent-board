// The GitHub comment ids a card is about. Pure (no board, no DB) so src/merge-only-cards.ts can use it without importing src/pr-comment-card.ts,
// which pulls in src/raise-core.ts -> src/notices.ts -> src/merge-only-cards.ts. src/pr-comment-card.ts re-exports commentIdOf, PRC_ID and cardCommentId.

type Json = Record<string, any>;

/**
 * The GitHub id in a comment or review URL: `r123` for a review (#pullrequestreview-123), `123` for a line comment (#discussion_r123) or a PR comment (#issuecomment-123). Null for anything else.
 *
 * @example
 * ```ts
 * import { commentIdOf } from './comment-ids.ts'
 * assert.equal(commentIdOf('https://github.com/o/r/pull/1#discussion_r55'), '55')
 * assert.equal(commentIdOf('https://github.com/o/r/pull/1#pullrequestreview-9'), 'r9')
 * assert.equal(commentIdOf('https://github.com/o/r/pull/1'), null)
 * ```
 */
export function commentIdOf(url: unknown): string | null {
  const s = String(url ?? '');
  return /#pullrequestreview-(\d+)/.exec(s) ? `r${/#pullrequestreview-(\d+)/.exec(s)![1]}` : /#(?:discussion_r|issuecomment-)(\d+)/.exec(s)?.[1] ?? null;
}

export const PRC_ID = /^engineer-prc-(\d+)-((?:r)?\d+)(?:-\d+)?$/i;

const urlIds = (text: string): string[] => (text.match(/https?:\/\/github\.com\/[^\s)]+/gi) ?? []).map(commentIdOf).filter((x): x is string => !!x);
const cardText = (d: Json) => [d?.card_ref, d?.context, d?.question, d?.title].filter((x) => typeof x === 'string').join('\n');

/**
 * The GitHub comment id a card is about, from its placeholder id, answers_comment URL, or a comment URL in its own text.
 *
 * @example
 * ```ts
 * import { cardCommentId } from './comment-ids.ts'
 * assert.equal(cardCommentId({ id: 'engineer-prc-12-555' }), '555')
 * assert.equal(cardCommentId({ id: 'x', answers_comment: { url: 'https://github.com/o/r/pull/12#discussion_r7' } }), '7')
 * assert.equal(cardCommentId({ id: 'x' }), null)
 * ```
 */
export function cardCommentId(d: Json): string | null {
  const fromId = PRC_ID.exec(String(d?.id ?? ''));
  if (fromId) return fromId[2];
  const fromAnswer = commentIdOf(d?.answers_comment?.url);
  if (fromAnswer) return fromAnswer;
  return urlIds(cardText(d))[0] ?? null;
}

/**
 * Every GitHub comment id a card is about: its id (engineer-prc-<pr>-<comment>, also with -reply or numbered suffixes), answers_comment,
 * each post_comments row (in_reply_to and url) and the comment URLs in its own text. Used to tell two cards about the same comment apart.
 *
 * @example
 * ```ts
 * import { cardCommentIds } from './comment-ids.ts'
 * assert.deepEqual(cardCommentIds({ id: 'engineer-prc-12-555-reply' }), ['555'])
 * assert.deepEqual(cardCommentIds({ id: 'engineer-x', post_comments: [{ in_reply_to: 7 }, { url: 'https://github.com/o/r/pull/12#discussion_r8' }] }), ['7', '8'])
 * assert.deepEqual(cardCommentIds({ id: 'engineer-x' }), [])
 * ```
 */
export function cardCommentIds(d: Json): string[] {
  const out = new Set<string>();
  const fromId = /^engineer-prc-\d+-(r?\d+)(?:-(?:reply|\d+))*$/i.exec(String(d?.id ?? ''));
  if (fromId) out.add(fromId[1]);
  const a = commentIdOf(d?.answers_comment?.url);
  if (a) out.add(a);
  for (const c of Array.isArray(d?.post_comments) ? d.post_comments : []) {
    if (c?.in_reply_to != null && /^\d+$/.test(String(c.in_reply_to))) out.add(String(c.in_reply_to));
    const u = commentIdOf(c?.url);
    if (u) out.add(u);
  }
  for (const u of urlIds(cardText(d))) out.add(u);
  return [...out];
}
