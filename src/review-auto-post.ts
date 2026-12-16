// The board posts an approved QA review draft itself. When Eric taps Post (Home card or Reviews-tab row, one record in
// board.reviews[]; an edited Post first saves his text as the row's body, answered.final_text), the server posts the stored comment text to GitHub as one inline PR review comment and QA is not woken.
// Only a failed post wakes QA, with the usual review.answer payload plus auto_post_failed {reason, detail}.
// - Safe to repeat: before every POST the PR's review comments are listed and an identical one by the same user is adopted.
// - A finding whose url ends #discussion_r<id> (or with a numeric in_reply_to, src/reply-target.ts) answers that thread: it is posted as a reply under it (POST pulls/{pr}/comments/{id}/replies),
//   like a github_post card's answers_comment, never as a new thread on its path/line (rows-backend#2024, Dec 10 2026).
//   One post per comment at a time (in-process lock); a posted or skipped row is never posted.
// - State lives on the row: auto_post {state: posting|posted|failed, at, attempt, for (the answer it handled), reason?}; success also sets status posted,
//   url and posted_comment_id, so both views settle the way they do when QA posts. Writes go through `ab review-status`.
// - When the PR head moved since the comment was drafted (row.head), the anchored code is re-found on the current head (src/anchor-relocate.ts):
//   moved -> the exact text is posted at the new lines and a notice says so; not found or changed -> nothing is posted (reason anchor_changed, QA re-raises).
// - The body is exactly the stored text. A body that opens a context section is refused (reason context_in_body).
// - Retries follow src/post-retry.ts: a network blip is tried again after 5 s and 20 s in process (each try re-lists the comments, so a POST that landed despite
//   the error is adopted, never doubled); after that the row stays queued as 'posting' with auto_post.next_at and the sweep retries forever with backoff (cap
//   15 min). Eric never sees these. A permanent 4xx (line not in diff, comment gone, anchor moved) is 'failed' and goes back to the bot once; it is not his turn.
// - A reply that claims a fix ("Fixed in {commit}: added the test") is never posted as written (src/fix-claim.ts). With no commit yet, Post wakes the bot once
//   to build and push, and the row shows auto_post {state: holding, reason: needs_sha}; once the bot supplies the commit (ab fix-sha) and it is on the PR
//   branch on GitHub, the sweep posts the text with the sha filled in. A commit not yet on the branch keeps the row holding (reason not_on_branch).
// - A card finding that answers a review comment (url ending #discussion_r<id>, the prc cards) is posted as a reply in that thread, never as a new line
//   comment; a finding whose reply target can't be read is refused. It is marked posted only with the id GitHub returned for that reply, and only on its
//   own card (ab review-status --card). rows-backend#2024 (Dec 10 2026 4:38 PM ET): a reply went up as a new line comment, and a second card that shares
//   finding number 1 was marked posted with the same comment id.
// - A thread reply on Eric's own PR (author aribennett1) then resolves its review thread, unless the finding says resolve: false (a question to the
//   reviewer); a teammate's thread is never resolved, and a failed resolve is a notice, never a re-post (src/review-threads.ts).
// - QA's comments on a PR post together (Eric t1320u and 10:29 AM ET, Dec 14 2026: "still posts each comment as itself"): a Post on a QA comment holds
//   (auto_post {state: holding, reason: awaiting_group}) while any other QA comment on that PR still waits on him (qaWaiting in src/review-rows.ts). His last
//   answer, a Post or a Don't post, releases the PR: each comment he marked Post is then posted as its own comment through post() below. All Don't post posts nothing.
//   An answer older than the card it is on is never used (answerIsCurrent, rows-backend#2153).
// - AUTO_POST_REVIEWS=0 turns it off (Post wakes QA as before).

import { approvedFor, approveMessage, changedAfterApproval, hasAnyApproval, markAttempt, supersedeDeliveredTo } from './message-approval.ts';
import type { DatabaseSync } from 'node:sqlite';
import { postFailed } from './card-lifecycle.ts';
import { contextInBodyError } from './comment-context.ts';
import { relocateAnchor, type Relocation } from './anchor-relocate.ts';
import { GhApiError, errText, ghWrite } from './gh.ts';
import { isDue, nextTryAt, postErrorKind } from './post-retry.ts';
import { writesOpenFor } from './github-writes.ts';
import { NOTICE_TAIL } from './notices.ts';
import { recordActivity } from './activity.ts';
import { ghAuthBlocker } from './blocker-card.ts';
import { answerKey, answerTargets, hydrateRows, isQaCard, postedAnswers, qaWaiting, settled, type AnswerTarget } from './review-rows.ts';
import { withTelemetryDb } from './telemetry.ts';
import { reportFailure } from './failure-hook.ts';
import { onPrBranch, resolveFix, unfilledBlank } from './fix-claim.ts';
import { resolveNote, resolveReplyThread } from './review-threads.ts';
import { answersComment, replyTargetOf, threadIds } from './reply-target.ts';
export { replyTargetOf };

type Json = Record<string, any>;

export const OWNER = 'ROWSHR';
export const REASONS = ['line_not_in_diff', 'unprocessable', 'auth', 'not_found', 'rate_limited', 'network', 'context_in_body', 'missing_anchor', 'anchor_changed', 'unfilled_blank', 'unknown'] as const;
export type Reason = (typeof REASONS)[number];
export type AutoPostFailure = { reason: Reason; detail: string; http: number | null; head?: string };
export type Outcome = { ok: true; id: string; url: string; adopted: boolean } | { ok: false; failure: AutoPostFailure } | { ok: null; skipped: 'inflight' | 'settled' | 'retrying' | 'holding' };

/** Runs gh with `args` (JSON request body on stdin when given); resolves stdout, rejects with a GhApiError. Injectable for tests. */
export type GhRunner = (args: string[], input?: string, pr?: number) => Promise<string>;
export const realGh: GhRunner = (args, input, pr) => ghWrite(args, 'review-auto-post', `${args[0]} ${input === undefined ? 'read' : 'write'}`, input, pr);

export type AutoPostTelemetry = {
  repo: string; pr: number; row_id: string; card_id: string | null; outcome: 'attempted' | 'succeeded' | 'failed' | 'adopted_existing';
  reason_code: Reason | null; http_status: number | null; latency_ms: number; bot_wake_avoided: 0 | 1; comment_id: string | null; url: string | null;
};

export const autoPostEnabled = (env: Record<string, string | undefined> = process.env) => env.AUTO_POST_REVIEWS?.trim() !== '0';

const AGE_MIN_MS = 60_000; // a sweep leaves a fresh answer to its own job

/** The stable reason for a failed gh call. */
export function classify(e: unknown): AutoPostFailure {
  const text = String((e as any)?.message ?? e ?? '').replace(/\s+/g, ' ');
  const http: number | null = Number.isInteger((e as any)?.status) ? (e as any).status : null;
  const detail = text.slice(0, 200);
  const is = (reason: Reason): AutoPostFailure => ({ reason, detail, http });
  if (http === 429 || /rate limit|secondary rate|abuse detection/i.test(text)) return is('rate_limited');
  if (http === 422) return is(/\b(line|position|diff|resolved|outdated|start_line)\b/i.test(text) ? 'line_not_in_diff' : 'unprocessable');
  if (http === 401 || http === 403 || /\bsso\b|saml|gh auth login|not logged in|bad credentials|requires authentication/i.test(text)) return is('auth');
  if (http === 404) return is('not_found');
  if ((e as any)?.timedOut || /timed out|timeout|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|network|dial tcp|connection (?:reset|refused)/i.test(text)) return is('network');
  return is('unknown');
}

const sameCommit = (a: string, b: string) => { const x = a.toLowerCase(), y = b.toLowerCase(); return x.startsWith(y) || y.startsWith(x); };
/** The fix a finding's reply claims. A QA draft only counts a leftover {commit}; a reply to a comment (url or in_reply_to) also counts words like "Fixed". */
const fixOf = (c: Json) => resolveFix(String(c.body ?? ''), c.fix_sha, answersComment(c));
const spanText = (start: number, end: number) => (start < end ? `lines ${start}-${end}` : `line ${start}`);

class Fail extends Error {
  failure: AutoPostFailure;
  constructor(reason: Reason, detail: string, http: number | null = null, head?: string) {
    super(detail);
    this.failure = { reason, detail, http, ...(head ? { head } : {}) };
  }
}

/** Where a comment lands: the stored fields, or QA's note for an older row's range. start_line is sent only when it is below line. */
export function anchorOf(c: Json): { path: string; line: number; start_line?: number } | null {
  const path = typeof c.path === 'string' ? c.path.trim() : '';
  if (!path || !Number.isInteger(c.line) || c.line < 1 || typeof c.body !== 'string' || !c.body.trim()) return null;
  // Older rows name the range only in QA's note ("post with start_line=11, line=54"); use it when it names this line.
  const noted = /start_line=(\d+),\s*line=(\d+)/.exec(typeof c.note === 'string' ? c.note : '');
  if (!Number.isInteger(c.start_line) && /start_line=/.test(String(c.note ?? '')) && (!noted || Number(noted[2]) !== c.line)) return null;
  const raw = Number.isInteger(c.start_line) ? c.start_line : noted ? Number(noted[1]) : undefined;
  const start = raw !== undefined && raw > 0 && raw < c.line ? raw : undefined;
  return { path, line: c.line, ...(start ? { start_line: start } : {}) };
}

/** The JSON body of the inline review comment call: the stored text as is. */
export function commentRequest(c: Json, commitId: string, at?: { start: number; end: number }): Json {
  const a = (at ? anchorOf({ ...c, line: at.end, start_line: at.start, note: undefined }) : anchorOf(c))!;
  return { body: c.body, commit_id: commitId, path: a.path, line: a.line, side: 'RIGHT', ...(a.start_line ? { start_line: a.start_line, start_side: 'RIGHT' } : {}) };
}

/** A comment body with every run of whitespace (indentation, newlines, CRLF) collapsed to one space, trimmed: how GitHub copies are compared with ours. */
export const normalizeBody = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').trim();
export const sameBody = (a: unknown, b: unknown): boolean => normalizeBody(a) === normalizeBody(b);

/** Reads a file at a commit: the raw text, or null when GitHub has no such file there. */
export type FileAt = (repo: string, path: string, sha: string) => Promise<string | null>;

/** Where a comment's code is on `to` compared with `from`: the one rule for landing() and src/review-stale-drafts.ts. A file missing at either commit is changed. */
export async function relocateOn(fileAt: FileAt, repo: string, a: { path: string; line: number; start_line?: number }, from: string, to: string): Promise<Relocation> {
  const [oldText, newText] = [await fileAt(repo, a.path, from), await fileAt(repo, a.path, to)];
  if (oldText === null || newText === null) return { kind: 'changed', why: 'the file is not on the PR at one of the two commits' };
  return relocateAnchor({ oldText, newText, start: a.start_line ?? a.line, end: a.line });
}
export { sameCommit };

/** FileAt over a gh runner. Errors other than a 404 propagate (classify() in the post path). */
export const fileAtVia = (gh: GhRunner): FileAt => async (repo, path, sha) => {
  const enc = path.split('/').map(encodeURIComponent).join('/');
  try { return await gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${OWNER}/${repo}/contents/${enc}?ref=${encodeURIComponent(sha)}`]); } catch (e) { if ((e as any)?.status === 404) return null; throw e; }
};

const flatten = (text: string): Json[] => {
  const v = JSON.parse(text || '[]');
  return (Array.isArray(v) ? v.flat() : []).filter((x) => x && typeof x === 'object');
};

export type AutoPostDeps = {
  db: DatabaseSync;
  /** Runs `ab` (the same runner the UI routes use); review-status writes the row. */
  runAb: (args: string[], stdin?: string) => Promise<{ code: number | null }>;
  /** Hands a failed comment to QA: the review.answer payload with auto_post_failed. Resolves when it was sent. */
  wake: (payload: Json) => Promise<unknown>;
  gh?: GhRunner;
  /** Waits before re-trying a post that failed on a network blip (tests pass []). */
  netRetryMs?: number[];
  now?: () => Date;
  env?: Record<string, string | undefined>;
  telemetry?: (t: AutoPostTelemetry) => void;
};

const writeTelemetry = (t: AutoPostTelemetry, at: string) => {
  withTelemetryDb((db) => db.prepare(`INSERT INTO review_auto_posts (ts, repo, pr, row_id, card_id, outcome, reason_code, http_status, latency_ms, bot_wake_avoided, comment_id, url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(at, t.repo, t.pr, t.row_id, t.card_id, t.outcome, t.reason_code, t.http_status, t.latency_ms, t.bot_wake_avoided, t.comment_id, t.url));
};

/** The key his approval of one answer is recorded under (src/message-approval.ts): the comment's identity and the time of his tap. */
const approvalKey = (t: Pick<AnswerTarget, 'repo' | 'pr' | 'cardId' | 'rowId'>, answeredAt: unknown): string => `${approvalPrefix(t)}${answeredAt ?? ''}`;
/** Every approval of one comment, whatever tap it was for. */
const approvalPrefix = (t: Pick<AnswerTarget, 'repo' | 'pr' | 'cardId' | 'rowId'>): string => `review:${t.repo}#${t.pr}:${t.cardId ?? ''}:${t.rowId}:`;

/**
 * Posts he tapped that the board lost, to put back through the normal path (the sweep re-sends the recorded tap, then it posts like any Post, approved by that tap).
 * Only for a recorded tap whose row is not posted or skipped and has no approval recorded for that tap, and only when the tap was lost: the row has no answer
 * (it is marked answered at the tap's own time first), or it holds that very answer with no post state (the tap was dropped before any post started).
 * wrongPost: the row was marked posted with another comment's reply (that id). Its approvals delivered as that reply are superseded and the row goes back to
 * pending with no post state, then the tap is replayed. An identical reply already in the row's own thread is adopted, never posted twice.
 * rows-backend#2027, Dec 14 2026 2:36 PM ET: his Post on finding #1 of the resolved-threads card was posted as another card's finding #1 (the key had no card), so r4730441461 got no reply.
 * rows-backend#2027, Dec 11 2026 2:36 AM ET, the same key bug over his five Posts in 9 seconds: 497's post took the holiday grant card's (467) text into 467's
 * thread as r4884625986 and marked 497 posted, 505 adopted r4884625986 and was marked posted, 449 and 484 were skipped as in flight and kept no state, and 467
 * was never marked. Eric, Dec 14 2026 10:59 PM ET: "Fix the board to replay my Dec 11 taps for those four and fix their records".
 */
export type ReplayTap = { card: string; n: number; at: string; wrongPost?: string };
export const REPLAY_TAPS: readonly ReplayTap[] = [
  { card: 'engineer-prc-2027-blk-resolved-unfixed-d34fa34', n: 1, at: '2026-12-14T19:36:11.731Z' },
  { card: 'engineer-prc-2027-4846073467-r2', n: 1, at: '2026-12-11T07:36:31.958Z' },
  { card: 'engineer-prc-2027-4846073497-r2', n: 1, at: '2026-12-11T07:36:34.275Z', wrongPost: '4884625986' },
  { card: 'engineer-prc-2027-4846073449-r2', n: 1, at: '2026-12-11T07:36:36.075Z' },
  { card: 'engineer-prc-2027-4846073505-r3', n: 1, at: '2026-12-11T07:36:38.487Z', wrongPost: '4884625986' },
  { card: 'engineer-prc-2027-4846073484-r2', n: 1, at: '2026-12-11T07:36:40.753Z' },
];

export function makeAutoPost(deps: AutoPostDeps) {
  const gh = deps.gh ?? realGh;
  const netRetryMs = deps.netRetryMs ?? [5_000, 20_000];
  const now = deps.now ?? (() => new Date());
  /** Posts running now, by answerKey, with the answer each one handled (answered.at), so a tap that lands meanwhile is queued after it (queueAfter). */
  const inflight = new Map<string, { done: Promise<unknown>; at?: string }>();
  const jobs = new Set<Promise<unknown>>();
  let me: string | null = null;

  const board = (): Json | null => {
    const row = deps.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    try { return row ? hydrateRows(JSON.parse(row.json)) : null; } catch { return null; }
  };
  const handedToQa = (t: AnswerTarget) => postFailed(t.c);
  /** A QA comment (a QA card's finding, or a Reviews row no card holds) whose PR still has QA comments waiting on Eric: it is not posted yet. */
  const isQa = (b: Json, t: AnswerTarget) => !t.cardId || isQaCard((b.decisions ?? []).find((x: Json) => x?.id === t.cardId));
  const awaitingGroup = (b: Json, t: AnswerTarget) => isQa(b, t) && qaWaiting(b, t.repo, t.pr).length > 0;
  /** The QA comments on these PRs that hold for the group (awaiting_group) and may post now: the PR has nothing left waiting on Eric. */
  const releasable = (b: Json, prs: { repo: string; pr: number }[]) => postedAnswers(b).filter((t) => t.c.auto_post?.state === 'holding' && t.c.auto_post.reason === 'awaiting_group'
    && prs.some((p) => p.repo === t.repo && p.pr === t.pr) && !inflight.has(answerKey(t)) && !awaitingGroup(b, t));
  const botOfCard = (id: string): string | undefined => { const d = (board()?.decisions ?? []).find((x: Json) => x?.id === id); return typeof d?.raised_by === 'string' ? d.raised_by : undefined; };
  // A post that failed before the board queued GitHub trouble (deploy of Dec 10 2026): a fix reply goes to holding, a GitHub blip back in the queue. Once each.
  const REQUEUE = new Set(['network', 'rate_limited', 'auth']);
  const migrates = (t: AnswerTarget) => postFailed(t.c) && (fixOf(t.c).needs || REQUEUE.has(String(t.c.auto_post?.reason)));
  const setState = (t: AnswerTarget, state: 'posting' | 'posted' | 'failed' | 'holding', attempt: number, flags: string[] = [], status?: 'posted') =>
    deps.runAb(['review-status', `${t.repo}#${t.pr}`, t.ref, ...(status ? [status] : []), ...(t.cardId ? ['--card', t.cardId] : []), '--auto-post', state, '--auto-attempt', String(attempt), ...flags]).then((r) => r.code === 0, () => false);

  const fileAt = fileAtVia(gh);
  const authNotice = (where: string) => ghAuthBlocker(deps.db, where, now());
  const notice = (text: string, link: string | null) => { recordActivity(deps.db, { kind: 'auto_post', category: 'internal', bot: 'Grok Bot', text: `${text} ${NOTICE_TAIL}`, source: 'script', data: link ? { link } : undefined, at: now().toISOString() }); };

  /** Where the comment lands on the current head: its own lines, or (the code shifted) the lines the same code is at now. Throws anchor_changed when it can't be found. */
  async function landing(t: AnswerTarget, c: Json, a: { path: string; line: number; start_line?: number }, head: string) {
    if (!c.head || !head || sameCommit(c.head, head)) return null;
    const repo = t.repo.replace(/^ROWSHR\//i, '');
    const start = a.start_line ?? a.line;
    const r = await relocateOn(fileAt, repo, a, c.head, head);
    if (r.kind === 'same') return null;
    if (r.kind === 'moved') return { start: r.start, end: r.end, from: spanText(start, a.line), to: spanText(r.start, r.end) };
    const where = `${a.path} ${spanText(start, a.line)}`;
    notice(`Did not post a review comment on ${t.repo}#${t.pr} (${where}) because the code it points at changed on the PR (${r.why}). QA was asked to re-raise it at the right place.`, null);
    throw new Fail('anchor_changed', `The code this comment pointed at (${where}) moved or changed on the PR (${r.why}), so the board did not post it. Re-raise a new card at the right place.`, null, head);
  }

  async function whoami(): Promise<string> {
    if (!me) me = (await gh(['api', 'user', '--jq', '.login'])).trim();
    if (!me) throw new Fail('auth', 'gh did not report a login');
    return me;
  }

  /** Marks the row holding (only when what Eric sees would change). */
  const hold = async (t: AnswerTarget, c: Json, reason: 'needs_sha' | 'not_on_branch' | 'awaiting_group', sha: string | null) => {
    const a = c.auto_post;
    if (a?.state === 'holding' && a.for === c.answered?.at && a.reason === reason && (a.sha ?? null) === sha) return;
    await setState(t, 'holding', 1, ['--auto-reason', reason, ...(sha ? ['--auto-sha', sha] : [])]);
  };

  /** Null when the reply's commit is on the PR branch. Otherwise the row is left holding and nothing is posted; on a closed PR the post fails to the bot. */
  async function holdUnlessOnBranch(t: AnswerTarget, c: Json, fx: ReturnType<typeof resolveFix>): Promise<Outcome | null> {
    if (!fx.sha) { await hold(t, c, 'needs_sha', null); return { ok: null, skipped: 'holding' }; }
    const check = await onPrBranch(gh, OWNER, t.repo.replace(/^ROWSHR\//i, ''), t.pr, fx.sha);
    if (check.state === 'on_branch') return null;
    if (check.state === 'closed') {
      await setState(t, 'failed', 1, ['--auto-reason', 'not_found']);
      return { ok: false, failure: { reason: 'not_found', detail: `The PR closed before commit ${fx.sha.slice(0, 7)} reached it, so the reply was not posted.`, http: null } };
    }
    await hold(t, c, 'not_on_branch', fx.sha);
    return { ok: null, skipped: 'holding' };
  }

  /** Posts one answered comment (or adopts an identical one already on the PR). Never throws. */
  async function post(t: AnswerTarget): Promise<Outcome> {
    const key = answerKey(t);
    if (inflight.has(key)) return { ok: null, skipped: 'inflight' };
    const run: { done: Promise<unknown>; at?: string } = { done: Promise.resolve() };
    const done = postNow(t, key, run);
    run.done = done;
    inflight.set(key, run);
    try { return await done; } finally { inflight.delete(key); }
  }

  /**
   * A Post tapped while that comment is posting is never dropped: once the running post ends, a row still answered Post and not settled whose answer is not
   * the one that post handled is queued for the sweep (auto_post posting, due now). rows-backend#2027, Dec 11 2026: 449 and 484 were skipped as in flight and lost.
   */
  function queueAfter(t: AnswerTarget): void {
    const key = answerKey(t), running = inflight.get(key);
    if (!running) return;
    const j = running.done.catch(() => {}).then(async () => {
      const fresh = (postedAnswers(board() ?? {}) as AnswerTarget[]).find((x) => answerKey(x) === key);
      if (!fresh || inflight.has(key) || fresh.c.answered?.at === running.at) return;
      const a = fresh.c.auto_post;
      if ((a?.state === 'posting' || a?.state === 'holding') && a.for === fresh.c.answered?.at) return;
      await setState(fresh, 'posting', 0, ['--auto-next', now().toISOString()]);
    }).finally(() => jobs.delete(j));
    jobs.add(j);
  }

  async function postNow(t: AnswerTarget, key: string, run: { at?: string }): Promise<Outcome> {
    const started = Date.now();
    const rec = (o: Partial<AutoPostTelemetry> & Pick<AutoPostTelemetry, 'outcome'>) => {
      const row: AutoPostTelemetry = { repo: t.repo, pr: t.pr, row_id: t.rowId, card_id: t.cardId, reason_code: null, http_status: null, latency_ms: Date.now() - started, bot_wake_avoided: 0, comment_id: null, url: null, ...o };
      try { (deps.telemetry ?? ((x) => writeTelemetry(x, now().toISOString())))(row); } catch { /* observational */ }
    };
    try {
      const now_ = board() ?? {};
      const fresh = (postedAnswers(now_) as AnswerTarget[]).find((x) => answerKey(x) === key);
      if (!fresh) return { ok: null, skipped: 'settled' };
      run.at = fresh.c.answered?.at;
      // QA's comments on a PR wait until he answered all of them (a row already on GitHub is still settled by the steps below).
      if (fresh.c.auto_post?.state !== 'posted' && awaitingGroup(now_, fresh)) { await hold(t, fresh.c, 'awaiting_group', null); return { ok: null, skipped: 'holding' }; }
      const fx = fixOf(fresh.c);
      if (fx.needs) {
        const held = await holdUnlessOnBranch(t, fresh.c, fx);
        if (held) return held;
      }
      // Exact-content approval (src/message-approval.ts): his Post on this answer approves the row's text as it stands at the first try;
      // every retry must post that same text (or its {commit} fill), so a body changed after his Post is never posted.
      const apprKey = approvalKey(t, fresh.c.answered?.at);
      const apprDest = `github:${t.repo.replace(/^ROWSHR\//i, '')}#${t.pr}`;
      const appr = approvedFor(deps.db, apprKey, String(fresh.c.body ?? ''), (x) => [resolveFix(x, fresh.c.fix_sha, answersComment(fresh.c)).body])
        ?? (hasAnyApproval(deps.db, apprKey) ? null : approveMessage(deps.db, { cardId: apprKey, destination: apprDest, text: String(fresh.c.body ?? ''), askId: fresh.c.answered?.at ?? null, at: fresh.c.answered?.at ?? now().toISOString() }));
      if (!appr) {
        changedAfterApproval(apprKey, apprDest, String(fresh.c.body ?? ''), now().toISOString());
        await setState(t, 'failed', 1, ['--auto-reason', 'unknown']);
        return { ok: false, failure: { reason: 'unknown', detail: 'The comment text changed after Eric approved it, so it was not posted. Re-raise it for his approval.', http: null } };
      }
      const c = fx.needs ? { ...fresh.c, body: fx.body } : fresh.c;
      // Tries count per answer: a fresh Post tap after a failure starts again at 1.
      const attempt = (c.auto_post?.state !== 'holding' && c.auto_post?.for === c.answered?.at && Number.isInteger(c.auto_post?.attempt) ? c.auto_post.attempt : 0) + 1;
      await setState(t, 'posting', attempt);
      rec({ outcome: 'attempted' });
      // A network blip (timeout, dropped connection) is tried again before it fails: each try re-reads the PR's comments
      // first and adopts an identical one, so a POST that landed despite the timeout is never doubled (rows-backend#2024, Dec 10 2026).
      for (let tries = 0; ; tries++) try {
        const replyTo = replyTargetOf({ cardId: t.cardId, c });
        if (replyTo === 'invalid') throw new Fail('missing_anchor', `the comment it answers (${String(c.url ?? c.in_reply_to ?? 'no link')}) is not a review-thread comment, so the board did not post it as a new line comment`);
        // A reply in a thread needs only its body; a new line comment needs its anchor too.
        const a = replyTo ? null : anchorOf(c);
        if (replyTo ? typeof c.body !== 'string' || !c.body.trim() : !a) throw new Fail('missing_anchor', replyTo ? 'the reply has no body' : 'the comment has no path, line or body');
        const ctx = contextInBodyError(c.body);
        if (ctx) throw new Fail('context_in_body', ctx);
        // A {commit} blank was filled above (or the row is holding for its commit); any other blank ({pr}, {link}...) is never posted: it goes back to the bot
        // with its own reason, never shown as a GitHub error (engineer-prc-2024-4874911938-2, Dec 10 2026).
        const hole = unfilledBlank(c.body);
        if (hole) throw new Fail('unfilled_blank', `the comment text still has the unfilled blank ${hole}; the bot fills it in before it can post`);
        const base = `repos/${OWNER}/${t.repo.replace(/^ROWSHR\//i, '')}/pulls/${t.pr}`;
        const login = await whoami();
        const listed = flatten(await gh(['api', '--paginate', '--slurp', `${base}/comments?per_page=100`]));
        const threads = replyTo ? threadIds(listed, replyTo) : [];
        const existing = listed.find((x) => x.user?.login === login && sameBody(x.body, c.body) && (replyTo ? threads.includes(String(x.in_reply_to_id)) : x.path === a!.path));
        let id: string, url: string, adopted = false, moveFlags: string[] = [];
        if (existing) {
          id = String(existing.id); url = String(existing.html_url); adopted = true;
        } else if (replyTo) {
          const res = JSON.parse(await gh(['api', '--method', 'POST', `${base}/comments/${replyTo}/replies`, '--input', '-'], JSON.stringify({ body: c.body })));
          if (!res?.id || !res?.html_url) throw new Fail('unknown', 'GitHub accepted the reply but returned no id or url');
          if (!threads.includes(String(res.in_reply_to_id))) throw new Fail('unknown', `GitHub put the reply ${res.html_url} under ${res.in_reply_to_id ?? 'no comment'}, not ${replyTo}; it was not marked posted`);
          id = String(res.id); url = String(res.html_url);
        } else {
          let head = '';
          try { head = (await gh(['pr', 'view', String(t.pr), '-R', `${OWNER}/${t.repo.replace(/^ROWSHR\//i, '')}`, '--json', 'headRefOid', '--jq', '.headRefOid'])).trim(); } catch (e) { if (!c.head) throw e; }
          const moved = await landing(t, c, a!, head);
          const res = JSON.parse(await gh(['api', '--method', 'POST', `${base}/comments`, '--input', '-'], JSON.stringify(commentRequest(c, head || c.head, moved ?? undefined))));
          if (!res?.id || !res?.html_url) throw new Fail('unknown', 'GitHub accepted the comment but returned no id or url');
          id = String(res.id); url = String(res.html_url);
          if (moved) {
            // Reviews rows keep the new lines (a card finding's lines are not editable by ab).
            if (!t.cardId) moveFlags = ['--line', String(moved.end), '--start-line', moved.start < moved.end ? String(moved.start) : 'none'];
            notice(`Moved a review comment on ${t.repo}#${t.pr} from ${moved.from} to ${moved.to} because the code shifted on the PR, and posted it. ${url}`, url);
          }
        }
        // A reply in a thread on Eric's own PR resolves the thread unless the finding says resolve: false (src/review-threads.ts). Never throws, so the reply is never re-posted.
        if (replyTo) {
          const r = await resolveReplyThread(gh, { repo: t.repo, pr: t.pr, commentId: replyTo, resolve: c.resolve });
          const note = resolveNote(r, `${t.repo}#${t.pr}`, url);
          if (note) notice(note, url);
        }
        // The comment is on GitHub from here; a failed board write is picked up by the sweep (it adopts the comment).
        const saved = await setState(t, 'posted', attempt, ['--url', url, '--comment-id', id, ...moveFlags], 'posted');
        if (!saved) console.error(`review-auto-post: posted ${key} but the board write failed; the sweep will settle it`);
        rec({ outcome: adopted ? 'adopted_existing' : 'succeeded', bot_wake_avoided: 1, comment_id: id, url });
        markAttempt(deps.db, appr.id, { ok: true, url, at: now().toISOString() });
        return { ok: true, id, url, adopted };
      } catch (e) {
        const failure = e instanceof Fail ? e.failure : classify(e);
        const kind = e instanceof Fail ? 'permanent' : postErrorKind(e);
        if (kind === 'transient' && tries < netRetryMs.length) { await new Promise((r) => setTimeout(r, netRetryMs[tries])); continue; }
        // GitHub trouble (outage, rate limit, sign-in): it stays queued as 'posting' with its next try time (src/post-retry.ts), forever, and Eric sees nothing;
        // only a sign-in problem tells him, once a day, because only he can fix it.
        if (kind !== 'permanent') {
          if (kind === 'auth') authNotice(`${t.repo}#${t.pr}`);
          await setState(t, 'posting', attempt, ['--auto-reason', failure.reason, '--auto-next', nextTryAt(now().getTime(), attempt, e)]);
          return { ok: null, skipped: 'retrying' };
        }
        // anchor_changed: the post proved the code changed, so the comment is hidden in the same write (no Retry, no failed-post card).
        await setState(t, 'failed', attempt, ['--auto-reason', failure.reason, ...(failure.reason === 'anchor_changed' && failure.head ? ['--code-changed', failure.head] : [])]);
        rec({ outcome: 'failed', reason_code: failure.reason, http_status: failure.http });
        markAttempt(deps.db, appr.id, { ok: false, error: failure.reason, at: now().toISOString() });
        return { ok: false, failure };
      }
    } catch (e) {
      const failure: AutoPostFailure = { reason: 'unknown', detail: errText(e), http: null };
      rec({ outcome: 'failed', reason_code: 'unknown' });
      return { ok: false, failure };
    }
  }

  const payloadOf = (t: AnswerTarget, p: Json | null, failure: AutoPostFailure): Json => {
    const c = t.c;
    const base: Json = p && p.comment_id !== 'all' ? { path: c.path, line: c.line, body: c.body, severity: c.severity, ...p } : {
      event: 'review.answer', decision_id: t.cardId ? `${t.cardId}:${t.n}` : `review:${t.repo}#${t.pr}:${t.rowId}`, ...(t.cardId ? { card_id: t.cardId, finding: t.n } : {}),
      repo: t.repo, pr: t.pr, ...(p?.pr_link ? { pr_link: p.pr_link } : {}), comment_id: t.cardId ? String(t.n) : t.rowId, action: 'post',
      severity: c.severity, path: c.path, line: c.line, body: c.body, answered_at: c.answered?.at, to_bot: (t.cardId && botOfCard(t.cardId)) || 'QA',
    };
    return { ...base, auto_post_failed: { reason: failure.reason, detail: failure.detail } };
  };

  async function run(targets: AnswerTarget[], p: Json | null) {
    for (const t of targets) {
      const o = await post(t);
      if (o.ok === false) {
        void reportFailure(deps.db, { kind: 'auto-post', ref: `${t.repo}#${t.pr}:${t.rowId}`, error: `${o.failure.reason}: ${o.failure.detail}` });
        try { await deps.wake(payloadOf(t, p, o.failure)); } catch (e) { console.error(`review-auto-post: could not wake QA: ${errText(e)}`); }
      }
    }
  }
  const track = (targets: AnswerTarget[], p: Json | null) => {
    const j = run(targets, p).catch((e) => console.error(`review-auto-post failed: ${errText(e)}`)).finally(() => jobs.delete(j));
    jobs.add(j);
  };

  /** REPLAY_TAPS: re-sends each lost tap the board has recorded, then posts it. Safe every minute: it stops at the first approval recorded for the tap. */
  async function replayTaps(): Promise<void> {
    for (const r of REPLAY_TAPS) {
      const b = board() ?? {};
      const tapOf = (where: { repo?: string; pr?: number }): Json => ({ event: 'review.answer', decision_id: `${r.card}:${r.n}`, card_id: r.card, finding: r.n, comment_id: String(r.n), action: 'post', answered_at: r.at, ...where });
      let [t] = answerTargets(b, tapOf({}));
      const recorded = (b.asks ?? []).some((a: Json) => a?.id === `${r.card}:${r.n}:post:${r.at}`);
      if (!t || !recorded || inflight.has(answerKey(t))) continue;
      if (r.wrongPost && t.c.status === 'posted' && String(t.c.posted_comment_id) === r.wrongPost && t.c.answered?.at === r.at) {
        supersedeDeliveredTo(deps.db, approvalPrefix(t), r.wrongPost);
        const reset = await deps.runAb(['review-status', `${t.repo}#${t.pr}`, t.ref, 'pending', ...(t.cardId ? ['--card', t.cardId] : []), '--clear-post']).then((x) => x.code === 0, () => false);
        [t] = answerTargets(board() ?? {}, tapOf({}));
        if (!reset || !t) continue;
      }
      if (settled(t.c.status) || hasAnyApproval(deps.db, approvalKey(t, r.at))) continue;
      const lost = !t.c.answered;
      const dropped = t.c.answered?.action === 'post' && t.c.answered.at === r.at && !t.c.auto_post;
      if (!lost && !dropped) continue;
      const p = tapOf({ repo: t.repo, pr: t.pr });
      if (dropped || await deps.runAb(['ask', '-'], JSON.stringify(p)).then((x) => x.code === 0, () => false)) api.handle(p);
    }
  }

  const api = {
    get enabled() { return autoPostEnabled(deps.env); },
    /**
     * What to do with a review.answer Post just recorded: engaged is false when the board must send it to QA as before
     * (flag off, not a Post, comment unknown or its answer not stored); otherwise the comments to post are run in the
     * background and the payload is not sent. Taps on a comment already posted, posting or handed to QA are absorbed.
     */
    handle(p: Json): { engaged: boolean; started: number } {
      if (!autoPostEnabled(deps.env) || p?.event !== 'review.answer' || p.action !== 'post') return { engaged: false, started: 0 };
      const all = answerTargets(board() ?? {}, p);
      // An edited Post whose text was not saved on the row (an older answer) is QA's to post.
      if (all.some((t) => t.c.answered?.edited && !t.c.answered.final_text)) return { engaged: false, started: 0 };
      const settled = (t: AnswerTarget) => t.c.status === 'posted' || t.c.status === 'skipped';
      if (!all.length || all.some((t) => !settled(t) && t.c.answered?.action !== 'post')) return { engaged: false, started: 0 };
      for (const t of all) if (!settled(t) && inflight.has(answerKey(t))) queueAfter(t);
      const todo = all.filter((t) => {
        if (settled(t) || inflight.has(answerKey(t))) return false;
        const a = t.c.auto_post;
        return !handedToQa(t); // already handed to QA for this answer
      });
      // A reply that claims a fix with no commit yet is never posted as written: this Post goes to the bot once (it builds and pushes, then ab fix-sha) and the row holds.
      const needsFix = all.filter((t) => !settled(t) && fixOf(t.c).unresolved);
      if (needsFix.length) {
        const already = needsFix.every((t) => t.c.auto_post?.state === 'holding' && t.c.auto_post.for === t.c.answered?.at);
        if (already) return { engaged: true, started: 0 };
        for (const t of needsFix) { const j = hold(t, t.c, 'needs_sha', null).catch(() => {}).finally(() => jobs.delete(j)); jobs.add(j); }
        return { engaged: false, started: 0 };
      }
      const b = board() ?? {};
      const more = releasable(b, all).filter((x) => !todo.some((y) => answerKey(y) === answerKey(x)));
      const order = postedAnswers(b).map(answerKey);
      const batch = [...todo, ...more].sort((x, y) => order.indexOf(answerKey(x)) - order.indexOf(answerKey(y)));
      if (batch.length) track(batch, p);
      return { engaged: true, started: batch.length };
    },
    /** Resumes comments this board left in 'posting' or 'posted' (a restart mid-post, or a board write that failed after the post). */
    async sweep(): Promise<number> {
      if (!autoPostEnabled(deps.env)) return 0;
      await replayTaps();
      const b = board();
      if (!b) return 0;
      const t0 = now().getTime();
      const due = postedAnswers(b).filter((t) => {
        if (inflight.has(answerKey(t))) return false;
        const a = t.c.auto_post;
        if (migrates(t)) return true;
        if (handedToQa(t)) return false;
        // Only a post this board started is resumed: an answer with no state was sent to QA (before deploy or with the flag off).
        if (a?.state === 'posting') return isDue(t0, a, writesOpenFor(deps.db, t.repo.replace(/^.*\//, '') + '#' + t.pr)); // queued: its next try time (src/post-retry.ts)
        if (a?.state === 'holding' && a.reason === 'awaiting_group') return !awaitingGroup(b, t);
        if (a?.state !== 'posted' && awaitingGroup(b, t)) return false;
        if (a?.state === 'holding') return !fixOf(t.c).unresolved && t0 - Date.parse(a.at) >= AGE_MIN_MS; // holding for a commit: nothing to check until the bot supplies one
        return a?.state === 'posted' && t0 - Date.parse(a.at) >= AGE_MIN_MS;
      });
      await run(due, null);
      return due.length;
    },
    /** Eric's Don't post may be the PR's last answer: posts the QA comments that were holding for it (each as its own comment). Returns how many started. */
    release(p: Json): number {
      if (!autoPostEnabled(deps.env) || p?.event !== 'review.answer') return 0;
      const b = board() ?? {};
      const prs = answerTargets(b, p);
      const todo = releasable(b, prs.length ? prs : typeof p.repo === 'string' ? [{ repo: p.repo, pr: Number(p.pr) }] : []);
      if (todo.length) track(todo, null);
      return todo.length;
    },
    /** Resolves when every background post has finished (tests, shutdown). */
    async idle() { while (jobs.size) await Promise.all([...jobs]); },
  };
  return api;
}

export type AutoPost = ReturnType<typeof makeAutoPost>;
