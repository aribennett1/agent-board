import type { DatabaseSync } from 'node:sqlite';
import { cardEverExisted, settleCards, writeCard, type NewCard } from './card-write.ts';
import { NOTICE_TAIL } from './bot-wake.ts';
import { PARA_MAX, sqlBoardIO } from './raise-core.ts';
import { isHomeQuestion, isPrCommentPlaceholder, isStatement, sentOut } from './card-lifecycle.ts';

// One PR comment (or review) on one of Eric's PRs, as the board names it: the id of the comment on GitHub, the key of its wake item, the id of
// the placeholder card the script creates for it, and the check that says whether an open Home card already covers it (commentCovered).
// The placeholder is a card owned by Engineer (kind statement: it needs no answer and is never on Eric's turn). Engineer fills or replaces it by
// re-raising the SAME id with `ab raise` (its link is the PR, its group repo#<pr>, so a plain re-raise passes ab's group and link rule; the comment's URL is in the context); the wake's item line gives that id (`-> card engineer-prc-<pr>-<comment id> (re-raise this id)`).

type Json = Record<string, any>;

const clip = (s: unknown, n: number) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

// commentIdOf, PRC_ID and cardCommentId live in src/comment-ids.ts (pure, so src/merge-only-cards.ts can use them without an import cycle).
import { commentIdOf, cardCommentId, PRC_ID } from './comment-ids.ts';
export { commentIdOf, PRC_ID, cardCommentId } from './comment-ids.ts';

/** The placeholder card id for a comment on PR number n. */
export const placeholderId = (n: number, commentId: string): string => `engineer-prc-${n}-${commentId}`;

/** The key of the wake item for a comment (a review is `r<id>`). */
export const commentKey = (repo: string, n: number, commentId: string): string => `prc:${repo}/${n}:${commentId}`;

/** True when a string names this comment: its GitHub URL, a discussion/review/issue fragment, the placeholder card id, or the wake item key (`prc:<repo>/<n>:<comment>`). */
export function namesComment(text: string | null | undefined, url: string, commentId: string, n?: number): boolean {
  if (typeof text !== 'string' || !text) return false;
  const bare = commentId.replace(/^r/, '');
  if (url && text.includes(url)) return true;
  if (n != null) {
    const ph = placeholderId(n, commentId);
    if (text === ph || text.includes(ph)) return true;
    if (new RegExp(`(?:^|[^\\w])prc:[\\w.-]+/${n}:${commentId}(?:$|[^\\w-])`).test(text)) return true;
  }
  return new RegExp(`(?:discussion_r|issuecomment-|pullrequestreview-)${bare}(?!\\d)`).test(text);
}

/** True when a card's own text names this comment: its URL, or `#discussion_r<id>` / `pullrequestreview-<id>` / the placeholder id. */
export function cardNamesComment(d: Json, url: string, commentId: string, n: number): boolean {
  if (d.id === placeholderId(n, commentId)) return true;
  const text = [d.id, d.card_ref, d.title, d.context, d.question, d.what_happens_after].filter((x) => typeof x === 'string').join('\n');
  return namesComment(text, url, commentId, n);
}

export type CommentRef = { repo: string; number: number; prLink: string; author: string; url: string; snippet: string; path: string | null; line: number | null; review: boolean };


/** The PR a card is about, from its id, group, card_ref, glance, or answers_comment. */
export function cardPrRef(d: Json): { repo?: string; number: number } | null {
  const fromId = PRC_ID.exec(String(d?.id ?? ''));
  const url = String(d?.card_ref ?? d?.answers_comment?.url ?? d?.glance?.pr?.link ?? '');
  const um = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/i.exec(url);
  if (um) return { repo: um[1], number: Number(um[2]) };
  const g = String(d?.group ?? '').trim();
  const hash = /^(?:[\w.-]+\/)?([A-Za-z0-9._-]+)#(\d+)$/.exec(g);
  if (hash) return { repo: hash[1], number: Number(hash[2]) };
  const bare = /^#(\d+)$/.exec(g);
  if (bare) return { number: Number(bare[1]) };
  if (fromId) return { number: Number(fromId[1]) };
  const n = Number(d?.answers_comment?.pr ?? d?.glance?.pr?.number);
  if (Number.isFinite(n) && n > 0) {
    const repo = d?.answers_comment?.repo ?? d?.glance?.pr?.repo;
    return { number: n, ...(typeof repo === 'string' && repo ? { repo } : {}) };
  }
  return null;
}

function samePr(a: { repo?: string; number: number } | null, b: { repo?: string; number: number } | null): boolean {
  if (!a || !b || a.number !== b.number) return false;
  if (a.repo && b.repo && a.repo.toLowerCase() !== b.repo.toLowerCase()) return false;
  return true;
}

/**
 * True when `by` can close `target` with `ab supersede` without --force: same comment (when either names one),
 * otherwise the same PR, otherwise the same group. A live unanswered question about a different PR or comment is unrelated.
 * The PR comes from cardPrRef (a PR link, or a "<repo>#<n>" / "#<n>" group); a "pr:<repo>/<n>" group is only compared as a group.
 *
 * @example
 * ```ts
 * import { relatedForSupersede } from './pr-comment-card.ts'
 * assert.equal(relatedForSupersede({ id: 'a', group: 'widgets#7' }, { id: 'b', card_ref: 'https://github.com/o/widgets/pull/7' }), true)
 * assert.equal(relatedForSupersede({ id: 'a', group: 'widgets#7' }, { id: 'b', group: 'widgets#8' }), false)
 * assert.equal(relatedForSupersede({ id: 'a', group: 'ticket:ROWS-1' }, { id: 'b', group: 'TICKET:ROWS-1' }), true)
 * ```
 */
export function relatedForSupersede(target: Json, by: Json): boolean {
  const tc = cardCommentId(target);
  const bc = cardCommentId(by);
  const tp = cardPrRef(target);
  const bp = cardPrRef(by);
  if (tc || bc) return !!tc && tc === bc && (!tp || !bp || samePr(tp, bp));
  if (tp || bp) return samePr(tp, bp);
  const tg = String(target?.group ?? '').trim().toLowerCase();
  const bg = String(by?.group ?? '').trim().toLowerCase();
  return !!tg && tg === bg;
}

/** The board document is megabytes: parse it once per version (updated_at + size), not once per card lookup. Callers only read the list. */
let decisionsCache: { key: string; list: Json[] } | null = null;
const loadDecisions = (db: DatabaseSync): Json[] => {
  const ver = db.prepare("SELECT updated_at AS at, length(CAST(json AS BLOB)) AS n FROM ui_doc WHERE key = 'board'").get() as { at: string | null; n: number } | undefined;
  if (!ver) return [];
  const key = db.location() + '|' + ver.at + '|' + ver.n;
  if (decisionsCache?.key === key) return decisionsCache.list;
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  try {
    const list = row ? (JSON.parse(row.json).decisions ?? []) : [];
    decisionsCache = { key, list };
    return list;
  } catch { /* an unreadable board covers nothing; writeCard reports it */ return []; }
};

/**
 * The live board's cards (ui_doc 'board' decisions), parsed once per board version. Read-only: callers must not change what it returns.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { liveDecisions } from './pr-comment-card.ts'
 * const db = open(':memory:')
 * assert.deepEqual(liveDecisions(db), [])
 * db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [{ id: 'a' }] }))
 * assert.deepEqual(liveDecisions(db).map((d) => d.id), ['a'])
 * ```
 */
export const liveDecisions = (db: DatabaseSync): Json[] => loadDecisions(db);

/**
 * True when the comment already has a card Eric can see: a live card on the board that names it and is open and on Home
 * (a question, Post or waiting card: not a statement, not answered, settled or superseded). A handling placeholder, a closed
 * card and an archived card do not cover it. `handled` is the caller's proof (resolved thread, a reply, an `ab say`), lazy so it costs nothing when a card already covers it.
 * A comment with no id on GitHub cannot get a placeholder, so it counts as covered.
 */
export function commentCovered(db: DatabaseSync, url: string, number: number, handled: boolean | (() => boolean) = false): boolean {
  const id = commentIdOf(url);
  if (!id) return true;
  if (loadDecisions(db).some((d) => isHomeQuestion(d) && !d.answer && !d.settled && !d.superseded_by && cardNamesComment(d, url, id, number))) return true;
  return typeof handled === 'function' ? handled() : handled;
}

/** The placeholder id to write or name for a comment: the base id when it never existed or is a live open placeholder, else the first `-2`, `-3`, ... that is. */
export function placeholderIdFor(db: DatabaseSync, number: number, commentId: string): string {
  const base = placeholderId(number, commentId);
  const live = loadDecisions(db);
  for (let i = 1; ; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    if (live.some((d) => d.id === id && isPrCommentPlaceholder(d) && !d.answer && !d.superseded_by) || !cardEverExisted(db, id)) return id;
  }
}

/**
 * Creates the placeholder card for a new comment, once. Nothing is written when an open Home card already
 * names the comment (by its URL or id). Returns true when it wrote the card.
 */
export function ensurePlaceholder(db: DatabaseSync, c: CommentRef, now: Date): boolean {
  const id = commentIdOf(c.url);
  if (!id || commentCovered(db, c.url, c.number)) return false;
  const cardId = placeholderIdFor(db, c.number, id);
  const who = c.author.slice(0, 24);
  const where = c.path ? ` on ${c.path.length > 80 ? `…${c.path.slice(-79)}` : c.path}${c.line ? `:${c.line}` : ''}` : '';
  const card: NewCard = {
    id: cardId, raised_by: 'Engineer', priority: 'medium', kind: 'statement', card_ref: c.prLink, group: `${c.repo}#${c.number}`,
    title: `New ${c.review ? 'review' : 'comment'} from ${who} on #${c.number}`,
    context: `${who} wrote${where}:\n\n"${clip(c.snippet, 200)}"\n\n[#${c.number}](${c.prLink}) and [the comment on GitHub](${c.url})\n\nEngineer is on it and will replace this card with what it did.\n\n${NOTICE_TAIL}`,
    question: `Engineer is handling a new ${c.review ? 'review' : 'note'} on #${c.number}. Nothing is needed from you yet.`,
    what_happens_after: 'Engineer replaces this card with its fix or with a question for you.',
  };
  const r = writeCard(db, card, now);
  if (!r.ok && r.reason === 'invalid') console.error(`pr-watch: placeholder card ${cardId} refused: ${r.detail}`);
  return r.ok && r.created;
}

/**
 * Link repeat Bugbot findings to the card you already have (Eric, Dec 17 2026 10:19 AM ET, card eggbot-bots-bugbot-repeat: "Yes, attach repeats to the
 * first card"). Bugbot re-posted one finding on PayOptionsResource.php:109 of #2446 fourteen times, and each repeat opened a new card.
 * `earlierUrls` are the same finding's earlier comments (oldest first) on the same file and line that GitHub still shows current, so those lines are unchanged.
 * Returns the first still-open card naming one of them (a handling placeholder or a Home card: not answered, settled, superseded or posted). A first card
 * that is closed absorbs nothing: Bugbot thread 4968297393 on #2446 (Dec 17 2026) was tied to engineer-prc-2446-4907238272, posted and closed on Dec 14,
 * so the repeat never got a card and sat unresolved on GitHub (GB-327). Null when none is open, so the repeat gets its own card.
 */
export function firstFindingCard(db: DatabaseSync, number: number, earlierUrls: string[]): string | null {
  for (const url of earlierUrls) {
    const id = commentIdOf(url);
    if (!id) continue;
    const live = loadDecisions(db).find((d) => cardStillOpen(d) && cardNamesComment(d, url, id, number));
    if (live) return String(live.id);
  }
  return null;
}

/**
 * A live card nobody closed yet: no answer, not settled, not superseded, not posted or sent to Slack. A handling placeholder counts.
 *
 * @example
 * ```ts
 * import { cardStillOpen } from './pr-comment-card.ts'
 * assert.equal(cardStillOpen({ id: 'engineer-prc-1-2', kind: 'statement' }), true)
 * assert.equal(cardStillOpen({ id: 'engineer-prc-1-2', posted: { url: 'u', at: '2026-12-14T00:00:00Z' } }), false)
 * assert.equal(cardStillOpen({ id: 'engineer-prc-1-2', answer: { answer: 'fix' } }), false)
 * ```
 */
export const cardStillOpen = (d: Json): boolean => !d.answer && !d.settled && !d.superseded_by && !sentOut(d);

/**
 * Open and on Eric's Home: cardStillOpen and not a statement or handling placeholder.
 *
 * @example
 * ```ts
 * import { openOnHome } from './pr-comment-card.ts'
 * assert.equal(openOnHome({ id: 'engineer-prc-1-2', question: 'Fix it?' }), true)
 * assert.equal(openOnHome({ id: 'engineer-prc-1-2', kind: 'statement' }), false)
 * ```
 */
export const openOnHome = (d: Json): boolean => cardStillOpen(d) && isHomeQuestion(d);

/** The wake line for a repeat finding: no new card; his answer on the first card, when he gave one, applies to this thread too. */
export function repeatFindingRef(db: DatabaseSync, cardId: string): string {
  const answer = loadDecisions(db).find((d) => d.id === cardId)?.answer?.answer_label;
  return `repeats the finding on card ${cardId} (same file and line, unchanged): do not open a new card. ${answer ? `Eric already answered it ("${clip(answer, 60)}"): apply that answer to this thread and report on ${cardId}` : `Add this thread to ${cardId} (re-raise that id)`}`;
}

/** A merge blocker or failed check as a placeholder card: keyed by PR, blocker and head SHA, so each head gets its own card. */
export type BlockerRef = { repo: string; number: number; prLink: string; kind: string; ext_id: string; sha: string; text: string; url: string };

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** `engineer-prc-<pr>-blk-<blocker>-<sha7>`; a failed check adds its check name. */
/** What every head's placeholder id for one PR and blocker kind starts with (failed checks add their check name after it). */
const blockerPlaceholderPrefix = (number: number, kind: string): string => 'engineer-prc-' + number + '-blk-' + slug(kind) + '-';

export function blockerPlaceholderId(b: Pick<BlockerRef, 'number' | 'kind' | 'ext_id' | 'sha'>): string {
  // Several checks can fail on one head: the check name (tail of the ext id) tells them apart.
  const thread = b.kind === 'failed_check' ? `-${slug(b.ext_id.split(':').pop() ?? '')}` : '';
  return `${blockerPlaceholderPrefix(b.number, b.kind).slice(0, -1)}${thread}-${slug(short(b.sha))}`;
}
const short = (sha: string) => sha.slice(0, 7);

const BLOCKER_TITLE: Record<string, string> = {
  failed_check: 'A check failed',
  conflict: 'Merge conflicts',
  missing_approvals: 'The review gate is missing approvals',
  resolved_unfixed: 'A resolved review thread has no fix',
  stuck_draft: 'A draft is stuck',
};

/** The generations of one blocker's placeholder: the base id, then `<base>-2`, `<base>-3`, ... (a blocker that came back after its card was closed). */
const isGeneration = (base: string, id: unknown): boolean => typeof id === 'string' && (id === base || (id.startsWith(base + '-') && /^\d+$/.test(id.slice(base.length + 1))));
const genNo = (base: string, id: string): number => (id === base ? 1 : Number(id.slice(base.length + 1)));

/**
 * Closed by a script (pr-watch's "Cleared" / "superseded by"), not by Eric: answered_by 'script'. A chat, voice, app answer or a dismissal is his.
 *
 * @example
 * ```ts
 * import { scriptClosed } from './pr-comment-card.ts'
 * assert.equal(scriptClosed({ id: 'a', answer: { answer: 'script', answered_by: 'script' } }), true)
 * assert.equal(scriptClosed({ id: 'a', answer: { answer: 'custom', answered_by: 'chat' } }), false)
 * assert.equal(scriptClosed({ id: 'a' }), false)
 * ```
 */
export const scriptClosed = (d: Json): boolean => !!d?.answer && d.answer.answered_by === 'script' && !sentOut(d);

/** The card as last stored: live on the board, else its archived copy. */
function storedCard(db: DatabaseSync, id: string): Json | undefined {
  const live = loadDecisions(db).find((d) => d.id === id);
  if (live) return live;
  const row = db.prepare('SELECT json FROM archive_cards WHERE card_id = ?').get(id) as { json: string } | undefined;
  try { return row ? JSON.parse(row.json) : undefined; } catch { return undefined; }
}

/** Engineer's own card about this blocker on this PR and head, raised under another id (engineer-pr-2446-merge-future-terminations, Dec 29 2026).
 *  Only a conflict (a dev merge) or a failed check that names the same check counts; comment, review, ready, Slack and statement cards never do. */
function namesBlocker(d: Json, b: BlockerRef): boolean {
  if (typeof d?.id !== 'string' || !/^engineer-/.test(d.id) || /-prc-/.test(d.id) || isStatement(d) || d.kind === 'slack_draft' || d.kind === 'review') return false;
  if (d.answers_comment || Array.isArray(d.post_comments) || !samePr(cardPrRef(d), { repo: b.repo, number: b.number })) return false;
  const text = [d.id, d.title, d.context, d.question].filter((x) => typeof x === 'string').join('\n');
  const sha7 = short(b.sha).toLowerCase();
  const atHead = typeof d.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(d.sha) ? d.sha.slice(0, 7).toLowerCase() === sha7 : text.toLowerCase().includes(sha7);
  if (!atHead) return false;
  if (b.kind === 'conflict') return /\bmerge conflicts?\b|\bconflict(?:s|ing)?\b|\bmerg(?:e|es|ed|ing)\b[^.\n]{0,20}\b(?:dev|main|master|base)\b|\bdev[ -]merge\b/i.test(text);
  if (b.kind === 'failed_check') {
    const check = b.ext_id.split(':').pop() ?? '';
    return !!check && text.toLowerCase().includes(check.toLowerCase()) && /\b(?:check|fail(?:s|ed|ing|ure)?|ci)\b/i.test(text);
  }
  return false;
}

/** Where a blocker lives on the board: `open` (a usable placeholder generation, or Engineer's own open card when placeholder is false),
 *  `answered` (Eric decided on a card about it: never re-asked), `cleared` (Eric took its card down), or `new` (the id to write). */
export type BlockerCard = { id: string; state: 'open' | 'new' | 'answered' | 'cleared'; placeholder: boolean; label?: string };

/**
 * Which card a blocker on this head uses, read-only (pr-watch's dry run and real run both name it). An open generation of its placeholder wins,
 * then Engineer's own open card about it (namesBlocker), then a card Eric answered (any generation or Engineer's card: his answer covers the
 * blocker coming back), then one he cleared. Generations the script closed (closeBlockerPlaceholder, supersedeOlderBlockerPlaceholders) are
 * skipped: `ab raise` refuses an answered id, so the blocker gets the next unused `<base>-<n>`. Root cause of GB-330: the closed base id was handed back.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { blockerCardFor } from './pr-comment-card.ts'
 * const db = open(':memory:')
 * const b = { repo: 'rows-backend', number: 7, prLink: 'https://github.com/ROWSHR/rows-backend/pull/7', kind: 'conflict', ext_id: 'abcdef1:conflict', sha: 'abcdef1', text: 't', url: '' }
 * assert.deepEqual(blockerCardFor(db, b), { id: 'engineer-prc-7-blk-conflict-abcdef1', state: 'new', placeholder: true })
 * const closed = { id: 'engineer-prc-7-blk-conflict-abcdef1', kind: 'statement', answer: { answer: 'script', answered_by: 'script' } }
 * db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [closed] }))
 * assert.equal(blockerCardFor(db, b).id, 'engineer-prc-7-blk-conflict-abcdef1-2')
 * ```
 */
export function blockerCardFor(db: DatabaseSync, b: BlockerRef): BlockerCard {
  const base = blockerPlaceholderId(b);
  const live = loadDecisions(db);
  const gens = live.filter((d) => isGeneration(base, d.id)).sort((x, y) => genNo(base, y.id) - genNo(base, x.id));
  const openGen = gens.find(cardStillOpen);
  if (openGen) return { id: openGen.id, state: 'open', placeholder: true };
  const byId = new Map(live.map((d) => [d.id, d]));
  const into = gens.map((d) => d.superseded_by && byId.get(d.superseded_by)).find((d) => d && cardStillOpen(d));
  const own = into ? [into] : live.filter((d) => namesBlocker(d, b));
  const openOwn = own.find(cardStillOpen);
  if (openOwn) return { id: openOwn.id, state: 'open', placeholder: false };
  const io = sqlBoardIO(db);
  const past = [...gens, ...own];
  // Generations no longer on the board (archived or cleared) still count: ids are handed out in order, so the first never-used one ends the list.
  for (let i = 1; ; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    if (byId.has(id)) continue;
    if (!cardEverExisted(db, id)) break;
    past.push(storedCard(db, id) ?? { id });
  }
  const his = past.find((d) => (d.answer && !scriptClosed(d)) || sentOut(d) || (io.archived(d.id) && !d.answer));
  if (his) return { id: his.id, state: 'answered', placeholder: isGeneration(base, his.id), ...(his.answer?.answer_label ? { label: String(his.answer.answer_label) } : {}) };
  const cleared = past.find((d) => io.isCleared(d.id));
  if (cleared) return { id: cleared.id, state: 'cleared', placeholder: true };
  for (let i = 1; ; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    if (!cardEverExisted(db, id)) return { id, state: 'new', placeholder: true };
  }
}

/**
 * The wake item's card line for a blocker (after `->`): the card Engineer re-raises, or why it raises none.
 *
 * @example
 * ```ts
 * import { blockerCardLine } from './pr-comment-card.ts'
 * assert.equal(blockerCardLine({ id: 'engineer-prc-7-blk-conflict-abcdef1-2', state: 'new', placeholder: true }), 'card engineer-prc-7-blk-conflict-abcdef1-2 (re-raise this id)')
 * assert.match(blockerCardLine({ id: 'engineer-pr-7-merge', state: 'answered', placeholder: false, label: 'Keep it failing' }), /^Eric already answered card engineer-pr-7-merge \("Keep it failing"\)/)
 * ```
 */
export function blockerCardLine(c: BlockerCard): string {
  if (c.state === 'answered') return `Eric already answered card ${c.id}${c.label ? ` ("${clip(c.label, 80)}")` : ''}, which covers this blocker: apply that answer, do not raise a new card or re-raise ${c.id}; report with ab reply ${c.id} "text" --status <working|done>`;
  if (c.state === 'cleared') return `Eric took card ${c.id} down: do not raise a card for this blocker; report with ab say`;
  if (!c.placeholder) return `your open card ${c.id} already covers this blocker: keep using it (ab reply ${c.id} "text" --status <working|done>, or re-raise ${c.id} keeping its question); do not raise a new card`;
  return `card ${c.id} (re-raise this id)`;
}

/**
 * Creates the placeholder card for a blocker, once: only when blockerCardFor says `new` (an open generation, Engineer's own open card, or a card
 * Eric answered or cleared is left as it is, and nothing is written). A placeholder the script closed gets the next generation id. Returns the id
 * blockerCardFor names.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { ensureBlockerPlaceholder, liveDecisions } from './pr-comment-card.ts'
 * const db = open(':memory:')
 * const b = { repo: 'rows-backend', number: 7, prLink: 'https://github.com/ROWSHR/rows-backend/pull/7', kind: 'conflict', ext_id: 'abcdef1:conflict', sha: 'abcdef1', text: 'merge conflicts with dev', url: '' }
 * assert.equal(ensureBlockerPlaceholder(db, b, new Date('2026-12-29T14:00:00Z')), 'engineer-prc-7-blk-conflict-abcdef1')
 * assert.equal(ensureBlockerPlaceholder(db, b, new Date('2026-12-29T14:05:00Z')), 'engineer-prc-7-blk-conflict-abcdef1')
 * assert.equal(liveDecisions(db).length, 1)
 * ```
 */
export function ensureBlockerPlaceholder(db: DatabaseSync, b: BlockerRef, now: Date): string {
  const at = blockerCardFor(db, b);
  if (at.state !== 'new') return at.id;
  const cardId = at.id;
  const what = BLOCKER_TITLE[b.kind] ?? 'A merge blocker';
  // The blocker text is one long sentence (a resolved_unfixed snippet with three file paths ran 299-300 chars), so the board can't
  // split it at a sentence end: clipping at 300 got every such placeholder refused long_paragraph (pr-watch, Dec 9 2026). Clip to PARA_MAX.
  const card: NewCard = {
    id: cardId, raised_by: 'Engineer', priority: 'medium', kind: 'statement', card_ref: b.prLink, group: `${b.repo}#${b.number}`,
    title: `${what} on #${b.number}`,
    context: `${what} on [#${b.number}](${b.prLink}) at ${short(b.sha)}:\n\n${clip(b.text, PARA_MAX)}${b.url && b.url !== b.prLink ? `\n\n[See it on GitHub](${b.url})` : ''}\n\n${HANDLING_LINE}\n\n${NOTICE_TAIL}`,
    question: handlingQuestion(b.number),
    what_happens_after: 'Engineer replaces this card with its fix or with a question for you.',
  };
  const r = writeCard(db, card, now);
  if (!r.ok && r.reason === 'invalid') console.error(`pr-watch: placeholder card ${cardId} refused: ${r.detail}`);
  if (r.ok) setBlockerPlaceholderQueued(db, cardId, true, now);
  return cardId;
}


/**
 * A blocker placeholder is written when pr-watch finds the blocker, before the work ledger dispatches it. Until dispatched_at is set it says
 * the blocker is queued, not that Engineer is on it (Dec 15 2026: engineer-prc-2095-blk-conflict-a5b2908 said "Engineer is handling" while
 * the conflict sat undispatched on owner_cooldown).
 */
const HANDLING_LINE = 'Engineer is on it and will replace this card with what it did.';
const QUEUED_LINE = 'Queued for Engineer, not sent yet: Engineer replaces this card with what it did once it picks it up.';
const handlingQuestion = (n: number | string) => `Engineer is handling a merge blocker on #${n}. Nothing is needed from you yet.`;
const queuedQuestion = (n: number | string) => `A merge blocker on #${n} is queued for Engineer, not sent yet. Nothing is needed from you yet.`;

/**
 * Rewords an untouched blocker placeholder: queued while its ledger item has no dispatched_at, handling once it has. A card Engineer re-raised is left alone.
 * `cardId` is the base id; the newest open generation (`<base>-<n>`) is the one reworded. Returns true when it rewrote the card.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { ensureBlockerPlaceholder, liveDecisions, setBlockerPlaceholderQueued } from './pr-comment-card.ts'
 * const db = open(':memory:')
 * const b = { repo: 'rows-backend', number: 7, prLink: 'https://github.com/ROWSHR/rows-backend/pull/7', kind: 'conflict', ext_id: 'abcdef1:conflict', sha: 'abcdef1', text: 'merge conflicts with dev', url: '' }
 * const id = ensureBlockerPlaceholder(db, b, new Date('2026-12-29T14:00:00Z'))
 * assert.equal(setBlockerPlaceholderQueued(db, id, false, new Date('2026-12-29T14:01:00Z')), true)
 * assert.match(liveDecisions(db)[0].question, /^Engineer is handling/)
 * ```
 */
export function setBlockerPlaceholderQueued(db: DatabaseSync, cardId: string, queued: boolean, now: Date): boolean {
  // Callers name the base id: the newest open generation (<base>-<n>, a blocker that came back) is the card to reword.
  const d = loadDecisions(db).filter((x) => isGeneration(cardId, x.id) && cardStillOpen(x)).sort((x, y) => genNo(cardId, y.id) - genNo(cardId, x.id))[0]
    ?? loadDecisions(db).find((x) => x.id === cardId);
  if (!d || !isStatement(d) || d.answer || d.superseded_by || typeof d.context !== 'string') return false;
  const n = /-prc-(\d+)-/.exec(cardId)?.[1] ?? '';
  const [fromLine, toLine, fromQ, toQ] = queued ? [HANDLING_LINE, QUEUED_LINE, handlingQuestion(n), queuedQuestion(n)] : [QUEUED_LINE, HANDLING_LINE, queuedQuestion(n), handlingQuestion(n)];
  if (!d.context.includes(fromLine) && d.question !== fromQ) return false;
  const next: Json = { ...d, context: d.context.replace(fromLine, toLine), question: d.question === fromQ ? toQ : d.question };
  delete next.updated_at;
  return writeCard(db, next as NewCard, now, { replace: true }).ok;
}

/**
 * The blocker is gone: close its placeholder cards (the base id and any later generation `<base>-<n>`) that are still the untouched handling
 * placeholder (a re-raised card is Engineer's and stays; a card Eric answered is never touched). The close is a script answer (answered_by
 * 'script'), so the blocker coming back gets the next generation (blockerCardFor). Returns true when it closed one.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { closeBlockerPlaceholder, ensureBlockerPlaceholder, liveDecisions } from './pr-comment-card.ts'
 * const db = open(':memory:')
 * const b = { repo: 'rows-backend', number: 7, prLink: 'https://github.com/ROWSHR/rows-backend/pull/7', kind: 'conflict', ext_id: 'abcdef1:conflict', sha: 'abcdef1', text: 'merge conflicts with dev', url: '' }
 * const id = ensureBlockerPlaceholder(db, b, new Date('2026-12-29T14:00:00Z'))
 * assert.equal(closeBlockerPlaceholder(db, id, new Date('2026-12-29T14:05:00Z')), true)
 * assert.equal(liveDecisions(db)[0].answer.answered_by, 'script')
 * ```
 */
export function closeBlockerPlaceholder(db: DatabaseSync, cardId: string, now: Date): boolean {
  const ids = loadDecisions(db).filter((d) => isGeneration(cardId, d.id) && isStatement(d) && !d.answer && !d.superseded_by).map((d) => d.id as string);
  if (!ids.length) return false;
  return settleCards(db, ids, { answer: 'Cleared: this blocker is gone.' }, now).length > 0;
}

/**
 * Closes the untouched handling placeholder(s) of one comment or review (engineer-prc-<pr>-<id> and its `-2`, `-3` generations) that the
 * board settled itself, e.g. a review summary with nothing to act on (src/pr-watch.ts summaryNotNeeded). A card Engineer re-raised or Eric
 * answered is never one of them. Returns the closed ids.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { closeCommentPlaceholder, ensurePlaceholder, liveDecisions } from './pr-comment-card.ts'
 * const db = open(':memory:')
 * const url = 'https://github.com/ROWSHR/rows-backend/pull/7#pullrequestreview-11'
 * ensurePlaceholder(db, { repo: 'rows-backend', number: 7, prLink: 'https://github.com/ROWSHR/rows-backend/pull/7', author: 'zedatrix', url, snippet: 'CHANGES_REQUESTED: header only', path: null, line: null, review: true }, new Date('2026-12-30T14:00:00Z'))
 * assert.deepEqual(closeCommentPlaceholder(db, 7, 'r11', 'Not needed: the review summary has nothing beyond its inline comments.', new Date('2026-12-30T14:01:00Z')), ['engineer-prc-7-r11'])
 * assert.equal(liveDecisions(db)[0].answer.answered_by, 'script')
 * ```
 */
export function closeCommentPlaceholder(db: DatabaseSync, number: number, commentId: string, note: string, now: Date): string[] {
  const base = placeholderId(number, commentId);
  const ids = loadDecisions(db).filter((d) => isGeneration(base, d.id) && isPrCommentPlaceholder(d) && !d.answer && !d.superseded_by).map((d) => d.id as string);
  return ids.length ? settleCards(db, ids, { answer: note }, now) : [];
}

/**
 * The PR's head moved: close its untouched placeholders of this blocker kind for older heads (not the current head's, never one Engineer
 * re-raised or Eric answered), noting the new head. Returns the closed ids. Engineer used to close these by hand: 79 "older head X is
 * superseded" statements on Dec 14 2026 between 12:09 and 2:05 PM ET. Every generation of the current head's card (`<id>-<n>`) is kept too.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { ensureBlockerPlaceholder, supersedeOlderBlockerPlaceholders } from './pr-comment-card.ts'
 * const db = open(':memory:')
 * const b = (sha: string) => ({ repo: 'rows-backend', number: 7, prLink: 'https://github.com/ROWSHR/rows-backend/pull/7', kind: 'missing_approvals', ext_id: sha + ':missing_approvals', sha, text: '0/1 approvals', url: '' })
 * ensureBlockerPlaceholder(db, b('aaaaaaa'), new Date('2026-12-29T14:00:00Z'))
 * ensureBlockerPlaceholder(db, b('bbbbbbb'), new Date('2026-12-29T14:01:00Z'))
 * assert.deepEqual(supersedeOlderBlockerPlaceholders(db, 7, 'missing_approvals', 'bbbbbbb', new Date('2026-12-29T14:02:00Z')), ['engineer-prc-7-blk-missing-approvals-aaaaaaa'])
 * ```
 */
export function supersedeOlderBlockerPlaceholders(db: DatabaseSync, number: number, kind: string, headSha: string, now: Date): string[] {
  const prefix = blockerPlaceholderPrefix(number, kind);
  const current = blockerPlaceholderId({ number, kind, ext_id: headSha + ':' + kind, sha: headSha });
  const old = loadDecisions(db).filter((d) => typeof d.id === 'string' && d.id.startsWith(prefix) && !isGeneration(current, d.id) && isStatement(d) && !d.answer && !d.superseded_by).map((d) => d.id as string);
  return old.length ? settleCards(db, old, { answer: 'Not needed: superseded by ' + short(headSha) + '.' }, now) : [];
}
