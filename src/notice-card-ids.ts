import { BOT_ID_PREFIX } from './raise-core.ts';
import { splitBoard } from './board-view.ts';
import { cardStale } from './ui-modules.ts';

// A notice or note that names a card Eric cannot find sends him looking for nothing (Engineer's "Builds with no draft PR yet" named two push cards the board
// hid, Dec 10 2026). ab say / notify / note refuse any text that names a bot card id that is not open on his board: the same set Home shows as waiting on him
// (splitBoard().openIds, src/board-view.ts), so the rule and the UI cannot drift.

type Json = Record<string, any>;
export type CardIdProblem = { id: string; why: string };

// <bot prefix>-kebab, not part of a path, URL, file name or branch (preceded by / . @ or a word character; followed by / or .word).
const PREFIXES = Object.values(BOT_ID_PREFIX).map((p) => p.replace(/-$/, '')).join('|');
const TOKEN = new RegExp(`(?<![\\w/.@-])(?:${PREFIXES})-[a-z0-9]+(?:-[a-z0-9]+)*(?![\\w/-]|\\.\\w)`, 'gi');
// An id the board has never seen is refused only when it has the shape ab build writes (<bot>-pr-N-…, -prc-N-…, -rows-N-…, -N-…), so a skill or command
// name (engineer-plan-and-verify, qa-record) is not mistaken for a missing card.
const BUILT_SHAPE = /^[a-z]+-(?:(?:pr|prc|rows)-)?\d{3,}(?:-|$)/;

/** closedReason(id): why a card that left the board is gone ("cleared" / "archived"), else null. */
export function hiddenCardIds(texts: Array<string | undefined>, b: Json, closedReason: (id: string) => string | null): CardIdProblem[] {
  const ids = [...new Set(texts.flatMap((t) => [...String(t ?? '').matchAll(TOKEN)].map((m) => m[0].toLowerCase())))];
  if (!ids.length) return [];
  const open = splitBoard(b).openIds;
  const stale = { stamps: b.stamps, heads: b.heads };
  const out: CardIdProblem[] = [];
  for (const id of ids) {
    if (open.has(id)) continue;
    const d = (b.decisions ?? []).find((x: Json) => x.id === id);
    if (d) out.push({ id, why: d.answer ? 'answered' : (cardStale(d, stale).reason ?? 'not open on the board (nothing is waiting on Eric)') });
    else {
      const gone = closedReason(id);
      if (gone || BUILT_SHAPE.test(id)) out.push({ id, why: gone ?? 'no such card on the board' });
    }
  }
  return out;
}
