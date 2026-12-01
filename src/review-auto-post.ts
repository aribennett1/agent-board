// The board posts an approved QA review draft itself. When Eric taps Post (Home card or Reviews-tab row, one record in
// board.reviews[]; an edited Post first saves his text as the row's body, answered.final_text), the server posts the stored comment text to GitHub as one inline PR review comment and QA is not woken.
// Only a failed post wakes QA, with the usual review.answer payload plus auto_post_failed {reason, detail}.
// - Safe to repeat: before every POST the PR's review comments are listed and an identical one by the same user is adopted.
//   One post per comment at a time (in-process lock); a posted or skipped row is never posted.
// - State lives on the row: auto_post {state: posting|posted|failed, at, attempt, for (the answer it handled), reason?}; success also sets status posted,
//   url and posted_comment_id, so both views settle the way they do when QA posts. Writes go through `ab review-status`.
// - The body is exactly the stored text. A body that opens a context section is refused (reason context_in_body).
// - AUTO_POST_REVIEWS=0 turns it off (Post wakes QA as before).

import type { DatabaseSync } from 'node:sqlite';
import { contextInBodyError } from './comment-context.ts';
import { GhApiError, errText, ghWrite } from './gh.ts';
import { answerTargets, hydrateRows, postedAnswers, type AnswerTarget } from './review-rows.ts';
import { withTelemetryDb } from './telemetry.ts';

type Json = Record<string, any>;

export const OWNER = 'ROWSHR';
export const REASONS = ['line_not_in_diff', 'unprocessable', 'auth', 'not_found', 'rate_limited', 'network', 'context_in_body', 'missing_anchor', 'unknown'] as const;
export type Reason = (typeof REASONS)[number];
export type AutoPostFailure = { reason: Reason; detail: string; http: number | null };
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

class Fail extends Error {
  failure: AutoPostFailure;
  constructor(reason: Reason, detail: string, http: number | null = null) {
    super(detail);
    this.failure = { reason, detail, http };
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
export function commentRequest(c: Json, commitId: string): Json {
  const a = anchorOf(c)!;
  return { body: c.body, commit_id: commitId, path: a.path, line: a.line, side: 'RIGHT', ...(a.start_line ? { start_line: a.start_line, start_side: 'RIGHT' } : {}) };
}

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
  const handedToQa = (t: AnswerTarget) => t.c.auto_post?.state === 'failed' && t.c.auto_post.for === t.c.answered?.at;
  const keyOf = (t: AnswerTarget) => `${t.repo}#${t.pr}:${t.rowId}`;
  const setState = (t: AnswerTarget, state: 'posting' | 'posted' | 'failed', attempt: number, flags: string[] = [], status?: 'posted') =>
    deps.runAb(['review-status', `${t.repo}#${t.pr}`, t.ref, ...(status ? [status] : []), '--auto-post', state, '--auto-attempt', String(attempt), ...flags]).then((r) => r.code === 0, () => false);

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
          .find((x) => x.user?.login === login && x.body === c.body && x.path === a.path);
        let id: string, url: string, adopted = false;
        if (existing) {
          id = String(existing.id); url = String(existing.html_url); adopted = true;
        } else {
          let head = '';
          try { head = (await gh(['pr', 'view', String(t.pr), '-R', `${OWNER}/${t.repo.replace(/^ROWSHR\//i, '')}`, '--json', 'headRefOid', '--jq', '.headRefOid'])).trim(); } catch (e) { if (!c.head) throw e; }
          const res = JSON.parse(await gh(['api', '--method', 'POST', `${base}/comments`, '--input', '-'], JSON.stringify(commentRequest(c, head || c.head))));
          if (!res?.id || !res?.html_url) throw new Fail('unknown', 'GitHub accepted the comment but returned no id or url');
          id = String(res.id); url = String(res.html_url);
        }
        // The comment is on GitHub from here; a failed board write is picked up by the sweep (it adopts the comment).
        const saved = await setState(t, 'posted', attempt, ['--url', url, '--comment-id', id], 'posted');
        if (!saved) console.error(`review-auto-post: posted ${key} but the board write failed; the sweep will settle it`);
        rec({ outcome: adopted ? 'adopted_existing' : 'succeeded', bot_wake_avoided: 1, comment_id: id, url });
        return { ok: true, id, url, adopted };
      } catch (e) {
        const failure = e instanceof Fail ? e.failure : classify(e);
        await setState(t, 'failed', attempt, ['--auto-reason', failure.reason]);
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
        try { await deps.wake(payloadOf(t, p, o.failure)); } catch (e) { console.error(`review-auto-post: could not wake QA: ${errText(e)}`); }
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
