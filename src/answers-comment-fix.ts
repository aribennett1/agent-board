// ab answers-comment: names the comment an already-approved, unposted GitHub reply answers, without posting it or asking Eric again.
// engineer-prc-2446-5090251032 (message_approvals 734) was approved with no answers_comment and its id named a sibling thread; there was no
// supported way to point such a card at the right comment short of re-raising it, which would drop his approval (Dec 30 2026).

import { githubDraftOf } from './card-lifecycle.ts';
import { cardPr } from './review-rows.ts';
import { PRC_THREAD_ID } from './comment-ids.ts';

type Json = Record<string, any>;

/** A comment URL the command takes: a review thread (`#discussion_r<id>`) or a top-level PR comment (`#issuecomment-<id>`). */
const COMMENT_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)#(discussion_r|issuecomment-)(\d+)$/;

/**
 * Sets answers_comment on card `d` (mutated) to the comment at `url`, for `bot` (Grok Bot, or the bot that raised the card). The card must be a
 * GitHub reply card that is answered (his Post stored, or a held reply) and not posted. Keeps his answer, the approval (src/message-approval.ts
 * matches card id and text, not destination) and the hold; a hold handed back (`returned`, e.g. src/github-post.ts returnUnclear) becomes a due
 * retry of the same text, so the board posts it by itself to the named comment, re-checking the approval and the fix commit as for any post.
 * answers_comment becomes {pr, url, repo, resolve?}; author and body stay only when the comment is the one already named. Never posts.
 * Returns `{ ok: false, code, error }` (code 2 bad input, 4 wrong state) or `{ ok: true, answers_comment, requeued }`.
 *
 * @example
 * ```ts
 * import { setAnswersComment } from './answers-comment-fix.ts'
 * const u = 'https://github.com/ROWSHR/rows-backend/pull/2446'
 * const d: any = { id: 'engineer-prc-2446-5090251032', raised_by: 'Engineer', card_ref: u, options: [{ id: 'p', label: 'Post', post_text: 'Fixed.' }],
 *   answer: { answer: 'send', action: 'send' }, post_hold: { reason: 'needs_sha', text: 'Fixed in {commit}.' } }
 * const r = setAnswersComment(d, u + '#discussion_r5102664819', 'Grok Bot', new Date('2026-12-30T23:00:00Z'))
 * assert.deepEqual(r, { ok: true, answers_comment: { pr: 2446, url: u + '#discussion_r5102664819', repo: 'ROWSHR/rows-backend' }, requeued: false })
 * assert.equal(d.post_hold.reason, 'needs_sha')
 * assert.equal(setAnswersComment(d, 'https://github.com/ROWSHR/rows-backend/pull/9#discussion_r1', 'Engineer').code, 2)
 * assert.equal(setAnswersComment(d, u + '#discussion_r1', 'QA').code, 2)
 * ```
 */
export function setAnswersComment(d: Json, url: string, bot: string, now: Date = new Date()):
  { ok: true; answers_comment: Json; requeued: boolean } | { ok: false; code: 2 | 4; error: string } {
  if (bot !== 'Grok Bot' && bot !== d.raised_by) return { ok: false, code: 2, error: `only Grok Bot or the bot that raised ${d.id} (${d.raised_by ?? 'unknown'}) can name its comment` };
  if (githubDraftOf(d) === null) return { ok: false, code: 2, error: `${d.id} is not a GitHub reply card` };
  if (d.posted) return { ok: false, code: 4, error: `${d.id} is already posted (${d.posted.url ?? 'no url'})` };
  if (!d.answer && !d.post_hold) return { ok: false, code: 4, error: `${d.id} is not answered yet; re-raise it with answers_comment instead` };
  const m = COMMENT_URL.exec(String(url ?? '').trim());
  if (!m) return { ok: false, code: 2, error: '--url must be a comment URL on the PR: https://github.com/<owner>/<repo>/pull/<n>#discussion_r<id> (review thread) or #issuecomment-<id> (top-level comment)' };
  const a = d.answers_comment && typeof d.answers_comment === 'object' ? d.answers_comment : {};
  const where = cardPr(d);
  const repo = String(a.repo ?? '').replace(/^[^/]+\//, '') || where?.repo || null;
  const pr = Number.isInteger(a.pr) && a.pr > 0 ? a.pr : where?.pr ?? (PRC_THREAD_ID.exec(String(d.id)) ? Number(PRC_THREAD_ID.exec(String(d.id))![1]) : null);
  if (repo && repo !== m[2]) return { ok: false, code: 2, error: `--url is on ${m[2]}, but ${d.id} is on ${repo}` };
  if (pr && pr !== Number(m[3])) return { ok: false, code: 2, error: `--url is on #${m[3]}, but ${d.id} is on #${pr}` };
  const same = typeof a.url === 'string' && a.url.trim() === url.trim();
  d.answers_comment = { ...(same ? a : {}), pr: Number(m[3]), url: url.trim(), repo: `${m[1]}/${m[2]}`, ...(typeof a.resolve === 'boolean' ? { resolve: a.resolve } : {}) };
  const requeued = d.post_hold?.reason === 'returned';
  if (requeued) d.post_hold = { ...d.post_hold, reason: 'retry', message: 'Queued: its comment was named, so the board posts it by itself.', attempt: 0, next_at: now.toISOString() };
  return { ok: true, answers_comment: d.answers_comment, requeued };
}
