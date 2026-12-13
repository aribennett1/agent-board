import { createHash } from 'node:crypto';
import { allFindingsAnswered, buildTopics, cardStale, diffBoard, fingerprint, flattenBoard, isPerFindingReview, needsYou, prPath, priorDecision, slug, staleContext } from './ui-modules.ts';
import { isStatement, noteOf } from './card-lifecycle.ts';
import { WATCHER_ROW_ID, WATCHER_STALE_MS } from './watcher-down.ts';

// What GET /__ab/board sends by default: only what Eric can see without opening "Show done". Done topics (the same
// test the Home tab uses, by running its own topics.ts), cards that no topic shows, details nothing points at,
// asks for done or already-gone cards, and drafted reviews for PRs that left the PR tabs stay in the database. The
// live list of asks is only the ones on your-turn and in-progress cards (and a still-open PR thread). GET
// /__ab/board/done pages through the done topics when he opens "Show done". A PR row's description, comments, asks
// and thread come from /__ab/pr-detail when the row opens. ?view=all is the whole board, unchanged (bin/ab.mjs reads
// that one).

type Json = Record<string, any>;
type Topic = { key: string; keys: string[]; group: 'you' | 'progress' | 'done'; at: string; startedAt: string; raisedBy?: string };

export const UNKNOWN_BOT = 'Unknown';
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v : []);

/** The keys the PR and ticket tabs give their rows (App.tsx: detailKey(kind, id)). Those items are never hidden. */
function glanceKeys(b: Json): Set<string> {
  const g = b.glance ?? {};
  return new Set([
    ...arr(g.tickets).map((t) => `ticket:${t.id}`),
    ...arr(g.mine).map((m) => `mypr:${m.repo}/${m.number}`),
    ...arr(g.waiting).map((w) => `waiting:${slug(String(w.title ?? ''))}`),
    ...arr(g.others).map((o) => `pr:${prPath(o.link) ?? slug(String(o.title ?? ''))}`),
  ]);
}

/** Home's item index (App.tsx itemIndex): only the keys matter for which topics merge. */
function labelsOf(b: Json, glance: Set<string>): Record<string, { label: string }> {
  const out: Record<string, { label: string }> = {};
  for (const k of [...glance, ...arr(b.decisions).map((d) => `decision:${d.id}`), ...Object.keys(b.details ?? {}), ...arr(b.asks).map((a) => String(a.item_key))]) out[k] = { label: k };
  return out;
}

type Split = { decisions: Json[]; topics: Topic[]; hidden: Topic[]; hiddenKeys: Set<string>; onScreenKeys: Set<string>; openIds: Set<string> };

/**
 * The cards with `settled: true` on every per-finding review card whose findings are all settled in the stored board:
 * posted or skipped, answered on its row (either view), parked with the bot, or a Post / Don't post he sent on the card.
 * Such a card never gets d.answer, so without this the page had to work it out from whatever asks and hydrated rows
 * the payload happened to carry, and an answered card came back when they were missing. Decided here from the whole
 * board (every ask, rows hydrated on read); recomputed on every read, never stored. A rewrite that reopens a finding
 * (the bot answers his note) clears it.
 */
export function withSettled(b: Json): Json[] {
  const asks = arr(b.asks);
  return arr(b.decisions).map((d) => settledCard(d, asks));
}

/** One card as withSettled returns it: `settled: true` decided from every ask on the board, never from a stored flag. */
export function settledCard(d: Json, asks: Json[]): Json {
  const { settled: _stale, repeat_of: _capture, ...rest } = d; // repeat_of is capture-only: the UI never renders it
  return !d.answer && isPerFindingReview(rest) && allFindingsAnswered(rest, asks) ? { ...rest, settled: true } : rest;
}

/**
 * Where a card stands for Eric: open (on his turn and on Home), held (his note is parked with the bot: the bot's turn), or closed
 * with why. `why` is shown wherever a card is not visible (ab show, ab reviews, ab check, the notice card-id refusal), so a card
 * that is hidden (a stale SHA included, for every card kind) always says so.
 */
export type EricsTurn = { open: true } | { open: false; held: boolean; why: string };

/** ericsTurn for a card already run through settledCard (splitBoard settles every card once). */
function turnOfSettled(c: Json, b: Json): EricsTurn {
  if ((needsYou([c], {}, staleContext(b)) as Json[]).length) return { open: true };
  const stale = cardStale(c, staleContext(b));
  if (isStatement(c)) return { open: false, held: false, why: 'a statement (needs no answer)' };
  if (stale.stale) return { open: false, held: false, why: `stale: ${stale.reason}` };
  if (c.answer) return { open: false, held: false, why: 'answered' };
  if (c.settled) return { open: false, held: false, why: 'every finding answered' };
  if (noteOf(c)) return { open: false, held: true, why: 'his note is with the bot' };
  return { open: false, held: false, why: 'cleared' };
}

/**
 * THE test of "waiting on Eric and visible to him" for one card on board `b` (asks, stamps, heads): the same chain Home uses
 * (withSettled, needsYou, isActionable: isCleared, findingOnEricsTurn, cardStale). bin/ab.mjs, ab reviews, the review card
 * reuse rule, the In flight table and the notice card-id check all ask this, so none of them can drift from Home.
 */
export const ericsTurn = (d: Json, b: Json): EricsTurn => turnOfSettled(settledCard(d, arr(b.asks)), b);
export const onEricsTurn = (d: Json, b: Json): boolean => ericsTurn(d, b).open;

/** A topic still has a card or a PR/ticket item; leftover asks for a card that left the board do not count. */
function topicHasItem(t: Topic, knownIds: Set<string>): boolean {
  return t.keys.some((k) => (k.startsWith('decision:') ? knownIds.has(k.slice('decision:'.length)) : true));
}

/** Which topics are done and safe to leave out: no open card, no live card grouped under them. A PR or ticket row on
 * the tabs stays in glance; its done conversation is paged from /__ab/board/done (and /__ab/pr-detail when the row opens). */
export function splitBoard(b: Json): Split {
  const decisions = withSettled(b);
  const knownIds = new Set(decisions.map((d) => String(d.id)));
  const openIds = new Set(decisions.filter((d) => turnOfSettled(d, b).open).map((d) => String(d.id)));
  const glance = glanceKeys(b);
  const topics = buildTopics({ ...b, decisions, asks: arr(b.asks), details: b.details ?? {} }, labelsOf(b, glance), (d: Json) => openIds.has(String(d.id))) as Topic[];
  const isOpenKey = (k: string) => k.startsWith('decision:') && openIds.has(k.slice('decision:'.length));
  let hidden = topics.filter((t) => t.group === 'done' && !t.keys.some((k) => isOpenKey(k)));
  // A card that stays can name a hidden item as its group (raisedBy reads that item's details): keep that topic too.
  for (;;) {
    const keys = new Set(hidden.flatMap((t) => t.keys));
    const groups = new Set(decisions.filter((d) => !keys.has(`decision:${d.id}`)).map((d) => String(d.group ?? '')));
    const next = hidden.filter((t) => !t.keys.some((k) => groups.has(k)));
    if (next.length === hidden.length) break;
    hidden = next;
  }
  const hiddenKeys = new Set(hidden.flatMap((t) => [t.key, ...t.keys]));
  // Your-turn and in-progress topics that still have a card or a PR/ticket item: these are what Home shows without Show done.
  const onScreenKeys = new Set(topics.filter((t) => t.group !== 'done' && topicHasItem(t, knownIds)).flatMap((t) => [t.key, ...t.keys]));
  return { decisions, topics, hidden, hiddenKeys, onScreenKeys, openIds };
}

/** topics.ts finds an earlier answered card with the same question; when that card is left out, carry its answer on the open card. */
function withAlreadyDecided(d: Json, all: Json[], kept: Set<string>): Json {
  if (d.already_decided) return d;
  const prior = all.find((p) => p.id !== d.id && p.answer && priorDecision(d, [p]));
  if (!prior || kept.has(String(prior.id))) return d;
  return { ...d, already_decided: priorDecision(d, [prior]) };
}

/**
 * The PR watcher's state for the red banner: { since, unsent } when pr_watch_meta 'last_sync' (feed.watch_synced_at) is over WATCHER_STALE_MS old,
 * else null. The count comes from the In flight row the server adds when the watcher is down (src/task-table.ts); without that row it is null.
 * Only the sync time is sent, not "N minutes ago", so the part does not change on every poll; the page counts the minutes itself.
 */
export function watcherDownOf(b: Json, now: Date): { since: string; unsent: number | null } | null {
  const row = arr(b.task_table).find((r) => r.id === WATCHER_ROW_ID);
  if (row) return { since: String(row.at), unsent: typeof row.unsent === 'number' ? row.unsent : null };
  const since = b.feed?.watch_synced_at;
  if (typeof since !== 'string' || Number.isNaN(Date.parse(since)) || now.getTime() - Date.parse(since) <= WATCHER_STALE_MS) return null;
  return { since, unsent: null };
}

/** The default board: open and in-progress topics, PR and ticket rows, uncleared notifications. */
export function liveView(b: Json, now: Date = new Date()): Json {
  const { decisions: all, topics, hidden, hiddenKeys, onScreenKeys, openIds } = splitBoard(b);
  // A topic's own key can be an item it merged into (ticket:PROJ-n); the card shows that item's details.
  const shown = new Set(topics.flatMap((t) => [t.key, ...t.keys]).filter((k) => !hiddenKeys.has(k)));
  // A card stays when a topic shows it or it is open; cards no topic shows (superseded, stale) are not rendered anywhere.
  const decisions = all.filter((d) => shown.has(`decision:${d.id}`) || openIds.has(String(d.id)));
  const kept = new Set(decisions.map((d) => String(d.id)));
  const groups = new Set(decisions.flatMap((d) => [d.group, d.card_ref].filter(Boolean).map(String)));
  const details: Json = {};
  for (const [k, v] of Object.entries((b.details ?? {}) as Json)) {
    if (onScreenKeys.has(k) || groups.has(k) || (k.startsWith('decision:') && kept.has(k.slice('decision:'.length)))) details[k] = v;
  }
  const g = b.glance ?? {};
  const prs = new Set([...arr(g.others).map((o) => prPath(o.link)), ...arr(g.mine).map((m) => `${m.repo}/${m.number}`)].filter(Boolean));
  const feedKnown = arr(g.others).length + arr(g.mine).length > 0;
  const byBot: Record<string, number> = {};
  for (const t of hidden) byBot[t.raisedBy ?? UNKNOWN_BOT] = (byBot[t.raisedBy ?? UNKNOWN_BOT] ?? 0) + 1;
  // A PR row's description and open review comments show only when the row is opened: /__ab/pr-detail sends them then.
  const slim = (rows: unknown) => (Array.isArray(rows) ? rows.map(({ body, unresolved, ...row }: Json) => (body || (Array.isArray(unresolved) && unresolved.length) ? { ...row, detail_deferred: true } : row)) : rows);
  // Asks for on-screen cards (your-turn, in-progress, or any card the live board still shows) stay; done, gone, and
  // finished PR threads wait for Show done or /__ab/pr-detail.
  const askKeys = new Set([...onScreenKeys, ...[...kept].map((id) => `decision:${id}`)]);
  return {
    ...b,
    glance: { ...g, ...(Array.isArray(g.others) ? { others: slim(g.others) } : {}), ...(Array.isArray(g.mine) ? { mine: slim(g.mine) } : {}) },
    decisions: decisions.map((d) => (openIds.has(String(d.id)) ? withAlreadyDecided(d, all, kept) : d)),
    ...(Array.isArray(b.asks) ? { asks: b.asks.filter((a: Json) => askKeys.has(String(a.item_key))) } : {}),
    ...(b.details ? { details } : {}),
    ...(Array.isArray(b.reviews) ? { reviews: feedKnown ? b.reviews.filter((r: Json) => prs.has(`${r.repo}/${r.pr}`)) : b.reviews } : {}),
    done_summary: { total: hidden.length, by_bot: byBot },
    ...(watcherDownOf(b, now) ? { watcher_down: watcherDownOf(b, now) } : {}),
  };
}

/** One page of the done topics left out of the default board, newest activity first, with everything they need to render. */
export function doneView(b: Json, o: { bot?: string; offset?: number; limit?: number } = {}): Json {
  const { decisions: all, hidden } = splitBoard(b);
  const list = hidden.filter((t) => !o.bot || (t.raisedBy ?? UNKNOWN_BOT) === o.bot).sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : x.key < y.key ? -1 : 1));
  const offset = Math.max(0, o.offset ?? 0);
  const limit = Math.min(200, Math.max(1, o.limit ?? 20));
  const page = list.slice(offset, offset + limit);
  const keys = new Set(page.flatMap((t) => [t.key, ...t.keys]));
  return {
    total: list.length, offset, limit, has_more: offset + page.length < list.length,
    topics: page.map((t) => t.key),
    decisions: all.filter((d) => keys.has(`decision:${d.id}`)),
    asks: arr(b.asks).filter((a) => keys.has(String(a.item_key))),
    details: Object.fromEntries(Object.entries((b.details ?? {}) as Json).filter(([k]) => keys.has(k))),
  };
}

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');

/** Remembers the last few boards it sent (as hashes only) so ?since=<rev> can answer with just the change. */
export function boardDeltas(keep = 32) {
  const sent = new Map<string, ReturnType<typeof fingerprint>>();
  return (view: Json, since?: string | null): Json => {
    const probe = flattenBoard(view, '');
    const print = fingerprint(probe, sha1);
    const rev = sha1([...print.order].concat([...print.parts]).map(([k, h]) => `${k}=${h}`).join('\n'));
    const flat = { ...probe, version: rev };
    sent.delete(rev);
    sent.set(rev, print);
    while (sent.size > keep) sent.delete(sent.keys().next().value!);
    const prev = since ? sent.get(since) : undefined;
    if (since && prev && since !== rev) return { ...diffBoard(prev, since, flat, print), rev };
    if (since && since === rev) return { delta: true, since, version: rev, order: {}, set: {}, drop: [], rev };
    return { ...view, rev };
  };
}

/** The description, open review comments, asks and thread of one PR row, by its link. */
export function prDetail(b: Json, link: string): Json | null {
  const g = b.glance ?? {};
  const row = [...arr(g.others), ...arr(g.mine)].find((p) => p.link === link);
  if (!row) return null;
  const path = prPath(row.link) ?? (row.repo && row.number ? `${row.repo}/${row.number}` : '');
  const keys = path ? [`pr:${path}`, `mypr:${path}`] : [];
  const details = Object.fromEntries(keys.flatMap((k) => (b.details?.[k] ? [[k, b.details[k]]] : [])));
  return {
    link,
    body: row.body ?? '',
    unresolved: Array.isArray(row.unresolved) ? row.unresolved : [],
    asks: arr(b.asks).filter((a) => keys.includes(String(a.item_key))),
    details,
  };
}
