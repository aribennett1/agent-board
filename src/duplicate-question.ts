// The same question under a NEW card id (Eric, Dec 10 2026 10:20 AM ET: already-answered and duplicate refusals are terminal). A raise whose bot already
// has a card still open (cardStillOpen, src/board-view.ts: the rule Home uses) in the same group (PR or ticket) asking the same question, is refused with exit 4 before it is written:
// an open one is updated by re-raising ITS id, an answered one is reported on with ab reply. repeat_of (the card names what it repeats) is the
// one way to ask again. Same word matching as ab decisions (src/decision-search.ts stemWords). Slack drafts all ask the same generic question,
// so they are compared by their message text instead.
import { stemWords } from './decision-search.ts';

type Json = Record<string, any>;
const STOP = new Set(['the', 'a', 'an', 'to', 'of', 'for', 'and', 'or', 'in', 'on', 'it', 'is', 'be', 'we', 'i', 'you', 'this', 'that', 'should', 'do', 'does', 'with', 'at', 'by', 'as', 'are', 'can', 'will', 'which', 'what', 'how', 'now']);
/** Jaccard overlap of content words at or above this is the same question. */
export const SAME_QUESTION = 0.8;

const words = (s: unknown): Set<string> => new Set(stemWords(String(s ?? '')).filter((w) => !STOP.has(w)));
const textOf = (d: Json): string => (d?.kind === 'slack_draft' || d?.slack?.text ? String(d?.slack?.text ?? '') : String(d?.question ?? ''));
const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

export function similarity(a: unknown, b: unknown): number {
  const x = words(a), y = words(b);
  if (x.size < 3 || y.size < 3) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

const sameSha = (a: unknown, b: unknown): boolean => { const x = norm(a), y = norm(b); return !!x && !!y && (x.startsWith(y) || y.startsWith(x)); };
const hunkKeys = (d: Json): string[] => (Array.isArray(d?.undo_pass?.hunks) ? d.undo_pass.hunks : []).map((h: Json) => JSON.stringify([h?.path, h?.lines, h?.sample_lines])).sort();

/**
 * Undo-pass cards are tied to one commit and its flagged hunks, and always ask the same question. A card for another commit, or the same commit with
 * another flagged line, is its own question; only the same commit with the same hunks repeats one (Engineer's b9b5cefd8 pass for #2025 was refused
 * against Eric's 4:07 PM ET pass on 2e23b8a24, Dec 10 2026).
 */
const sameUndoPass = (a: Json, b: Json): boolean => sameSha(a.sha, b.sha) && JSON.stringify(hunkKeys(a)) === JSON.stringify(hunkKeys(b));

/**
 * The bot's earlier card this raise repeats, or null. Never matches the card's own id, a replaced card, or a raise that names repeat_of.
 * Only cards by the same bot (`bot`, else d.raised_by) in the same group that `stillOpen` says are open count, and the question text
 * (a Slack draft's message text) must overlap by SAME_QUESTION or more. Statements and a raise with no group never match. Best score wins.
 *
 * @example
 * ```ts
 * import { duplicateQuestion } from './duplicate-question.ts'
 * const old = { id: 'd1', raised_by: 'Engineer', group: 'pr:widgets/7', question: 'Should I merge the widget cache fix into main today?' }
 * const raise = { id: 'd2', group: 'pr:widgets/7', question: 'Should I merge the widget cache fix into main today?' }
 * assert.deepEqual(duplicateQuestion([old], raise, 'Engineer', () => true), { id: 'd1', state: 'open', score: 1 })
 * assert.equal(duplicateQuestion([old], raise, 'Engineer', () => false), null) // answered: may ask again
 * assert.equal(duplicateQuestion([old], { ...raise, repeat_of: 'd1' }, 'Engineer', () => true), null)
 * ```
 */
export function duplicateQuestion(cards: Json[], d: Json, bot: string | undefined, stillOpen: (c: Json) => boolean): { id: string; state: 'open'; score: number } | null {
  const who = norm(bot ?? d?.raised_by);
  const group = norm(d?.group);
  if (!who || !group || d?.repeat_of || d?.kind === 'statement') return null;
  const mine = textOf(d);
  let best: { id: string; state: 'open'; score: number } | null = null;
  for (const c of cards) {
    if (!c?.id || c.id === d.id || c.superseded_by || c.kind === 'statement' || norm(c.raised_by) !== who || norm(c.group) !== group) continue;
    if ((c.kind === 'slack_draft') !== (d.kind === 'slack_draft' || !!d?.slack?.text)) continue;
    if ((c.kind === 'undo_pass' || d.kind === 'undo_pass') && !(c.kind === 'undo_pass' && d.kind === 'undo_pass' && sameUndoPass(c, d))) continue;
    if (!stillOpen(c)) continue; // answered or closed, as Home sees it: a new card may ask again
    const score = similarity(mine, textOf(c));
    if (score >= SAME_QUESTION && (!best || score > best.score)) best = { id: String(c.id), state: 'open', score };
  }
  return best;
}
