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
 * A review-comment card id: `engineer-prc-<pr>-<comment id>` (pr-watch placeholders and Engineer's cards) or `qa-prc-...` (QA's), with the
 * rebuild suffixes the board uses (`-2`, `-r2`, `-v3`, `-reply`). A review (`r<id>`) or blocker (`blk-...`) id does not match: it has no thread.
 */
export const PRC_THREAD_ID = /^(?:engineer|qa)-prc-(\d+)-(\d+)(?:-(?:reply|[rv]?\d+))*$/i;

/**
 * The comments a card presents as the one it answers: a link to a comment on PR `pr` (`#discussion_r<id>` or `#issuecomment-<id>`) on a line
 * that is not itself quoted, whose next non-blank line starts a `>` quote. That is how cards show the comment being answered
 * (`[Bugbot on PositionsAndPayController.php:1846](…#discussion_r5102664819):` then `> …`). A link inside a quote, in running prose
 * ("Same as <link>."), in the post text, or on another PR is only a mention. Read from context and question; one entry per comment id.
 *
 * @example
 * ```ts
 * import { presentedComments } from './comment-ids.ts'
 * const u = 'https://github.com/ROWSHR/rows-backend/pull/2446'
 * assert.deepEqual(presentedComments({ context: `[Bugbot on X.php:1](${u}#discussion_r7):\n\n> the bug` }, 2446), [{ id: '7', topLevel: false }])
 * assert.deepEqual(presentedComments({ context: `[Cally](${u}#issuecomment-8):\n> please` }, 2446), [{ id: '8', topLevel: true }])
 * assert.deepEqual(presentedComments({ context: `Same as ${u}#discussion_r7.\n\nToday: x` }, 2446), [])
 * assert.deepEqual(presentedComments({ context: `[Bugbot](${u}#discussion_r7):\n> bug` }, 99), [])
 * ```
 */
export function presentedComments(d: Json, pr: number): { id: string; topLevel: boolean }[] {
  const lines = [d?.context, d?.question].filter((x) => typeof x === 'string').join('\n').split('\n');
  const out = new Map<string, boolean>();
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*>/.test(lines[i])) continue;
    const next = lines.slice(i + 1).find((l) => l.trim() !== '');
    if (next === undefined || !/^\s*>/.test(next)) continue;
    for (const m of lines[i].matchAll(/https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)\/?#(discussion_r|issuecomment-)(\d+)/gi)) {
      if (Number(m[1]) === pr && !out.has(m[3])) out.set(m[3], m[2].toLowerCase() === 'issuecomment-');
    }
  }
  return [...out].map(([id, topLevel]) => ({ id, topLevel }));
}

/** What src/comment-ids.ts prcThreadOf reads from a prc card: the thread it answers, or (commentId null) the comments that make it ambiguous. */
export type PrcThread = { pr: number; commentId: string; url: string | null; ambiguous?: undefined } | { pr: number; commentId: null; url: null; ambiguous: string[] };

/**
 * The review thread a prc card answers: the PR (from the id), the comment id, and the comment's URL (`#discussion_r<id>`) when the repo is known
 * (card_ref or group naming the same PR, else answers_comment.repo). The comment is the one the card presents as answered (presentedComments):
 * its own id when the card presents it or presents none, else the single comment it presents (engineer-prc-2446-5090251032 answers
 * discussion_r5102664819, a different Bugbot thread, Dec 30 2026). Two or more presented comments, none of them the id, are ambiguous:
 * `{ commentId: null, ambiguous: [ids] }`, so nothing guesses. Null for a non-prc id, or when the answered comment is a top-level PR comment or
 * a review (presented as `#issuecomment-<id>`, or named `#issuecomment-<id>` / `#pullrequestreview-<id>` anywhere), which have no thread.
 * Used by src/github-post.ts destinationOf (where a card posts) and src/raise-core.ts lintRaise (filling a missing answers_comment), so both
 * read a card the same way: cards with no answers_comment posted top-level instead of in their thread (#2024 and #2903, Dec 30 2026).
 *
 * @example
 * ```ts
 * import { prcThreadOf } from './comment-ids.ts'
 * const u = 'https://github.com/ROWSHR/rows-backend/pull/2446'
 * assert.deepEqual(prcThreadOf({ id: 'engineer-prc-2845-5102681160', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2845' }),
 *   { pr: 2845, commentId: '5102681160', url: 'https://github.com/ROWSHR/rows-backend/pull/2845#discussion_r5102681160' })
 * assert.equal(prcThreadOf({ id: 'engineer-prc-2446-5090251032', card_ref: u, context: `[Bugbot on P.php:1846](${u}#discussion_r5102664819):\n\n> skips the check` }).commentId, '5102664819')
 * assert.deepEqual(prcThreadOf({ id: 'engineer-prc-2446-1', context: `[A](${u}#discussion_r2):\n> a\n\n[B](${u}#discussion_r3):\n> b` }).ambiguous, ['2', '3'])
 * assert.equal(prcThreadOf({ id: 'qa-prc-12-34-2', group: 'rows-ui#12' }).url, 'https://github.com/ROWSHR/rows-ui/pull/12#discussion_r34')
 * assert.equal(prcThreadOf({ id: 'engineer-prc-12-34' }).url, null)
 * assert.equal(prcThreadOf({ id: 'engineer-prc-12-34', context: 'https://github.com/ROWSHR/r/pull/12#issuecomment-34' }), null)
 * assert.equal(prcThreadOf({ id: 'engineer-prc-12-r34' }), null)
 * ```
 */
export function prcThreadOf(d: Json): PrcThread | null {
  const m = PRC_THREAD_ID.exec(String(d?.id ?? ''));
  if (!m) return null;
  const pr = Number(m[1]), own = m[2];
  const shown = presentedComments(d, pr);
  const pick = shown.find((s) => s.id === own) ?? (shown.length === 1 ? shown[0] : shown.length ? null : { id: own, topLevel: false });
  if (!pick) return { pr, commentId: null, url: null, ambiguous: shown.map((s) => s.id) };
  const commentId = pick.id;
  if (pick.topLevel || new RegExp(`(?:issuecomment-|pullrequestreview-)${commentId}(?!\\d)`).test(`${cardText(d)}\n${d?.answers_comment?.url ?? ''}`)) return null;
  const ref = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i.exec(String(d?.card_ref ?? ''));
  const g = /^(?:[\w.-]+\/)?([A-Za-z0-9._-]+)#(\d+)$/.exec(String(d?.group ?? '').trim());
  const named = typeof d?.answers_comment?.repo === 'string' && d.answers_comment.repo.trim() ? d.answers_comment.repo.trim().replace(/^[^/]+\//, '') : null;
  const [owner, repo] = ref && Number(ref[3]) === pr ? [ref[1], ref[2]] : g && Number(g[2]) === pr ? ['ROWSHR', g[1]] : ['ROWSHR', named];
  return { pr, commentId, url: repo ? `https://github.com/${owner}/${repo}/pull/${pr}#discussion_r${commentId}` : null };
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
