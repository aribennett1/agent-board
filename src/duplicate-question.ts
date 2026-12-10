// The same question under a NEW card id (Eric, Dec 10 2026 10:20 AM ET: already-answered and duplicate refusals are terminal). A raise whose bot already
// has a card in the same group (PR or ticket) asking the same question, answered or still open, is refused with exit 4 before it is written:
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

/** The bot's earlier card this raise repeats, or null. Never matches the card's own id, a replaced card, or a raise that names repeat_of. */
export function duplicateQuestion(cards: Json[], d: Json, bot: string | undefined): { id: string; state: 'answered' | 'open'; score: number } | null {
  const who = norm(bot ?? d?.raised_by);
  const group = norm(d?.group);
  if (!who || !group || d?.repeat_of || d?.kind === 'statement') return null;
  const mine = textOf(d);
  let best: { id: string; state: 'answered' | 'open'; score: number } | null = null;
  for (const c of cards) {
    if (!c?.id || c.id === d.id || c.superseded_by || c.kind === 'statement' || norm(c.raised_by) !== who || norm(c.group) !== group) continue;
    if ((c.kind === 'slack_draft') !== (d.kind === 'slack_draft' || !!d?.slack?.text)) continue;
    const score = similarity(mine, textOf(c));
    if (score >= SAME_QUESTION && (!best || score > best.score)) best = { id: String(c.id), state: c.answer ? 'answered' : 'open', score };
  }
  return best;
}
