// Which review thread a card finding replies in. One rule for the post path (src/review-auto-post.ts) and the raise check
// (src/raise-core.ts), so a finding the board would refuse to post is refused when it is raised, not hours after Eric taps Post.
// - The thread is the id in the finding's url (#discussion_r<id>), else its in_reply_to (the comment id, a number or a numeric string).
// - A Reviews row (no card) is a new line comment. A card finding with a url or an in_reply_to, or any finding on a pr-watch reply card
//   (<bot>-prc-<pr>-<comment id>), answers a comment: with no readable thread id it is 'invalid'.
// engineer-prc-2384-4904932586 (Dec 13 2026): in_reply_to 4904932586 and no url, so its Post failed missing_anchor 5 times.

type Json = Record<string, any>;

const PRC_CARD = /-prc-(\d+)-(\d+)(?:-|$)/;

/** The review comment id a finding replies under: its url's #discussion_r<id>, else a numeric in_reply_to. Null when neither reads. */
export function threadIdOf(c: Json): string | null {
  const url = typeof c.url === 'string' ? c.url.trim() : '';
  const fromUrl = /#discussion_r(\d+)$/.exec(url)?.[1];
  if (fromUrl) return fromUrl;
  const raw = typeof c.in_reply_to === 'number' ? String(c.in_reply_to) : typeof c.in_reply_to === 'string' ? c.in_reply_to.trim() : '';
  return /^[1-9]\d*$/.test(raw) ? raw : null;
}

/**
 * The in_reply_to_id values a reply to comment replyTo may come back with: replyTo itself, and its thread's root, since GitHub threads every reply
 * under the root (rows-backend#2360, Dec 14 2026: a reply to 4918644217 landed under root 4906714683, so the board refused to mark it posted).
 * comments is the PR's review-comment list the poster already read, which holds replyTo.
 */
export function threadIds(comments: Json[], replyTo: string): string[] {
  const root = comments.find((x) => String(x?.id) === replyTo)?.in_reply_to_id;
  return root ? [replyTo, String(root)] : [replyTo];
}

/** True when a finding answers someone's comment (it names one by url or in_reply_to): its reply is held to the fix-claim rule for replies. */
export const answersComment = (c: Json): boolean =>
  (typeof c.url === 'string' && c.url.trim() !== '') || (c.in_reply_to !== undefined && c.in_reply_to !== null && c.in_reply_to !== '');

/** The review comment a card finding replies to: its id, null for a new line comment (QA drafts, Reviews rows), or 'invalid' when the finding answers a comment that is not a review-thread comment. */
export function replyTargetOf(t: { cardId: string | null; c: Json }): string | null | 'invalid' {
  if (!t.cardId) return null; // a Reviews row's url is its own posted link
  const id = threadIdOf(t.c);
  if (id) return id;
  return answersComment(t.c) || PRC_CARD.test(t.cardId) ? 'invalid' : null;
}

/** Raise-time refusal for a finding the post path would refuse as missing_anchor: it replies to a comment but names no thread. */
export function replyThreadError(d: Json): string | null {
  const found = Array.isArray(d.post_comments) ? d.post_comments : [];
  const prc = PRC_CARD.exec(String(d.id ?? ''));
  for (const [i, c] of found.entries()) {
    if (!c || typeof c !== 'object' || c.status === 'posted' || c.status === 'skipped') continue;
    if (replyTargetOf({ cardId: String(d.id ?? ''), c }) !== 'invalid') continue;
    const fix = prc ? `"in_reply_to": ${prc[2]}` : '"in_reply_to": <review comment id>';
    return `post_comments[${i}] needs a thread: it replies to a review comment but names none`
      + (c.url ? ` (url ${JSON.stringify(String(c.url))} has no #discussion_r<id>)` : '')
      + (c.in_reply_to !== undefined && c.in_reply_to !== null ? ` (in_reply_to ${JSON.stringify(c.in_reply_to)} is not a comment id)` : '')
      + `: add ${fix}, or a url ending #discussion_r<id>`;
  }
  return null;
}

// Every key a finding may carry: what a bot writes, plus what the board writes back onto it (answers, post state, notes), so a re-raise of a stored card passes.
const FINDING_KEYS = new Set(['n', 'id', 'label', 'title', 'path', 'line', 'start_line', 'severity', 'url', 'in_reply_to', 'body', 'context', 'note', 'resolve',
  'fix_sha', 'review', 'head', 'answer_to_question', 'revision_at', 'status', 'posted_url', 'posted_comment_id', 'answered', 'auto_post', 'declined', 'pending_bot', 'revise_pending']);

/** Raise-time refusal for a finding key the board never reads (a typo like in_reply_to_id is silently dropped otherwise). */
export function findingKeyError(d: Json): string | null {
  const found = Array.isArray(d.post_comments) ? d.post_comments : [];
  for (const [i, c] of found.entries()) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
    const bad = Object.keys(c).find((k) => !FINDING_KEYS.has(k));
    if (bad) return `post_comments[${i}] has unknown key ${bad} (allowed: ${[...FINDING_KEYS].join(', ')})`;
  }
  return null;
}
