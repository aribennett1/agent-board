// The comment a review-reply card answers, shown above its draft (Eric, Dec 31 2026 10:39 AM ET: "The card did not list bugbot's comment",
// engineer-prc-2446-5110451252: a per-finding reply to Bugbot with only in_reply_to, no author or text).
//
// Display only. The board fills `original_comment` on the card (answers_comment, or the prc thread a reply card posts in), on each thread
// question with answers_comment, and `original` on each post_comments row with in_reply_to, on the copy it sends to the page. The stored
// card is never written: where a reply posts (src/github-post.ts destinationOf reads answers_comment), approvals, closed state and wakes stay
// as they were. A new QA review comment (no in_reply_to) answers nothing and gets nothing.
//
// Where the text comes from, best first: what the bot wrote (answers_comment author and body), a full body the board already has (the PR
// feed's open threads, when not clipped), a GitHub read stored in pr_comment_originals, else the PR watcher's clipped snippet while the read
// is pending or failing. GitHub reads are read-only, one at a time, off the request path, at most READS_PER_MINUTE, backed off per comment
// and paused on a rate limit; a failure shows as such on the card and is retried when the card is viewed again after its backoff.

import type { DatabaseSync } from 'node:sqlite';
import { githubDraftOf } from './card-lifecycle.ts';
import { prcThreadOf } from './comment-ids.ts';
import { errText } from './gh.ts';

type Json = Record<string, any>;

/** What the page shows for one answered comment. `state`: full text, a clipped stored excerpt, a GitHub read still pending, or nothing loadable. */
export type Original = { url: string; author?: string; body?: string; state: 'full' | 'snippet' | 'loading' | 'unavailable'; note?: string };
type Ref = { owner: string; repo: string; pr: number; kind: 'review_comment' | 'issue_comment' | 'review'; id: string; url: string };
type Row = { author: string | null; body: string | null; error: string | null; attempts: number; next_try_at: number };
export type CommentGh = (args: string[]) => Promise<string>;

const COMMENT_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/files)?\/?#(discussion_r|issuecomment-|pullrequestreview-)(\d+)$/i;
const KIND = { discussion_r: 'review_comment', 'issuecomment-': 'issue_comment', 'pullrequestreview-': 'review' } as const;
const blank = (v: unknown) => typeof v !== 'string' || v.trim() === '';

/**
 * The GitHub comment a URL names: a review comment (`#discussion_r<id>`), a top-level PR comment (`#issuecomment-<id>`) or a review
 * (`#pullrequestreview-<id>`), with its repo and PR. Null for anything else.
 *
 * @example
 * ```ts
 * import { commentRefOf } from './original-comment.ts'
 * assert.deepEqual(commentRefOf('https://github.com/ROWSHR/rows-backend/pull/2446#discussion_r5110451252'),
 *   { owner: 'ROWSHR', repo: 'rows-backend', pr: 2446, kind: 'review_comment', id: '5110451252', url: 'https://github.com/ROWSHR/rows-backend/pull/2446#discussion_r5110451252' })
 * assert.equal(commentRefOf('https://github.com/o/r/pull/1#issuecomment-9')?.kind, 'issue_comment')
 * assert.equal(commentRefOf('https://github.com/o/r/pull/1'), null)
 * ```
 */
export function commentRefOf(url: unknown): Ref | null {
  const m = COMMENT_URL.exec(String(url ?? '').trim());
  if (!m) return null;
  const tag = m[4].toLowerCase() as keyof typeof KIND;
  return { owner: m[1], repo: m[2], pr: Number(m[3]), kind: KIND[tag], id: m[5], url: `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}#${tag}${m[5]}` };
}

/** owner/repo and PR of a card, from card_ref, the glance PR link, or a `repo#n` / `pr:repo/n` group (owner ROWSHR, as src/comment-ids.ts prcThreadOf). */
function prOf(d: Json): { owner: string; repo: string; pr: number } | null {
  const link = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i.exec(String(d?.card_ref ?? d?.glance?.pr?.link ?? ''));
  if (link) return { owner: link[1], repo: link[2], pr: Number(link[3]) };
  const g = /^(?:pr:)?(?:([\w.-]+)\/)?([\w.-]+)[#/](\d+)$/.exec(String(d?.group ?? '').trim());
  return g ? { owner: g[1] ?? 'ROWSHR', repo: g[2], pr: Number(g[3]) } : null;
}

/** The URL of the review comment a post_comments row replies to (its in_reply_to on the card's PR), or null for a new comment. */
function findingUrl(d: Json, c: Json): string | null {
  const id = String(c?.in_reply_to ?? '').trim();
  if (!/^\d+$/.test(id)) return null;
  const p = prOf(d);
  return p ? `https://github.com/${p.owner}/${p.repo}/pull/${p.pr}#discussion_r${id}` : null;
}

/**
 * The comment a card replies to as a whole: answers_comment's URL (with the author and body the bot gave), else, on a prc card that posts
 * (post_text or an option's post_text), the thread src/comment-ids.ts prcThreadOf reads off it, as src/github-post.ts destinationOf does.
 *
 * @example
 * ```ts
 * import { cardCommentOf } from './original-comment.ts'
 * const u = 'https://github.com/ROWSHR/rows-backend/pull/2845'
 * assert.deepEqual(cardCommentOf({ id: 'x', answers_comment: { pr: 2845, url: u + '#discussion_r7', author: 'ann', body: 'Why?' } }), { url: u + '#discussion_r7', author: 'ann', body: 'Why?' })
 * assert.deepEqual(cardCommentOf({ id: 'engineer-prc-2845-9', card_ref: u, post_text: 'Done.' }), { url: u + '#discussion_r9' })
 * assert.equal(cardCommentOf({ id: 'engineer-prc-2845-9', card_ref: u, question: 'Which way?' }), null)
 * ```
 */
export function cardCommentOf(d: Json): { url: string; author?: string; body?: string } | null {
  const a = d?.answers_comment;
  if (a && typeof a === 'object') {
    const ref = commentRefOf(a.url);
    if (ref) return { url: ref.url, ...(!blank(a.author) && !blank(a.body) ? { author: a.author.trim(), body: a.body } : {}) };
  }
  if (githubDraftOf(d) === null) return null;
  const t = prcThreadOf(d);
  return t?.url ? { url: t.url } : null;
}

/** pr_comment_originals: one GitHub read per comment URL, kept across restarts. Created here too, so a database opened before it existed works. */
const TABLE = `CREATE TABLE IF NOT EXISTS pr_comment_originals (url TEXT PRIMARY KEY, author TEXT, body TEXT, error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_try_at TEXT, updated_at TEXT NOT NULL)`;
export const READS_PER_MINUTE = 30;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 6 * 3600_000;
const NOT_FOUND_RETRY_MS = 24 * 3600_000;
const RATE_PAUSE_MS = 15 * 60_000;
const SNIPPET_TTL_MS = 5 * 60_000;
const RATE_LIMITED = /rate limit|HTTP 429|secondary rate|abuse/i;
const NOT_FOUND = /HTTP 404|Not Found/i;

/** The gh api path for a comment. */
const apiPath = (r: Ref) => r.kind === 'review_comment' ? `repos/${r.owner}/${r.repo}/pulls/comments/${r.id}`
  : r.kind === 'issue_comment' ? `repos/${r.owner}/${r.repo}/issues/comments/${r.id}` : `repos/${r.owner}/${r.repo}/pulls/${r.pr}/reviews/${r.id}`;

/**
 * The board's reader of answered comments. `get(url, known?)` answers at once from what is stored and queues a GitHub read when the full
 * text is not known; `drain()` runs the queued reads (one at a time; started by itself after a `get` unless `autoDrain` is false).
 * `known` is a full body and author the caller already has for that URL. Never throws; never writes GitHub.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { makeOriginalComments } from './original-comment.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec("CREATE TABLE pr_watch_seen (pr TEXT, kind TEXT, ext_id TEXT, author TEXT, url TEXT, snippet TEXT)")
 * const u = 'https://github.com/o/r/pull/1#discussion_r5'
 * db.prepare('INSERT INTO pr_watch_seen VALUES (?, ?, ?, ?, ?, ?)').run('r#1', 'review_comment', u, 'cursor', u, '### Bug **Medium** text…')
 * const calls: string[][] = []
 * const oc = makeOriginalComments(db, { gh: async (a) => { calls.push(a); return JSON.stringify({ user: { login: 'cursor[bot]' }, body: '### Bug\n\nFull text.' }) }, autoDrain: false })
 * assert.equal(oc.get(u).state, 'snippet')
 * return oc.drain().then(() => {
 *   assert.deepEqual(calls, [['api', 'repos/o/r/pulls/comments/5']])
 *   assert.deepEqual(oc.get(u), { url: u, author: 'cursor[bot]', body: '### Bug\n\nFull text.', state: 'full' })
 * })
 * ```
 */
export function makeOriginalComments(db: DatabaseSync, o: { gh: CommentGh; now?: () => number; autoDrain?: boolean }) {
  const now = o.now ?? Date.now;
  let ready = false;
  const table = () => { if (!ready) { try { db.exec(TABLE); } catch { /* read-only db: memory only */ } ready = true; } };
  const rows = new Map<string, Row | null>();
  let snippets: { at: number; by: Map<string, { author: string; snippet: string }> } | null = null;
  const queue = new Set<string>();
  const reads: number[] = [];
  let pausedUntil = 0;
  let draining: Promise<void> | null = null;

  const rowOf = (url: string): Row | null => {
    if (rows.has(url)) return rows.get(url)!;
    table();
    let r: Row | null = null;
    try {
      const x = db.prepare('SELECT author, body, error, attempts, next_try_at FROM pr_comment_originals WHERE url = ?').get(url) as Json | undefined;
      if (x) r = { author: x.author ?? null, body: x.body ?? null, error: x.error ?? null, attempts: Number(x.attempts) || 0, next_try_at: x.next_try_at ? Date.parse(x.next_try_at) : 0 };
    } catch { /* no table */ }
    rows.set(url, r);
    return r;
  };
  const save = (url: string, r: Row) => {
    rows.set(url, r);
    table();
    try {
      db.prepare(`INSERT INTO pr_comment_originals (url, author, body, error, attempts, next_try_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(url) DO UPDATE SET author = excluded.author, body = excluded.body, error = excluded.error, attempts = excluded.attempts,
        next_try_at = excluded.next_try_at, updated_at = excluded.updated_at`)
        .run(url, r.author, r.body, r.error, r.attempts, r.next_try_at ? new Date(r.next_try_at).toISOString() : null, new Date(now()).toISOString());
    } catch { /* kept in memory */ }
  };
  // The PR watcher's clipped copies (pr_watch_seen, ext_id is the URL): one read of them all, kept a few minutes.
  const snippetOf = (url: string) => {
    if (!snippets || now() - snippets.at >= SNIPPET_TTL_MS) {
      const by = new Map<string, { author: string; snippet: string }>();
      try {
        for (const x of db.prepare("SELECT ext_id, author, snippet FROM pr_watch_seen WHERE kind IN ('review_comment', 'issue_comment', 'review')").all() as Json[]) {
          if (!blank(x.snippet) && !by.has(String(x.ext_id))) by.set(String(x.ext_id), { author: String(x.author ?? ''), snippet: String(x.snippet) });
        }
      } catch { /* no table */ }
      snippets = { at: now(), by };
    }
    return snippets.by.get(url) ?? null;
  };

  async function readOne(url: string): Promise<void> {
    const ref = commentRefOf(url);
    const prev = rowOf(url);
    if (!ref) return;
    try {
      const j = JSON.parse(await o.gh(['api', apiPath(ref)]));
      save(url, { author: String(j?.user?.login ?? 'unknown'), body: String(j?.body ?? ''), error: null, attempts: 0, next_try_at: 0 });
    } catch (e) {
      const err = errText(e);
      const attempts = (prev?.attempts ?? 0) + 1;
      if (RATE_LIMITED.test(err)) pausedUntil = now() + RATE_PAUSE_MS;
      const wait = NOT_FOUND.test(err) ? NOT_FOUND_RETRY_MS : RATE_LIMITED.test(err) ? RATE_PAUSE_MS : Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
      save(url, { author: prev?.author ?? null, body: prev?.body ?? null, error: NOT_FOUND.test(err) ? 'not found on GitHub (deleted?)' : err, attempts, next_try_at: now() + wait });
    }
  }

  /** Runs queued reads one at a time, at most READS_PER_MINUTE; anything left waits for the next view after the pause. */
  function drain(): Promise<void> {
    if (draining) return draining;
    draining = (async () => {
      for (let url = queue.values().next().value; url !== undefined; url = queue.values().next().value) {
        const t = now();
        while (reads.length && t - reads[0] >= 60_000) reads.shift();
        if (t < pausedUntil || reads.length >= READS_PER_MINUTE) break;
        queue.delete(url);
        reads.push(t);
        await readOne(url);
      }
    })().finally(() => { draining = null; });
    return draining;
  }
  // One drain soon after a view queued something; a URL queued while a drain runs is read by that drain.
  let kicked = false;
  const kick = () => {
    if (o.autoDrain === false || kicked || draining) return;
    kicked = true;
    setTimeout(() => { kicked = false; void drain(); }, 0);
  };

  function get(url: string, known?: { author?: string; body?: string } | null): Original {
    if (known && !blank(known.author) && !blank(known.body)) return { url, author: known.author, body: known.body, state: 'full' };
    const r = rowOf(url);
    if (r && r.body !== null && !r.error) return { url, author: r.author ?? undefined, body: r.body, state: 'full' };
    if (!r || now() >= r.next_try_at) { queue.add(url); kick(); }
    const s = snippetOf(url);
    const failed = r?.error ? `Couldn't load the full comment from GitHub (${r.error}); the board retries.` : undefined;
    if (r?.body) return { url, author: r.author ?? undefined, body: r.body, state: 'snippet', note: failed };
    if (s) return { url, author: s.author || undefined, body: s.snippet, state: 'snippet', note: failed ?? 'Excerpt; loading the full comment from GitHub.' };
    return r?.error ? { url, state: 'unavailable', note: failed } : { url, state: 'loading', note: 'Loading the comment from GitHub.' };
  }

  return { get, drain, queued: () => queue.size };
}

export type OriginalComments = ReturnType<typeof makeOriginalComments>;

/** Full bodies the board already holds: the PR feed's open review threads (src/feed.ts, clipped at 400 characters, so only shorter ones). */
function feedBodies(b: Json): Map<string, { author: string; body: string }> {
  const out = new Map<string, { author: string; body: string }>();
  const g = b?.glance ?? {};
  for (const row of [...(Array.isArray(g.mine) ? g.mine : []), ...(Array.isArray(g.others) ? g.others : [])]) {
    for (const t of Array.isArray(row?.unresolved) ? row.unresolved : []) {
      const ref = commentRefOf(t?.url);
      if (ref && !blank(t.body) && String(t.body).length < 400) out.set(ref.url, { author: String(t.author ?? ''), body: String(t.body) });
    }
  }
  return out;
}

/**
 * The card as the page shows it: `original_comment` (the comment it answers) and, on each post_comments row that replies to a comment
 * (in_reply_to), `original`. A copy; `d` is untouched, and a card that answers nothing comes back as it is.
 *
 * @example
 * ```ts
 * import { withOriginal } from './original-comment.ts'
 * const u = 'https://github.com/ROWSHR/rows-backend/pull/2446'
 * const d = { id: 'engineer-prc-2446-1', card_ref: u, post_comments: [{ n: 1, in_reply_to: 1, body: 'Fixed.' }, { n: 2, body: 'New ask?' }] }
 * const v = withOriginal(d, (url) => ({ url, author: 'cursor', body: 'Bug', state: 'full' }))
 * assert.equal(v.post_comments[0].original.url, u + '#discussion_r1')
 * assert.equal(v.post_comments[1].original, undefined)
 * assert.equal((d as any).post_comments[0].original, undefined)
 * ```
 */
export function withOriginal(d: Json, get: (url: string, known?: { author?: string; body?: string } | null) => Original): Json {
  if (!d || typeof d !== 'object') return d;
  let out = d;
  const card = cardCommentOf(d);
  if (card) out = { ...out, original_comment: get(card.url, card.author ? card : null) };
  if (Array.isArray(d.post_comments) && d.post_comments.some((c: Json) => findingUrl(d, c))) {
    out = { ...out, post_comments: d.post_comments.map((c: Json) => { const url = findingUrl(d, c); return url ? { ...c, original: get(url) } : c; }) };
  }
  return out;
}

/**
 * The board view as the page gets it: every card it sends whole (not a detail_deferred stub), every thread question with answers_comment, and
 * every Reviews-tab row of such a finding, with the comment it answers, read through `oc`. `source` is the full board the view was cut from,
 * for the open-thread bodies a slim view leaves out. Run it on what is sent, so only cards Eric can open are read. The stored board is not changed.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { makeOriginalComments, withOriginals } from './original-comment.ts'
 * const oc = makeOriginalComments(new DatabaseSync(':memory:'), { gh: async () => { throw new Error('HTTP 502') }, autoDrain: false })
 * const u = 'https://github.com/o/r/pull/3#issuecomment-4'
 * const b = { decisions: [{ id: 'x', answers_comment: { pr: 3, url: u } }], details: { 'decision:x': { thread: [{ question: { id: 'q1', answers_comment: { pr: 3, url: u, author: 'ann', body: 'Hi' } } }] } } }
 * const v = withOriginals(b, oc)
 * assert.equal(v.decisions[0].original_comment.state, 'loading')
 * assert.equal(v.details['decision:x'].thread[0].question.original_comment.body, 'Hi')
 * assert.equal((b.decisions[0] as any).original_comment, undefined)
 * ```
 */
export function withOriginals(b: Json, oc: OriginalComments, source: Json = b): Json {
  if (!b || typeof b !== 'object') return b;
  const fed = feedBodies(source);
  const get = (url: string, known?: { author?: string; body?: string } | null) => oc.get(url, known ?? fed.get(url) ?? null);
  const out: Json = { ...b };
  if (Array.isArray(b.decisions)) out.decisions = b.decisions.map((d: Json) => (d?.detail_deferred ? d : withOriginal(d, get)));
  // A finding kept as a Reviews-tab row (src/review-rows.ts, post_comments[i].review is the row id) shows the same comment there.
  const byRow = new Map<string, Original>();
  for (const d of Array.isArray(out.decisions) ? out.decisions : []) {
    const p = prOf(d);
    for (const f of p && Array.isArray(d?.post_comments) ? d.post_comments : []) if (f?.original && typeof f.review === 'string') byRow.set(`${p!.repo}#${p!.pr}:${f.review}`, f.original);
  }
  if (byRow.size && Array.isArray(b.reviews)) {
    out.reviews = b.reviews.map((r: Json) => Array.isArray(r?.comments) && r.comments.some((c: Json) => byRow.has(`${r.repo}#${r.pr}:${c?.id}`))
      ? { ...r, comments: r.comments.map((c: Json) => { const o = byRow.get(`${r.repo}#${r.pr}:${c?.id}`); return o ? { ...c, original: o } : c; }) }
      : r);
  }
  if (b.details && typeof b.details === 'object') {
    const details: Json = {};
    for (const [k, v] of Object.entries(b.details as Json)) {
      const thread = Array.isArray(v?.thread) ? v.thread : null;
      details[k] = thread && thread.some((e: Json) => e?.question?.answers_comment)
        ? { ...v, thread: thread.map((e: Json) => {
          const c = e?.question ? cardCommentOf({ answers_comment: e.question.answers_comment }) : null;
          return c ? { ...e, question: { ...e.question, original_comment: get(c.url, c.author ? c : null) } } : e;
        }) }
        : v;
    }
    out.details = details;
  }
  return out;
}
