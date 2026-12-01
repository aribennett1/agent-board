import type { DatabaseSync } from 'node:sqlite';
import { cardEverExisted, writeCard, type NewCard } from './card-write.ts';
import { NOTICE_TAIL } from './bot-wake.ts';

// One PR comment (or review) on one of Eric's PRs, as the board names it: the id of the comment on GitHub, the key of its wake item, the id of
// the placeholder card the script creates for it, and the check that says whether a card already covers it.
// The placeholder is a card owned by Engineer (kind statement: it needs no answer and is never on Eric's turn). Engineer fills or replaces it by
// re-raising the SAME id with `ab raise` (its link is the PR, its group repo#<pr>, so a plain re-raise passes ab's group and link rule; the comment's URL is in the context); the wake's item line gives that id (`-> card engineer-prc-<pr>-<comment id> (re-raise this id)`).

type Json = Record<string, any>;

const clip = (s: unknown, n: number) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

/** The GitHub id in a comment or review URL: `r123` for a review (#pullrequestreview-123), `123` for a line comment (#discussion_r123) or a PR comment (#issuecomment-123). Null for anything else. */
export function commentIdOf(url: unknown): string | null {
  const s = String(url ?? '');
  return /#pullrequestreview-(\d+)/.exec(s) ? `r${/#pullrequestreview-(\d+)/.exec(s)![1]}` : /#(?:discussion_r|issuecomment-)(\d+)/.exec(s)?.[1] ?? null;
}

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

/**
 * True when a card already covers the comment: the placeholder id exists, was cleared or archived, or an open (unanswered, not superseded) card names it.
 * A comment with no id on GitHub cannot get a placeholder, so it counts as covered.
 */
export function commentCovered(db: DatabaseSync, url: string, number: number): boolean {
  const id = commentIdOf(url);
  if (!id) return true;
  if (cardEverExisted(db, placeholderId(number, id))) return true;
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  let decisions: Json[] = [];
  try {
    decisions = row ? (JSON.parse(row.json).decisions ?? []) : [];
  } catch { /* an unreadable board covers nothing; writeCard reports it */ }
  return decisions.some((d) => !d.answer && !d.superseded_by && cardNamesComment(d, url, id, number));
}

/**
 * Creates the placeholder card for a new comment, once. Nothing is written when the same id exists, was cleared or archived, or when any open card
 * already names the comment (by its URL or id). Returns true when it wrote the card.
 */
export function ensurePlaceholder(db: DatabaseSync, c: CommentRef, now: Date): boolean {
  const id = commentIdOf(c.url);
  if (!id || commentCovered(db, c.url, c.number)) return false;
  const cardId = placeholderId(c.number, id);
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
