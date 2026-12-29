// Teammate review cards only for PRs into dev (Eric, Dec 29 2026, card qa-pr-2511-ready-9a3d50d: "This is not pointing at Dev I don't want to be
// notified to review any PRS that are not pointing at Dev"; #2511 targets alexg/rows-4232-salaried-standard-hours).
// - src/work-ledger.ts reconcileReviewWork: a teammate PR whose current base (gh pr list baseRefName, every review-push-watch pass) is not dev gets no
//   ready card; its review:<repo>/<n> item waits on base_not_dev:<base>, its open ready cards close as system closures (answered_by script, label
//   "base_not_dev: ..."), and every ready card it had then is listed in the item's detail.base_gated_cards. Once the PR targets dev the normal path
//   raises a fresh card: gated cards neither count as Eric's answer nor block the id (readyCardIdFor takes a longer sha prefix, same PR and commit).
// - bin/ab.mjs raise (so ab build --raise too): a QA ready card for such a PR is refused (teammateReadyBaseRefusal).
// - QA's review-comment cards (qa-pr-<n>-drafts*, qa-<n>-drafts*, any QA card with post_comments; Grok Bot, Dec 29 2026) are held, never closed:
//   markBaseGated, a read-time mark like merge_only (ab's load, the UI's board, the notice gate), lists each such card that would be open on Eric's
//   Home in b.base_gated, so cardStale (ui/src/triage.ts) hides it and ericsTurn says held "base_not_dev: ...". The card, its findings and QA's
//   drafts stay stored as they are; nothing is answered, posted or dropped. Once the PR targets dev the mark is gone and the same card shows once.
//   Every creation path (ab raise, ab build --raise, ab reviews, derived qa-<pr>-drafts cards) is covered because the mark is applied at read time.
//   The base comes from the review ledger, else review-push-watch's pr_watch_meta 'review_base:<repo>/<n>' (every teammate PR it reads, drafted
//   ones too, even when Eric is no longer requested: recordReviewBase), else the feed.
// QA may still review these PRs; only the notification to Eric is gated. Eric's own PRs (src/pr-authors.ts) are never gated.
import type { DatabaseSync } from 'node:sqlite';
import { onEricsTurn } from './board-view.ts';
import { settleCards } from './card-write.ts';
import { feedPrs, findFeedPr } from './feed-prs.ts';
import { prAuthors } from './pr-authors.ts';
import { qaReadyCard, sqlBoardIO } from './raise-core.ts';
import { cardPr, isQaCard } from './review-rows.ts';
import { workflowRun } from './workflow-log.ts';

type Json = Record<string, any>;

export const BASE_NOT_DEV = 'base_not_dev';

/**
 * The ledger wait for a teammate PR whose base branch is not dev ("base_not_dev:<base>"), or null when it is dev or unknown (an unknown base is never gated).
 *
 * @example
 * ```ts
 * import { baseNotDevReason } from './base-gate.ts'
 * assert.equal(baseNotDevReason('alexg/rows-4232-salaried-standard-hours'), 'base_not_dev:alexg/rows-4232-salaried-standard-hours')
 * assert.equal(baseNotDevReason('dev'), null)
 * assert.equal(baseNotDevReason(''), null)
 * ```
 */
export function baseNotDevReason(base: string | null | undefined): string | null {
  const b = String(base ?? '').trim();
  return b && b !== 'dev' ? `${BASE_NOT_DEV}:${b}` : null;
}

/**
 * True for a card the board closed because its PR's base was not dev (a system closure, never Eric's answer).
 *
 * @example
 * ```ts
 * import { isBaseGateClosed } from './base-gate.ts'
 * assert.equal(isBaseGateClosed({ answer: { answered_by: 'script', answer_label: 'base_not_dev: #12 targets feature/x, not dev.' } }), true)
 * assert.equal(isBaseGateClosed({ answer: { answered_by: 'app', answer_label: 'base_not_dev' } }), false)
 * assert.equal(isBaseGateClosed({}), false)
 * ```
 */
export function isBaseGateClosed(d: Json | null | undefined): boolean {
  const a = d?.answer;
  return !!a && a.answered_by === 'script' && String(a.answer_label ?? '').startsWith(BASE_NOT_DEV);
}

const linkedRepo = (d: Json): string | null => /github\.com\/[^/]+\/([\w.-]+)\/pull\//.exec(String(d?.card_ref ?? ''))?.[1] ?? null;
const boardCards = (db: DatabaseSync): Json[] => { const l = sqlBoardIO(db).load(); return 'b' in l && Array.isArray(l.b.decisions) ? l.b.decisions : []; };
/** Every QA ready card of repo#n on the board, any head or state (a card linked to another repo's PR is never one). */
const readyCardsOf = (cards: Json[], repo: string, n: number): Json[] =>
  cards.filter((d) => qaReadyCard(d)?.pr === String(n) && (!linkedRepo(d) || linkedRepo(d) === repo));

/**
 * The ids of every QA ready card of repo#n on the board, any head, open or answered: the ones to list in the item's detail.base_gated_cards while
 * the PR's base is not dev, so none of them counts as Eric's answer once it is retargeted.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { readyCardIds } from './base-gate.ts'
 * const db = open(':memory:')
 * db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [{ id: 'qa-pr-12-ready-abcdef1', answer: { answer: 'look' } }, { id: 'qa-pr-13-ready-abcdef1' }] }))
 * assert.deepEqual(readyCardIds(db, 'rows-backend', 12), ['qa-pr-12-ready-abcdef1'])
 * ```
 */
export function readyCardIds(db: DatabaseSync, repo: string, n: number): string[] {
  return readyCardsOf(boardCards(db), repo, n).map((d) => String(d.id));
}

/**
 * Closes every open (unanswered, not replaced) QA ready card of repo#n as a system closure: answered_by script with the label
 * "base_not_dev: #<n> targets <base>, not dev. ..." (settleCards, one board write, logged script-close). Answered cards are left alone, and a
 * repeat finds nothing open. Returns the closed ids.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { closeBaseGatedReadyCards, isBaseGateClosed } from './base-gate.ts'
 * const db = open(':memory:')
 * const cards = [{ id: 'qa-pr-12-ready-abcdef1' }, { id: 'qa-pr-12-ready-1234567', answer: { answer: 'look', answered_by: 'app' } }]
 * db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: cards }))
 * assert.deepEqual(closeBaseGatedReadyCards(db, 'rows-backend', 12, 'feature/x', new Date()), ['qa-pr-12-ready-abcdef1'])
 * assert.deepEqual(closeBaseGatedReadyCards(db, 'rows-backend', 12, 'feature/x', new Date()), [])
 * const b = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json)
 * assert.equal(isBaseGateClosed(b.decisions[0]), true)
 * assert.equal(b.decisions[1].answer.answered_by, 'app')
 * ```
 */
export function closeBaseGatedReadyCards(db: DatabaseSync, repo: string, n: number, base: string, now: Date): string[] {
  const open = readyCardsOf(boardCards(db), repo, n).filter((d) => !d.answer && !d.superseded_by).map((d) => String(d.id));
  if (!open.length) return [];
  const closed = settleCards(db, open, { answer: `${BASE_NOT_DEV}: #${n} targets ${base}, not dev. Eric reviews only PRs into dev; the board raises a fresh card once it is retargeted to dev.` }, now);
  for (const id of closed) workflowRun({ name: 'ready_card_close', outcome: BASE_NOT_DEV, key: id, repo, pr: n, avoidedWakes: 1, reason: base });
  return closed;
}

/**
 * The id the board's ready card for PR n at sha goes under: qa-pr-<n>-ready-<sha7>, or, when that id is a gated card (`gated`: closed or answered
 * while the base was not dev), the same with a longer sha prefix (8 to 12 characters: still the same PR and commit to every ready-card rule).
 * null when an id on the board that is not gated already covers this head (Eric dealt with it).
 *
 * @example
 * ```ts
 * import { readyCardIdFor } from './base-gate.ts'
 * const sha = '9a3d50d13291fad0e0f6'
 * assert.equal(readyCardIdFor(() => false, () => false, 2511, sha), 'qa-pr-2511-ready-9a3d50d')
 * const known = new Set(['qa-pr-2511-ready-9a3d50d'])
 * assert.equal(readyCardIdFor((id) => known.has(id), (id) => known.has(id), 2511, sha), 'qa-pr-2511-ready-9a3d50d1')
 * assert.equal(readyCardIdFor((id) => known.has(id), () => false, 2511, sha), null)
 * ```
 */
export function readyCardIdFor(existed: (id: string) => boolean, gated: (id: string) => boolean, n: number, sha: string): string | null {
  for (let len = 7; len <= Math.min(12, sha.length); len++) {
    const id = `qa-pr-${n}-ready-${sha.slice(0, len)}`;
    if (!existed(id)) return id;
    if (!gated(id)) return null;
  }
  return null;
}

const isTeammate = (repo: string, author: unknown): boolean => {
  const a = String(author ?? '').toLowerCase();
  return !!a && !prAuthors(repo).some((x) => x.toLowerCase() === a);
};
const baseKey = (repo: string, n: number) => `review_base:${repo}/${n}`;

/**
 * review-push-watch, every pass: the current base and author of teammate PR repo#n (pr_watch_meta 'review_base:<repo>/<n>'), for every PR it reads,
 * drafted PRs included even when Eric is no longer a requested reviewer, so reviewPrBase sees a retarget for those too. Blank base: nothing written.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { recordReviewBase, reviewPrBase } from './base-gate.ts'
 * const db = open(':memory:')
 * recordReviewBase(db, 'rows-backend', 12, 'feature/x', 'alexmglover')
 * assert.deepEqual(reviewPrBase(db, 'rows-backend', 12), { base: 'feature/x', teammate: true })
 * recordReviewBase(db, 'rows-backend', 12, 'dev', 'alexmglover')
 * assert.deepEqual(reviewPrBase(db, 'rows-backend', 12), { base: 'dev', teammate: true })
 * ```
 */
export function recordReviewBase(db: DatabaseSync, repo: string, n: number, base: string, author: string): void {
  if (!base) return;
  db.prepare('INSERT INTO pr_watch_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(baseKey(repo, n), JSON.stringify({ base, author }));
}

/**
 * The current base of repo#n and whether it is a teammate's PR: an open review:<repo>/<n> ledger item (its detail.base, written from GitHub on every
 * review-push-watch pass; only teammate PRs asking for Eric's review have one) wins, then the base review-push-watch last read (recordReviewBase),
 * else the feed's base and author (a teammate is an author not in src/pr-authors.ts). null when none knows the PR.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { reviewPrBase } from './base-gate.ts'
 * const db = open(':memory:')
 * db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'now')").run(JSON.stringify({ others: [{ repo: 'rows-backend', number: 12, base: 'feature/x', author: 'alexmglover' }], mine: [{ repo: 'rows-backend', number: 13, base: 'feature/y', author: 'aribennett1' }] }))
 * assert.deepEqual(reviewPrBase(db, 'rows-backend', 12), { base: 'feature/x', teammate: true })
 * assert.deepEqual(reviewPrBase(db, 'rows-backend', 13), { base: 'feature/y', teammate: false })
 * assert.equal(reviewPrBase(db, 'rows-backend', 14), null)
 * ```
 */
export function reviewPrBase(db: DatabaseSync, repo: string, n: number): { base: string; teammate: boolean } | null {
  try {
    const w = db.prepare("SELECT detail FROM work_items WHERE id = ? AND state != 'resolved'").get(`review:${repo}/${n}`) as { detail: string | null } | undefined;
    const base = w ? JSON.parse(w.detail ?? '{}').base : null;
    if (typeof base === 'string' && base) return { base, teammate: true };
  } catch { /* no ledger: the watcher's record or the feed decides */ }
  try {
    const m = db.prepare('SELECT value FROM pr_watch_meta WHERE key = ?').get(baseKey(repo, n)) as { value: string } | undefined;
    const v = m ? JSON.parse(m.value) : null;
    if (typeof v?.base === 'string' && v.base) return { base: v.base, teammate: isTeammate(repo, v.author) };
  } catch { /* unreadable: the feed decides */ }
  const p = findFeedPr(feedPrs(db).prs, repo, n);
  if (!p || typeof p.base !== 'string' || !p.base) return null;
  return { base: p.base, teammate: isTeammate(repo, p.author) };
}

/** A QA review-comment card: a QA card with findings to post (qa-pr-<n>-drafts*, qa-<n>-drafts*, per-finding review cards), never a ready card. */
const reviewCommentCard = (d: Json): boolean => isQaCard(d) && Array.isArray(d.post_comments) && !qaReadyCard(d);

/**
 * The base branch that holds QA review-comment card `d`: its PR (cardPr) is a teammate's and its current base (reviewPrBase) is not dev. null for any
 * other card, Eric's own PRs, a dev base or an unknown PR. Says nothing about whether the card is open (markBaseGated checks that).
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { reviewCardBaseHold } from './base-gate.ts'
 * const db = open(':memory:')
 * db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'now')").run(JSON.stringify({ others: [{ repo: 'rows-backend', number: 12, base: 'feature/x', author: 'alexmglover' }, { repo: 'rows-backend', number: 14, base: 'dev', author: 'alexmglover' }] }))
 * const card = (n: number) => ({ id: `qa-pr-${n}-drafts`, raised_by: 'QA', group: `pr:rows-backend/${n}`, post_comments: [{ n: 1, path: 'a.php', line: 1, body: 'x' }] })
 * assert.equal(reviewCardBaseHold(db, card(12)), 'feature/x')
 * assert.equal(reviewCardBaseHold(db, card(14)), null)
 * assert.equal(reviewCardBaseHold(db, { ...card(12), raised_by: 'Engineer', id: 'engineer-12' }), null)
 * ```
 */
export function reviewCardBaseHold(db: DatabaseSync, d: Json): string | null {
  if (!reviewCommentCard(d)) return null;
  const p = cardPr(d);
  const r = p && reviewPrBase(db, p.repo, p.pr);
  return r && r.teammate && baseNotDevReason(r.base) ? r.base : null;
}

/**
 * Read-time mark (never stored; sqlBoardIO save drops it): b.base_gated maps the id of every QA review-comment card that would be open on Eric's Home
 * but whose teammate PR does not target dev to that base (reviewCardBaseHold), so cardStale hides it and ericsTurn says held. Answered, settled,
 * superseded or otherwise closed cards are never marked. Removes a previous mark first; mutates and returns `b`.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { markBaseGated } from './base-gate.ts'
 * import { ericsTurn } from './board-view.ts'
 * const db = open(':memory:')
 * db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'now')").run(JSON.stringify({ others: [{ repo: 'rows-backend', number: 12, base: 'feature/x', author: 'alexmglover' }] }))
 * const d = { id: 'qa-pr-12-drafts', raised_by: 'QA', title: 'Review comments', question: 'Which #12 review comments should be posted inline on GitHub?', options: [], group: 'pr:rows-backend/12', created_at: '2026-12-01T00:00:00Z', post_comments: [{ n: 1, label: '#1', path: 'a.php', line: 1, body: 'x', status: 'pending' }] }
 * const b = markBaseGated({ asks: [], details: {}, decisions: [d], stamps: {}, heads: {} }, db)
 * assert.deepEqual(b.base_gated, { 'qa-pr-12-drafts': 'feature/x' })
 * assert.equal(ericsTurn(d, b).open, false)
 * ```
 */
export function markBaseGated(b: Json, db: DatabaseSync): Json {
  delete b.base_gated;
  const gated: Record<string, string> = {};
  for (const d of Array.isArray(b.decisions) ? b.decisions : []) {
    if (!d || d.answer || d.superseded_by || !reviewCommentCard(d)) continue;
    const base = reviewCardBaseHold(db, d);
    if (base && onEricsTurn(d, b)) gated[String(d.id)] = base;
  }
  if (Object.keys(gated).length) b.base_gated = gated;
  return b;
}

/**
 * ab raise (and ab build --raise): the refusal for a QA ready card about a teammate PR whose current base is not dev, naming the base and Eric's
 * rule, or null. Any other card, Eric's own PRs, a dev base or an unknown PR pass.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { teammateReadyBaseRefusal } from './base-gate.ts'
 * const db = open(':memory:')
 * db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'now')").run(JSON.stringify({ others: [{ repo: 'rows-backend', number: 12, base: 'feature/x', author: 'alexmglover' }, { repo: 'rows-backend', number: 14, base: 'dev', author: 'alexmglover' }] }))
 * assert.match(teammateReadyBaseRefusal(db, { id: 'qa-pr-12-ready-abcdef1' })!, /base branch is feature\/x, not dev/)
 * assert.equal(teammateReadyBaseRefusal(db, { id: 'qa-pr-14-ready-abcdef1' }), null)
 * assert.equal(teammateReadyBaseRefusal(db, { id: 'qa-pr-12-drafts' }), null)
 * ```
 */
export function teammateReadyBaseRefusal(db: DatabaseSync, d: Json): string | null {
  const q = qaReadyCard(d);
  if (!q) return null;
  const repo = linkedRepo(d) ?? 'rows-backend';
  const r = reviewPrBase(db, repo, Number(q.pr));
  if (!r || !r.teammate || !baseNotDevReason(r.base)) return null;
  return `refusing: ${String(d.id)} asks Eric to review teammate PR ${repo}#${q.pr}, whose base branch is ${r.base}, not dev. Eric's rule (Dec 29 2026, card qa-pr-2511-ready-9a3d50d): no review notifications for PRs that are not pointing at dev. QA may still review it; the board raises the ready card itself once the PR is retargeted to dev.`;
}
