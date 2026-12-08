// The board posts an approved QA review draft itself. When Eric taps Post (Home card or Reviews-tab row, one record in
// board.reviews[]; an edited Post first saves his text as the row's body, answered.final_text), the server posts the stored comment text to GitHub as one inline PR review comment and QA is not woken.
// Only a failed post wakes QA, with the usual review.answer payload plus auto_post_failed {reason, detail}.
// - Safe to repeat: before every POST the PR's review comments are listed and an identical one by the same user is adopted.
//   One post per comment at a time (in-process lock); a posted or skipped row is never posted.
// - State lives on the row: auto_post {state: posting|posted|failed, at, attempt, for (the answer it handled), reason?}; success also sets status posted,
//   url and posted_comment_id, so both views settle the way they do when QA posts. Writes go through `ab review-status`.
// - When the PR head moved since the comment was drafted (row.head), the anchored code is re-found on the current head (src/anchor-relocate.ts):
//   moved -> the exact text is posted at the new lines and a notice says so; not found or changed -> nothing is posted (reason anchor_changed, QA re-raises).
// - The body is exactly the stored text. A body that opens a context section is refused (reason context_in_body).
// - AUTO_POST_REVIEWS=0 turns it off (Post wakes QA as before).

import type { DatabaseSync } from 'node:sqlite';
import { postFailed } from './card-lifecycle.ts';
import { contextInBodyError } from './comment-context.ts';
import { relocateAnchor, type Relocation } from './anchor-relocate.ts';
import { GhApiError, errText, ghWrite } from './gh.ts';
import { NOTICE_TAIL, postNotice } from './notices.ts';
import { answerTargets, hydrateRows, postedAnswers, type AnswerTarget } from './review-rows.ts';
import { withTelemetryDb } from './telemetry.ts';
import { reportFailure } from './failure-hook.ts';

type Json = Record<string, any>;

export const OWNER = 'ROWSHR';
export const REASONS = ['line_not_in_diff', 'unprocessable', 'auth', 'not_found', 'rate_limited', 'network', 'context_in_body', 'missing_anchor', 'anchor_changed', 'unknown'] as const;
export type Reason = (typeof REASONS)[number];
export type AutoPostFailure = { reason: Reason; detail: string; http: number | null; head?: string };
export type Outcome = { ok: true; id: string; url: string; adopted: boolean } | { ok: false; failure: AutoPostFailure } | { ok: null; skipped: 'inflight' | 'settled' };

/** Runs gh with `args` (JSON request body on stdin when given); resolves stdout, rejects with a GhApiError. Injectable for tests. */
export type GhRunner = (args: string[], input?: string) => Promise<string>;
export const realGh: GhRunner = (args, input) => ghWrite(args, 'review-auto-post', `${args[0]} ${input === undefined ? 'read' : 'write'}`, input);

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
  now?: () => Date;
  env?: Record<string, string | undefined>;
  telemetry?: (t: AutoPostTelemetry) => void;
  /** anchor_changed proved a newer head: hides the PR's other open comments whose code changed at that head (hideChangedDrafts). Returns the ids hidden. */
  hide?: (repo: string, pr: number, sha: string) => Promise<string[]>;
};

const writeTelemetry = (t: AutoPostTelemetry, at: string) => {
  withTelemetryDb((db) => db.prepare(`INSERT INTO review_auto_posts (ts, repo, pr, row_id, card_id, outcome, reason_code, http_status, latency_ms, bot_wake_avoided, comment_id, url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(at, t.repo, t.pr, t.row_id, t.card_id, t.outcome, t.reason_code, t.http_status, t.latency_ms, t.bot_wake_avoided, t.comment_id, t.url));
};

export function makeAutoPost(deps: AutoPostDeps) {
  const gh = deps.gh ?? realGh;
  const now = deps.now ?? (() => new Date());
  const inflight = new Set<string>();
  const jobs = new Set<Promise<unknown>>();
  let me: string | null = null;

  const board = (): Json | null => {
    const row = deps.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    try { return row ? hydrateRows(JSON.parse(row.json)) : null; } catch { return null; }
  };
  const handedToQa = (t: AnswerTarget) => postFailed(t.c);
  const keyOf = (t: AnswerTarget) => `${t.repo}#${t.pr}:${t.rowId}`;
  const setState = (t: AnswerTarget, state: 'posting' | 'posted' | 'failed', attempt: number, flags: string[] = [], status?: 'posted') =>
    deps.runAb(['review-status', `${t.repo}#${t.pr}`, t.ref, ...(status ? [status] : []), '--auto-post', state, '--auto-attempt', String(attempt), ...flags]).then((r) => r.code === 0, () => false);

  const fileAt = fileAtVia(gh);
  const notice = (text: string, link: string | null) => { try { postNotice(deps.db, { bot: 'Grok Bot', text: `${text} ${NOTICE_TAIL}`, link, at: now().toISOString() }); } catch (e) { console.error(`review-auto-post: notice failed: ${errText(e)}`); } };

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

  /** Posts one answered comment (or adopts an identical one already on the PR). Never throws. */
  async function post(t: AnswerTarget): Promise<Outcome> {
    const key = keyOf(t);
    if (inflight.has(key)) return { ok: null, skipped: 'inflight' };
    inflight.add(key);
    const started = Date.now();
    const rec = (o: Partial<AutoPostTelemetry> & Pick<AutoPostTelemetry, 'outcome'>) => {
      const row: AutoPostTelemetry = { repo: t.repo, pr: t.pr, row_id: t.rowId, card_id: t.cardId, reason_code: null, http_status: null, latency_ms: Date.now() - started, bot_wake_avoided: 0, comment_id: null, url: null, ...o };
      try { (deps.telemetry ?? ((x) => writeTelemetry(x, now().toISOString())))(row); } catch { /* observational */ }
    };
    try {
      const fresh = (postedAnswers(board() ?? {}) as AnswerTarget[]).find((x) => keyOf(x) === key);
      if (!fresh) return { ok: null, skipped: 'settled' };
      const c = fresh.c;
      const attempt = (Number.isInteger(c.auto_post?.attempt) ? c.auto_post.attempt : 0) + 1;
      await setState(t, 'posting', attempt);
      rec({ outcome: 'attempted' });
      try {
        const a = anchorOf(c);
        if (!a) throw new Fail('missing_anchor', 'the comment has no path, line or body');
        const ctx = contextInBodyError(c.body);
        if (ctx) throw new Fail('context_in_body', ctx);
        const base = `repos/${OWNER}/${t.repo.replace(/^ROWSHR\//i, '')}/pulls/${t.pr}`;
        const login = await whoami();
        const existing = flatten(await gh(['api', '--paginate', '--slurp', `${base}/comments?per_page=100`]))
          .find((x) => x.user?.login === login && sameBody(x.body, c.body) && x.path === a.path);
        let id: string, url: string, adopted = false, moveFlags: string[] = [];
        if (existing) {
          id = String(existing.id); url = String(existing.html_url); adopted = true;
        } else {
          let head = '';
          try { head = (await gh(['pr', 'view', String(t.pr), '-R', `${OWNER}/${t.repo.replace(/^ROWSHR\//i, '')}`, '--json', 'headRefOid', '--jq', '.headRefOid'])).trim(); } catch (e) { if (!c.head) throw e; }
          const moved = await landing(t, c, a, head);
          const res = JSON.parse(await gh(['api', '--method', 'POST', `${base}/comments`, '--input', '-'], JSON.stringify(commentRequest(c, head || c.head, moved ?? undefined))));
          if (!res?.id || !res?.html_url) throw new Fail('unknown', 'GitHub accepted the comment but returned no id or url');
          id = String(res.id); url = String(res.html_url);
          if (moved) {
            // Reviews rows keep the new lines (a card finding's lines are not editable by ab).
            if (!t.cardId) moveFlags = ['--line', String(moved.end), '--start-line', moved.start < moved.end ? String(moved.start) : 'none'];
            notice(`Moved a review comment on ${t.repo}#${t.pr} from ${moved.from} to ${moved.to} because the code shifted on the PR, and posted it. ${url}`, url);
          }
        }
        // The comment is on GitHub from here; a failed board write is picked up by the sweep (it adopts the comment).
        const saved = await setState(t, 'posted', attempt, ['--url', url, '--comment-id', id, ...moveFlags], 'posted');
        if (!saved) console.error(`review-auto-post: posted ${key} but the board write failed; the sweep will settle it`);
        rec({ outcome: adopted ? 'adopted_existing' : 'succeeded', bot_wake_avoided: 1, comment_id: id, url });
        return { ok: true, id, url, adopted };
      } catch (e) {
        const failure = e instanceof Fail ? e.failure : classify(e);
        // anchor_changed: the post proved the code changed, so the comment is hidden in the same write (no Retry, no failed-post card).
        await setState(t, 'failed', attempt, ['--auto-reason', failure.reason, ...(failure.reason === 'anchor_changed' && failure.head ? ['--code-changed', failure.head] : [])]);
        rec({ outcome: 'failed', reason_code: failure.reason, http_status: failure.http });
        return { ok: false, failure };
      }
    } catch (e) {
      const failure: AutoPostFailure = { reason: 'unknown', detail: errText(e), http: null };
      rec({ outcome: 'failed', reason_code: 'unknown' });
      return { ok: false, failure };
    } finally {
      inflight.delete(key);
    }
  }

  const payloadOf = (t: AnswerTarget, p: Json | null, failure: AutoPostFailure): Json => {
    const c = t.c;
    const base: Json = p && p.comment_id !== 'all' ? { path: c.path, line: c.line, body: c.body, severity: c.severity, ...p } : {
      event: 'review.answer', decision_id: t.cardId ? `${t.cardId}:${t.n}` : `review:${t.repo}#${t.pr}:${t.rowId}`, ...(t.cardId ? { card_id: t.cardId, finding: t.n } : {}),
      repo: t.repo, pr: t.pr, ...(p?.pr_link ? { pr_link: p.pr_link } : {}), comment_id: t.cardId ? String(t.n) : t.rowId, action: 'post',
      severity: c.severity, path: c.path, line: c.line, body: c.body, answered_at: c.answered?.at, to_bot: 'QA',
    };
    return { ...base, auto_post_failed: { reason: failure.reason, detail: failure.detail } };
  };

  async function run(targets: AnswerTarget[], p: Json | null) {
    for (const t of targets) {
      const o = await post(t);
      if (o.ok === false) {
        // anchor_changed is the board working as designed (the author pushed after QA drafted): the comment is hidden and QA is woken to
        // recheck it, so it is not a board failure. The PR's other open comments under changed code are hidden in the same go, so Eric
        // does not tap Post on each and hit the same wall (rows-backend#2151 c2 then c4, Dec 8 2026 10:51 AM ET).
        const changed = o.failure.reason === 'anchor_changed' && !!o.failure.head;
        let hidden: string[] = [];
        if (changed && deps.hide) { try { hidden = await deps.hide(t.repo, t.pr, o.failure.head!); } catch (e) { console.error(`review-auto-post: could not hide siblings: ${errText(e)}`); } }
        if (!changed) void reportFailure(deps.db, { kind: 'auto-post', ref: `${t.repo}#${t.pr}:${t.rowId}`, error: `${o.failure.reason}: ${o.failure.detail}` });
        const payload = payloadOf(t, p, o.failure);
        if (hidden.length) payload.hidden_comments = hidden;
        try { await deps.wake(payload); } catch (e) { console.error(`review-auto-post: could not wake QA: ${errText(e)}`); }
      }
    }
  }
  const track = (targets: AnswerTarget[], p: Json | null) => {
    const j = run(targets, p).catch((e) => console.error(`review-auto-post failed: ${errText(e)}`)).finally(() => jobs.delete(j));
    jobs.add(j);
  };

  return {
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
      const todo = all.filter((t) => {
        if (settled(t) || inflight.has(keyOf(t))) return false;
        const a = t.c.auto_post;
        return !handedToQa(t); // already handed to QA for this answer
      });
      if (todo.length) track(todo, p);
      return { engaged: true, started: todo.length };
    },
    /** Resumes comments this board left in 'posting' or 'posted' (a restart mid-post, or a board write that failed after the post). */
    async sweep(): Promise<number> {
      if (!autoPostEnabled(deps.env)) return 0;
      const b = board();
      if (!b) return 0;
      const t0 = now().getTime();
      const due = postedAnswers(b).filter((t) => {
        if (inflight.has(keyOf(t))) return false;
        const a = t.c.auto_post;
        if (handedToQa(t)) return false;
        // Only a post this board started is resumed: an answer with no state was sent to QA (before deploy or with the flag off).
        return (a?.state === 'posting' || a?.state === 'posted') && t0 - Date.parse(a.at) >= AGE_MIN_MS;
      });
      await run(due, null);
      return due.length;
    },
    /** Resolves when every background post has finished (tests, shutdown). */
    async idle() { while (jobs.size) await Promise.all([...jobs]); },
  };
}

export type AutoPost = ReturnType<typeof makeAutoPost>;
