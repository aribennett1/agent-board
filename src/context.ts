import { createHash } from 'node:crypto';
import { postableBody } from './comment-context.ts';
import { QUIET_SWAP_AUTHOR, quietSwapText } from './quiet-swap.ts';
import { isBoardBot, raisedByOf, type BoardBot } from '../ui/src/raisedBy.ts';
import { isRevise, isReviseAsk, noteOf } from './card-lifecycle.ts';
import { ACT_HEADER, FYI_HEADER, wakeOf } from './wake-kind.ts';

// The compact, bot-facing view of the board: `ab context --bot <name>`. Pure functions over the board document, so
// they are tested without a server. The UI never uses this; it still gets the whole board.

type Json = Record<string, any>;

export const DEFAULTS = { last: 5, clip: 240, asks: 8, askDays: 3 } as const;

export type ContextOptions = {
  bot: BoardBot;
  now: Date;
  timeZone?: string;
  /** Complete view: every card, whole threads, unclipped text, every ask. */
  full?: boolean;
  last?: number;
  clip?: number;
  asks?: number;
  /** The caller's own open test (ab.mjs `isOpen`), so this file never drifts from it. */
  isOpen: (d: Json) => boolean;
  /** Ask ids already read by a bot (ab read / reply / answer ran on the item after the ask). */
  isRead?: (ask: Json) => boolean;
};

export function clip(text: unknown, max: number): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/** Clip length without flattening newlines, for words Eric typed. */
export function clipKeepLines(text: unknown, max: number): string {
  const s = String(text ?? '').replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1)).replace(/\s+$/, '')}…`;
}

const indentLines = (s: string, pad = '    ') => s.replace(/\n/g, `\n${pad}`);

/** "3:02 PM" for today, "Nov 25 3:02 PM" otherwise, in the board's zone. */
export function stamp(iso: unknown, now: Date, timeZone = 'America/New_York'): string {
  const t = new Date(String(iso ?? ''));
  if (Number.isNaN(t.getTime())) return '?';
  const day = (d: Date) => d.toLocaleDateString('en-US', { timeZone });
  const time = t.toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
  return day(t) === day(now) ? time : `${t.toLocaleDateString('en-US', { timeZone, month: 'short', day: 'numeric' })} ${time}`;
}

const keyOfCard = (id: string) => `decision:${id}`;

/** The plain instruction every revise note carries, in ab context and the wake payload. */
export const REVISE_INSTRUCTION = "REVISE THE DRAFT, DON'T SEND. Post nothing. Rewrite the draft from Eric's note and re-raise the same card id with the new text; he will then Send, Don't send, or leave another note.";

/** What Eric said in an ask, as a bot reads it. A revise note is labeled so it can never be taken as a Send. */
const askWords = (a: Json, words: string) => (isReviseAsk(a) ? `Revise the draft, don't send. His note: ${words}` : words);

/** Who an ask from the person was meant for: the bot they picked, else the card's author, else QA for review answers. */
export function askTarget(a: Json, cards: Json[], details: Json | undefined): BoardBot | undefined {
  if (isBoardBot(a.to_bot)) return a.to_bot;
  const id = typeof a.item_key === 'string' && a.item_key.startsWith('decision:') ? a.item_key.slice('decision:'.length) : undefined;
  const card = id ? cards.find((d) => d.id === id) : undefined;
  if (card) return raisedByOf(card, details);
  if (a.kind === 'review') return 'QA';
  return undefined;
}

type Line = { at: string; who: string; text: string; fresh?: boolean };

function threadLines(board: Json, key: string, opts: { clip: number; full: boolean; isRead?: (ask: Json) => boolean }): Line[] {
  const lines: Line[] = [];
  for (const t of board.details?.[key]?.thread ?? []) {
    const q = t.question;
    const parts = [t.text ? String(t.text) : '', q && !q.superseded_by ? `ASKS: ${q.text} [${(q.options ?? []).map((o: Json) => `${o.id}=${o.label}`).join(' | ')}]` : ''].filter(Boolean);
    if (parts.length) lines.push({ at: String(t.at ?? ''), who: 'bot', text: opts.full ? parts.join(' ') : clip(parts.join(' '), opts.clip) });
  }
  for (const a of board.asks ?? []) {
    if (a.item_key === key) lines.push({ at: String(a.at ?? ''), who: 'Eric', text: askWords(a, opts.full ? String(a.text ?? '') : clipKeepLines(a.text, opts.clip)), fresh: !!opts.isRead && !opts.isRead(a) });
  }
  return lines.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
}

function renderThread(lines: Line[], o: ContextOptions, last: number, more: string): string[] {
  if (!lines.length) return [];
  // A message he sent that the bot has not read is never cut off by the "last N" window.
  const shown = o.full ? lines : lines.filter((l, i) => l.fresh || i >= lines.length - last);
  const out = shown.map((l) => `    ${stamp(l.at, o.now, o.timeZone)} ${l.fresh ? 'NEW ' : ''}${l.who}: ${indentLines(l.text)}`);
  if (shown.length < lines.length) out.unshift(`    (+${lines.length - shown.length} earlier, see ${more})`);
  return out;
}

/** One card block: the header line, its question, options, answer and thread. Shared by the board view and `--card <id>`. */
function renderCard(board: Json, d: Json, o: ContextOptions, cut: { clipN: number; last: number }): string[] {
  const { clipN, last } = cut;
  const out: string[] = [];
  const text = (s: unknown, n = clipN) => (o.full ? String(s ?? '') : clip(s, n));
  const words = (s: unknown, n = clipN) => indentLines(o.full ? String(s ?? '') : clipKeepLines(s, n));
  const closed = !o.isOpen(d);
  out.push(`• ${d.id} [${d.priority ?? 'medium'}${d.tier ? ' ' + d.tier : ''}${closed ? ', closed' : ''}] ${text(d.title, 80)}${d.group ? ` (${d.group})` : ''} raised ${stamp(d.created_at, o.now, o.timeZone)}`);
  if (o.full && d.context) out.push(`    Context: ${d.context}`);
  out.push(`    Q: ${text(d.question)}`);
  if (Array.isArray(d.options) && d.options.length) out.push(`    Options: ${d.options.map((x: Json) => `${x.id}=${x.label}`).join(' | ')}`);
  // A card-level note parked with the bot comes only from a revise note (src/card-lifecycle.ts): it is the bot's move.
  const parked = d.answer ? undefined : noteOf(d);
  if (parked) {
    out.push(`    REVISE REQUESTED (${stamp(parked.at, o.now, o.timeZone)}): ${REVISE_INSTRUCTION}`);
    out.push(`    His note (verbatim): ${indentLines(String(parked.note))}`);
    if (typeof d.slack?.text === 'string') out.push(`    Current draft: ${words(d.slack.text, 600)}`);
  }
  if (d.answer) out.push(`    Answer: ${words(d.answer.custom_text ?? (Array.isArray(d.answer.answer_label) ? d.answer.answer_label.join(', ') : d.answer.answer_label))} (${stamp(d.answer.answered_at, o.now, o.timeZone)})`);
  out.push(...renderThread(threadLines(board, keyOfCard(d.id), { clip: clipN, full: !!o.full, isRead: o.isRead }), o, last, `ab context --bot ${o.bot} --card ${d.id}`));
  return out;
}

export type BotContext = { text: string; open: number; asks: number; /** Item keys whose messages from Eric this view showed. */ read_keys: string[] };

/**
 * The `ab context --bot <name>` text for o.bot: its open cards (every card it raised with o.full), each with question, options, parked
 * revise note, answer and the last o.last thread lines (unread messages from Eric are always shown), then Eric's latest messages to it
 * that are not on those cards (unread first, then read ones from the last 3 days, up to o.asks). Text is clipped to o.clip unless
 * o.full. Returns the text, the open-card and shown-message counts, and read_keys (the item keys whose messages it showed). Pure.
 *
 * @example
 * ```ts
 * import { buildContext } from './context.ts'
 * const c = buildContext({ decisions: [{ id: 'qa-x', title: 'Vendor', question: 'Which?', raised_by: 'QA' }], asks: [] },
 *   { bot: 'QA', now: new Date('2026-12-01T15:00:00Z'), isOpen: () => true })
 * assert.equal(c.open, 1)
 * assert.deepEqual(c.read_keys, ['decision:qa-x'])
 * assert.match(c.text, /OPEN CARDS \(1\)\n• qa-x \[medium\] Vendor/)
 * ```
 */
export function buildContext(board: Json, o: ContextOptions): BotContext {
  const last = o.last ?? DEFAULTS.last;
  const clipN = o.clip ?? DEFAULTS.clip;
  const maxAsks = o.asks ?? DEFAULTS.asks;
  const cards: Json[] = Array.isArray(board.decisions) ? board.decisions : [];
  const asks: Json[] = Array.isArray(board.asks) ? board.asks : [];
  const mine = cards.filter((d) => raisedByOf(d, board.details) === o.bot);
  const open = mine.filter((d) => o.isOpen(d));
  const shown = o.full ? mine : open;
  const words = (s: unknown, n = clipN) => indentLines(o.full ? String(s ?? '') : clipKeepLines(s, n));
  const out: string[] = [`ab context for ${o.bot} (${stamp(o.now.toISOString(), o.now, o.timeZone)} ET${o.full ? ', full' : ''}). This is your only record of conversations with Eric.`];

  out.push('', `OPEN CARDS (${open.length})${o.full ? ` + ${mine.length - open.length} closed` : ''}`);
  if (!shown.length) out.push('  none');
  const cardKeys = new Set(shown.map((d) => keyOfCard(d.id)));
  for (const d of shown) out.push(...renderCard(board, d, o, { clipN, last }));

  // Eric's messages to this bot that are not on one of its open cards: answers to closed cards, notes on tickets and PRs.
  const cutoff = o.now.getTime() - DEFAULTS.askDays * 86_400_000;
  const mineAsks = asks
    .filter((a) => !cardKeys.has(String(a.item_key)) && askTarget(a, cards, board.details) === o.bot)
    .sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
  const unread = mineAsks.filter((a) => o.isRead && !o.isRead(a));
  const readRecent = mineAsks.filter((a) => !unread.includes(a) && (o.full || new Date(a.at).getTime() >= cutoff));
  const picked = o.full ? mineAsks : [...unread, ...readRecent.slice(0, Math.max(0, maxAsks - unread.length))];
  out.push('', `ERIC'S LATEST MESSAGES TO YOU (${picked.length}${picked.length < mineAsks.length ? ` of ${mineAsks.length}; older: ab decisions --terms "..." or --asks N` : ''})`);
  if (!picked.length) out.push('  none');
  for (const a of picked) {
    const isNew = unread.includes(a);
    out.push(`• ${isNew ? 'NEW ' : ''}${stamp(a.at, o.now, o.timeZone)} on ${a.item_key}${a.label && a.label !== a.item_key ? ` "${clip(a.label, 60)}"` : ''} [${a.kind}]: ${askWords(a, words(a.text, 400))}`);
    const th = threadLines(board, String(a.item_key), { clip: clipN, full: !!o.full, isRead: o.isRead }).filter((l) => !(l.who === 'Eric' && l.at === a.at));
    if (isNew || o.full) out.push(...renderThread(th, o, 2, `ab context --bot ${o.bot} --asks ${mineAsks.length}`));
  }
  return { text: out.join('\n'), open: open.length, asks: picked.length, read_keys: [...new Set([...cardKeys, ...picked.map((a) => String(a.item_key))])] };
}

/**
 * One card in full (context, every thread message, unclipped), any bot's: the on-demand detail behind a clipped view.
 * The first line names the card, the time (ET) and who raised it. Read-only.
 *
 * @example
 * ```ts
 * import { cardDetail } from './context.ts'
 * const d = { id: 'd1', raised_by: 'Engineer', title: 'Merge it?', question: 'Merge #12?', options: [{ label: 'Yes' }] }
 * const out = cardDetail({ decisions: [d], details: {}, asks: [] }, d, { bot: 'Engineer', now: new Date('2026-12-01T15:00:00Z'), isOpen: () => true })
 * assert.match(out.split('\n')[0], /^ab context --card d1 \(.+ ET\), raised by Engineer\.$/)
 * ```
 */
export function cardDetail(board: Json, d: Json, o: ContextOptions): string {
  const full = { ...o, full: true };
  return [`ab context --card ${d.id} (${stamp(o.now.toISOString(), o.now, o.timeZone)} ET), raised by ${raisedByOf(d, board.details) ?? 'unknown'}.`, '', ...renderCard(board, d, full, { clipN: DEFAULTS.clip, last: DEFAULTS.last })].join('\n');
}

// Every ab context response is bounded: it is cut into pages of at most PAGE_BYTES (UTF-8), on line boundaries where it can,
// and nothing is dropped: each page names the next one. Callers print one page.
export const PAGE_BYTES = 24_000;
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

/**
 * Cuts text into pages of at most max UTF-8 bytes, on line boundaries; a single line longer than a page is cut by code points.
 * Nothing is dropped. Always returns at least one page (['']). It adds no "next page" pointer: the caller does.
 *
 * @example
 * ```ts
 * import { paginate } from './context.ts'
 * assert.deepEqual(paginate('a\nb\nc', 4), ['a\nb', 'c'])
 * assert.deepEqual(paginate(''), [''])
 * ```
 */
export function paginate(text: string, max = PAGE_BYTES): string[] {
  const pages: string[] = [];
  let cur: string[] = [];
  let size = 0;
  const flush = () => { if (cur.length) pages.push(cur.join('\n')); cur = []; size = 0; };
  const pieces: string[] = [];
  for (const line of text.split('\n')) {
    if (bytes(line) < max) { pieces.push(line); continue; }
    // One line longer than a page: cut it by code points, so a chunk never splits a character.
    let chunk = '';
    let n = 0;
    for (const ch of line) {
      const c = bytes(ch);
      if (n + c >= max) { pieces.push(chunk); chunk = ''; n = 0; }
      chunk += ch;
      n += c;
    }
    if (chunk) pieces.push(chunk);
  }
  for (const p of pieces) {
    const b = bytes(p) + 1;
    if (size + b > max) flush();
    cur.push(p);
    size += b;
  }
  flush();
  return pages.length ? pages : [''];
}

/**
 * A short stable id of what a view says, for `--since <rev>`. The time stamp in the first line and NEW marks (which
 * reading itself clears) do not count, so the rev only moves when the board says something different. Without --since a
 * call always prints the data: a fresh session or a reset context never gets "unchanged".
 * Returns "r" plus the first 10 hex chars of a SHA-256.
 *
 * @example
 * ```ts
 * import { contextRev } from './context.ts'
 * const a = contextRev('ab context (Dec 1, 10:00 AM ET)\n• NEW card d1')
 * assert.match(a, /^r[0-9a-f]{10}$/)
 * assert.equal(contextRev('ab context (Dec 1, 10:05 AM ET)\n• card d1'), a) // header and NEW marks do not count
 * assert.notEqual(contextRev('ab context (Dec 1, 10:05 AM ET)\n• card d2'), a)
 * ```
 */
export function contextRev(text: string): string {
  const body = text.split('\n').slice(1).join('\n').replace(/\bNEW /g, '');
  return 'r' + createHash('sha256').update(body).digest('hex').slice(0, 10);
}

// What a bot's wake webhook carries: the answer and the card it is about, never a whole thread. The bot reads the rest
// with `ab context --bot <name>`. Unknown events and fields pass through untouched in shape, only clipped.
const KEEP: Record<string, string[]> = {
  'decision.answered': ['event', 'decision_id', 'card_ref', 'question', 'answer', 'answer_label', 'custom_text', 'action', 'text', 'answered_at', 'post_failed', 'to_bot'],
  'item.message': ['event', 'message_id', 'item_id', 'item_section', 'item_title', 'item_link', 'text', 'sent_at', 'to_bot'],
  'decision.clarify': ['event', 'decision_id', 'question', 'clicked_at', 'to_bot'],
  'decision.not_relevant': ['event', 'decision_id', 'question', 'cleared_at', 'to_bot'],
  'review.answer': ['event', 'decision_id', 'card_id', 'finding', 'repo', 'pr', 'pr_link', 'comment_id', 'action', 'text', 'edited', 'severity', 'path', 'line', 'body', 'answered_at', 'auto_post_failed', 'to_bot'],
  'pr.attention': ['event', 'pr', 'link', 'agent_id', 'repo', 'title', 'ticket', 'head_sha', 'review_state', 'changes_requested_by', 'failing_checks', 'threads', 'reasons', 'instruction', 'read_more', 'to_bot'],
};
const PAYLOAD_CLIP = 600;

/**
 * A wake payload slimmed for the bot's webhook. For a known event (decision.answered, item.message, decision.clarify,
 * decision.not_relevant, review.answer, pr.attention) only its listed fields plus wake and items are kept, strings clipped to 600 chars
 * (Eric's text, custom_text, body and answer_label are never clipped); a review.answer body loses its context story (and gets QA's quiet
 * swap); a revise note gets REVISE_INSTRUCTION; read_more names `ab context --bot <bot>` when bot is given. An unknown event passes
 * through whole with wake added. Pure.
 *
 * @example
 * ```ts
 * import { slimPayload } from './context.ts'
 * const out = slimPayload({ event: 'item.message', item_id: 'ROWS-1', text: 'hi', extra: 1 }, 'QA')
 * assert.equal(out.text, 'hi')
 * assert.equal(out.extra, undefined)
 * assert.equal(out.read_more, 'ab context --bot QA')
 * ```
 */
export function slimPayload(p: Json, bot: BoardBot | null): Json {
  const keep = KEEP[String(p.event)];
  // Every event carries wake ('act' | 'fyi') and its items (src/wake-kind.ts), whatever else it keeps.
  if (!keep) return { ...p, wake: p.wake ?? wakeOf(p) };
  const out: Json = {};
  for (const k of [...keep, 'wake', 'items']) {
    if (p[k] === undefined) continue;
    out[k] = typeof p[k] === 'string' && k !== 'text' && k !== 'custom_text' && k !== 'body' && k !== 'answer_label' ? clip(p[k], PAYLOAD_CLIP) : p[k];
  }
  // The drafted body is all that gets posted: a leading context story for Eric is cut off here too.
  if (p.event === 'review.answer' && typeof out.body === 'string') out.body = bot === QUIET_SWAP_AUTHOR ? quietSwapText(postableBody(out.body)) : postableBody(out.body);
  // A revise note: his words stay verbatim in text; the instruction says plainly this is not a Send.
  // The act header and its item lines (src/wake-kind.ts) start the instruction an answer wake carries: the board's own text, never Eric's words.
  const head = typeof p.instruction === 'string' && (p.instruction.startsWith(ACT_HEADER) || p.instruction.startsWith(FYI_HEADER)) ? p.instruction : null;
  if (isRevise(p)) out.instruction = head ? `${head}\n\n${REVISE_INSTRUCTION}` : REVISE_INSTRUCTION;
  else if (head) out.instruction = head;
  if (out.wake === undefined) out.wake = wakeOf(p);
  if (bot) out.read_more = `ab context --bot ${bot}`;
  return out;
}
