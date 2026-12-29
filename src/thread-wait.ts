// Waiting on an outside person in a PR review thread (`ab done <prc key> --outcome waiting [--until ...]`). Cally's repeat "waiting on Ethan's ruling"
// status notes on #2361 each came with a new GitHub URL, so pr-watch woke Engineer for every one after Engineer had already closed the thread as
// waiting. The waiting record stores which thread, author and file it is about (waitEvidence), and pr-watch drops a new comment there
// (suppressedByThreadWait) until the record's `until` condition holds. Engineer usually closes such a comment with `ab say --ref <prc key>`
// ("repeats her point ... waiting on Ethan's ruling", "is a status note only"); that done/say record counts as a waiting close too (isWaitingCloseText).
import type { DatabaseSync } from 'node:sqlite';
import { commentIdOf } from './pr-comment-card.ts';

/** The fixed `--until` tokens; `reply_from:<login>` is the one parameterized form. */
export const UNTIL_TOKENS = ['change', 'head_change', 'reviewer_state', 'non_repeat'] as const;
const REPLY_FROM = /^reply_from:([a-z\d](?:[a-z\d-]*[a-z\d])?(?:\[bot\])?)$/;

/**
 * The tokens of an `--until` value: comma-separated, trimmed, lower-cased, de-duplicated. Empty or missing gives `['change']`, the default.
 * Unknown tokens are kept, so isValidUntil can refuse them.
 *
 * @example
 * ```ts
 * import { parseUntil } from './thread-wait.ts'
 * assert.deepEqual(parseUntil(' Head_Change, reply_from:Ethan '), ['head_change', 'reply_from:ethan'])
 * assert.deepEqual(parseUntil(null), ['change'])
 * ```
 */
export function parseUntil(spec?: string | null): string[] {
  const tokens = [...new Set(String(spec ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
  return tokens.length ? tokens : ['change'];
}

/**
 * True when every token of a non-empty `--until` value is one of UNTIL_TOKENS or `reply_from:<login>`.
 *
 * @example
 * ```ts
 * import { isValidUntil } from './thread-wait.ts'
 * assert.equal(isValidUntil('reviewer_state,reply_from:ethan'), true)
 * assert.equal(isValidUntil('forever'), false)
 * assert.equal(isValidUntil(''), false)
 * ```
 */
export function isValidUntil(spec: string): boolean {
  if (!String(spec ?? '').trim()) return false;
  return parseUntil(spec).every((t) => (UNTIL_TOKENS as readonly string[]).includes(t) || REPLY_FROM.test(t));
}

const REPEAT_NOTE = [
  /\bwaiting (?:on|for)\b/i,
  /\bstill (?:waiting|holds|drops|blocks|blocked|pending|stands|applies|open)\b/i,
  /\b(?:confirmed|looks good|verified|re-?checked)\b[^.\n]{0,40}?\bat `?[0-9a-f]{7,40}\b/i,
  /\bstatus note\b/i,
];
// Cally's Dec 29 #2361 notes word the same wait as a ruling owed by someone else: "is ethan's call, not ours", "is ethan's, not ours",
// "until he rules on it", "keeping this thread open until ...", "this thread stays open until ...". These count only when the comment brings
// no new technical argument (NEW_ARGUMENT), so "dropping them in the same deploy breaks those requests" (5081003680) is still new.
const RULING_NOTE = [
  /\b[a-z][\w-]*'s(?: call)?,? not (?:ours|mine)\b/i,
  /\b(?:is|it's|that's|stays?|remains?) [a-z][\w-]*'s call\b/i,
  /\buntil (?:he|she|they|[a-z][\w-]*) rules?\b/i,
  /\b(?:keep(?:s|ing)?|leav(?:e|es|ing)) (?:this|the) thread open until\b/i,
  /\bthread (?:stays|remains|is staying) open until\b/i,
];
const NEW_ARGUMENT = /\b(?:break|breaks|broke|broken|fail|fails|failed|failing|because|crash\w*|errors?|exceptions?|regress\w*|bugs?|wrong|missing|leaks?|race)\b/i;
const norm = (s: unknown): string => String(s ?? '').replace(/[‘’]/g, "'");

/**
 * True when a comment is only a repeat waiting or status note ("waiting on Ethan's ruling", "still holds", "confirmed at abc1234",
 * "status note", or "is ethan's call, not ours ... this thread stays open until he rules on it" with no new technical argument), not new feedback.
 *
 * @example
 * ```ts
 * import { isRepeatWaitingSnippet } from './thread-wait.ts'
 * assert.equal(isRepeatWaitingSnippet("Status note: still waiting on Ethan's ruling."), true)
 * assert.equal(isRepeatWaitingSnippet('Looks good at 1a2b3c4d, nothing else.'), true)
 * assert.equal(isRepeatWaitingSnippet("dropping the old column is ethan's call, not ours. so this thread stays open until he rules on it"), true)
 * assert.equal(isRepeatWaitingSnippet('this thread stays open until ethan rules, because the drop breaks old code mid-deploy'), false)
 * assert.equal(isRepeatWaitingSnippet('This drops the tenant scope on line 40.'), false)
 * ```
 */
export function isRepeatWaitingSnippet(snippet: string): boolean {
  const t = norm(snippet);
  return REPEAT_NOTE.some((re) => re.test(t)) || (RULING_NOTE.some((re) => re.test(t)) && !NEW_ARGUMENT.test(t));
}

const NAMED = [
  /\bwaiting (?:on|for) ([a-z][\w-]*)/gi,
  /\b([a-z][\w-]*)'s (?:ruling|call|decision|answer|sign-?off|go-?ahead)\b/gi,
  /\b([a-z][\w-]*)'s,? not (?:ours|mine)\b/gi,
  /\buntil ([a-z][\w-]*) (?:rules?|decides?|answers?|responds?|signs? off)\b/gi,
];
const NOT_A_NAME = new Set(['he', 'she', 'they', 'him', 'her', 'them', 'his', 'hers', 'their', 'it', 'its', 'the', 'a', 'an', 'this', 'that', 'our', 'ours',
  'your', 'yours', 'my', 'mine', 'me', 'us', 'you', 'i', 'we', 'someone', 'somebody', 'one']);

/**
 * The people a waiting note or close says the wait is on ("waiting on Ethan's ruling", "is ethan's call", "until ethan rules"), lower-cased;
 * pronouns and "the ..." are left out.
 *
 * @example
 * ```ts
 * import { waitedOnNames } from './thread-wait.ts'
 * assert.deepEqual(waitedOnNames("Repeat Cally note, still waiting on Ethan's ruling, no action yet."), ['ethan'])
 * assert.deepEqual(waitedOnNames("it's zach's call, not ours. stays open until he rules on it"), ['zach'])
 * assert.deepEqual(waitedOnNames('waiting on the ruling'), [])
 * ```
 */
export function waitedOnNames(text: string): string[] {
  const t = norm(text);
  const out = new Set<string>();
  for (const re of NAMED) for (const m of t.matchAll(re)) { const n = m[1].toLowerCase(); if (!NOT_A_NAME.has(n)) out.add(n); }
  return [...out];
}

const WAITING_CLOSE = [
  /\brepeat(?:s|ed|ing)?\b/i,
  /\bwaiting (?:on|for)\b/i,
  /\bstatus note\b/i,
  /\bno (?:new )?(?:card|action|finding|change)s?\b/i,
  /\bnothing (?:to do|new|to change)\b/i,
];
const FIX_CLAIM = /\b(?:fixed|pushed|committed)\b/i;

/**
 * True when Engineer's board text closing a PR comment (`ab say --ref <prc key>`) says the comment is a repeat, a status note, waiting on
 * someone, or needs no action / no card, and claims no fix ("Fixed in abc1234 and pushed." never counts). Engineer closes waiting threads
 * this way, not with `ab done --outcome waiting` (#2361, activities 4263-4268, 4342, 4402).
 *
 * @example
 * ```ts
 * import { isWaitingCloseText } from './thread-wait.ts'
 * assert.equal(isWaitingCloseText("Repeat Cally note, still waiting on Ethan's ruling, no action yet."), true)
 * assert.equal(isWaitingCloseText("Cally's comment is a status note only."), true)
 * assert.equal(isWaitingCloseText('Fixed in abc1234 and pushed.'), false)
 * ```
 */
export function isWaitingCloseText(text: string): boolean {
  const t = String(text ?? '');
  return !FIX_CLAIM.test(t) && WAITING_CLOSE.some((re) => re.test(t));
}

export type ReviewLike = { author: string | null | undefined; state: string | null | undefined; at?: string | null };

/**
 * A reviewer's standing review state on a PR, as GitHub shows it: their latest APPROVED, CHANGES_REQUESTED or DISMISSED review, else
 * COMMENTED when that is all they left, else null. A later comment-only review never hides an earlier verdict (each repeat review thread
 * comes wrapped in one). Reviews without `at` keep their list order.
 *
 * @example
 * ```ts
 * import { reviewerStateOf } from './thread-wait.ts'
 * const rs = [{ author: 'Cally', state: 'CHANGES_REQUESTED', at: '2026-12-27T10:00:00Z' }, { author: 'cally', state: 'COMMENTED', at: '2026-12-27T11:00:00Z' }]
 * assert.equal(reviewerStateOf(rs, 'CALLY'), 'CHANGES_REQUESTED')
 * assert.equal(reviewerStateOf(rs, 'ethan'), null)
 * ```
 */
export function reviewerStateOf(reviews: ReviewLike[], login: string): string | null {
  const who = login.toLowerCase();
  const mine = reviews.map((r, i) => ({ ...r, i })).filter((r) => String(r.author ?? '').toLowerCase() === who && r.state && r.state !== 'PENDING')
    .sort((a, b) => (a.at && b.at ? a.at.localeCompare(b.at) : 0) || a.i - b.i);
  const verdict = mine.filter((r) => r.state !== 'COMMENTED').at(-1) ?? mine.at(-1);
  return verdict?.state ?? null;
}

const shaSame = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);
const isBotLogin = (l: string): boolean => /\[bot\]$/i.test(l) || /^cursor$/i.test(l);
const parse = (s: unknown): Record<string, unknown> => { try { return JSON.parse(String(s ?? '{}')) ?? {}; } catch { return {}; } };
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : v == null ? null : String(v));

/**
 * The PR and comment id named by a PR comment wake key (`prc:<repo>/<n>:<id>`, or `prc:<repo>#<n>:<id>` as some closes write it) or its
 * placeholder card (`decision:engineer-prc-<n>-<id>`).
 */
function commentRef(itemKey: string): { repo: string | null; number: number; id: string } | null {
  const prc = /^prc:([\w.-]+)[/#](\d+):(r?\d+)$/.exec(itemKey);
  if (prc) return { repo: prc[1], number: Number(prc[2]), id: prc[3] };
  const card = /^decision:engineer-prc-(\d+)-(r?\d+)$/.exec(itemKey);
  return card ? { repo: null, number: Number(card[1]), id: card[2] } : null;
}

/**
 * The evidence fields a waiting completion stores so pr-watch can match later comments in that thread or file: `until` (normalized,
 * default "change"), and for a PR comment key the comment's `pr`, `comment_id`, `author`, `path`, `line`, `snippet` (pr_watch_seen), the
 * `sha` (opts.sha, else the wake target's branch_sha_at_wake under this key or the comment's prc key, else the head recorded on the
 * opts.activityId `ab say` line) and the author's `reviewer_state` (their reviews in pr_watch_seen, only those
 * first seen by opts.asOf when it is given).
 * Best effort: whatever cannot be found is left out. Throws on an invalid `until`.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { waitEvidence } from './thread-wait.ts'
 * const db = open(':memory:')
 * const url = 'https://github.com/ROWSHR/rows-backend/pull/2361#discussion_r5056998759'
 * db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, detail) VALUES ('rows-backend#2361', 'review_comment', ?, 'cally', ?, 'Still waiting on Ethan', 'x', ?)")
 *   .run(url, url, JSON.stringify({ path: 'app/A.php', line: 12 }))
 * const ev = waitEvidence(db, 'prc:rows-backend/2361:5056998759', { until: 'reply_from:Ethan', sha: 'abc1234' })
 * assert.deepEqual(ev, { until: 'reply_from:ethan', pr: 'rows-backend#2361', comment_id: '5056998759', author: 'cally', path: 'app/A.php', line: 12, snippet: 'Still waiting on Ethan', sha: 'abc1234' })
 * assert.deepEqual(waitEvidence(db, 'decision:some-card', {}), { until: 'change' })
 * ```
 */
export function waitEvidence(db: DatabaseSync, itemKey: string, opts: { until?: string | null; sha?: string | null; asOf?: string | null; activityId?: unknown } = {}): Record<string, unknown> {
  if (opts.until != null && !isValidUntil(opts.until)) throw new Error(`waitEvidence: invalid until "${opts.until}"`);
  const out: Record<string, unknown> = { until: parseUntil(opts.until).join(',') };
  const ref = commentRef(itemKey);
  if (!ref) return out;
  try {
    const like = `%${ref.id.replace(/^r/, '')}`;
    const prLike = ref.repo ? `${ref.repo}#${ref.number}` : `%#${ref.number}`;
    const rows = db.prepare('SELECT pr, ext_id, author, snippet, detail FROM pr_watch_seen WHERE pr LIKE ? AND ext_id LIKE ? ORDER BY first_seen DESC')
      .all(prLike, like) as { pr: string; ext_id: string; author: string; snippet: string; detail: string | null }[];
    const row = rows.find((r) => commentIdOf(r.ext_id) === ref.id);
    const pr = row?.pr ?? (ref.repo ? `${ref.repo}#${ref.number}` : null);
    if (pr) out.pr = pr;
    out.comment_id = ref.id;
    if (row) {
      const d = parse(row.detail);
      Object.assign(out, { author: row.author, path: str(d.path), line: typeof d.line === 'number' ? d.line : null, snippet: row.snippet });
      const reviews = (db.prepare("SELECT author, detail, first_seen FROM pr_watch_seen WHERE pr = ? AND kind = 'review' AND (? IS NULL OR first_seen <= ?)").all(row.pr, opts.asOf ?? null, opts.asOf ?? null) as { author: string; detail: string | null; first_seen: string }[])
        .map((r) => { const rd = parse(r.detail); return { author: r.author, state: str(rd.state), at: str(rd.created_at) ?? r.first_seen }; });
      const state = reviewerStateOf(reviews, row.author);
      if (state) out.reviewer_state = state;
    }
    const sha = opts.sha ?? wakeShaOf(db, itemKey, ref) ?? activityHeadOf(db, opts.activityId);
    if (sha) out.sha = sha;
  } catch { /* best effort: the record still carries until */ }
  return out;
}

/**
 * The head SHA at the comment's wake: wake_targets.branch_sha_at_wake under the key itself, else under the comment's prc wake key (Engineer
 * often closes with the decision card id, `decision:engineer-prc-<n>-<id>`, or `prc:<repo>#<n>:<id>`, while the wake is stored as
 * `prc:<repo>/<n>:<id>`; with no repo known, any prc key for that PR ending in `:<id>`).
 */
function wakeShaOf(db: DatabaseSync, itemKey: string, ref: { repo: string | null; number: number; id: string }): string | null {
  const repo = ref.repo ?? '%';
  const ids = [...new Set([ref.id, ref.id.replace(/^r/, '')])];
  const keys = ids.flatMap((id) => [`prc:${repo}/${ref.number}:${id}`, `prc:${repo}#${ref.number}:${id}`]);
  const row = db.prepare(`SELECT branch_sha_at_wake AS sha FROM wake_targets WHERE branch_sha_at_wake IS NOT NULL AND (item_key = ? OR ${keys.map(() => 'item_key LIKE ?').join(' OR ')})
    ORDER BY (item_key = ?) DESC, woken_at DESC LIMIT 1`).get(itemKey, ...keys, itemKey) as { sha: string | null } | undefined;
  return row?.sha || null;
}

/** The head SHA an `ab say` line recorded (activity_log.data.head of that activity), or null. */
function activityHeadOf(db: DatabaseSync, activityId: unknown): string | null {
  const id = Number(activityId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const head = parse((db.prepare('SELECT data FROM activity_log WHERE id = ?').get(id) as { data: string | null } | undefined)?.data).head;
  return typeof head === 'string' && /^[0-9a-f]{7,40}$/i.test(head) ? head : null;
}

export type ThreadEvent = { author: string; snippet: string; path: string | null; thread_comment_ids?: string[] };
export type ThreadWaitCtx = { headSha?: string | null; reviewerState?: string | null };
type Wait = { item_key: string; pr: string | null; until: string[]; comment_id: string | null; author: string | null; path: string | null; sha: string | null; reviewer_state: string | null; names: string[] };
type CRow = { id: number; item_key: string; outcome: string; sha: string | null; evidence: string; created_at: string };

/** The board text of an `ab say` completion (its evidence.activity_id), or null when the activity row is gone. */
function sayText(db: DatabaseSync, evidence: Record<string, unknown>): string | null {
  const id = Number(evidence.activity_id);
  if (!Number.isInteger(id) || id <= 0) return null;
  try { return (db.prepare('SELECT text FROM activity_log WHERE id = ?').get(id) as { text: string | null } | undefined)?.text ?? null; } catch { return null; }
}

/**
 * The wait a completion records, or null when it is not a waiting close: an explicit `outcome = 'waiting'` record (its stored evidence), or a
 * `done` close on a PR comment item whose board text isWaitingCloseText (Engineer's `ab say`; those rows store only activity_id, so the
 * comment fields come from waitEvidence, with the reviewer state as of the close).
 */
function waitOf(db: DatabaseSync, r: CRow): Wait | null {
  let w: Record<string, unknown>;
  let closeText = '';
  if (r.outcome === 'waiting') { w = parse(r.evidence); closeText = String(w.note ?? ''); }
  else if (r.outcome === 'done' && commentRef(r.item_key)) {
    const ev = parse(r.evidence);
    const text = sayText(db, ev);
    if (text == null || !isWaitingCloseText(text)) return null;
    closeText = text;
    w = waitEvidence(db, r.item_key, { sha: r.sha, asOf: r.created_at, activityId: ev.activity_id });
  } else return null;
  const names = waitedOnNames(`${closeText}\n${String(w.snippet ?? '')}`);
  return { item_key: r.item_key, pr: str(w.pr), until: parseUntil(str(w.until)), comment_id: str(w.comment_id), author: str(w.author), path: str(w.path), sha: str(w.sha), reviewer_state: str(w.reviewer_state), names };
}

/** The wait of every item on PR `prKey` whose latest completion is a waiting close, newest first. A later completion that is not one ends it. */
function activeWaits(db: DatabaseSync, prKey: string): Wait[] {
  const m = /^([\w.-]+)#(\d+)$/.exec(prKey);
  if (!m) return [];
  const rows = db.prepare("SELECT id, item_key, outcome, sha, evidence, created_at FROM completion_records WHERE (outcome = 'waiting' AND lower(json_extract(evidence, '$.pr')) = lower(?)) OR item_key LIKE ? OR item_key LIKE ? OR item_key LIKE ? ORDER BY created_at DESC, id DESC")
    .all(prKey, `prc:${m[1]}/${m[2]}:%`, `prc:${m[1]}#${m[2]}:%`, `decision:engineer-prc-${m[2]}-%`) as CRow[];
  const latest = new Map<string, CRow>();
  for (const r of rows) if (!latest.has(r.item_key)) latest.set(r.item_key, r);
  const out: Wait[] = [];
  for (const r of latest.values()) {
    const w = waitOf(db, r);
    if (w && (!w.pr || w.pr.toLowerCase() === prKey.toLowerCase())) out.push(w);
  }
  return out;
}

/**
 * The newest active wait on this PR that matches the event's thread, or its author and file for a repeat note; failing those, for a repeat
 * note, the newest wait on any thread or file of the PR by the same author about the same waited-on person (both name one and it is the same,
 * or either names none). Cally's Dec 29 #2361 repeats came as fresh replies in sibling threads (bot_wake_log 3448).
 */
function matchingWait(db: DatabaseSync, prKey: string, e: ThreadEvent): Wait | null {
  const ids = new Set((e.thread_comment_ids ?? []).map(String));
  const repeat = isRepeatWaitingSnippet(e.snippet);
  const waits = activeWaits(db, prKey);
  const sameAuthor = (w: Wait) => !!w.author && w.author.toLowerCase() === e.author.toLowerCase();
  for (const w of waits) {
    const sameThread = !!w.comment_id && ids.has(w.comment_id);
    const sameFileRepeat = repeat && sameAuthor(w) && !!w.path && w.path === e.path;
    if (sameThread || sameFileRepeat) return w;
  }
  if (!repeat) return null;
  const names = waitedOnNames(e.snippet);
  return waits.find((w) => sameAuthor(w) && (!names.length || !w.names.length || names.some((n) => w.names.includes(n)))) ?? null;
}

/**
 * Why a new review comment on PR `prKey` should not wake Engineer because Engineer already closed its thread as waiting (`ab done --outcome
 * waiting [--until ...]`, or an `ab say` close whose text isWaitingCloseText, until "change"), or null when it should wake. A waiting record matches when its comment is in the event's review thread, or the
 * event is a repeat waiting note by the same author on the same file (or anywhere on the PR, about the same waited-on person). It then wakes only once its `until` condition holds:
 * `reply_from:<login>` that login (or another non-bot person with a real comment) writes, ignoring head pushes; otherwise a different author;
 * `change` / `reviewer_state` the reviewer's state moved; `head_change` a new head; `change` a new head with a real comment; `non_repeat` a real comment.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { recordCompletion } from './completion.ts'
 * import { suppressedByThreadWait } from './thread-wait.ts'
 * const db = open(':memory:')
 * recordCompletion(db, { itemKey: 'prc:rows-backend/2361:100', bot: 'Engineer', outcome: 'waiting', evidence: { until: 'change', pr: 'rows-backend#2361', comment_id: '100', author: 'cally', path: 'app/A.php', sha: 'aaaaaaa' } })
 * const ev = { author: 'cally', snippet: "Still waiting on Ethan's ruling.", path: 'app/A.php', thread_comment_ids: ['100', '101'] }
 * assert.equal(suppressedByThreadWait(db, 'rows-backend#2361', ev, { headSha: 'aaaaaaa' }), 'thread_waiting')
 * assert.equal(suppressedByThreadWait(db, 'rows-backend#2361', { ...ev, author: 'ethan', snippet: 'Ruling: keep it.' }, { headSha: 'aaaaaaa' }), null)
 * ```
 */
export function suppressedByThreadWait(db: DatabaseSync, prKey: string, event: ThreadEvent, ctx: ThreadWaitCtx = {}): string | null {
  const w = matchingWait(db, prKey, event);
  if (!w) return null;
  const has = (t: string) => w.until.includes(t);
  const author = event.author.toLowerCase();
  const sameAuthor = !!w.author && w.author.toLowerCase() === author;
  const repeat = isRepeatWaitingSnippet(event.snippet);
  const replyFrom = w.until.filter((t) => t.startsWith('reply_from:')).map((t) => t.slice('reply_from:'.length));
  if (replyFrom.length) {
    if (replyFrom.includes(author)) return null;
    if (!sameAuthor && !repeat && !isBotLogin(author)) return null;
  } else if (!sameAuthor) return null;
  const headMoved = !!ctx.headSha && !!w.sha && !shaSame(ctx.headSha, w.sha);
  if ((has('reviewer_state') || has('change')) && ctx.reviewerState && w.reviewer_state && ctx.reviewerState !== w.reviewer_state) return null;
  if (has('head_change') && headMoved) return null;
  if (has('change') && headMoved && !repeat) return null;
  if (has('non_repeat') && !repeat) return null;
  return 'thread_waiting';
}
