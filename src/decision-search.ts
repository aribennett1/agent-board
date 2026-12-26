import { clip, clipKeepLines, stamp } from './context.ts';
import { ownRefKeys } from './ticket-links.ts';
import { isStatement } from './card-lifecycle.ts';
import { isSlackDraft } from './slack-draft.ts';
import { raisedByOf } from '../ui/src/raisedBy.ts';

// `ab decisions`: a targeted, bounded search of what Eric already settled and what is still open with him, by PR, ticket,
// tickets and PRs linked to them on the board, and feature words. It replaces reading the whole board (`ab context --full`)
// before raising a card. Pure: cards and asks in (live and archived), text out. Same input, same output.

type Json = Record<string, any>;

export const SEARCH = { limit: 10, maxLimit: 25, quote: 240, maxBytes: 16_000 } as const;

export type DecisionQuery = { prs: string[]; tickets: string[]; terms: string[]; days?: number; limit?: number; offset?: number; now: Date; timeZone?: string };
export type SearchCard = { card: Json; details?: Json; archived?: boolean };
export type Hit = { kind: 'settled' | 'open' | 'closed' | 'note'; id: string; at: string; score: number; why: string[]; lines: string[] };
export type SearchResult = { text: string; hits: Hit[]; total: number; next: number | null };

const PR_RE = /(?:#|\/pull\/|\bpr[- ]?)(\d{2,6})\b/gi;
const TK_RE = /\bROWS-\d+\b/gi;

/** Lower-case words with a light plural stem (dates -> date, policies -> policy, boxes -> box), so "settlement dates" finds "settlement date". */
export function stemWords(text: string): string[] {
  const stem = (w: string) => (w.length <= 3 || w.endsWith('ss') ? w : w.endsWith('ies') ? w.slice(0, -3) + 'y' : /(?:ch|sh|x)es$/.test(w) ? w.slice(0, -2) : w.endsWith('s') ? w.slice(0, -1) : w);
  return String(text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(stem);
}

/** Ticket keys and PR numbers a piece of text names. */
export function refsIn(text: string): { tickets: Set<string>; prs: Set<string> } {
  const s = String(text ?? '');
  return { tickets: new Set((s.match(TK_RE) ?? []).map((k) => k.toUpperCase())), prs: new Set([...s.matchAll(PR_RE)].map((m) => m[1])) };
}

const answerText = (a: Json | undefined): string => (a ? String(a.custom_text ?? (Array.isArray(a.answer_label) ? a.answer_label.join(', ') : a.answer_label ?? a.answer ?? '')) : '');

function haystack(d: Json, details: Json | undefined, asks: Json[]): string {
  const thread = (details?.thread ?? []).map((t: Json) => `${t.text ?? ''} ${t.question?.text ?? ''}`).join(' ');
  return [d.id, d.title, d.group, d.card_ref, d.link, d.context, d.question, d.what_happens_after, d.slack?.text, d.slack?.channel, answerText(d.answer), thread, ...asks.map((a) => a.text)].filter(Boolean).join(' \n ');
}

/** The board's own ticket <-> PR links: a card whose group or link names one ticket and one PR ties the two. */
export function linkGraph(cards: SearchCard[]): Map<string, Set<string>> {
  const g = new Map<string, Set<string>>();
  const add = (a: string, b: string) => { if (!g.has(a)) g.set(a, new Set()); g.get(a)!.add(b); };
  for (const { card } of cards) {
    const own = ownRefKeys(card);
    const t = refsIn(`${card.title ?? ''} ${card.group ?? ''} ${card.card_ref ?? ''} ${card.link ?? ''}`);
    const keys = [...new Set([...own, ...t.tickets, ...t.prs])];
    const tks = keys.filter((k) => /^ROWS-/i.test(k)).map((k) => `t:${k.toUpperCase()}`);
    const prs = keys.filter((k) => /^\d+$/.test(k)).map((k) => `p:${k}`);
    for (const a of tks) for (const b of prs) { add(a, b); add(b, a); }
  }
  return g;
}

/**
 * `ab decisions`: scores every non-statement card (live and archived) and Eric's notes on other items against the query. A named PR or
 * ticket scores 4, one linked to it on the board (linkGraph) 2, and a term whose stemmed words all appear 1 + its word count; zero-score
 * hits and ones older than q.days are dropped. Hits are sorted by score, then open / settled / note / closed, then newest, and paged by
 * q.offset and q.limit (default 10, max 25) within 16 KB. Returns the text, the shown hits, the total, and next (the --more offset, or
 * null). isOpen is the caller's open test. Pure.
 *
 * @example
 * ```ts
 * import { searchDecisions } from './decision-search.ts'
 * const cards = [{ card: { id: 'qa-x', group: '#123', question: 'Merge it?', answer: { answer_label: 'Yes', answered_at: '2026-12-01T15:00:00Z' } } }]
 * const r = searchDecisions(cards, [], { prs: ['123'], tickets: [], terms: [], now: new Date('2026-12-02T00:00:00Z') }, () => false)
 * assert.equal(r.total, 1)
 * assert.equal(r.hits[0].kind, 'settled')
 * assert.equal(r.next, null)
 * ```
 */
export function searchDecisions(cards: SearchCard[], asks: Json[], q: DecisionQuery, isOpen: (d: Json) => boolean): SearchResult {
  const limit = Math.min(Math.max(1, q.limit ?? SEARCH.limit), SEARCH.maxLimit);
  const offset = Math.max(0, q.offset ?? 0);
  const tz = q.timeZone ?? 'America/New_York';
  const graph = linkGraph(cards);
  const direct = new Set([...q.tickets.map((k) => `t:${k.toUpperCase()}`), ...q.prs.map((n) => `p:${n.replace(/^#/, '')}`)]);
  const linked = new Set<string>();
  for (const k of direct) for (const l of graph.get(k) ?? []) if (!direct.has(l)) linked.add(l);
  const terms = q.terms.map((t) => ({ raw: t.trim(), words: stemWords(t) })).filter((t) => t.words.length);
  const cutoff = q.days ? q.now.getTime() - q.days * 86_400_000 : -Infinity;
  const asksBy = new Map<string, Json[]>();
  for (const a of asks) { const k = String(a.item_key ?? ''); if (!asksBy.has(k)) asksBy.set(k, []); asksBy.get(k)!.push(a); }

  const match = (text: string, keys: Set<string>): { score: number; why: string[] } => {
    const why: string[] = [];
    let score = 0;
    const r = refsIn(text);
    const has = new Set([...[...r.tickets].map((k) => `t:${k}`), ...[...r.prs].map((n) => `p:${n}`), ...keys]);
    for (const k of direct) if (has.has(k)) { score += 4; why.push(k.replace(/^t:/, '').replace(/^p:/, '#')); }
    for (const k of linked) if (has.has(k)) { score += 2; why.push(`linked ${k.replace(/^t:/, '').replace(/^p:/, '#')}`); }
    const words = new Set(stemWords(text));
    for (const t of terms) if (t.words.every((w) => words.has(w))) { score += 1 + t.words.length; why.push(`"${t.raw}"`); }
    return { score, why };
  };

  const hits: Hit[] = [];
  const seenCardKeys = new Set<string>();
  for (const { card: d, details, archived } of cards) {
    if (isStatement(d)) continue;
    const key = `decision:${d.id}`;
    seenCardKeys.add(key);
    const own = new Set([...ownRefKeys(d)].map((k) => (/^ROWS-/i.test(k) ? `t:${k.toUpperCase()}` : `p:${k}`)));
    const cardAsks = asksBy.get(key) ?? [];
    const { score, why } = match(haystack(d, details, cardAsks), own);
    if (!score) continue;
    const at = String(d.answer?.answered_at ?? d.created_at ?? '');
    if (new Date(at).getTime() < cutoff) continue;
    const kind: Hit['kind'] = d.answer ? 'settled' : !archived && isOpen(d) ? 'open' : 'closed';
    const label = kind === 'settled' ? `settled ${stamp(d.answer.answered_at, q.now, tz)}` : kind === 'open' ? 'open with Eric' : 'closed, no answer';
    const lines = [`• ${d.id} [${label}${isSlackDraft(d) ? ', Slack draft' : ''}${archived ? ', archived' : ''}] by ${raisedByOf(d, details) ?? '?'}${d.group ? ` (${d.group})` : ''} match: ${why.join(', ')}`];
    lines.push(`    Q: ${clip(d.question ?? d.title, 200)}`);
    if (d.answer) lines.push(`    Eric: "${clipKeepLines(answerText(d.answer), SEARCH.quote).replace(/\n/g, ' / ')}"`);
    const lastNote = cardAsks.filter((a) => a.text && a.text !== answerText(d.answer)).sort((x, y) => (x.at < y.at ? 1 : -1))[0];
    if (lastNote) lines.push(`    Eric's latest note (${stamp(lastNote.at, q.now, tz)}): "${clipKeepLines(lastNote.text, SEARCH.quote).replace(/\n/g, ' / ')}"`);
    if (isSlackDraft(d) && d.slack?.channel) lines.push(`    Slack: ${clip(d.slack.channel, 60)}: ${clip(d.slack.text, 160)}`);
    lines.push(`    More: ab context --card ${d.id}`);
    hits.push({ kind, id: d.id, at, score, why, lines });
  }
  // Eric's own messages on tickets, PRs and other items (not on a card): his words settle things too.
  for (const [key, list] of asksBy) {
    if (seenCardKeys.has(key) || key.startsWith('decision:')) continue;
    for (const a of list) {
      const keys = new Set<string>();
      const m = /^(?:ticket:)?(ROWS-\d+)$/i.exec(key) ?? /^ticket:(ROWS-\d+)/i.exec(key);
      if (m) keys.add(`t:${m[1].toUpperCase()}`);
      const p = /^pr:(?:[\w.-]+#)?(\d+)$/i.exec(key) ?? /#(\d+)$/.exec(key);
      if (p) keys.add(`p:${p[1]}`);
      const { score, why } = match(`${key} ${a.label ?? ''} ${a.text ?? ''}`, keys);
      if (!score || new Date(String(a.at)).getTime() < cutoff) continue;
      hits.push({ kind: 'note', id: String(a.id ?? key), at: String(a.at ?? ''), score, why, lines: [`• Eric's note ${stamp(a.at, q.now, tz)} on ${key} match: ${why.join(', ')}`, `    "${clipKeepLines(a.text, SEARCH.quote).replace(/\n/g, ' / ')}"`] });
    }
  }
  const order: Record<Hit['kind'], number> = { open: 0, settled: 1, note: 2, closed: 3 };
  hits.sort((x, y) => y.score - x.score || order[x.kind] - order[y.kind] || (x.at < y.at ? 1 : x.at > y.at ? -1 : 0) || (x.id < y.id ? -1 : 1));

  const page = hits.slice(offset, offset + limit);
  const count = (k: Hit['kind']) => hits.filter((h) => h.kind === k).length;
  const asked = [...q.prs.map((n) => `#${n.replace(/^#/, '')}`), ...q.tickets.map((k) => k.toUpperCase()), ...terms.map((t) => `"${t.raw}"`)].join(', ');
  const out = [`ab decisions for ${asked || '(nothing)'}${linked.size ? `; linked: ${[...linked].map((k) => k.replace(/^t:/, '').replace(/^p:/, '#')).join(', ')}` : ''}`,
    `${count('open')} open with Eric, ${count('settled')} settled, ${count('note')} notes from Eric, ${count('closed')} closed without an answer. Showing ${hits.length ? offset + 1 : 0}-${offset + page.length} of ${hits.length}.`];
  if (!hits.length) out.push('Nothing on the board matches: no settled answer and no open question for these refs or words.');
  let size = Buffer.byteLength(out.join('\n'));
  let shown = 0;
  for (const h of page) {
    const block = h.lines.join('\n');
    const b = Buffer.byteLength(block) + 1;
    if (shown && size + b > SEARCH.maxBytes) break;
    out.push(block);
    size += b;
    shown++;
  }
  const next = offset + shown < hits.length ? offset + shown : null;
  if (next !== null) out.push(`More: add --more ${next}`);
  return { text: out.join('\n'), hits: page.slice(0, shown), total: hits.length, next };
}
