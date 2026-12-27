import { BOT_ID_PREFIX } from './raise-core.ts';
import { ericsTurn, splitBoard } from './board-view.ts';
import { cardPr, rowVisibility, rowVisibilityLabel } from './review-rows.ts';

// A notice or note that names a card Eric cannot find sends him looking for nothing (Engineer's "Builds with no draft PR yet" named two push cards the board
// hid, Dec 10 2026). ab say / notify / note refuse any text that names a bot card id that is not open on his board: the same set Home shows as waiting on him
// (splitBoard().openIds, src/board-view.ts), so the rule and the UI cannot drift.

type Json = Record<string, any>;
export type CardIdProblem = { id: string; why: string };

// <bot prefix>-kebab, not part of a path, URL, file name or branch (preceded by / . @ or a word character; followed by / or .word).
// Built on first use: notices.ts (imported from raise-core's graph) imports this module, so BOT_ID_PREFIX is not initialized yet at load time.
let token: RegExp | null = null;
const TOKEN = (): RegExp => token ??= new RegExp('(?<![\\w/.@-])(?:' + Object.values(BOT_ID_PREFIX).map((p) => p.replace(/-$/, '')).join('|') + ')-[a-z0-9]+(?:-[a-z0-9]+)*(?![\\w/-]|\\.\\w)', 'gi');
// An id the board has never seen is refused only when it has the shape ab build writes (<bot>-pr-N-…, -prc-N-…, -rows-N-…, -N-…), so a skill or command
// name (engineer-plan-and-verify, qa-record) is not mistaken for a missing card.
const BUILT_SHAPE = /^[a-z]+-(?:(?:pr|prc|rows)-)?\d{3,}(?:-|$)/;
// A drafted-review row named by its id (c4, "c4/c5"), and the PRs a text names (#1679, rows-backend#1679).
const ROW = /(?<![\w/.@-])c\d+(?![\w-])/gi;
const PR = /(?:([\w.-]+))?#(\d{3,})(?!\d)/g;

/** The bot card ids a text names (lowercased, once each), by the same token rule the refusal uses. */
export function cardIdsIn(text: string): string[] {
  return [...new Set([...String(text ?? '').matchAll(TOKEN())].map((m) => m[0].toLowerCase()))];
}

/**
 * The problems that make ab say / notify / note refuse texts: each bot card id they name that is not open on Eric's Home (on the
 * board but not his turn, gone per closedReason, or never seen but shaped like an ab build id), plus each review row (cN) they name
 * next to its PR that is on his turn but hidden. closedReason(id): why a card that left the board is gone ("cleared" / "archived"),
 * else null. Pure: reads only b. A never-seen id that is not shaped like an ab build id (engineer-plan-and-verify) is not a problem.
 *
 * @example
 * ```ts
 * import { hiddenCardIds } from './notice-card-ids.ts'
 * const b = { asks: [], details: {}, decisions: [], stamps: {}, heads: {}, glance: { waiting: [], tickets: [], others: [], mine: [] } }
 * const gone = (id) => (id === 'qa-pr-2114-tests' ? 'cleared' : null)
 * assert.deepEqual(hiddenCardIds(['See qa-pr-2114-tests and engineer-pr-2115-merge.', 'Used engineer-plan-and-verify.'], b, gone),
 *   [{ id: 'qa-pr-2114-tests', why: 'cleared' }, { id: 'engineer-pr-2115-merge', why: 'no such card on the board' }])
 * ```
 */
export function hiddenCardIds(texts: Array<string | undefined>, b: Json, closedReason: (id: string) => string | null): CardIdProblem[] {
  const all = texts.map((t) => String(t ?? '')).join('\n');
  const ids = cardIdsIn(all);
  const out: CardIdProblem[] = [];
  if (ids.length) {
    const open = splitBoard(b).openIds;
    for (const id of ids) {
      if (open.has(id)) continue;
      const d = (b.decisions ?? []).find((x: Json) => x.id === id);
      if (d) { const t = ericsTurn(d, b); out.push({ id, why: t.open ? 'not open on the board (nothing is waiting on Eric)' : t.why }); }
      else {
        const gone = closedReason(id);
        if (gone || BUILT_SHAPE.test(id)) out.push({ id, why: gone ?? 'no such card on the board' });
      }
    }
  }
  return [...out, ...hiddenRowIds(all, ids, b)];
}

/**
 * Review rows (cN) a text names next to their PR (#1679) or a card on it: each one still on Eric's turn must be on a card he can see
 * (rowVisibility, src/review-rows.ts). "qa-1679 c4/c5 are waiting on you" while their card was hidden is how he went looking for nothing.
 */
function hiddenRowIds(text: string, ids: string[], b: Json): CardIdProblem[] {
  const rowIds = [...new Set([...text.matchAll(ROW)].map((m) => m[0].toLowerCase()))];
  if (!rowIds.length) return [];
  const prs = new Set<string>();
  for (const m of text.matchAll(PR)) prs.add(`${m[1] ?? ''}#${m[2]}`);
  for (const id of ids) { const d = (b.decisions ?? []).find((x: Json) => x.id === id); const p = d && cardPr(d); if (p) prs.add(`${p.repo}#${p.pr}`); }
  const out: CardIdProblem[] = [];
  for (const r of Array.isArray(b.reviews) ? b.reviews : []) {
    if (!r || r.closed || ![...prs].some((k) => k === `${r.repo}#${r.pr}` || k === `#${r.pr}`)) continue;
    for (const c of Array.isArray(r.comments) ? r.comments : []) {
      if (!rowIds.includes(String(c?.id ?? '').toLowerCase())) continue;
      const v = rowVisibility(b, r, c);
      if (v.state === 'hidden') out.push({ id: `${r.repo}#${r.pr}:${c.id}`, why: rowVisibilityLabel(v) });
    }
  }
  return out;
}
