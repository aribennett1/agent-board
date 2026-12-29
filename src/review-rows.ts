// One stored record per drafted review. Its comments are the rows, and `review.card` holds the card-only fields (title,
// question, priority, ..., and post_comments as {label, n, review} references). Eric answers Post / Don't post on the QA
// card; there is no second table of the same work.
//
// - hydrateRows(board): on every read (ab, the board server, the backstop), derives the Home card from each review that
//   has a `card` (same id, same shape as any decision card) and copies each row's fields onto its findings. A review with
//   an unsettled comment and no card yet gets a card derived here (qa-<pr>-drafts), and a card that omits one of the review's
//   comments gets a reference to it, so every comment he has to answer is on a QA card.
// - storeRows(board): on every write (ab save), folds a card with findings on a PR that has a drafted review into that
//   review's `card` (an inline copy is linked to its row: same PR and path, and the cN in the label, the same or a near
//   line, or the same body or suggestion), writes what a writer changed on a hydrated finding back to the row, and
//   strips the copied fields off the card. A re-raise therefore updates the record instead of adding a second one, and
//   answering, posting or skipping on either view writes that one row. A derived card that is no longer in
//   board.decisions (cleared, pruned) is dropped from the record.
// A card on a PR with no drafted review stays in board.decisions: it is the only copy.

import { findingOnEricsTurn, githubDraftOf, hiddenFromEric, postFailed, releaseHandedBack } from './card-lifecycle.ts';
import { ericsTurn, type EricsTurn } from './board-view.ts';
import { answersFromAsks, isFindingSettled, reviewFindings } from './ui-modules.ts';

type Json = Record<string, any>;

/** Fields that live on the row. A card finding names the posted comment posted_url; the row names it url. */
export const ROW_FIELDS = ['severity', 'title', 'path', 'line', 'context', 'body', 'status', 'url', 'note', 'pending_bot', 'answer_to_question', 'revision_at', 'answered', 'head', 'start_line', 'auto_post', 'posted_comment_id', 'declined', 'code_changed', 'addressed'] as const;
const onCard = (k: string) => (k === 'url' ? 'posted_url' : k);
const NEAR_LINES = 3;

const snapshots = new WeakMap<object, string>();
const derived = new WeakSet<object>();
const derivedFrom = new WeakSet<object>();
const shared = (f: Json) => JSON.stringify(ROW_FIELDS.map((k) => f[onCard(k)] ?? null));

/**
 * A drafted review's repo is the short name ("rows-backend"): every lookup (draftOf, cardPr, prLink) matches on it. QA's ab reviews with
 * "ROWSHR/rows-backend" (#2161, Dec 16 2026 2:35 PM ET) made a second record no card could find, so every board write added a new
 * qa-2161-drafts-N card whose finding never got its row's text, and the page crashed on the missing body.
 * Trims and drops one leading "<owner>/" segment.
 *
 * @example
 * ```ts
 * import { reviewRepo } from './review-rows.ts'
 * assert.equal(reviewRepo('ROWSHR/rows-backend'), 'rows-backend')
 * assert.equal(reviewRepo(' rows-backend '), 'rows-backend')
 * assert.equal(reviewRepo(undefined), '')
 * ```
 */
export const reviewRepo = (repo: unknown): string => String(repo ?? '').trim().replace(/^[\w.-]+\//, '');

/** Short repo names on every review, and one record per repo + PR: a later record (the newer upsert) wins, keeping the earlier one's card. */
function normalizeReviews(b: Json): void {
  if (!Array.isArray(b.reviews)) return;
  const out: Json[] = [];
  for (const r of b.reviews) {
    if (!r || typeof r !== 'object') { out.push(r); continue; }
    r.repo = reviewRepo(r.repo);
    const i = out.findIndex((x) => x && x.repo === r.repo && x.pr === r.pr);
    if (i < 0) out.push(r);
    else out[i] = { ...out[i], ...r, ...(r.card ?? out[i].card ? { card: r.card ?? out[i].card } : {}) };
  }
  b.reviews = out;
}

/** repo (short name) and PR number a card is about: its PR link (glance.pr.link or card_ref), else a pr:<repo>/<n> group; null when neither names a PR. */
export function cardPr(d: Json): { repo: string; pr: number } | null {
  const link = d?.glance?.pr?.link ?? (typeof d?.card_ref === 'string' ? d.card_ref : '');
  const m = /github\.com\/[^/]+\/([\w.-]+)\/pull\/(\d+)/.exec(String(link));
  if (m) return { repo: m[1], pr: Number(m[2]) };
  const g = /^pr:(?:[\w.-]+\/)?([\w.-]+)\/(\d+)$/.exec(String(d?.group ?? '')); // pr:rows-backend/N, or pr:ROWSHR/rows-backend/N
  return g ? { repo: g[1], pr: Number(g[2]) } : null;
}

const draftOf = (b: Json, p: { repo: string; pr: number } | null) =>
  p ? (Array.isArray(b.reviews) ? b.reviews : []).find((r: Json) => r && r.repo === p.repo && r.pr === p.pr) : undefined;
const draftFor = (b: Json, d: Json) =>
  draftOf(b, cardPr(d)) ?? (Array.isArray(b.reviews) ? b.reviews : []).find((r: Json) => r?.card && r.card.id === d.id);
const cards = (b: Json): Json[] => (Array.isArray(b.decisions) ? b.decisions : []).filter((d: Json) => d && Array.isArray(d.post_comments));
export const settled = (s: unknown) => s === 'posted' || s === 'skipped';
const norm = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
const suggestion = (s: unknown) => /```suggestion[^\n]*\n([\s\S]*?)```/.exec(String(s ?? ''))?.[1]?.trim() ?? null;
const samePath = (a: unknown, b: unknown) => {
  const x = String(a ?? ''), y = String(b ?? '');
  return !!x && !!y && (x === y || x.endsWith('/' + y) || y.endsWith('/' + x));
};
const labelId = (f: Json) => /\b(c\d+)\b/.exec(String(f.label ?? ''))?.[1];

/** How far a declined comment with the same id may have moved and still be the same finding. */
export const DECLINE_NEAR_LINES = 10;
/**
 * A row Eric turned down with Don't post (status skipped plus declined info).
 *
 * @example
 * ```ts
 * import { isDeclinedRow } from './review-rows.ts'
 * assert.equal(isDeclinedRow({ id: 'c1', status: 'skipped', declined: { at: '2026-12-01T00:00:00Z', by: 'Eric' } }), true)
 * assert.equal(isDeclinedRow({ id: 'c1', status: 'skipped' }), false) // skipped for another reason (PR closed)
 * ```
 */
export const isDeclinedRow = (r: Json | undefined) => !!r && r.status === 'skipped' && !!r.declined;
/**
 * Decline rule: comment `f` on the same PR is the declined row `r` again when it is on the same file (path) and any of:
 * the same body (whitespace-insensitive), the same line, or the same id (row id, or the cN in a card label) with a line
 * within DECLINE_NEAR_LINES of the row's. A new finding near a declined one (other id, body and line) still raises.
 */
export function declinedMatch(r: Json, f: Json): boolean {
  if (!isDeclinedRow(r) || !samePath(r.path, f.path)) return false;
  if (norm(f.body) && norm(f.body) === norm(r.body)) return true;
  const lines = Number.isInteger(f.line) && Number.isInteger(r.line);
  if (lines && f.line === r.line) return true;
  const id = f.id ?? f.review ?? labelId(f);
  return typeof id === 'string' && id === r.id && (!lines || Math.abs(f.line - r.line) <= DECLINE_NEAR_LINES);
}
/**
 * The declined row a comment would re-raise (the declinedMatch rule), or undefined. A comment that names an open row of its own
 * (id, review, or the cN in its label) is an update to that row, never suppressed.
 *
 * @example
 * ```ts
 * import { declinedHit } from './review-rows.ts'
 * const rows = [{ id: 'c1', path: 'app/A.php', line: 10, body: 'Use a constant.', status: 'skipped', declined: { at: 't', by: 'Eric' } }]
 * assert.equal(declinedHit(rows, { path: 'app/A.php', line: 40, body: 'Use  a constant.' })?.id, 'c1') // same body
 * assert.equal(declinedHit(rows, { id: 'c1', path: 'app/A.php', line: 15, body: 'Reworded.' })?.id, 'c1') // same id, near line
 * assert.equal(declinedHit(rows, { path: 'app/A.php', line: 40, body: 'Something else.' }), undefined)
 * ```
 */
export function declinedHit(rows: Json[], f: Json): Json | undefined {
  const id = f.id ?? f.review ?? labelId(f);
  const own = typeof id === 'string' ? rows.find((r) => r.id === id) : undefined;
  if (own && !isDeclinedRow(own)) return undefined;
  return rows.find((r) => declinedMatch(r, f));
}

/**
 * A row whose stored body is the text Eric approved (answered.final_text: he edited it and tapped Post). A pass that comes back
 * with QA's original draft (answered.from) or the same body is the same comment, not a new unanswered one: the row keeps his text and his answer.
 * Compares whitespace-insensitively. False for a row without answered.final_text.
 *
 * @example
 * ```ts
 * import { keepsApproved } from './review-rows.ts'
 * const row = { body: 'Use a named constant.', answered: { at: 't', action: 'post', final_text: true, from: 'Magic number.' } }
 * assert.equal(keepsApproved(row, 'Magic number.'), true)
 * assert.equal(keepsApproved(row, 'Use  a named constant.'), true)
 * assert.equal(keepsApproved(row, 'A new comment.'), false)
 * assert.equal(keepsApproved({ body: 'x', answered: { action: 'post' } }, 'x'), false)
 * ```
 */
export const keepsApproved = (row: Json | undefined, incoming: unknown): boolean =>
  !!row?.answered?.final_text && (norm(incoming) === norm(row.body) || norm(incoming) === norm(row.answered.from));

/** Settles every open row of `r` as skipped (never touching one the board is posting right now); returns their ids. */
function skipOpenRows(r: Json | undefined, note: string, extra: Json = {}): string[] {
  const out: string[] = [];
  for (const c of Array.isArray(r?.comments) ? r.comments : []) {
    if (!c?.id || settled(c.status) || c.auto_post === 'posting') continue;
    Object.assign(c, { status: 'skipped', note, ...extra });
    for (const k of ['pending_bot', 'code_changed']) delete c[k];
    out.push(String(c.id));
  }
  return out;
}

/**
 * Its PR merged or closed: nothing on it is left to post or answer. Call on a hydrated board, then save.
 * - the review's open rows are settled skipped with a note (not declined: a later real finding is not suppressed) and the review is marked `closed`, so hydrateRows never derives a card for it again;
 * - every unanswered review card on the PR (post_comments) and unanswered GitHub draft card is removed from board.decisions; the caller tombstones `removed`.
 * Idempotent: a second call on a closed review changes nothing.
 * `repo` is the short repo name (see reviewRepo). Mutates `b`; returns whether anything changed, the settled row ids and the removed cards.
 *
 * @example
 * ```ts
 * import { closeReview } from './review-rows.ts'
 * const b = {
 *   reviews: [{ repo: 'widgets', pr: 5, comments: [{ id: 'c1', status: 'pending' }, { id: 'c2', status: 'posted' }] }],
 *   decisions: [{ id: 'qa-5-drafts', group: 'pr:widgets/5', post_comments: [{ review: 'c1' }] }],
 * }
 * const r = closeReview(b, 'widgets', 5, 'merged', '2026-12-01T00:00:00Z')
 * assert.deepEqual([r.changed, r.settled, r.removed.map((d) => d.id)], [true, ['c1'], ['qa-5-drafts']])
 * assert.equal(b.reviews[0].comments[0].status, 'skipped')
 * assert.deepEqual(b.reviews[0].closed, { state: 'merged', at: '2026-12-01T00:00:00Z' })
 * assert.equal(closeReview(b, 'widgets', 5, 'merged', '2026-12-02T00:00:00Z').changed, false)
 * ```
 */
export function closeReview(b: Json, repo: string, pr: number, state: 'merged' | 'closed', at: string): { changed: boolean; settled: string[]; removed: Json[] } {
  const r = draftOf(b, { repo, pr });
  const settledIds = r ? skipOpenRows(r, `PR ${state}; nothing left to post`) : [];
  const marked = !!r && !r.closed;
  if (marked) r.closed = { state, at };
  const mine = (d: Json) => !d.answer && !d.superseded_by && !d.posted && cardPr(d)?.repo === repo && cardPr(d)?.pr === pr && (Array.isArray(d.post_comments) || githubDraftOf(d) !== null);
  const decisions: Json[] = Array.isArray(b.decisions) ? b.decisions : [];
  const removed = decisions.filter((d) => d && mine(d));
  if (removed.length) b.decisions = decisions.filter((d) => !removed.includes(d));
  return { changed: marked || settledIds.length > 0 || removed.length > 0, settled: settledIds, removed };
}

/**
 * Eric's "Not relevant anymore" on a review card: its open rows are Don't post (declined by him), so the card is not derived again and a
 * re-raise of the same finding stays suppressed. Only rows the card references by id (post_comments[].review) on its drafted review are
 * touched; they are set skipped with declined {at, by: 'Eric', note} in place. Returns the row ids.
 *
 * @example
 * ```ts
 * import { dismissCardRows } from './review-rows.ts'
 * const b = { reviews: [{ repo: 'widgets', pr: 5, comments: [{ id: 'c1', status: 'pending' }, { id: 'c2', status: 'pending' }] }] }
 * const card = { id: 'qa-5-drafts', group: 'pr:widgets/5', post_comments: [{ review: 'c1' }] }
 * assert.deepEqual(dismissCardRows(b, card, '2026-12-01T00:00:00Z'), ['c1'])
 * assert.equal(b.reviews[0].comments[0].declined.by, 'Eric')
 * assert.equal(b.reviews[0].comments[1].status, 'pending')
 * ```
 */
export function dismissCardRows(b: Json, card: Json, at: string): string[] {
  const draft = draftFor(b, card);
  const rows = new Set((Array.isArray(card?.post_comments) ? card.post_comments : []).map((f: Json) => f?.review).filter((x: unknown) => typeof x === 'string'));
  return skipOpenRows({ comments: (draft?.comments ?? []).filter((c: Json) => rows.has(c.id)) }, 'Not relevant anymore', { declined: { at, by: 'Eric', note: 'Not relevant anymore' } });
}

/** The drafted-review row a card finding is (the same comment), or undefined. */
export function matchRow(rows: Json[], f: Json, taken: Set<string> = new Set()): Json | undefined {
  const free = rows.filter((r) => !taken.has(r.id) && samePath(r.path, f.path));
  // The cN in a card label is QA's own name for the row: it wins even when the rewrite moved to another file.
  const byLabel = labelId(f);
  if (byLabel) { const r = rows.find((x) => x.id === byLabel && !taken.has(x.id)); if (r) return r; }
  const s = suggestion(f.body);
  return free.find((r) => norm(r.body) === norm(f.body) || keepsApproved(r, f.body))
    ?? (s ? free.find((r) => suggestion(r.body) === s) : undefined)
    ?? (Number.isInteger(f.line) ? free.find((r) => Number.isInteger(r.line) && Math.abs(r.line - f.line) <= NEAR_LINES) : undefined);
}

function set(o: Json, k: string, v: unknown) {
  if (v === undefined || v === null && k !== 'line') delete o[k];
  else o[k] = v;
}

/** The https PR link of a drafted review: a comment's own url, else a link on any card or glance row for the same repo and PR; null when the board has none (no invented org). */
function prLink(b: Json, r: Json): string | null {
  const at = new RegExp(`https://github\\.com/[^/]+/${r.repo}/pull/${r.pr}(?![\\d])`);
  const seen = JSON.stringify([r.comments, b.decisions, b.glance]);
  return at.exec(seen)?.[0] ?? null;
}

/** Per-call lookups for the visibility rule: asks indexed by the card they answer, each card's ericsTurn once. Never kept across calls (the board mutates). */
type Vis = { b: Json; asksOf: Map<string, Json[]>; turns: Map<Json, EricsTurn> };
function vis(b: Json): Vis {
  const asksOf = new Map<string, Json[]>();
  const add = (id: string, a: Json) => { const l = asksOf.get(id); if (l) l.push(a); else asksOf.set(id, [a]); };
  for (const a of Array.isArray(b.asks) ? b.asks : []) {
    const k = String(a?.item_key ?? '');
    if (k.startsWith('decision:')) add(k.slice('decision:'.length), a);
    else if (typeof a?.ref === 'string' && a.ref.includes(':')) add(a.ref.slice(0, a.ref.lastIndexOf(':')), a);
  }
  return { b, asksOf, turns: new Map() };
}
/** Ids a fresh card must not take: any card on the board, and any id an ask names (a card that left the board keeps its answers under its id). */
const usedIds = (v: Vis) => new Set<string>([...(Array.isArray(v.b.decisions) ? v.b.decisions : []).map((x: Json) => String(x?.id)), ...v.asksOf.keys()]);
const turnOf = (v: Vis, d: Json): EricsTurn => { let t = v.turns.get(d); if (!t) v.turns.set(d, (t = ericsTurn(d, v.b))); return t; };

/** The cards of review `r` that hold row `rowId` (by reference, or an inline finding that is the same comment), live ones first. */
function holders(b: Json, r: Json, rowId: string): Json[] {
  const rows: Json[] = Array.isArray(r?.comments) ? r.comments : [];
  return cards(b).filter((d) => (d.id === r.card?.id || draftFor(b, d) === r)
    && d.post_comments.some((f: Json) => f?.review === rowId || (typeof f?.review !== 'string' && f?.path && f.body && matchRow(rows, f)?.id === rowId)))
    .sort((x, y) => Number(!!x.superseded_by) - Number(!!y.superseded_by));
}

/** He settled row `rowId` on card `d` itself (Post / Don't post / Don't post any as an ask on that card), even if the row does not record it. */
function tappedOn(v: Vis, d: Json, rowId: string): boolean {
  const asks = v.asksOf.get(String(d.id));
  if (!asks?.length) return false;
  const fs = reviewFindings(d);
  const f = fs.find((x: Json) => x.review === rowId);
  const ans = answersFromAsks(asks, String(d.id), fs);
  return ans.has('all') || (!!f && isFindingSettled(f, ans.get(String(f.n))));
}

/** Row `c` of review `r` is on Eric's turn: findingOnEricsTurn on the row, and no card holding it has his tap on it. */
function rowOnTurn(v: Vis, r: Json, c: Json, held = holders(v.b, r, String(c.id))): boolean {
  return findingOnEricsTurn(c) && !held.some((d) => tappedOn(v, d, String(c.id)));
}

export type RowVisibility = { state: 'settled' } | { state: 'visible'; card: string } | { state: 'held'; card: string; why?: string } | { state: 'hidden'; card: string | null; why: string };

/**
 * Where a drafted-review row stands for Eric: settled (not on his turn: posted, skipped, answered, code changed, his note parked),
 * visible (on his turn on a card he can see), held (its card has his note, the bot's turn, or is held with `why` base_not_dev while its teammate PR
 * does not target dev: src/base-gate.ts), or hidden (on his turn, but its card
 * is not on Home: answered, settled, stale or superseded, or no card at all). One rule (ericsTurn) for ab reviews, the post-write
 * check and the notice card-id check. Call on a hydrated board. `v` is a per-call cache; leave it out.
 *
 * @example
 * ```ts
 * import { hydrateRows, rowVisibility } from './review-rows.ts'
 * const b = hydrateRows({
 *   asks: [], details: {}, decisions: [], stamps: {}, heads: {}, glance: { waiting: [], tickets: [], others: [], mine: [] },
 *   reviews: [{ repo: 'widgets', pr: 9100, comments: [
 *     { id: 'c1', severity: 'low', path: 'app/A.php', line: 10, body: 'one', status: 'pending' },
 *     { id: 'c2', severity: 'low', path: 'app/A.php', line: 20, body: 'two', status: 'posted' },
 *   ] }],
 * })
 * const r = b.reviews[0]
 * assert.deepEqual(rowVisibility(b, r, r.comments[0]), { state: 'visible', card: 'qa-9100-drafts' })
 * assert.deepEqual(rowVisibility(b, r, r.comments[1]), { state: 'settled' })
 * ```
 */
export function rowVisibility(b: Json, r: Json, c: Json, v: Vis = vis(b)): RowVisibility {
  const held = holders(b, r, String(c.id));
  if (!rowOnTurn(v, r, c, held)) return { state: 'settled' };
  for (const d of held) {
    const t = turnOf(v, d);
    if (t.open) return { state: 'visible', card: String(d.id) };
    if (t.held) return { state: 'held', card: String(d.id), ...(!t.open && t.why.startsWith('base_not_dev') ? { why: t.why } : {}) };
  }
  const d = held[0];
  if (!d) return { state: 'hidden', card: null, why: 'no card holds it' };
  const t = turnOf(v, d);
  return { state: 'hidden', card: String(d.id), why: d.superseded_by ? `superseded by ${d.superseded_by}` : t.open ? 'open' : t.why };
}

/**
 * The one wording of a row's visibility (ab reviews, ab check, the post-write check, the notice card-id refusal). Empty when settled.
 *
 * @example
 * ```ts
 * import { rowVisibilityLabel } from './review-rows.ts'
 * assert.equal(rowVisibilityLabel({ state: 'visible', card: 'qa-5-drafts' }), 'visible to Eric on qa-5-drafts')
 * assert.equal(rowVisibilityLabel({ state: 'held', card: 'qa-5-drafts' }), 'with the bot: his note on qa-5-drafts')
 * assert.equal(rowVisibilityLabel({ state: 'held', card: 'qa-5-drafts', why: 'base_not_dev: the PR targets feature/x, not dev' }), 'held, NOT visible to Eric on qa-5-drafts (base_not_dev: the PR targets feature/x, not dev)')
 * assert.equal(rowVisibilityLabel({ state: 'hidden', card: null, why: 'no card holds it' }), 'pending, NOT visible to Eric (no card holds it)')
 * assert.equal(rowVisibilityLabel({ state: 'settled' }), '')
 * ```
 */
export function rowVisibilityLabel(v: RowVisibility): string {
  if (v.state === 'visible') return `visible to Eric on ${v.card}`;
  if (v.state === 'held') return v.why ? `held, NOT visible to Eric on ${v.card} (${v.why})` : `with the bot: his note on ${v.card}`;
  if (v.state === 'hidden') return `pending, NOT visible to Eric (${v.card ? `card ${v.card} ${v.why}` : v.why})`;
  return '';
}

export type HiddenRow = { repo: string; pr: number; row: string; card: string | null; why: string };

/**
 * Every row on Eric's turn that he cannot see (rowVisibility hidden), on reviews that still ask him (not closed). Empty after hydrateRows by construction.
 *
 * @example
 * ```ts
 * import { hiddenPendingRows, hydrateRows } from './review-rows.ts'
 * const b = { asks: [], details: {}, decisions: [], stamps: {}, heads: {}, glance: { waiting: [], tickets: [], others: [], mine: [] },
 *   reviews: [{ repo: 'widgets', pr: 9100, comments: [{ id: 'c1', severity: 'low', path: 'app/A.php', line: 10, body: 'one', status: 'pending' }] }] }
 * assert.deepEqual(hiddenPendingRows(b).map((h) => [h.row, h.why]), [['c1', 'no card holds it']]) // raw: no card yet
 * assert.deepEqual(hiddenPendingRows(hydrateRows(b)), [])
 * ```
 */
export function hiddenPendingRows(b: Json): HiddenRow[] {
  const v = vis(b);
  const out: HiddenRow[] = [];
  for (const r of Array.isArray(b.reviews) ? b.reviews : []) {
    if (!r || r.closed) continue;
    for (const c of Array.isArray(r.comments) ? r.comments : []) {
      if (!c?.id) continue;
      const x = rowVisibility(b, r, c, v);
      if (x.state === 'hidden') out.push({ repo: r.repo, pr: r.pr, row: String(c.id), card: x.card, why: x.why });
    }
  }
  return out;
}

/**
 * Every review with an unsettled comment is on a QA card Eric can answer. Only a card on his turn (ericsTurn open) or holding his
 * parked note is reused: it gets a bare reference to each row it must show. A card that is answered, settled, stale or superseded is
 * never reused (rows appended to one were hidden from him: qa-1679-drafts c4/c5, #2003), so the rows on his turn go on a fresh
 * card qa-<pr>-drafts-<head sha>. A fresh id is never one an ask names, so no earlier tap (keyed by card id and finding number)
 * carries over onto it. Derived here, never written to r.card: storeRows folds it in on the next write.
 */
function ensureCards(b: Json) {
  const v = vis(b);
  for (const r of Array.isArray(b.reviews) ? b.reviews : []) {
    if (r?.closed) continue; // its PR merged or closed: nothing is left for Eric to answer (closeReview)
    const rows: Json[] = Array.isArray(r?.comments) ? r.comments.filter((c: Json) => c?.id) : [];
    if (!rows.some((c) => !settled(c.status))) continue;
    const pr = { repo: r.repo, pr: r.pr };
    const mine = cards(b).filter((d) => !d.superseded_by && (d.id === r.card?.id || draftFor(b, d) === r));
    const live = mine.filter((x) => { const t = turnOf(v, x); return t.open || t.held; });
    // Covered: referenced by id, or an inline finding storeRows will link to it.
    const coveredBy = (list: Json[]) => {
      const out = new Set<string>();
      for (const x of list) for (const f of x.post_comments) {
        if (typeof f?.review === 'string') out.add(f.review);
        else if (f?.path && f.body) { const m = matchRow(rows, f, out); if (m) out.add(m.id); }
      }
      return out;
    };
    const anyCard = coveredBy(mine), liveCard = coveredBy(live);
    // A row needs a reference: on his turn and on no live card, or still open and on no card at all.
    const needs = rows.filter((c) => !liveCard.has(c.id) && (rowOnTurn(v, r, c) || (!settled(c.status) && !anyCard.has(c.id))));
    const label = (c: Json) => `#${rows.indexOf(c) + 1} ${c.id}: ${c.title ?? norm(c.body).slice(0, 60)}`;
    let d = live.find((x) => x.id === r.card?.id && turnOf(v, x).open) ?? live.find((x) => turnOf(v, x).open);
    const fresh = !mine.length;
    if (!d) {
      if (!needs.length) continue;
      const taken = usedIds(v);
      const head = [...needs].reverse().map((c) => String(c.head ?? '')).find((h) => /^[0-9a-f]{7,}$/i.test(h));
      const base = head && !fresh ? `qa-${r.pr}-drafts-${head.slice(0, 7).toLowerCase()}` : `qa-${r.pr}-drafts`;
      let id = base;
      for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
      const link = prLink(b, r);
      // A stable stamp from the review itself (never the clock): the earliest ISO time on its comments, else none.
      const iso = (v: unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null;
      const at = rows.flatMap((c) => [c.revision_at, c.pending_bot?.at, c.answered_at].map(iso)).filter((v): v is string => !!v)
        .sort((a, z) => Date.parse(a) - Date.parse(z))[0];
      const shown = fresh ? rows : needs;
      d = {
        id, title: `Review comments: ${shown[0].title ?? 'unreviewed draft'}`,
        question: shown.length === 1 ? `Should the #${r.pr} ${shown[0].title ?? 'review'} comment be posted inline on GitHub?` : `Which #${r.pr} review comments should be posted inline on GitHub?`,
        what_happens_after: 'Each comment you mark Post is posted once, inline on the PR. A comment you mark Don\'t post is closed.',
        priority: 'medium', group: link ? `#${r.pr}` : `pr:${pr.repo}/${pr.pr}`, raised_by: 'QA', options: [], post_comments: [],
        ...(link ? { card_ref: link } : {}), ...(at ? { created_at: at, updated_at: at } : {}),
      };
      derived.add(d); derivedFrom.add(r);
      b.decisions = [...(Array.isArray(b.decisions) ? b.decisions : []), d];
      for (const c of shown) d.post_comments.push({ label: label(c), n: rows.indexOf(c) + 1, review: c.id });
      continue;
    }
    for (const c of needs) d.post_comments.push({ label: label(c), n: rows.indexOf(c) + 1, review: c.id });
  }
}

/**
 * Each finding on a card needs its own number: answers, notes and the Home question are keyed by it, so two findings sharing #1
 * (qa-2266-drafts, Dec 7 2026: c3 added in front of c1) made the open one unanswerable. A later duplicate gets the next free number.
 */
function uniqueNumbers(d: Json) {
  const used = new Set<number>();
  const dupes: Json[] = [];
  d.post_comments.forEach((f: Json, i: number) => {
    if (!f || typeof f !== 'object') return;
    const n = findingN(f, i);
    if (used.has(n)) dupes.push(f); else used.add(n);
  });
  let next = Math.max(0, ...used) + 1;
  for (const f of dupes) {
    f.n = next;
    if (typeof f.label === 'string') f.label = f.label.replace(/^#\d+\b/, `#${next}`);
    used.add(next++);
  }
}

/**
 * The Home card of every drafted review that has one, added to board.decisions; each row copied onto the findings that point at it.
 * Also (see the file header): normalizes review repos to short names, hands parked notes back after a bot reply, folds several open
 * QA cards on one review into the oldest, and derives a qa-<pr>-drafts card for open rows no live card holds. Mutates and returns `b`. Idempotent.
 *
 * @example
 * ```ts
 * import { hydrateRows } from './review-rows.ts'
 * const b = hydrateRows({ asks: [], decisions: [], details: {}, glance: {}, reviews: [{ repo: 'ROWSHR/widgets', pr: 7, comments: [
 *   { id: 'c1', severity: 'low', path: 'app/A.php', line: 3, body: 'Rename this.', status: 'pending' }] }] })
 * assert.equal(b.reviews[0].repo, 'widgets')
 * const card = b.decisions.find((d) => d.id === 'qa-7-drafts')
 * assert.equal(card.post_comments[0].review, 'c1')
 * assert.equal(card.post_comments[0].body, 'Rename this.') // the row's fields, copied onto the finding
 * ```
 */
export function hydrateRows(b: Json): Json {
  normalizeReviews(b);
  const thread = (k: string) => b.details?.[k]?.thread;
  // A bot reply after his note hands the finding back: one rule for row-backed and inline findings, applied on every read.
  for (const r of Array.isArray(b.reviews) ? b.reviews : [])
    for (const c of r?.comments ?? []) releaseHandedBack(c, thread(`decision:${r.card?.id}`), thread(`pr:${r.repo}/${r.pr}`));
  const all: Json[] = (Array.isArray(b.decisions) ? b.decisions : []).filter((d: Json) => !derived.has(d));
  for (const r of Array.isArray(b.reviews) ? b.reviews : []) {
    if (!r?.card?.id || all.some((d) => d?.id === r.card.id)) continue;
    const d = { ...r.card, post_comments: (r.card.post_comments ?? []).map((f: Json) => ({ ...f })) };
    derived.add(d); derivedFrom.add(r); all.push(d);
  }
  if (Array.isArray(b.decisions) || all.length) b.decisions = all;
  // Rows are copied onto the cards before ensureCards too: whether a card is still on his turn reads its findings' state.
  copyRows(b, thread);
  foldQaCards(b);
  ensureCards(b);
  copyRows(b, thread);
  return b;
}

/** A QA card (raised by QA, or a derived qa-<pr>-drafts card). Only QA's comments are grouped and posted together (Eric, Dec 14 2026). */
export const isQaCard = (d: Json | undefined): boolean => !!d && (d.raised_by === 'QA' || (d.raised_by === undefined && /^qa-/.test(String(d.id ?? ''))));

/**
 * Eric answers all of QA's comments on a PR on ONE card (t1320u, Dec 14 2026). When two or more QA cards on the same drafted review are open on his
 * turn, the oldest one keeps the PR and the others are superseded by it: each of their row references moves onto it (a new finding number), so their
 * answers, which live on the rows, come along. A card with an unlinked inline finding waits for the next write (storeRows links it first). Idempotent.
 */
function foldQaCards(b: Json) {
  const v = vis(b);
  for (const r of Array.isArray(b.reviews) ? b.reviews : []) {
    if (!r || r.closed) continue;
    const open = cards(b).filter((d) => !d.superseded_by && isQaCard(d) && draftFor(b, d) === r && turnOf(v, d).open
      && d.post_comments.every((f: Json) => typeof f?.review === 'string'));
    if (open.length < 2) continue;
    const at = (d: Json) => { const t = Date.parse(String(d.created_at ?? '')); return Number.isFinite(t) ? t : Infinity; };
    const [keep, ...rest] = [...open].sort((x, y) => at(x) - at(y) || String(x.id).localeCompare(String(y.id)));
    for (const d of rest) {
      for (const f of d.post_comments) {
        if (keep.post_comments.some((k: Json) => k?.review === f.review)) continue;
        const n = Math.max(0, ...keep.post_comments.map((k: Json, i: number) => findingN(k, i))) + 1;
        keep.post_comments.push({ label: String(f.label ?? f.review).replace(/^#\d+\b/, `#${n}`), n, review: f.review });
      }
      d.superseded_by = keep.id;
    }
  }
}

/**
 * An answer counts only for the card it was given on or a newer one: never when it is older than the card holding the finding (created_at) or than the
 * finding's last rewrite (revision_at). rows-backend#2153 (Dec 14 2026 1:31 AM ET): a new QA card reused row c3 and the board posted a Dec 13 answer as Eric.
 */
export function answerIsCurrent(c: Json | undefined, card?: Json): boolean {
  const at = Date.parse(String(c?.answered?.at ?? ''));
  if (!Number.isFinite(at)) return false;
  const since = [card?.created_at, c?.revision_at].map((x) => Date.parse(String(x ?? ''))).filter(Number.isFinite);
  return since.every((t) => at >= t);
}

/** A comment Eric still has to answer before the PR's QA comments post: open, not hidden (code changed), and no current Post on it. */
const waitsOnEric = (c: Json, card?: Json): boolean => !settled(c?.status) && !hiddenFromEric(c) && !(c.answered?.action === 'post' && answerIsCurrent(c, card));

/**
 * QA's comments on a PR post only once every one of them is answered (Eric t1320u, Dec 14 2026). The ones still waiting on him: every finding on a live
 * QA card for the PR that he can answer, and every row of its drafted review that no live card holds. Empty means the board may post the PR's Post answers, each as its own
 * comment. Call on a hydrated board.
 */
export function qaWaiting(b: Json, repo: string, pr: number): string[] {
  const out: string[] = [];
  const held = new Set<string>();
  const v = vis(b);
  const live = cards(b).filter((d) => !d.superseded_by && cardPr(d)?.repo === repo && cardPr(d)?.pr === pr);
  // Only a card he can answer (on his turn, or his note parked with the bot) can hold the PR back; one he can't see never blocks it.
  const asking = (d: Json) => { const t = turnOf(v, d); return t.open || t.held; };
  for (const d of live) d.post_comments.forEach((f: Json, i: number) => {
    if (typeof f?.review === 'string') held.add(f.review);
    if (isQaCard(d) && f && asking(d) && waitsOnEric(f, d)) out.push(`${d.id}:${findingN(f, i)}`);
  });
  const r = draftOf(b, { repo, pr });
  if (r && !r.closed) for (const c of r.comments ?? []) if (c?.id && !held.has(c.id) && waitsOnEric(c)) out.push(`${repo}#${pr}:${c.id}`);
  return out;
}

/** Numbers each card's findings uniquely, hands parked notes back, and copies each row onto the findings that point at it. Idempotent. */
function copyRows(b: Json, thread: (k: string) => unknown) {
  for (const d of cards(b)) {
    uniqueNumbers(d);
    const p = cardPr(d);
    for (const f of d.post_comments) releaseHandedBack(f, thread(`decision:${d.id}`), p && thread(`pr:${p.repo}/${p.pr}`));
  }
  for (const d of cards(b)) {
    const draft = draftFor(b, d);
    if (!draft) continue;
    for (const f of d.post_comments) {
      if (!f || typeof f.review !== 'string') continue;
      const row = (draft.comments ?? []).find((r: Json) => r.id === f.review);
      if (!row) continue;
      for (const k of ROW_FIELDS) set(f, onCard(k), row[k]);
      // An answer older than this card (or than the row's last rewrite) is not his answer here: the card asks again, and the row is left as is.
      if (f.answered && !settled(f.status) && f.auto_post?.state !== 'posted' && !answerIsCurrent(f, d)) { delete f.answered; delete f.auto_post; }
      snapshots.set(f, shared(f));
    }
  }
}

/** A row built from a card finding that has no row yet. */
function newRow(rows: Json[], f: Json, d: Json): Json {
  const want = labelId(f);
  const used = new Set(rows.map((r) => r.id));
  let id = want && !used.has(want) ? want : '';
  for (let n = rows.length + 1; !id; n++) if (!used.has('c' + n)) id = 'c' + n;
  const row: Json = { id, severity: f.severity ?? 'low', path: f.path, line: Number.isInteger(f.line) ? f.line : null, body: f.body, status: f.status ?? 'pending' };
  if (d.sha) row.head = d.sha;
  return row;
}

/** Merges an inline (re-raised) finding into its row: the raise wins, except a posted or skipped row stays settled. */
function mergeInto(row: Json, f: Json, d: Json) {
  const prev = { ...row };
  const keepSettled = settled(row.status) && !settled(f.status);
  for (const k of ROW_FIELDS) {
    if (k === 'head') continue;
    if (keepSettled && (k === 'status' || k === 'url' || k === 'pending_bot')) continue;
    const v = f[onCard(k)];
    if (k === 'body' && keepsApproved(row, v)) continue; // his approved text stays
    if (k === 'status') { row.status = settled(v) ? v : keepSettled ? row.status : 'pending'; continue; }
    // A card may leave these out (it has no title, say): an absent one keeps the row's.
    if (['answered', 'note', 'url', 'title', 'severity', 'line', 'answer_to_question', 'start_line', 'auto_post', 'posted_comment_id', 'declined', 'addressed'].includes(k)) { if (v !== undefined) row[k] = v; continue; }
    set(row, k, v);
  }
  if (settled(row.status)) delete row.pending_bot;
  if (d.sha) row.head = d.sha;
  clearFailedPostOnReanchor(prev, row);
  // A re-raise that rewrote an open comment is a new comment: his answer was to the old text, so it is asked again (rows-backend#2153, Dec 14 2026).
  if (!settled(row.status) && norm(prev.body) !== norm(row.body) && f.answered === undefined) { delete row.answered; delete row.auto_post; }
}

/** Before a write: link inline findings to their row, write back what changed, strip copies off the cards, and fold each card of a drafted review into the review. Returns ids linked. */
export function storeRows(b: Json, onSuppressed?: (s: { repo: string; pr: number; row: Json; cardId: string | null }) => void): string[] {
  const linked: string[] = [];
  const kept = new Set<Json>();
  const decisions: Json[] = Array.isArray(b.decisions) ? b.decisions : [];
  // A review has one card slot: the card already in it, else qa-<pr>-drafts, else the first card on the PR. Other cards stay in decisions.
  const owners = new Map<Json, Json>();
  for (const d of decisions) {
    if (!d || !Array.isArray(d.post_comments) || d.superseded_by) continue;
    const draft = draftFor(b, d);
    if (draft && !owners.has(draft)) {
      const mine = decisions.filter((x) => x && Array.isArray(x.post_comments) && !x.superseded_by && draftFor(b, x) === draft);
      owners.set(draft, ((draft.card?.id ? mine.find((x) => x.id === draft.card.id) : undefined) ?? mine.find((x) => x.id === `qa-${draft.pr}-drafts`) ?? mine[0]) as Json);
    }
  }
  b.decisions = decisions.filter((d: Json) => {
    if (!d || !Array.isArray(d.post_comments)) return true;
    const p = cardPr(d);
    // A superseded card is history nobody renders: its copy is left as it was, and dropped once the record has all of it.
    const draft = d.superseded_by && !d.post_comments.some((f: Json) => typeof f?.review === 'string') ? undefined : draftFor(b, d);
    if (!draft) {
      for (const f of d.post_comments) if (f && snapshots.has(f)) { snapshots.delete(f); delete f.review; } // its draft went away: the card keeps the copy
      return true;
    }
    const rows: Json[] = Array.isArray(draft.comments) ? draft.comments : (draft.comments = []);
    const taken = new Set<string>(d.post_comments.map((f: Json) => f?.review).filter((x: unknown) => typeof x === 'string'));
    for (const f of d.post_comments) {
      if (!f || typeof f !== 'object') continue;
      let row = typeof f.review === 'string' ? rows.find((r) => r.id === f.review) : undefined;
      const snap = snapshots.get(f);
      if (row && snap !== undefined) {
        // A hydrated finding: only what a writer changed since the read goes to the row.
        const was = JSON.parse(snap) as unknown[];
        ROW_FIELDS.forEach((k, i) => { const v = f[onCard(k)] ?? null; if (JSON.stringify(v) !== JSON.stringify(was[i])) set(row!, k, v); });
      } else {
        if (!row && typeof f.review === 'string' && snap !== undefined) { // the bot replaced the draft without this row: keep it
          row = { id: f.review, severity: f.severity ?? 'low', path: f.path, line: f.line ?? null, body: f.body, status: f.status ?? 'pending' };
          rows.push(row); mergeInto(row, f, d);
        } else {
          if (!f.path || !f.body) continue; // a bare reference to a row that is gone: nothing to store
          const declined = declinedHit(rows, f);
          if (declined) {
            // A re-raise of a declined comment: the row stays as Eric left it.
            row = declined;
            onSuppressed?.({ repo: p?.repo ?? draft.repo, pr: p?.pr ?? draft.pr, row, cardId: d.id ?? null });
          } else {
            row = row ?? matchRow(rows, f, taken);
            if (!row) { row = newRow(rows, f, d); rows.push(row); }
            mergeInto(row, f, d);
            linked.push(`${p?.repo ?? draft.repo}#${p?.pr ?? draft.pr}:${row.id}`);
          }
        }
      }
      taken.add(row.id);
      f.review = row.id;
      for (const k of ROW_FIELDS) delete f[onCard(k)];
      snapshots.delete(f);
    }
    if (d.superseded_by) return !d.post_comments.every((f: Json) => typeof f?.review === 'string');
    if (owners.get(draft) !== d) return true;
    draft.card = d;
    kept.add(draft);
    return false;
  });
  for (const r of Array.isArray(b.reviews) ? b.reviews : []) if (r?.card && derivedFrom.has(r) && !kept.has(r)) delete r.card;
  return linked;
}

/**
 * One-time move of two-record cards onto their review record: every card with findings on a PR that has a drafted review
 * becomes that review's `card`, its answers and notes already live on the rows. Safe to rerun.
 * migrated: cards moved now; done: reviews whose card was already on the record; skipped: cards left in board.decisions
 * (no drafted review for the PR, or superseded history that is not on the record); dropped: superseded cards the record already has. Call on a hydrated board.
 * linked: "repo#pr:rowId" for each inline finding storeRows linked to a row. Re-hydrates `b` before returning.
 *
 * @example
 * ```ts
 * import { hydrateRows, migrateCards } from './review-rows.ts'
 * const b = hydrateRows({ asks: [], details: {}, stamps: {}, heads: {}, glance: { waiting: [], tickets: [], others: [], mine: [] },
 *   reviews: [{ repo: 'widgets', pr: 7, comments: [{ id: 'c1', severity: 'low', path: 'app/A.php', line: 3, body: 'x', status: 'pending' }] }],
 *   decisions: [{ id: 'qa-7-old', raised_by: 'QA', title: 'Review comments', question: 'Which #7 review comments should be posted inline on GitHub?',
 *     options: [], group: 'pr:widgets/7', created_at: '2026-12-01T10:00:00.000Z',
 *     post_comments: [{ label: '#1 c1', n: 1, severity: 'low', path: 'app/A.php', line: 3, body: 'x', status: 'pending' }] }] })
 * const r = migrateCards(b)
 * assert.equal(r.migrated, 1)
 * assert.equal(b.reviews[0].card.id, 'qa-7-old')
 * assert.deepEqual(migrateCards(b).migrated, 0) // safe to rerun
 * ```
 */
export function migrateCards(b: Json): { migrated: number; skipped: number; done: number; dropped: number; linked: string[] } {
  const withCard = () => (Array.isArray(b.reviews) ? b.reviews : []).filter((r: Json) => r?.card).length;
  const open = () => cards(b).filter((d) => !derived.has(d)).length;
  const done = withCard(), before = open();
  const linked = storeRows(b);
  const migrated = withCard() - done, skipped = open();
  hydrateRows(b);
  return { migrated, skipped, done, dropped: before - migrated - skipped, linked };
}

const anchorKey = (r: Json | undefined) => `${r?.path ?? ''}\u0000${r?.line ?? ''}\u0000${r?.start_line ?? ''}`;

/**
 * A comment whose post failed and whose anchor (path, line, start_line) then moved was re-anchored by its bot: his Post still stands, so it is queued
 * again (auto_post posting, due now) with his answer kept, never put back on his turn. Returns true only then.
 * Not for a post that succeeded or is still in flight, and not when the anchor did not move. A row hidden for changed code
 * (prev.code_changed) that comes back at a newer head counts as moved even on the same lines. Mutates `next` only.
 *
 * @example
 * ```ts
 * import { clearFailedPostOnReanchor } from './review-rows.ts'
 * const at = '2026-12-01T12:00:00.000Z'
 * const prev = { path: 'app/A.php', line: 10, answered: { at, action: 'post' }, auto_post: { state: 'failed', for: at } }
 * const moved = { path: 'app/A.php', line: 12 }
 * assert.equal(clearFailedPostOnReanchor(prev, moved), true)
 * assert.equal(moved.auto_post.state, 'posting')
 * assert.equal(moved.answered.at, at)
 * assert.equal(clearFailedPostOnReanchor(prev, { path: 'app/A.php', line: 10 }), false) // same anchor
 * ```
 */
export function clearFailedPostOnReanchor(prev: Json | undefined, next: Json): boolean {
  // A hidden comment (code_changed) re-raised at a newer head counts as moved even when its lines are the same.
  const rechecked = !!prev?.code_changed && !!next.head && next.head !== prev.head;
  if (!postFailed(prev) || (anchorKey(prev) === anchorKey(next) && !rechecked)) return false;
  next.answered = prev!.answered;
  next.auto_post = { state: 'posting', at: new Date(0).toISOString(), attempt: 0, for: prev!.answered.at, next_at: new Date(0).toISOString() };
  return true;
}

/**
 * Eric's Post or Don't post on either view, stored on the row the moment the answer is recorded, so the other view
 * closes too. Post: the bot (or the board's auto-post) still posts and then sets status. Don't post: the row is settled
 * here (status skipped, declined {at, by, note?}) and nobody is woken for it. Notes are parked separately (finding-notes.ts).
 */
export function markAnswered(b: Json, p: Json): boolean {
  if (p?.event !== 'review.answer' || (p.action !== 'post' && p.action !== 'skip')) return false;
  const at = Date.parse(p.answered_at);
  if (!Number.isFinite(at)) return false;
  const answered = { at: new Date(at).toISOString(), action: p.action as 'post' | 'skip' };
  const note = typeof p.text === 'string' ? p.text.trim() : '';
  // An edited Post: his text IS the approved comment. It replaces the row's body (QA's draft is kept as answered.from) and
  // final_text says the stored body is what to post, so the board posts it itself like an unedited Post.
  const edited = p.action === 'post' && p.edited === true && note !== '';
  const mark = (c: Json | undefined) => {
    if (!c || settled(c.status) || (c.answered && c.answered.at >= answered.at)) return false;
    c.answered = { ...answered, ...(p.action === 'post' && p.edited ? { edited: true } : {}), ...(edited ? { final_text: true, from: c.body } : {}) };
    if (edited) c.body = note;
    delete c.pending_bot;
    // Don't post settles the row as declined right here; nobody has to run review-status for it.
    if (p.action === 'skip') { c.status = 'skipped'; c.declined = { at: answered.at, by: 'Eric', ...(note ? { note } : {}) }; }
    return true;
  };
  if (typeof p.card_id === 'string' && p.card_id) {
    const d = cards(b).find((x) => x.id === p.card_id);
    if (!d) return false;
    if (p.comment_id === 'all') return d.post_comments.map((c: Json) => mark(c)).some(Boolean);
    const n = Number(p.finding ?? p.comment_id);
    return mark(d.post_comments.find((c: Json, i: number) => (Number.isInteger(c.n) ? c.n : Number(/#(\d+)\b/.exec(String(c.label ?? ''))?.[1] ?? i + 1)) === n));
  }
  if (typeof p.repo !== 'string' || p.comment_id === 'pr') return false;
  const r = draftOf(b, { repo: p.repo, pr: Number(p.pr) });
  return mark(r?.comments?.find((c: Json) => c.id === String(p.comment_id)));
}

/**
 * One-time backfill for rows stored before answers were kept on the row: his latest Post / Don't post (card or Reviews
 * tab) on a still-open row, after its last rewrite, becomes the row's answered. A later note wins over an older tap.
 * Call on a hydrated board; returns "repo#pr:id" for each row it closed. It sets `answered` only: status is left for the poster
 * (Post) or stays as it was (Don't post).
 *
 * @example
 * ```ts
 * import { backfillAnswers } from './review-rows.ts'
 * const b = { decisions: [], reviews: [{ repo: 'widgets', pr: 7, comments: [{ id: 'c1', status: 'pending' }] }],
 *   asks: [{ id: 'widgets#7:c1:post:1', kind: 'review', ref: 'widgets#7:c1', at: '2026-12-01T00:00:00Z' }] }
 * assert.deepEqual(backfillAnswers(b), ['widgets#7:c1'])
 * assert.deepEqual(b.reviews[0].comments[0].answered, { at: '2026-12-01T00:00:00Z', action: 'post' })
 * assert.deepEqual(backfillAnswers(b), []) // already answered
 * ```
 */
export function backfillAnswers(b: Json): string[] {
  const asks: Json[] = (Array.isArray(b.asks) ? b.asks : []).filter((a: Json) => a?.kind === 'review' && typeof a.ref === 'string' && typeof a.at === 'string');
  const out: string[] = [];
  const consider = (key: string, c: Json, words: (Json & { action: 'post' | 'skip' | 'note' })[]) => {
    if (!c || settled(c.status) || c.answered) return;
    const after = [c.revision_at, c.pending_bot?.at].filter(Boolean).sort().pop();
    const last = words.filter((w) => !after || w.at > after).sort((x, y) => (x.at < y.at ? -1 : 1)).pop();
    if (!last || last.action === 'note') return;
    c.answered = { at: last.at, action: last.action };
    out.push(key);
  };
  const cardWords = (d: Json, n: number) => asks.flatMap((a) => {
    if (a.ref === `${d.id}:all`) return [{ at: a.at, action: 'skip' as const }];
    if (a.ref !== `${d.id}:${n}`) return [];
    const said = String(a.text).slice(String(a.text).indexOf(': ') + 2).trim();
    return [{ at: a.at, action: /^post$/i.test(said) ? 'post' as const : /^don't post$/i.test(said) ? 'skip' as const : 'note' as const }];
  });
  const seen = new Set<string>();
  for (const d of cards(b)) {
    if (d.superseded_by) continue;
    const p = cardPr(d);
    d.post_comments.forEach((f: Json, i: number) => {
      if (typeof f?.review !== 'string' || !p) return;
      const n = Number.isInteger(f.n) ? f.n : Number(/#(\d+)\b/.exec(String(f.label ?? ''))?.[1] ?? i + 1);
      const key = `${p.repo}#${p.pr}:${f.review}`;
      const rowWords = asks.filter((a) => a.ref === key).map((a) => ({ at: a.at, action: /:post:/.test(a.id) ? 'post' as const : /:skip:/.test(a.id) ? 'skip' as const : 'note' as const }));
      consider(key, f, [...cardWords(d, n), ...rowWords]);
      seen.add(key);
    });
  }
  for (const r of Array.isArray(b.reviews) ? b.reviews : []) for (const c of r.comments ?? []) {
    const key = `${r.repo}#${r.pr}:${c.id}`;
    if (seen.has(key)) continue;
    consider(key, c, asks.filter((a) => a.ref === key).map((a) => ({ at: a.at, action: /:post:/.test(a.id) ? 'post' as const : /:skip:/.test(a.id) ? 'skip' as const : 'note' as const })));
  }
  return out;
}

/** A comment Eric answered, as the board's own Post needs it: where it lives (repo, PR), how `ab review-status` names it (ref), and its fields. */
export type AnswerTarget = { repo: string; pr: number; ref: string; rowId: string; cardId: string | null; n: number | null; c: Json };

/** One answered comment's identity: its PR, the card holding it (none for a Reviews row) and its row id. A finding with no row of its own has only its number for a row id, and every card on a PR has a finding #1 (rows-backend#2027 had six open ones), so the number alone is not an identity; a row linked from a card is one comment however it is reached. */
export const answerKey = (t: Pick<AnswerTarget, 'repo' | 'pr' | 'cardId' | 'rowId' | 'c'>): string => `${t.repo}#${t.pr}:${typeof t.c?.review === 'string' ? '' : t.cardId ?? ''}:${t.rowId}`;

const findingN = (c: Json, i: number) => (Number.isInteger(c.n) ? c.n : Number(/#(\d+)\b/.exec(String(c.label ?? ''))?.[1] ?? i + 1));

/** Every comment on a hydrated board that Eric answered Post and that is not posted or skipped yet; a row linked from a card is listed once, from the card. */
export function postedAnswers(b: Json): AnswerTarget[] {
  const out: AnswerTarget[] = [];
  const seen = new Set<string>();
  // An edited Post is the board's to post only when its text was saved on the row (final_text); an older edited answer is QA's.
  const open = (c: Json | undefined) => !!c && c.answered?.action === 'post' && (!c.answered.edited || !!c.answered.final_text) && !settled(c.status);
  for (const d of cards(b)) {
    const p = cardPr(d);
    if (!p || d.superseded_by) continue;
    d.post_comments.forEach((f: Json, i: number) => {
      const ref = typeof f?.review === 'string' ? f.review : String(findingN(f, i));
      if (typeof f?.review === 'string') seen.add(`${p.repo}#${p.pr}:${f.review}`);
      if (open(f) && answerIsCurrent(f, d)) out.push({ ...p, ref, rowId: ref, cardId: d.id, n: findingN(f, i), c: f });
    });
  }
  for (const r of Array.isArray(b.reviews) ? b.reviews : []) for (const c of r.comments ?? []) {
    if (!seen.has(`${r.repo}#${r.pr}:${c.id}`) && open(c) && answerIsCurrent(c)) out.push({ repo: r.repo, pr: r.pr, ref: c.id, rowId: c.id, cardId: null, n: null, c });
  }
  return out;
}

/** The comments a review.answer payload is about (card finding, one row, or all of a card's), whatever their state. */
export function answerTargets(b: Json, p: Json): AnswerTarget[] {
  if (p?.event !== 'review.answer') return [];
  if (typeof p.card_id === 'string' && p.card_id) {
    const d = cards(b).find((x) => x.id === p.card_id);
    const pr = d && cardPr(d);
    if (!d || !pr) return [];
    const n = Number(p.finding ?? p.comment_id);
    return d.post_comments.flatMap((f: Json, i: number): AnswerTarget[] => {
      if (p.comment_id !== 'all' && findingN(f, i) !== n) return [];
      const ref = typeof f?.review === 'string' ? f.review : String(findingN(f, i));
      return [{ ...pr, ref, rowId: ref, cardId: d.id, n: findingN(f, i), c: f }];
    });
  }
  if (typeof p.repo !== 'string' || p.comment_id === 'pr') return [];
  const c = draftOf(b, { repo: p.repo, pr: Number(p.pr) })?.comments?.find((x: Json) => x.id === String(p.comment_id));
  return c ? [{ repo: p.repo, pr: Number(p.pr), ref: c.id, rowId: c.id, cardId: null, n: null, c }] : [];
}
