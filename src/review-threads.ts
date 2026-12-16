// Review threads on a PR, read and resolved in ONE place (Eric, Dec 12 2026 8:36-8:38 PM ET):
// - resolveReplyThread: after the board posts a reply in a review thread on one of Eric's own PRs, it resolves that thread ("Only my own PRs. I think
//   the script should take in a option resolve = true, and in the rare case I'm asking a question the bot can override"). Default on; a card's
//   answers_comment.resolve or a finding's resolve set to false leaves it open. A teammate's thread is never resolved. Only inline review-thread
//   replies (#discussion_r<id>) get here; a top-level PR comment has no thread. Never throws: the reply is on GitHub already, so a failed resolve is
//   an outcome to record, never a reason to post the reply again. Used by src/github-post.ts and src/review-auto-post.ts.
// - listReviewThreads: every thread with its comments' ids and authors, paginated; src/rereview.ts reads it to see whether a reviewer's threads are all resolved.
// The mutation goes through ghWrite with its body on stdin, naming o.pr to gh-guard (GH_GUARD_PR) so an exception PR's resolve goes out while writes are off. gh-guard does not guard resolving (QA resolves threads Eric opened once fixed, Nov 26 2026).
// eric-skills hooks/bin/reply-inline does the same for its own replies.

import { errText } from './gh.ts';
import { OWN_LOGINS } from './telemetry.ts';

/** pr: the PR a write is for, from board code only (never free text); src/gh.ts passes it to gh-guard as GH_GUARD_PR. */
export type ThreadGh = (args: string[], input?: string, pr?: number) => Promise<string>;
export type ReviewThread = { id: string; isResolved: boolean; comments: { databaseId: number; author: string }[] };
export type ResolveOutcome =
  | { resolved: true; thread_id: string }
  | { resolved: false; reason: 'opted_out' | 'not_own_pr' | 'already_resolved' | 'thread_not_found' | 'error'; detail?: string };

const OWNER = 'ROWSHR';
const PAGE_MAX = 20; // 2,000 threads: far past any real PR

const THREADS_QUERY = 'query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){author{login} reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{id isResolved comments(first:100){nodes{databaseId author{login}}}}}}}}';
const RESOLVE_MUTATION = 'mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}';

/** False only when the bot set resolve: false; anything else (missing, true) means resolve. */
export const wantsResolve = (flag: unknown): boolean => flag !== false;

export const isOwnLogin = (login: unknown): boolean => typeof login === 'string' && OWN_LOGINS.includes(login.toLowerCase());

/** The PR's author and every review thread (paginated). Throws on a gh error. */
export async function listReviewThreads(gh: ThreadGh, repo: string, pr: number): Promise<{ author: string | null; threads: ReviewThread[] }> {
  const name = repo.replace(/^[^/]+\//, '');
  const threads: ReviewThread[] = [];
  let author: string | null = null;
  let cursor: string | null = null;
  for (let page = 0; page < PAGE_MAX; page++) {
    const args: string[] = ['api', 'graphql', '-f', 'query=' + THREADS_QUERY, '-f', 'owner=' + OWNER, '-f', 'name=' + name, '-F', 'number=' + pr, ...(cursor ? ['-f', 'cursor=' + cursor] : [])];
    const p: any = JSON.parse(await gh(args))?.data?.repository?.pullRequest;
    if (!p) throw new Error('GitHub returned no pull request for ' + name + '#' + pr);
    author = p.author?.login ?? null;
    for (const t of p.reviewThreads?.nodes ?? []) {
      threads.push({ id: String(t?.id), isResolved: t?.isResolved === true, comments: (t?.comments?.nodes ?? []).map((c: any) => ({ databaseId: Number(c?.databaseId), author: String(c?.author?.login ?? '') })) });
    }
    const info: any = p.reviewThreads?.pageInfo;
    if (!info?.hasNextPage || !info.endCursor) break;
    cursor = String(info.endCursor);
  }
  return { author, threads };
}

/** Resolves the review thread that holds comment commentId on repo#pr, when resolve is on and the PR is Eric's own. Never throws. */
export async function resolveReplyThread(gh: ThreadGh, o: { repo: string; pr: number; commentId: string; resolve?: unknown }): Promise<ResolveOutcome> {
  if (!wantsResolve(o.resolve)) return { resolved: false, reason: 'opted_out' };
  try {
    const { author, threads } = await listReviewThreads(gh, o.repo, o.pr);
    if (!isOwnLogin(author)) return { resolved: false, reason: 'not_own_pr', detail: author ?? 'unknown author' };
    const target = Number(o.commentId);
    const hit = threads.find((t) => t.comments.some((c) => c.databaseId === target));
    if (!hit) return { resolved: false, reason: 'thread_not_found', detail: 'no review thread holds comment ' + o.commentId };
    if (hit.isResolved) return { resolved: false, reason: 'already_resolved', detail: hit.id };
    const res = JSON.parse(await gh(['api', 'graphql', '--input', '-'], JSON.stringify({ query: RESOLVE_MUTATION, variables: { threadId: hit.id } }), o.pr));
    if (res?.data?.resolveReviewThread?.thread?.isResolved !== true) return { resolved: false, reason: 'error', detail: 'GitHub did not report the thread resolved' };
    return { resolved: true, thread_id: hit.id };
  } catch (e) {
    return { resolved: false, reason: 'error', detail: errText(e) };
  }
}

/** One activity line for an outcome worth recording (resolved, or a failure on Eric's own PR); null for the quiet ones. */
export function resolveNote(o: ResolveOutcome, where: string, url: string): string | null {
  if (o.resolved) return 'Resolved the review thread after replying on ' + where + '. ' + url;
  if (o.reason === 'error' || o.reason === 'thread_not_found') return 'Replied on ' + where + ' but could not resolve the review thread (' + (o.detail ?? o.reason) + '); the reply is posted and was not sent again. ' + url;
  return null;
}
