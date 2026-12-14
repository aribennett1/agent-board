import { TICKET_RE } from './ticket-links.ts';
import { isStatement } from './card-lifecycle.ts';
import { prIdentity } from './ui-modules.ts';

// The one place a ticket and its open PR are joined (a PR "names" a ticket when ROWS-n is in its title or branch). The Planner glance
// (src/planner-glance.ts) reads `openPrByTicket` for the stage and its `pr` field; boardFeed puts the other direction on each My PRs row
// with `withTicketLinks`. Pure: rows in, rows out.

type Json = Record<string, any>;
/** A ticket's Linear page when no Linear URL is known. */
export const LINEAR = 'https://linear.app/rows/issue/';
const TICKET = new RegExp(TICKET_RE.source, 'i');

/** The first ROWS-n named by any of these strings, upper-cased. */
export const ticketIn = (...xs: unknown[]): string | undefined => xs.map((x) => (typeof x === 'string' ? TICKET.exec(x)?.[0].toUpperCase() : undefined)).find(Boolean);

/** The PRs a card is tied to, as "rows-backend/2441": its card_ref, group or glance names them. */
export const cardPrIds = (d: Json): (string | null)[] => [d.card_ref, d.group, d.glance?.pr?.link, d.glance?.pr?.number ? `${d.glance.pr.repo ?? ''}#${d.glance.pr.number}` : null].map((s) => prIdentity(s));
/** The cards (statements left out) tied to one PR ("rows-backend/2441"). */
export const cardsOnPr = (decisions: Json[], pr: string): Json[] => decisions.filter((d) => !isStatement(d) && cardPrIds(d).includes(pr));

/** The compact PR a Planner row shows: enough for "#2124 open, CI passing". */
export const prBrief = (p: Json) => ({ number: p.number, link: p.link, repo: p.repo, state: p.state, ci: p.ci });

/** Each ticket's open PR from the live PR rows (Eric's and others'), the most recently updated when several name it. */
export function openPrByTicket(prs: Json[]): Map<string, Json> {
  const out = new Map<string, Json>();
  for (const p of prs) {
    const id = ticketIn(p?.title, p?.branch);
    const cur = id ? out.get(id) : undefined;
    if (id && (!cur || String(p.updated_at ?? '') > String(cur.updated_at ?? ''))) out.set(id, p);
  }
  return out;
}

/** Each of Eric's PR rows with `ticket: {id, link, stage}` of the Planner glance row it belongs to (absent when it names no ticket). */
export function withTicketLinks(mine: Json[], stages: Json[]): Json[] {
  return mine.map((p) => {
    const id = ticketIn(p.title, p.branch);
    if (!id) return p;
    const s = stages.find((x) => x.id === id);
    return { ...p, ticket: { id, link: s?.link ?? `${LINEAR}${id}`, ...(s?.stage ? { stage: s.stage } : {}) } };
  });
}
