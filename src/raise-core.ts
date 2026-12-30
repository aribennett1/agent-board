import type { DatabaseSync } from 'node:sqlite';
import { fixReplyError } from './fix-claim.ts';
import { cardStale } from './ui-modules.ts';
import { cardNamesComment, PRC_ID } from './pr-comment-card.ts';
import { prcThreadOf } from './comment-ids.ts';
import { clearedByNote, githubDraftOf, isPrCommentPlaceholder, isUndoPassCard, reraise, retireAnswerAsks, sentOut, sentOutReason, TERMINAL_TAIL, UNDO_PASS_YES } from './card-lifecycle.ts';
import { applyCodeFences } from './code-fences.ts';
import { contextInBodyError, missingContextError } from './comment-context.ts';
import { carryDeclined, declinedForPr } from './declined.ts';
import { carryPendingBot, findingNumber } from './finding-notes.ts';
import { QUIET_SWAP_AUTHOR, applyQuietSwap, quietSwapText } from './quiet-swap.ts';
import { findingKeyError, replyThreadError } from './reply-target.ts';
import { hiddenPendingRows, hydrateRows, rowVisibilityLabel, storeRows, type HiddenRow } from './review-rows.ts';
import { writeDecision } from './review-decline.ts';
import { isSlackDraft, misplacedSlackDraftError, normalizeSlack, slackDraftError } from './slack-draft.ts';
import { cardTicketLinkError, linkCardRefs } from './ticket-links.ts';
import { logEvent } from './ticket-events.ts';
import { tx } from './board.ts';
import { dismissNoticesOfClosedCards } from './notices.ts';
import { raisedByFromId } from '../ui/src/raisedBy.ts';

// ONE implementation of a card raise: the field rules, the normalisation and the board-document write. `ab raise` / `ab assistant` /
// `ab slack-draft` (bin/ab.mjs) and the cards the SCRIPT writes (the stuck-item card in src/rewake.ts, the placeholder card in
// src/pr-comment-card.ts, through src/card-write.ts) all go through lintRaise() + writeRaise(), so a script card passes exactly the lint a bot's
// card does: title / context / question / what_happens_after shape, ticket and PR links, code fences, quiet swap, id prefix, group + link rules,
// tombstone / archive refusal, the shared reraise() lifecycle, created_at / updated_at / reraised_at stamps, then one ui_log row (writeLog).
//
// Concurrency: writeRaise reads the board document, changes it and writes it back inside ONE `BEGIN IMMEDIATE` transaction (tx in src/board.ts) on SQL
// storage, so a script card from the server and an `ab raise` in its own process queue on SQLite's write lock and never overwrite each other. (File
// mode, kept for the UI's own tests, has no transaction: the CLI's lock file covers it.)
// What stays CLI-only: parsing argv / JSON, --video, the file lock, the NOT POSTED read-back and the wait for the live server.

type Json = Record<string, any>;

/** A refused raise: the exit code `ab` uses, a stable rule id (telemetry meta.rule) and the message (without the "ab: " prefix). */
export type Fail = { ok: false; code: number; rule?: string; msg: string };
export type RaiseOk = { ok: true; d: Json; stored: Json; created: boolean; unreadAnswers: { id: string; at: string; text: string }[]; updated_at: string };

/** Where the board document lives. SQL mode: sqlBoardIO(db). File mode: built by bin/ab.mjs. */
export type BoardIO = {
  /** Runs fn as one atomic read-modify-write; a result with ok:false (or a throw) rolls it back. */
  tx<T extends { ok: boolean }>(fn: () => T): T;
  load(): { b: Json } | { error: string };
  /** Stores the board (stamps updated_at, folds review rows); returns updated_at. Throws when it cannot write. */
  save(b: Json): string;
  isCleared(id: string): boolean;
  archived(id: string): boolean;
  itemReadAt(itemKey: string): string;
  cardKnown(b: Json, id: string): boolean;
};

const refuse = (rule: string | undefined, msg: string, code = 2): Fail => ({ ok: false, code, ...(rule ? { rule } : {}), msg });

// ---- field rules (moved verbatim from bin/ab.mjs; ab lint / check use them too) ----
export const BOARD_BOTS = new Set(["Planner", "QA", "Engineer", "dr eggbot", "Grok Bot"]);
// Who wrote a card or a thread reply is never left blank (Eric, Dec 10 2026 11:49 AM ET: "We should programmatically prevent a card from
// not having which bot it came from"). It is filled, not asked for: the caller's AGENT_BOT (which --bot sets), else the bot the card id's
// prefix names. Only a write where neither says is refused (no_bot), and the DB write boundary (sqlBoardIO.save) holds the same line.
/**
 * The caller's bot: env.AGENT_BOT (which `ab --bot` sets), trimmed, when it is one of BOARD_BOTS; else undefined.
 *
 * @example
 * ```ts
 * import { callerBot } from './raise-core.ts'
 * assert.equal(callerBot({ AGENT_BOT: ' QA ' }), 'QA')
 * assert.equal(callerBot({ AGENT_BOT: 'Bob' }), undefined)
 * ```
 */
export const callerBot = (env: Record<string, string | undefined> = process.env): string | undefined => {
  const b = env.AGENT_BOT?.trim();
  return b && BOARD_BOTS.has(b) ? b : undefined;
};
/**
 * Sets d.raised_by when it is undefined: the id's bot prefix, else the caller's bot (AGENT_BOT). Mutates d. A re-raise keeps its
 * stored author because writeRaise copies it in before calling this.
 *
 * @example
 * ```ts
 * import { fillAuthor } from './raise-core.ts'
 * const d: any = { id: 'qa-pr-12-ready' }
 * fillAuthor(d)
 * assert.equal(d.raised_by, 'QA')
 * ```
 */
export function fillAuthor(d: Json): void {
  const by = authorOf(d);
  if (d.raised_by === undefined && by) d.raised_by = by;
}
/** The bot a card is from: its raised_by, else the id's bot prefix, else the caller's bot. */
export const authorOf = (d: Json): string | undefined => (typeof d.raised_by === 'string' ? d.raised_by : undefined) ?? raisedByFromId(d.id) ?? callerBot();
/**
 * The bot a thread on detail key `key` belongs to when the key itself says: for decision:<id>, the card's stored raised_by, else the
 * id's bot prefix. undefined for any other key.
 *
 * @example
 * ```ts
 * import { botOfKey } from './raise-core.ts'
 * assert.equal(botOfKey({ decisions: [{ id: 'x-1', raised_by: 'Engineer' }] }, 'decision:x-1'), 'Engineer')
 * assert.equal(botOfKey({}, 'decision:planner-rows-1'), 'Planner')
 * assert.equal(botOfKey({}, 'pr:rows-backend/12'), undefined)
 * ```
 */
export function botOfKey(b: Json, key: string): string | undefined {
  const id = /^decision:(.+)$/.exec(key)?.[1];
  if (!id) return undefined;
  const d = (b.decisions ?? []).find((x: Json) => x?.id === id);
  return (d && BOARD_BOTS.has(d.raised_by) ? d.raised_by : undefined) ?? raisedByFromId(id);
}
/**
 * The one bot the board woke for detail key `key` (wake_targets), else undefined: a prc: / chk: thread is that bot's (Dec 10 2026 11:46 AM ET).
 * Read only; undefined too when several bots were woken or the table cannot be read.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { wokenBotOf } from './raise-core.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec('CREATE TABLE wake_targets (bot TEXT, item_key TEXT)')
 * db.prepare('INSERT INTO wake_targets VALUES (?, ?)').run('QA', 'prc:rows-backend/12:34')
 * assert.equal(wokenBotOf(db, 'prc:rows-backend/12:34'), 'QA')
 * assert.equal(wokenBotOf(db, 'prc:rows-backend/12:99'), undefined)
 * ```
 */
export function wokenBotOf(db: DatabaseSync, key: string): string | undefined {
  try {
    const bots = (db.prepare('SELECT DISTINCT bot FROM wake_targets WHERE item_key = ?').all(key) as { bot: string }[]).map((r) => r.bot).filter((b) => BOARD_BOTS.has(b));
    return bots.length === 1 ? bots[0] : undefined;
  } catch { return undefined; }
}
export class NoAuthorError extends Error {}
/** The write boundary: every card and every bot thread entry carries its bot. Fills what the id or key says; a NEW card or entry that
 *  names no bot and has no bot id makes the whole write fail (nothing is stored). Old rows are left as they are. */
export function stampAuthors(b: Json, prevJson: () => string | undefined): void {
  const missing: Json[] = [];
  for (const d of b.decisions ?? []) {
    if (!d || BOARD_BOTS.has(d.raised_by)) continue;
    const by = raisedByFromId(d.id);
    if (by) d.raised_by = by; else missing.push(d);
  }
  const loose: [string, Json][] = [];
  for (const [k, det] of Object.entries((b.details ?? {}) as Record<string, Json>)) {
    for (const e of Array.isArray(det?.thread) ? det.thread : []) {
      if (e?.from !== 'bot' || BOARD_BOTS.has(e.bot)) continue;
      const by = botOfKey(b, k);
      if (by) e.bot = by; else loose.push([k, e]);
    }
  }
  if (!missing.length && !loose.length) return;
  let prev: Json = {};
  try { prev = JSON.parse(prevJson() ?? '{}'); } catch { /* an unreadable old row: everything counts as new */ }
  const oldIds = new Set((prev.decisions ?? []).map((d: Json) => d?.id));
  const newCard = missing.find((d) => !oldIds.has(d.id));
  if (newCard) throw new NoAuthorError('raised_by: card ' + String(newCard.id) + ' names no bot. Pass --bot <' + [...BOARD_BOTS].join('|') + '> (or set AGENT_BOT); nothing was written');
  const newEntry = loose.find(([k, e]) => !((prev.details?.[k]?.thread ?? []) as Json[]).some((o) => o?.at === e.at && o?.from === 'bot'));
  if (newEntry) throw new NoAuthorError('bot: the reply on ' + newEntry[0] + ' names no bot. Pass --bot <' + [...BOARD_BOTS].join('|') + '> (or set AGENT_BOT); nothing was written');
}
/** The top-level card fields a raise may carry: ab raise refuses any other key as unknown_field (a video goes through --video, never the JSON). */
export const ALLOWED = new Set(["id", "title", "card_ref", "context", "question", "what_happens_after", "details", "options", "multiSelect", "allowCustom", "priority", "pinned", "created_at", "section", "rule", "seen", "proposed_fix", "bot", "fixes", "svg", "tier", "estimate", "unblocks", "sha", "group", "glance", "joke", "recommendation", "draft", "superseded_by", "stale_reason", "severity", "answers_comment", "post_text", "current_text", "post_comments", "already_decided", "raised_by", "kind", "slack", "repeat_of", "fix_sha", "undo_pass"]);
// Priority: missing (or anything else in a hand-edited file) means medium.
export const PRIORITIES = ["high", "medium", "low"];
/**
 * True for "high", "medium" or "low".
 *
 * @example
 * ```ts
 * import { isPriority } from './raise-core.ts'
 * assert.equal(isPriority('high'), true)
 * assert.equal(isPriority('urgent'), false)
 * ```
 */
export const isPriority = (v: any) => typeof v === "string" && PRIORITIES.includes(v);
/**
 * A card's priority: its priority field when valid, else "medium".
 *
 * @example
 * ```ts
 * import { priorityOf } from './raise-core.ts'
 * assert.equal(priorityOf({ priority: 'low' }), 'low')
 * assert.equal(priorityOf({ priority: 'urgent' }), 'medium')
 * ```
 */
export const priorityOf = (d: any) => (isPriority(d.priority) ? d.priority : "medium");

// Plain-words rules, shared by raise and lint. Each check returns an error that names the field, or null.
// Ids say nothing on their own: URLs, ABC-1234, #123.
export const IDS = /https?:\/\/\S+|\b[A-Za-z]+-\d+\b|#\d+/g;
/**
 * The plain words of a string, with ids (URLs, ABC-1234, #123) removed first. s must be a string (throws otherwise).
 *
 * @example
 * ```ts
 * import { words } from './raise-core.ts'
 * assert.deepEqual(words('Fix ROWS-12 in #3 now'), ['Fix', 'in', 'now'])
 * ```
 */
export const words = (s: any) => s.replace(IDS, " ").match(/\p{L}+/gu) || [];
export const EXAMPLE = "the Q3 vendor contract";
export const THING = "ticket|tickets|pr|prs|pull\\s+request|issue|card|bug|fix|change|branch|item|one";
export const NEXT = "is|are|was|were|be|been|should|will|would|can|could|go|get|stay|need|needs|has|have|do|does";
export const VAGUE = [
  // "the ticket?", "Should the PR be merged?"
  new RegExp(`\\b(?:the|this|that|these|those)\\s+(?:${THING})(?=\\s*$|\\s*[?.!,;:]|\\s+(?:${NEXT})\\b)`, "i"),
  /\bit\b/i,                                    // "Send it back to the vendor?"
  /\b(?:this|that)(?=\s*$|\s*[?.!,;:])/i,       // "Ship that?"
];
// A paragraph is a blank-line-separated block, or one bullet in a list. ~3 lines at card width.
export const PARA_MAX = 280;
export const CONTEXT_MAX = 800; // same ceiling as SAY_MAX
export const TITLE_MAX = 60;
export const CONTEXT_MIN_WORDS = 6;
export const SAY_MIN_WORDS = 3;
export const AFTER_MIN_WORDS = 4;
export const GLANCE_SUMMARY_MAX = 160;
export const GLANCE_SUMMARY_MIN_WORDS = 4;
export const QUESTION_CONTEXT_MAX = 700;
export const VIDEO_MAX_MB = 200;
// Length as Eric reads it: a markdown link counts as its label, not its URL. The board itself turns bare #2127 / ROWS-5266
// into links, so counting URLs refused a 249-byte QA say as a 399-char paragraph (Dec 2 2026 3:09 PM ET).
/**
 * Length as Eric reads it: a markdown link to an http(s)/mailto URL counts as its label only. null/undefined count as 0.
 *
 * @example
 * ```ts
 * import { visibleLen } from './raise-core.ts'
 * assert.equal(visibleLen('[PR](https://github.com/x/y/pull/1) ok'), 5)
 * assert.equal(visibleLen(null), 0)
 * ```
 */
export function visibleLen(s: any): number {
  return String(s ?? '').replace(/\[([^\]\n]*)\]\((?:https?:\/\/|mailto:)[^)\s]*\)/g, '$1').length;
}
export function paragraphsOf(text: any) {
  const chunks = [];
  for (const block of String(text).split(/\n\s*\n/)) {
    const lines = block.split(/\n/);
    const items = [];
    let allList = true;
    for (const line of lines) {
      const m = line.match(/^\s*(?:[-*]|\d+\.)\s+(.+)$/);
      if (m) items.push(m[1].trim());
      else if (line.trim()) allList = false;
    }
    if (allList && items.length) chunks.push(...items);
    else if (block.trim()) chunks.push(block.trim());
  }
  return chunks;
}
// Splits an over-long prose paragraph at sentence ends into paragraphs of PARA_MAX or fewer, instead of refusing the raise
// (Engineer's raise was refused for a 315-char context paragraph, Dec 1 2026). A block that mixes a lead-in line with
// bullets is split into its prose and list parts, and an over-long bullet becomes several bullets at sentence ends
// (Engineer say refused for a 284-char paragraph, Dec 1 2026 7:45 PM ET). Code fences and one over-long sentence are left alone.
const LIST_ITEM = /^(\s*)([-*]|\d+\.)\s+(.*)$/;
// A sentence may end inside a closing quote or bracket: ...a past date." It ... (Engineer say refused for 290 chars, Dec 2 2026 10:21 AM ET).
// One sentence longer than PARA_MAX is split at its clause breaks (after "; " or ": ", before " — " or " – ") so the raise is not
// refused for it: 25 long-paragraph refusals on Dec 10 2026, and Engineer's engineer-prc-2103-4877739889 card was blocked after two
// tries at one 352-char sentence (3:50 PM ET). Nothing is dropped: the text read in order is unchanged. Breaks inside `code`,
// [link text](url) or (brackets) are skipped. A sentence with no clause break is still left whole (and still refused).
function clauseChunks(s: string): string[] {
  if (visibleLen(s) <= PARA_MAX) return [s];
  const parts: string[] = [];
  let depth = 0, code = false, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '`') code = !code;
    if (code) continue;
    if (c === '(' || c === '[') depth++;
    else if ((c === ')' || c === ']') && depth > 0) depth--;
    if (depth) continue;
    let cut = -1, next = -1;
    if ((c === ';' || c === ':') && s[i + 1] === ' ' && !/\d/.test(s[i - 1] ?? '')) { cut = i + 1; next = i + 2; }
    else if (c === ' ' && (s[i + 1] === '—' || s[i + 1] === '–') && s[i + 2] === ' ') { cut = i; next = i + 1; }
    if (cut > start) { parts.push(s.slice(start, cut).trim()); start = next; }
  }
  parts.push(s.slice(start).trim());
  return parts.filter(Boolean);
}
/** Joins pieces of one paragraph: blank line between prose pieces, a bare ">" line between blockquote pieces (a blank line would end the quote). */
const joinChunks = (chunks: string[]): string => chunks.join(chunks.length > 1 && chunks.every((c) => c.startsWith('> ')) ? '\n>\n' : '\n\n');

function sentenceChunks(b: string): string[] {
  // A quoted paragraph keeps its "> " on every piece: joining its lines and splitting at sentence ends used to drop the markers from the
  // later pieces, and a review-comment card then failed the blockquote check (Engineer's #2328 card, Dec 18 2026). Pieces are separated by a
  // bare ">" line by joinChunks, so the quote stays one blockquote.
  const lines = b.split('\n');
  if (/^\s{0,3}>/.test(lines[0])) {
    const inner = lines.map((l) => l.replace(/^\s{0,3}>[ \t]?/, '')).join('\n').trim();
    return sentenceChunks(inner).map((c) => '> ' + c);
  }
  // A sentence may also start lowercase, like "c1 and c2 were fixed" (QA say refused for 295 chars, Dec 2 2026 11:11 AM ET);
  // e.g./i.e./etc./vs. and single-letter initials are not sentence ends.
  const sentences = b.replace(/\s*\n\s*/g, ' ').split(/(?<!\b(?:e\.g|i\.e|etc|vs|[A-Za-z])\.)(?<=[.!?]["'”’)\]]*)\s+(?=[A-Za-z0-9*_(\[`"“])/);
  const out: string[] = [];
  let cur = '';
  for (const s of sentences.flatMap(clauseChunks)) {
    if (cur && visibleLen(cur + ' ' + s) > PARA_MAX) { out.push(cur); cur = s; }
    else cur = cur ? cur + ' ' + s : s;
  }
  if (cur) out.push(cur);
  return out;
}
// Prose next to a code fence splits too: only the fence itself is left alone. Engineer's engineer-prc-2103-4879687523 and
// -4879701717 cards were refused twice each (and blocked) for a 288-char two-sentence lead-in sitting in the same entry as a
// ```diff block, because any block holding ``` skipped the split (Dec 10 2026 4:54 PM ET). An over-long prose run is cut off
// from the fence by a blank line so it counts as its own paragraph; text with no over-long prose run is returned unchanged.
function splitBesideFences(text: string): string {
  const parts = text.split(/(```[\s\S]*?(?:```|$))/);
  if (!parts.some((p, i) => i % 2 === 0 && paragraphsOf(p).some((q) => visibleLen(q) > PARA_MAX))) return text;
  return parts.map((p, i) => (i % 2 ? p : p.trim() ? splitLongParagraphs(p.trim()) : '')).filter((p) => p !== '').join('\n\n');
}
/**
 * Splits each prose paragraph longer than PARA_MAX (280 visible chars) at sentence ends, then at clause breaks (; : — –), into
 * paragraphs that fit. Nothing is dropped or reordered. Lists split per bullet, blockquotes keep their "> ", and code fences and tables
 * are left whole. A sentence with no break is left as is (paragraphError still refuses it). Text with nothing too long comes back unchanged.
 *
 * @example
 * ```ts
 * import { splitLongParagraphs } from './raise-core.ts'
 * const a = 'A' + 'a'.repeat(199) + '.', b = 'B' + 'b'.repeat(99) + '.'
 * assert.equal(splitLongParagraphs(a + ' ' + b), a + '\n\n' + b)
 * assert.equal(splitLongParagraphs('Short.'), 'Short.')
 * ```
 */
export function splitLongParagraphs(text: string): string {
  if (text.includes('```')) return splitBesideFences(text);
  return text.split(/\n\s*\n/).map((block) => {
    const b = block.trim();
    if (visibleLen(b) <= PARA_MAX) return block;
    const lines = b.split('\n');
    // A table is left whole: only the prose lines around it split (sentenceChunks would join its rows into one line).
    if (lines.some((l) => TABLE_LINE.test(l))) {
      const runs: string[][] = [];
      for (const l of lines) {
        const last = runs[runs.length - 1];
        if (last && TABLE_LINE.test(last[0]) === TABLE_LINE.test(l)) last.push(l); else runs.push([l]);
      }
      return runs.map((r) => (TABLE_LINE.test(r[0]) ? r.join('\n') : splitLongParagraphs(r.join('\n')))).join('\n');
    }
    if (!lines.some((l) => LIST_ITEM.test(l))) return joinChunks(sentenceChunks(b));
    // Group into prose runs and list runs; an indented non-item line right after an item continues that item.
    const groups: { kind: 'prose' | 'list'; lines: string[] }[] = [];
    for (const line of lines) {
      const last = groups[groups.length - 1];
      if (LIST_ITEM.test(line)) {
        if (last?.kind === 'list') last.lines.push(line); else groups.push({ kind: 'list', lines: [line] });
      } else if (last?.kind === 'list' && /^\s+\S/.test(line)) {
        last.lines[last.lines.length - 1] += ' ' + line.trim();
      } else if (last?.kind === 'prose') last.lines.push(line);
      else groups.push({ kind: 'prose', lines: [line] });
    }
    return groups.map((g) => {
      if (g.kind === 'prose') return joinChunks(sentenceChunks(g.lines.join('\n').trim()));
      return g.lines.flatMap((line) => {
        const m = line.match(LIST_ITEM)!;
        if (visibleLen(m[3].trim()) <= PARA_MAX) return [line];
        return sentenceChunks(m[3].trim()).map((c) => m[1] + m[2] + ' ' + c);
      }).join('\n');
    }).join('\n\n');
  }).join('\n\n');
}
function splitDetailText(t: any): any[] {
  if (typeof t !== 'string' || visibleLen(t.trim()) <= PARA_MAX) return [t];
  if (t.includes('```')) return [splitLongParagraphs(t)];
  // A multi-line entry keeps its lines; only its over-long paragraphs split, like context (Planner raise refused for a
  // 308-char paragraph inside a multi-line details[2], Dec 4 2026 11:48 AM ET).
  if (/\n/.test(t.trim())) return [splitLongParagraphs(t)];
  const chunks = sentenceChunks(t.trim());
  return chunks.length > 1 ? chunks : [t];
}
export function splitLongDetails(details: any[]): any[] {
  return details.flatMap((x: any) => {
    if (typeof x === 'string') return splitDetailText(x);
    if (x && Array.isArray(x.items)) return [{ ...x, items: x.items.flatMap(splitDetailText) }];
    return [x];
  });
}
// The other prose fields split the same way (21 of Engineer's long_paragraph refusals on Dec 9 2026 were in fields context's split never
// touched). Option labels are buttons, not prose, so they are never split: an over-long label is still refused. Nothing is dropped:
// splitting only inserts paragraph breaks at sentence ends, so the text read in order is unchanged.
export function splitProseFields(d: any): void {
  const fix = (o: any, k: string) => { if (o && typeof o[k] === 'string') o[k] = splitLongParagraphs(o[k]); };
  fix(d, 'question');
  fix(d, 'what_happens_after');
  fix(d.recommendation, 'reason');
  if (d.glance && typeof d.glance === 'object') {
    fix(d.glance, 'asking');
    if (Array.isArray(d.glance.outcomes)) for (const o of d.glance.outcomes) fix(o, 'happens');
  }
}
// Only prose counts toward the length limits: a code fence, a markdown table and a markdown blockquote (a quoted reviewer or Bugbot
// comment) render as their own blocks. A blockquote line (up to 3 leading spaces, then ">") is measured out like a table row, so a long
// quoted review comment no longer makes the bot's own prose fail bad_context or long_paragraph (Engineer's engineer-prc cards, Dec 21 2026).
// prc_no_context still reads the whole text, quotes and fences included.
const QUOTE_LINE = /^\s{0,3}>/;
// Only prose counts toward the paragraph limit: a ```code fence``` and a markdown table render as their own blocks, and no period
// or ; : — break can shorten them, so the hint below could never fix them. They are measured out, and the prose on either side
// of a fence counts as its own paragraph even when only a single newline separates them. Engineer's engineer-prc-2323-4880308715
// was refused twice for a 655-char details[3] that held a short lead-in glued to a ```diff block (Dec 10 2026 5:43 PM ET).
const FENCE_BLOCK = /```[\s\S]*?(?:```|$)/g;
const TABLE_LINE = /^\s*\|.*\|\s*$/;
export function proseOnly(text: string): string {
  return text.replace(FENCE_BLOCK, '\n\n').split('\n').map((l) => (TABLE_LINE.test(l) || QUOTE_LINE.test(l) ? '' : l)).join('\n');
}
/**
 * The refusal for the first prose paragraph of text over PARA_MAX visible chars (fences, tables and blockquotes not counted), naming
 * `field` and how much to cut; null when all fit or text is not a non-empty string.
 *
 * @example
 * ```ts
 * import { paragraphError } from './raise-core.ts'
 * assert.match(paragraphError('a'.repeat(300), 'context'), /^context has a paragraph of 300 visible characters/)
 * assert.equal(paragraphError('Short.', 'context'), null)
 * ```
 */
export function paragraphError(text: any, field: any) {
  if (text === undefined || text === null || text === "") return null;
  if (typeof text !== "string") return null;
  for (const p of paragraphsOf(proseOnly(text))) {
    // Long prose is split at sentence ends before this check, so what reaches here is one long sentence: say how to fix it
    // in one retry (Engineer took three tries on engineer-prc-2014-4842910217, Dec 8 2026 10:24 AM ET).
    if (visibleLen(p) > PARA_MAX) return field + " has a paragraph of " + visibleLen(p) + " visible characters; keep each paragraph to 3 lines or fewer (about " + PARA_MAX + " characters): cut at least " + (visibleLen(p) - PARA_MAX) + " or end a sentence in it with a period (or add a ; : or — break) so the board splits it";
  }
  return null;
}
export function textBlockProblems(d: any) {
  const out: string[] = [];
  const add = (v: any, f: any) => { const e = paragraphError(v, f); if (e) out.push(e); };
  add(d.question, "question");
  add(d.what_happens_after, "what_happens_after");
  add(d.recommendation?.reason, "recommendation.reason");
  add(d.glance?.asking, "glance.asking");
  for (const o of d.glance?.outcomes ?? []) add(o.happens, "glance.outcomes." + o.id);
  if (Array.isArray(d.details)) {
    d.details.forEach((x: any, i: any) => {
      if (typeof x === "string") add(x, "details[" + i + "]");
      else if (x && Array.isArray(x.items)) x.items.forEach((it: any, j: any) => add(it, "details[" + i + "].items[" + j + "]"));
    });
  }
  for (const o of d.options ?? []) add(o.label, "option " + (o.id ?? ""));
  return out;
}
export function isReviewOrEditCard(d: any) {
  return Boolean(d.post_comments || d.answers_comment || d.current_text);
}
// A card that only asks whether to create a ticket, or post or edit a note, needs no diagram even when its words name a flow
// ("Create a follow-up Linear ticket for the UTC lookups?" was refused missing_diagram; Eric "Both fixes", Dec 10 2026 4:15 PM ET).
const ASKER = String.raw`^\s*(?:(?:should|shall|can|may)\s+(?:i|we|engineer|qa|planner)|(?:do\s+you\s+)?want\s+(?:me|us|engineer|qa|planner)\s+to)\s+(?:go\s+ahead\s+and\s+|also\s+|just\s+)?`;
const FILE_OR_POST_ASK = new RegExp(ASKER + String.raw`(?:(?:create|open|file|make|add|raise|log)\b[^?,;]*?\b(?:ticket|issue)s?|(?:post|edit|update|reword|send|leave)\b[^?,;]*?\b(?:note|comment|reply|message)s?)\b`, "i");
export function onlyAsksToFileOrPost(q: unknown) {
  return typeof q === "string" && FILE_OR_POST_ASK.test(q) && q.split("?").filter((x) => x.trim()).length <= 1;
}
export function diagramError(d: any) {
  if (d.section === "assistant" || isReviewOrEditCard(d) || isSlackDraft(d)) return null;
  if (d.tier && d.tier !== "decision") return null;
  if (typeof d.svg === "string" && d.svg.trim()) return null;
  if (onlyAsksToFileOrPost(d.question)) return null;
  const t = [d.title, d.question, d.context].filter(Boolean).join(" ");
  if (!/\b(timeline|end dates?|start dates?|same-day|reopen|ssn|overlap|midnight|merg(?:e|ing)|match(?:es|ing)?|lookups?|badge|lock(?:ing)?|concurrent|race)\b/i.test(t)) return null;
  return "add an svg diagram: this decision is about a relationship, flow or timeline (a small chart, comic panels, or both)";
}
export function contextError(c: any) {
  if (typeof c !== "string" || !c.trim()) return "context is required: short plain words saying what the item is (the feature or screen, not just an id) and what happened that needs the user's call; break it into short paragraphs or bullets";
  const t = c.trim();
  const n = visibleLen(proseOnly(t).trim());
  // Blockquotes and code fences are not counted (proseOnly): only the bot's own prose is held to CONTEXT_MAX.
  if (n > CONTEXT_MAX) return "context is " + n + " visible chars of prose (quoted lines and code blocks not counted); keep it to " + CONTEXT_MAX + " or fewer (cut at least " + (n - CONTEXT_MAX) + "), in short paragraphs or bullets";
  const e = paragraphError(t, "context");
  if (e) return e;
  if (words(t).length < CONTEXT_MIN_WORDS) return "context needs at least " + CONTEXT_MIN_WORDS + " plain words besides ids: say what the item is (feature or screen) and what happened";
  return null;
}
export function questionError(q: any) {
  if (typeof q !== "string" || !q.trim()) return "question is required";
  for (const re of VAGUE) { const m = q.match(re); if (m) return "question: \"" + m[0] + "\" is vague. Name the thing in plain words, for example \"" + EXAMPLE + "\"."; }
  return null;
}
export const SAY_MAX = CONTEXT_MAX; // a statement is a short update: same ceiling as a card's context
export const TITLE_EXAMPLE = "for example \"Q3 vendor contract renewal\"";
/**
 * A card title's error, or null: required, one line, at most TITLE_MAX (60) visible chars, and at least two plain words besides
 * ids and the words pr/ticket/issue.
 *
 * @example
 * ```ts
 * import { titleError } from './raise-core.ts'
 * assert.equal(titleError('Q3 vendor contract renewal'), null)
 * assert.match(titleError('#2027'), /is only an id/)
 * ```
 */
export function titleError(t: any) {
  if (typeof t !== "string" || !t.trim()) return "title is required: a short bold topic for the top of the card, " + TITLE_EXAMPLE;
  const s = t.trim();
  if (/[\r\n]/.test(t)) return "title must be one line (no line breaks), " + TITLE_EXAMPLE;
  // Visible length, like every other limit: the raise links a bare #2027 in the title, so ab build's preflighted card (already linked)
  // was refused on the raise as 97 chars for a 44-char title (Engineer engineer-pr-2027-replay-local-commits, Dec 10 2026 12:23 PM ET).
  const n = visibleLen(s);
  if (n > TITLE_MAX) return "title is " + n + " chars; keep it to " + TITLE_MAX + " or fewer, a short topic " + TITLE_EXAMPLE;
  if (words(s).filter((w: any) => !/^(pr|ticket|issue)$/i.test(w)).length >= 2) return null;
  return "title: \"" + s + "\" is only an id. Add plain words saying what it is, for example \"ABC-1234 Checkout button color\".";
}
// The stored-field rules, shared by raise and lint.
// Standing rule (t103u): the owner answers every Assistant question himself. No option may accept several picks at once
// ("Accept all 7 of Assistant's picks", "take the recommendations"), and no label is marked "(pick)": the pick is a hint.
export const BULK_RE = /\b(?:accept|take|go with|approve|use|apply)\s+(?:all|every|both)\b|\ball\s+(?:\d+\s+)?(?:of\s+)?(?:assistant'?s\s+|the\s+)?(?:picks|recommendations|suggestions)\b|\btake\s+the\s+(?:picks|recommendations|suggestions)\b|\(pick\)/i;
/**
 * One error per option whose label is a bulk accept ("Accept all", "take the recommendations") or marks a pick ("(pick)"). [] when
 * opts is not an array.
 *
 * @example
 * ```ts
 * import { bulkProblems } from './raise-core.ts'
 * assert.equal(bulkProblems([{ label: 'Accept all' }, { label: 'Yes' }]).length, 1)
 * assert.deepEqual(bulkProblems(undefined), [])
 * ```
 */
export const bulkProblems = (opts: any) => (Array.isArray(opts) ? opts : []).filter((o: any) => BULK_RE.test(String(o?.label ?? ""))).map((o: any) => `option "${o.label}" is a bulk accept or marks a pick; each question is answered on its own (show the pick as "Assistant suggests: ..." instead)`);
// t111u/t112u: every question the owner gets carries a short plain-words context paragraph (what the ticket is for, what
// this part does, what exactly is asked and why). Short: at most QUESTION_CONTEXT_MAX chars, so no walls of text.
/**
 * The --context error for a question, or null: required (non-blank) and at most QUESTION_CONTEXT_MAX (700) visible chars.
 *
 * @example
 * ```ts
 * import { contextParaError } from './raise-core.ts'
 * assert.match(contextParaError(''), /^needs --context/)
 * assert.equal(contextParaError('The vendor ticket needs a renewal date.'), null)
 * ```
 */
export function contextParaError(c: any) {
  if (!nonBlank(c)) return "needs --context: 2 to 4 plain sentences (or a tiny table) on what the ticket is for, what this part does, and what exactly you're asking and why";
  if (visibleLen(c.trim()) > QUESTION_CONTEXT_MAX) return "context is " + visibleLen(c.trim()) + " visible chars; keep it to " + QUESTION_CONTEXT_MAX + " or fewer (short and fun, no walls of text)";
  return null;
}
/**
 * An SVG made safe to show: strips the XML prolog, doctype, comments, script/foreignObject/iframe/object/embed/audio/video/style
 * elements, on* handlers, non-# href / xlink:href and "javascript:". Returns the trimmed result, or null when src has no <svg tag.
 * src must be a string.
 *
 * @example
 * ```ts
 * import { sanitizeSvg } from './raise-core.ts'
 * assert.equal(sanitizeSvg('<svg onload="x()"><script>a</script><a href="http://e">t</a></svg>'), '<svg><a>t</a></svg>')
 * assert.equal(sanitizeSvg('no svg here'), null)
 * ```
 */
export function sanitizeSvg(src: any) {
  if (!/<svg[\s>]/i.test(src)) return null;
  let s = src.replace(/<\?xml[^>]*>/gi, "").replace(/<!DOCTYPE[^>]*>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<(script|foreignObject|iframe|object|embed|audio|video|style)\b[\s\S]*?<\/\1\s*>/gi, "").replace(/<(script|foreignObject|iframe|object|embed|audio|video|style)\b[^>]*\/?>/gi, "");
  s = s.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  s = s.replace(/\s+(?:xlink:)?href\s*=\s*("|')(?!#)[^"']*\1/gi, "");
  s = s.replace(/javascript:/gi, "");
  return s.trim();
}
export function assistantFixesError(fixes: any) {
  if (fixes === undefined) return null;
  if (!Array.isArray(fixes) || !fixes.length) return "fixes must be a non-empty array of {id, seen, proposed}";
  const ids = new Set();
  for (const [i, f] of fixes.entries()) {
    if (!f || typeof f !== "object" || Array.isArray(f)) return "fixes[" + i + "] must be an object {id, seen, proposed}";
    for (const k of Object.keys(f)) if (!["id", "seen", "proposed"].includes(k)) return "fixes[" + i + "] has unknown key " + k;
    for (const k of ["id", "seen", "proposed"]) {
      if (typeof f[k] !== "string" || !nonBlank(f[k])) return "fixes[" + i + "]." + k + " is required";
      if (f[k].trim().length > 2000) return "fixes[" + i + "]." + k + " is too long (2000 or fewer)";
    }
    const fid = f.id.trim();
    if (ids.has(fid)) return "fixes id " + fid + " is repeated";
    ids.add(fid);
  }
  return null;
}
/**
 * The field error of a Dr. Assistant card, or null: section "assistant" (or unset), a valid fixes list when present, and non-blank
 * rule and bot (one line); seen and proposed_fix are required unless fixes is given.
 *
 * @example
 * ```ts
 * import { assistantFieldError } from './raise-core.ts'
 * assert.equal(assistantFieldError({ rule: 'r', seen: 's', proposed_fix: 'p', bot: 'QA' }), null)
 * assert.equal(assistantFieldError({}), 'rule is required')
 * ```
 */
export function assistantFieldError(d: any) {
  if (d.section !== undefined && d.section !== "assistant") return 'section must be "assistant"';
  const fe = assistantFixesError(d.fixes);
  if (fe) return fe;
  const hasFixes = Array.isArray(d.fixes) && d.fixes.length;
  for (const [k, label, max, oneLine, required] of ([
    ["rule", "rule", 2000, false, true],
    ["seen", "seen (what was seen)", 2000, false, !hasFixes],
    ["proposed_fix", "proposed_fix", 2000, false, !hasFixes],
    ["bot", "bot (which bot this is for)", 200, true, true],
  ] as [string, string, number, boolean, boolean][])) {
    if (!required && d[k] === undefined) continue;
    if (typeof d[k] !== "string" || !nonBlank(d[k])) return label + " is required";
    const t = d[k].trim();
    if (t.length > max) return label + " is too long (" + max + " or fewer)";
    if (oneLine && /\n/.test(t)) return "bot must be one line";
  }
  return null;
}
/**
 * The svg field's error, or null when it is left out or is a safe SVG of at most 20000 chars (see sanitizeSvg).
 *
 * @example
 * ```ts
 * import { svgError } from './raise-core.ts'
 * assert.equal(svgError(undefined), null)
 * assert.equal(svgError('<svg></svg>'), null)
 * assert.match(svgError('<b>bold</b>'), /not a safe SVG/)
 * ```
 */
export function svgError(v: any) {
  if (v === undefined) return null;
  if (typeof v !== "string" || !v.trim()) return "svg must be an SVG document (leave it out when there is none)";
  if (v.length > 20000) return "svg is too long (20000 or fewer)";
  if (!sanitizeSvg(v)) return "svg is not a safe SVG (no scripts, handlers or outside links)";
  return null;
}

export const ID_RE = /^[a-z0-9][a-z0-9-]{2,80}$/;
export const TIERS = ["blocking", "quick", "decision", "fyi"];
/**
 * True for a string with a non-space character.
 *
 * @example
 * ```ts
 * import { nonBlank } from './raise-core.ts'
 * assert.equal(nonBlank(' x '), true)
 * assert.equal(nonBlank('  '), false)
 * assert.equal(nonBlank(3), false)
 * ```
 */
export const nonBlank = (v: any) => typeof v === "string" && !!v.trim();
/**
 * True for anything that is not a string with a non-space character (the opposite of nonBlank).
 *
 * @example
 * ```ts
 * import { isBlank } from './raise-core.ts'
 * assert.equal(isBlank(''), true)
 * assert.equal(isBlank(undefined), true)
 * assert.equal(isBlank('x'), false)
 * ```
 */
export const isBlank = (v: any) => typeof v !== "string" || !v.trim();
/** True when the card is tied to a Linear ticket (its group or card_ref). */
export function cardHasTicket(d: any) {
  if (parseGroup(d?.group)?.kind === "ticket") return true;
  return /^https:\/\/linear\.app\/rows\/issue\/ROWS-\d+/i.test(String(d?.card_ref ?? ""));
}
export function glanceError(g: any, d: any = {}) {
  if (!g || typeof g !== "object" || Array.isArray(g)) return "glance is required: ticket summary, what is being asked, and what happens on each answer";
  const ticket = g.ticket;
  // A nested { ticket: { id, summary } } was treated as "omitted" (blank id and summary) and accepted
  // on a non-ticket card, then the renderer crashed on ticket.summary.
  if (ticket && typeof ticket === "object" && !Array.isArray(ticket) && ticket.ticket && typeof ticket.ticket === "object" && (!isBlank(ticket.ticket.id) || !isBlank(ticket.ticket.summary))) {
    return "glance.ticket should be {id, summary}, not {ticket: {id, summary}}";
  }
  const omitted = ticket == null || (typeof ticket === "object" && !Array.isArray(ticket) && isBlank(ticket.id) && isBlank(ticket.summary));
  if (omitted) {
    if (cardHasTicket(d)) return "glance.ticket needs an id and a one-line summary (never just the id, never the raw ticket)";
  } else {
    if (!ticket || typeof ticket !== "object" || isBlank(ticket.id) || isBlank(ticket.summary)) return "glance.ticket needs an id and a one-line summary (never just the id, never the raw ticket)";
    if (/\n/.test(ticket.summary) || ticket.summary.trim().length > GLANCE_SUMMARY_MAX) return "glance.ticket.summary must be one line, " + GLANCE_SUMMARY_MAX + " characters or fewer";
    if (words(ticket.summary).length < GLANCE_SUMMARY_MIN_WORDS) return "glance.ticket.summary needs at least " + GLANCE_SUMMARY_MIN_WORDS + " plain words";
  }
  if (isBlank(g.asking)) return "glance.asking is required";
  if (!Array.isArray(g.outcomes) || !g.outcomes.length) return "glance.outcomes must list what happens for each option";
  const seen = new Set();
  for (const o of g.outcomes) {
    if (!o || isBlank(o.id) || isBlank(o.happens)) return "each glance.outcome needs id and happens";
    seen.add(o.id);
  }
  for (const o of d.options || []) if (!seen.has(o.id)) return "glance.outcomes is missing option " + o.id;
  if (g.pr) {
    if (typeof g.pr !== "object" || !Number.isInteger(g.pr.number) || isBlank(g.pr.link)) return "glance.pr needs number and link";
  }
  if (g.done !== undefined && (!Array.isArray(g.done) || g.done.some((x: any) => isBlank(x)))) return "glance.done must be an array of non-blank strings";
  return null;
}
/**
 * The answers_comment shape error, or null. `d` is the card: an answers_comment whose url is the thread a prc card answers (src/comment-ids.ts
 * prcThreadOf: the comment its context presents, else its id; as inferPrcAnswersComment fills it) needs no author or body, since the card pins it.
 *
 * @example
 * ```ts
 * import { answersCommentError } from './raise-core.ts'
 * const url = 'https://github.com/ROWSHR/rows-backend/pull/12#discussion_r34'
 * assert.equal(answersCommentError({ pr: 12, url }, { id: 'engineer-prc-12-34', group: 'rows-backend#12' }), null)
 * assert.equal(answersCommentError({ pr: 12, url }, { id: 'engineer-x' }), 'answers_comment.author is required')
 * ```
 */
export function answersCommentError(c: any, d?: any) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return "answers_comment must be an object {author, pr, path?, line?, severity?, url, body, resolve?}";
  for (const k of Object.keys(c)) if (!["author", "pr", "repo", "path", "line", "severity", "url", "body", "resolve"].includes(k)) return "answers_comment has unknown key " + k;
  if (c.resolve !== undefined && typeof c.resolve !== "boolean") return "answers_comment.resolve must be true or false (false keeps the thread open when the reply asks the reviewer a question)";
  const pinned = d != null && typeof c.url === "string" && prcThreadOf(d)?.url === c.url && c.pr === prcThreadOf(d)?.pr;
  if (!pinned && isBlank(c.author)) return "answers_comment.author is required";
  if (!Number.isInteger(c.pr) || c.pr <= 0) return "answers_comment.pr must be a positive PR number";
  if (c.repo !== undefined && isBlank(c.repo)) return "answers_comment.repo must be non-blank when set";
  if (c.path !== undefined && isBlank(c.path)) return "answers_comment.path must be non-blank when set";
  if (c.line !== undefined && c.line !== null && (!Number.isInteger(c.line) || c.line <= 0)) return "answers_comment.line must be a positive integer or null";
  if (c.severity !== undefined && isBlank(c.severity)) return "answers_comment.severity must be non-blank when set";
  if (typeof c.url !== "string" || !/^https?:\/\//.test(c.url)) return "answers_comment.url must be an http(s) URL";
  if (!pinned && isBlank(c.body)) return "answers_comment.body is required (the comment text being answered)";
  return null;
}
export const RAW_TICKET_RE = /^#{1,3}\s+[A-Z]+-\d+:|^\s*-\s*\*\*Ticket:\*\*|^\s*\*\*Priority:\*\*|^\s*\*\*Labels:\*\*|^\s*#{1,3}\s+Description\b/m;
/**
 * The error when the string v holds pasted raw ticket markdown (a "## ROWS-1:" heading, **Ticket:** / **Priority:** / **Labels:**
 * lines, a Description heading), naming `where`; null otherwise or when v is not a string.
 *
 * @example
 * ```ts
 * import { rawTicketError } from './raise-core.ts'
 * assert.match(rawTicketError('## ROWS-1: Fix login', 'context'), /^context contains raw ticket markdown/)
 * assert.equal(rawTicketError('A plain summary', 'context'), null)
 * ```
 */
export function rawTicketError(v: any, where: any) {
  if (typeof v !== "string") return null;
  if (RAW_TICKET_RE.test(v)) return where + " contains raw ticket markdown inline (put raw ticket in details.ticket behind Full ticket toggle, use a plain summary instead)";
  return null;
}
export function isSkipOption(o: any) {
  const id = String(o?.id ?? "").trim().toLowerCase();
  const label = String(o?.label ?? "").trim().toLowerCase();
  return /^(none|skip|no|hold|wait|cancel|post_none|post-none)$/.test(id) || /^(post none|skip|no|don't post|do not post|none|hold|wait)/.test(label);
}
export function postCommentsError(v: any) {
  if (v === undefined) return null;
  if (!Array.isArray(v) || v.length === 0) return "post_comments must be a non-empty array of {label, path, line?, severity?, url?, in_reply_to?, body, n?}";
  for (const [i, c] of v.entries()) {
    if (!c || typeof c !== "object" || Array.isArray(c)) return `post_comments[${i}] must be an object`;
    if (isBlank(c.label) || isBlank(c.path) || isBlank(c.body)) return `post_comments[${i}] needs label, path, and body`;
    if (c.line !== undefined && (!Number.isInteger(c.line) || c.line <= 0)) return `post_comments[${i}].line must be a positive integer`;
    if (c.n !== undefined && (!Number.isInteger(c.n) || c.n <= 0)) return `post_comments[${i}].n must be a positive integer`;
    if (c.resolve !== undefined && typeof c.resolve !== "boolean") return `post_comments[${i}].resolve must be true or false (false keeps the thread open when the reply asks the reviewer a question)`;
    if (c.start_line !== undefined && (!Number.isInteger(c.start_line) || c.start_line <= 0 || (Number.isInteger(c.line) && c.start_line > c.line))) return `post_comments[${i}].start_line must be a positive integer no greater than line`;
    if (c.status !== undefined && !["pending", "posted", "skipped"].includes(c.status)) return `post_comments[${i}].status must be pending, posted or skipped`;
    if (c.posted_url !== undefined && (typeof c.posted_url !== "string" || !/^https?:\/\//.test(c.posted_url))) return `post_comments[${i}].posted_url must be an http(s) URL`;
    if (c.note !== undefined && typeof c.note !== "string") return `post_comments[${i}].note must be a string`;
    if (c.answer_to_question !== undefined && (typeof c.answer_to_question !== "string" || isBlank(c.answer_to_question))) return `post_comments[${i}].answer_to_question must be a non-blank string when set`;
    if (c.revision_at !== undefined && (typeof c.revision_at !== "string" || Number.isNaN(Date.parse(c.revision_at)))) return `post_comments[${i}].revision_at must be an ISO timestamp when set`;
    if (c.context !== undefined && typeof c.context !== "string") return `post_comments[${i}].context must be a string (the story for Eric, never posted)`;
    if (c.status !== "posted" && c.status !== "skipped") { const e = contextInBodyError(c.body, `post_comments[${i}].body`); if (e) return e; }
  }
  return null;
}
/**
 * A review finding's number: its positive integer n, else the first #N in its label (or id), else fallback when that is a positive
 * integer, else null.
 *
 * @example
 * ```ts
 * import { findingNumberOf } from './raise-core.ts'
 * assert.equal(findingNumberOf({ label: '#3 typo' }, 1), 3)
 * assert.equal(findingNumberOf({ n: 5, label: '#3' }, 1), 5)
 * assert.equal(findingNumberOf({}, 2), 2)
 * assert.equal(findingNumberOf({}, 0), null)
 * ```
 */
export function findingNumberOf(c: any, fallback: any) {
  if (Number.isInteger(c?.n) && c.n > 0) return c.n;
  const m = /#(\d+)\b/.exec(String(c?.label ?? c?.id ?? ""));
  if (m) return Number(m[1]);
  if (Number.isInteger(fallback) && fallback > 0) return fallback;
  return null;
}
/**
 * True for a findings review card: it has post_comments, or its id/title/question/context says "review" and it offers several
 * comment options (post_text or path) or talks about posting comments. One post_text option with no path is a single-comment card, not this.
 *
 * @example
 * ```ts
 * import { isPerFindingReviewCard } from './raise-core.ts'
 * assert.equal(isPerFindingReviewCard({ post_comments: [{}] }), true)
 * assert.equal(isPerFindingReviewCard({ title: 'Review #12', options: [{ id: 'post', post_text: 'LGTM' }] }), false)
 * ```
 */
export function isPerFindingReviewCard(d: any) {
  if (Array.isArray(d.post_comments) && d.post_comments.length > 0) return true;
  const text = [d.id, d.title, d.question, d.context].filter(Boolean).join(" ");
  if (!/\breview\b/i.test(text)) return false;
  const commentOpts = (d.options || []).filter((o: any) => !isBlank(o?.post_text) || !isBlank(o?.path));
  // One post_text option with no path is a single-comment approval (waiting-on, reply), not a findings review: the word
  // "review" in its story must not turn its Don't post option into a refused "Post none" (QA qa-2019-waiting-on, Dec 7 2026 8:56 AM ET).
  const singleComment = commentOpts.length === 1 && isBlank(commentOpts[0]?.path);
  return (commentOpts.length > 0 && !singleComment) || /\b(?:which comments|ops post|post(?:s|ing)? (?:these |the )?comments)\b/i.test(text);
}
export function perFindingReviewError(d: any) {
  if (!isPerFindingReviewCard(d)) return null;
  if (d.multiSelect) return "review cards must use per-finding answers, not multiSelect (each finding gets Post / Don't post and its own free-text box)";
  const skipAll = (d.options || []).filter((o: any) => isSkipOption(o) || /post none/i.test(String(o?.label ?? "")));
  if (skipAll.length) return "review cards cannot include a 'Post none' option; use a separate Don't post any button, and put comments in post_comments";
  const comments = d.post_comments;
  if (!Array.isArray(comments) || comments.length === 0) {
    return "review cards require post_comments (each finding: label with #N or n, path, and body) and no card-level comment options";
  }
  const nums = new Set();
  for (const [i, c] of comments.entries()) {
    const n = findingNumberOf(c, i + 1);
    if (!n) return `post_comments[${i}] needs a finding number (label starting with #N, or n)`;
    if (nums.has(n)) return `post_comments finding #${n} is duplicated`;
    nums.add(n);
  }
  if (Array.isArray(d.options) && d.options.length > 0) {
    return "review cards must not list comments as options; put each finding in post_comments (Post / Don't post are shown automatically)";
  }
  return null;
}
// A pr-watch reply card (id <bot>-prc-<pr>-<comment id>) already names the thread it answers, so the refusal spells out the exact
// answers_comment to add: Engineer re-raised engineer-prc-2036-4844268302 with no answers_comment twice in 5s, woke triage, and
// raised fine 11s later with it (Dec 8 2026 12:27 PM ET).
function prcAnswersHint(d: any) {
  const m = /-prc-(\d+)-(\d+)(?:-|$)/.exec(String(d.id ?? ""));
  if (!m) return "";
  const repo = /github\.com\/ROWSHR\/([^/]+)\/pull\//i.exec(String(d.card_ref ?? ""))?.[1] ?? "rows-backend";
  const url = "https://github.com/ROWSHR/" + repo + "/pull/" + m[1] + "#discussion_r" + m[2];
  return ". This card answers review comment " + m[2] + " on #" + m[1] + ", so add \"answers_comment\":{\"author\":\"<their login>\",\"pr\":" + m[1] +
    ",\"path\":\"<file>\",\"line\":<line>,\"url\":\"" + url + "\",\"body\":\"<their comment>\"} (a top-level PR comment's URL ends #issuecomment-" + m[2] + " instead) and put your reply in options:[{id:\"post\",label:\"Post\",post_text:\"<exact reply>\"}]";
}
/**
 * Fills a missing answers_comment on a prc card that posts to GitHub (post_text, or an option's post_text): {pr, url} of the thread it answers
 * (src/comment-ids.ts prcThreadOf, the same reading src/github-post.ts destinationOf uses): the comment its context presents as answered, else
 * its id. Returns a refusal when the repo is unknown (no card_ref or group for that PR), so the card never posts top-level by mistake (Engineer's
 * #2024 and #2903 replies, Dec 30 2026), and when the context presents several comments and none is the id, so it never picks one
 * (engineer-prc-2446-5090251032 was built on one thread and answered another). A card naming the comment as a top-level comment or review
 * (answers_comment or a presented `#issuecomment-<id>` link: it posts top-level), a statement, or a card that posts nothing is left alone. Mutates d.
 *
 * @example
 * ```ts
 * import { inferPrcAnswersComment } from './raise-core.ts'
 * const u = 'https://github.com/ROWSHR/rows-backend/pull/2845'
 * const d: any = { id: 'engineer-prc-2845-5102681160', card_ref: u, options: [{ id: 'post', label: 'Post', post_text: 'Done.' }] }
 * assert.equal(inferPrcAnswersComment(d), null)
 * assert.deepEqual(d.answers_comment, { pr: 2845, url: u + '#discussion_r5102681160' })
 * assert.match(inferPrcAnswersComment({ id: 'qa-prc-12-34', post_text: 'Done.' }), /answers review comment 34 on #12/)
 * assert.match(inferPrcAnswersComment({ id: 'engineer-prc-2845-1', card_ref: u, post_text: 'x', context: `[A](${u}#discussion_r2):\n> a\n\n[B](${u}#discussion_r3):\n> b` }), /comments 2, 3/)
 * ```
 */
export function inferPrcAnswersComment(d: any): string | null {
  if (d.answers_comment !== undefined || d.kind === 'statement') return null;
  const posts = d.post_text !== undefined || (Array.isArray(d.options) && d.options.some((o: any) => typeof o?.post_text === 'string'));
  const t = posts ? prcThreadOf(d) : null;
  if (!t) return null;
  if (t.ambiguous) return "a prc card that posts must say which comment it answers, and the context presents comments " + t.ambiguous.join(", ") + " (each a link followed by a > quote), none of them the id's " + String(d.id).replace(/^.*?-prc-\d+-(\d+).*$/, "$1") +
    ": quote only the comment being answered, or add answers_comment with its URL (#discussion_r<id> for a review thread, #issuecomment-<id> for a top-level PR comment)";
  if (!t.url) return "a prc card that posts must reply in its thread, and the builder can't tell the repo: set card_ref to the PR or add answers_comment" + prcAnswersHint(d);
  d.answers_comment = { pr: t.pr, url: t.url };
  return null;
}
/**
 * The GitHub-post field error of a card, or null. Checks answers_comment, post_comments, post_text and already_decided shapes and the
 * per-finding review rules; then a card whose question or options ask to post, reply, approve or 👍 on GitHub must carry answers_comment
 * plus post_text (or post_comments, or an option with post_text). Slack drafts, Planner cards and bot-setup cards with no PR are exempt.
 *
 * @example
 * ```ts
 * import { postApprovalError } from './raise-core.ts'
 * assert.match(postApprovalError({ id: 'engineer-x', group: '#12', question: 'Post this reply on #12?' }), /require answers_comment/)
 * assert.equal(postApprovalError({ id: 'engineer-x', group: '#12', question: 'Which date format?' }), null)
 * ```
 */
export function postApprovalError(d: any) {
  if (isSlackDraft(d)) return null;
  // Planner's plan and intake cards (planner-... ids, by the id prefix raisedByFromId reads) never post to GitHub, so wording like
  // "reply" or "comment" there is not a post ask (planner-rows-6233-ncs-rates refused for post_approval_fields, Dec 15 2026 8:53 AM ET).
  if (raisedByFromId(d.id) === 'Planner') return null;
  if (d.answers_comment !== undefined) {
    const e = answersCommentError(d.answers_comment, d);
    if (e) return e;
  }
  if (d.post_comments !== undefined) {
    const e = postCommentsError(d.post_comments);
    if (e) return e;
  }
  if (d.post_text !== undefined && d.post_text !== null && isBlank(d.post_text)) {
    return "post_text must be a non-blank string (the exact text to post) or null for a thumbs-up with no text";
  }
  if (d.already_decided !== undefined) {
    if (!d.already_decided || typeof d.already_decided !== "object" || Array.isArray(d.already_decided) || isBlank(d.already_decided.answer)) {
      return "already_decided must be {answer, source?, at?}";
    }
  }
  // "raise a reply card" / "comment card" names a LATER board card, not a post now (Engineer raise refused, Dec 1 8:26 PM,
  // engineer-pr-2122-older-shifts-no-position: an option said a reply card would follow).
  const qAndOpts = [d.question ?? d.text ?? "", ...(d.options || []).map((o: any) => o.label ?? "")].join(" ")
    .replace(/\b(?:post|reply|replies|comment|pushback)\s+cards?\b/gi, "card");
  const allText = [d.title, d.context, d.question ?? d.text, d.what_happens_after, d.card_ref, d.group, d.glance?.pr?.link, ...(d.options || []).map((o: any) => o.label)].filter(Boolean).join(" ");
  const hasThumb = /👍|\bthumbs?\s*up\b/i.test(qAndOpts);
  const isPrItem = /^(?:pr|mypr):/i.test(String(d.group ?? "")) || Boolean(d.glance?.pr) || /github\.com\/[^/]+\/[^/]+\/pull\/\d+/i.test(allText);
  const isGithub = isPrItem || /github\.com|\b(?:pr|bugbot|github|reviewer|thread|lgtm)\b|#\d+/i.test(allText);
  const asksPost =
    /\bpost\s+(?:it|this|that|the\s+(?:reply|comment|message|pushback)|as\s+written|to\s+github|on\s+github|on\s+(?:the|bugbot'?s)\s+thread)\b/i.test(qAndOpts) ||
    (isGithub && /\b(?:post|reply|replies|comment)\b/i.test(qAndOpts)) ||
    /\b(?:approve\s+(?:this\s+pr|the\s+pr|pr\s*#?\d+|#\d+|with\s+lgtm|on\s+github|the\s+review)|lgtm)\b/i.test(qAndOpts) ||
    (isPrItem && /\bapprove\b/i.test(qAndOpts));
  const perFindingErr = perFindingReviewError(d);
  if (perFindingErr) return perFindingErr;
  // Bot-setup cards (no group, or group "bots"/"setup") with no PR link are about the board itself, so words like
  // "PR", "comment" or "reply" there never mean a GitHub post (Grok Bot raise refused, Dec 1 8:01 PM, grok-pr-merge-blockers).
  const isSetupCard = isSetupGroup(d.group);
  if (isSetupCard && !isPrItem && !hasThumb && d.answers_comment === undefined && d.post_text === undefined) return null;
  if (!hasThumb && !asksPost) return null;
  if (Array.isArray(d.post_comments) && d.post_comments.length > 0 && !hasThumb) return null;
  if (Array.isArray(d.options) && d.options.some((o: any) => !isBlank(o?.post_text)) && !hasThumb) return null;
  if (!d.answers_comment) return "cards that ask to post, reply, approve, or 👍 on GitHub require answers_comment {author, pr, path?, line?, severity?, url, body} plus post_text (exact text to post, or null for 👍 with no text), both in the same card (or post_comments for new PR review comments). For a NEW top-level PR comment (no thread to answer), use options:[{id:\"post\",label:\"Post\",post_text:\"<exact text>\"}] instead of a top-level post_text" + prcAnswersHint(d);
  // Both fields are named in the answers_comment message too, so a bot fixes them in one try (Engineer refused twice, Dec 1 8:26 PM ET).
  if (d.post_text === undefined) return "cards that ask to post, reply, approve, or 👍 on GitHub require post_text (exact text to post, or null for 👍 with no text)";
  if (d.post_text === null && !/👍|\bthumbs?\s*up\b|\bapprove\b|\blgtm\b|\bno\s+text\b/i.test(qAndOpts)) {
    return "post_text cannot be null unless this is a 👍 or no-text approval";
  }
  return null;
}
export function triageError(d: any) {
  if (d.section === "assistant") return null;
  if (d.tier !== undefined && !TIERS.includes(d.tier)) return "tier must be blocking, quick, decision, or fyi";
  if (d.estimate !== undefined && isBlank(d.estimate)) return "estimate must be a non-blank string when set";
  if (d.unblocks !== undefined && (!Number.isInteger(d.unblocks) || d.unblocks < 0)) return "unblocks must be a non-negative integer";
  if (d.group !== undefined && isBlank(d.group)) return "group must be a non-blank string when set";
  if (d.glance !== undefined) {
    const g = glanceError(d.glance, d);
    if (g) return g;
  }
  if (d.recommendation) {
    if (typeof d.recommendation !== "object" || isBlank(d.recommendation.id) || isBlank(d.recommendation.reason)) return "recommendation needs id and reason (shown, never preselected)";
    if (!(d.options || []).length) return "recommendation needs options to point at; a Post card (post_text) posts from its own field, so leave recommendation out";
    if (!(d.options || []).some((o: any) => o.id === d.recommendation.id)) return "recommendation.id " + JSON.stringify(String(d.recommendation.id)) + " must be one of the options (" + d.options.map((o: any) => o.id).join(", ") + ")";
    if (d.recommendation.who !== undefined && isBlank(d.recommendation.who)) return "recommendation.who must be a non-blank string when set";
  }
  if (d.severity !== undefined && !["high", "medium", "low"].includes(d.severity)) return "severity must be high, medium or low";
  if (isPushCard(d) && (isBlank(d.sha) || !/^[0-9a-f]{7,40}$/i.test(d.sha.trim()))) return "push cards must include sha (7-40 hex commit SHA)";
  const undo = undoPassError(d);
  if (undo) return undo;
  if (d.sha !== undefined && (isBlank(d.sha) || !/^[0-9a-f]{7,40}$/i.test(d.sha.trim()))) return "sha must be a 7-40 hex commit prefix when set";
  if (d.joke !== undefined && isBlank(d.joke)) return "joke must be a non-blank string when set";
  if (d.draft !== undefined && typeof d.draft !== "string") return "draft must be a string";
  if (d.superseded_by !== undefined && isBlank(d.superseded_by)) return "superseded_by must be a decision id";
  if (d.stale_reason !== undefined && isBlank(d.stale_reason)) return "stale_reason must be a non-blank string when set";
  if (d.repeat_of !== undefined && (isBlank(d.repeat_of) || !ID_RE.test(d.repeat_of.trim()) || d.repeat_of.trim() === d.id)) return "repeat_of must be the id of a different, earlier card";
  return null;
}
// A card that edits an already-posted comment: it says what is on GitHub now (current_text), names the posted comment (edit kind,
// edit_comment_id, posted.id), offers to repost / replace / swap it or leave it as posted, or says delete-and-repost. Loose words
// alone ("Change the fix or reply ... comment") never count: Engineer's new reply card engineer-prc-2027-4879712503 was refused
// as edit_card_fields for asking current_text (Dec 10 2026 ~5 PM ET).
export function isPostedCommentEditCard(d: any) {
  if (typeof d.current_text === "string" && d.current_text.trim()) return true;
  const named = (v: unknown) => v != null && String(v).trim() !== "";
  if (d.kind === "comment_edit" || named(d.edit_comment_id) || named(d.posted?.id)) return true;
  const opts = d.options || [];
  const hasReplacement = (typeof d.post_text === "string" && !isBlank(d.post_text)) || opts.some((o: any) => !isBlank(o?.post_text));
  if (!d.answers_comment || !hasReplacement) return false;
  const optText = opts.map((o: any) => `${o?.id ?? ""} ${o?.label ?? ""}`).join(" ");
  const q = [d.title, d.question, d.what_happens_after, optText].filter(Boolean).join(" ");
  if (opts.some((o: any) => /^(repost|replace|swap)$/i.test(String(o?.id ?? "")))) return true;
  if (/\bleave (as )?posted\b/i.test(optText)) return true;
  return /\b(delete and re-?post|re-?post the corrected|edit (my|the|your) (posted|existing) (comment|reply))\b/i.test(q);
}
export function editCardError(d: any) {
  if (!isPostedCommentEditCard(d)) return null;
  const fromOpts = (d.options || []).map((o: any) => o?.current_text).find((t: any) => typeof t === "string" && t.trim());
  if (isBlank(d.current_text) && !fromOpts) return "cards that edit an already-posted comment need current_text (the text that's on GitHub now)";
  if (d.current_text !== undefined && (typeof d.current_text !== "string" || (isBlank(d.current_text) && !fromOpts))) {
    return "current_text must be a non-blank string (the text that's on GitHub now)";
  }
  const after = String(d.what_happens_after ?? "");
  const mutatesGithub = (d.options || []).some((o: any) => {
    const id = String(o?.id ?? "");
    const label = String(o?.label ?? "");
    return /^(edit|repost|replace|swap)$/i.test(id) || /\b(edit|swap|re-?post|replace|delete and)\b/i.test(label);
  });
  if (!mutatesGithub) return null;
  const claimsNoGithub = /nothing changes on github|nothing (?:on github )?changes until|goes to ops(?:\s+word for word)?(?:,|\s+and)\s+nothing changes/i.test(after);
  const mentionsGithubEdit = /\b(edit|update|replace|swap|delete|re-?post)\b[\s\S]{0,80}\b(github|comment)\b|\b(github|comment)\b[\s\S]{0,80}\b(edit|update|replace|swap|delete|re-?post)\b/i.test(after);
  if (claimsNoGithub || !mentionsGithubEdit) {
    return "what_happens_after must say what actually happens on GitHub (edit, or delete and re-post) and must not say nothing changes on GitHub";
  }
  return null;
}
// Each check is [rule id, error]. The ids are stable (raise telemetry meta.rule); messages can be reworded freely.
/**
 * The stored-field rules a card breaks, as [rule id, error] pairs (only the failing ones), in check order: context, question, title,
 * svg, diagram, raw ticket text, long paragraphs, bulk options, assistant or triage fields, GitHub post fields, finding keys, reply
 * thread, fix sha, edit-card fields. Shared by raise (raiseChecks adds prc_no_context) and lint.
 *
 * @example
 * ```ts
 * import { storedChecks } from './raise-core.ts'
 * assert.deepEqual(storedChecks({}).map(([rule]) => rule), ['no_context', 'no_question', 'bad_title'])
 * ```
 */
export const storedChecks = (d: any) => [
  [/^context is required/.test(contextError(d.context) ?? "") ? "no_context" : "bad_context", contextError(d.context)],
  [!isBlank(d.question) ? "vague_question" : "no_question", questionError(d.question)],
  ["bad_title", titleError(d.title)],
  ["bad_svg", svgError(d.svg)],
  ["missing_diagram", diagramError(d)],
  ["raw_ticket_text", rawTicketError(d.title, "title")], ["raw_ticket_text", rawTicketError(d.context, "context")], ["raw_ticket_text", rawTicketError(d.question, "question")],
  ["raw_ticket_text", rawTicketError(d.what_happens_after, "what_happens_after")], ["raw_ticket_text", rawTicketError(d.glance?.ticket?.summary, "glance.ticket.summary")],
  ...(Array.isArray(d.details) ? d.details.flatMap((x: any, i: any) => typeof x === "string" ? [["raw_ticket_text", rawTicketError(x, "details[" + i + "]")]] : []) : []),
  ...textBlockProblems(d).map((e: any) => ["long_paragraph", e]),
  ...bulkProblems(d.options).map((e: any) => ["bulk_options", e]),
  ...(d.section === "assistant" ? [["assistant_fields", assistantFieldError(d)]] : [["bad_triage", triageError(d)]]),
  ["post_approval_fields", postApprovalError(d)],
  ["unknown_finding_key", findingKeyError(d)],
  ["reply_needs_thread", replyThreadError(d)],
  ["fix_reply_no_sha", isSlackDraft(d) ? null : fixReplyError(d)],
  ["edit_card_fields", editCardError(d)],
].filter(([, e]) => e);
// An engineer-prc-* decision card (Engineer's answer to a reviewer's comment) must show Eric what the reviewer said and what the code does: the comment as a
// markdown blockquote, and a code block or a Today: / Proposed: pair. A skill edit on Dec 8 2026 did not hold (Eric Dec 9 2:48 PM ET "does not show The comment
// that I'm responding to And A snippet", Dec 12 9:11 PM ET "You didn't give me context"; approved on eggbot-bots-prc-context-check, Dec 14 10:12 AM ET).
// The -blk- placeholders and statements are the script's, not questions.
const PRC_QUESTION = /^engineer-prc-\d+-(?!blk-)/;
const BLOCKQUOTE = /^[ \t]{0,3}>[ \t]*\S/m;
const SHOWS_CODE = (t: string) => t.includes("```") || (/\bToday:/.test(t) && /\bProposed:/.test(t));
export function prcContextError(d: any) {
  if (!PRC_QUESTION.test(String(d.id ?? "")) || d.kind === "statement" || d.section === "assistant" || isSlackDraft(d)) return null;
  const parts = [d.context, d.question, d.what_happens_after, ...(Array.isArray(d.details) ? d.details.flatMap((x: any) => (typeof x === "string" ? [x] : Array.isArray(x?.items) ? x.items : [])) : []),
    ...(Array.isArray(d.post_comments) ? d.post_comments.map((c: any) => c?.context) : [])];
  const text = parts.filter((x) => typeof x === "string").join("\n");
  const missing = [BLOCKQUOTE.test(text) ? null : "quote the reviewer's comment as a markdown blockquote (a line starting with >)", SHOWS_CODE(text) ? null : "show the code in a ```code``` block, or a Today: / Proposed: pair"].filter(Boolean);
  return missing.length ? "this review-comment card needs context Eric can read cold: " + missing.join(", and ") : null;
}
/** Everything a raise is checked against: the stored-field rules plus the rules that only apply to a new raise. */
export const raiseChecks = (d: any) => [...storedChecks(d), ["prc_no_context", prcContextError(d)]].filter(([, e]) => e);
/**
 * The error messages of storedChecks(d), without their rule ids.
 *
 * @example
 * ```ts
 * import { storedProblems } from './raise-core.ts'
 * assert.equal(storedProblems({})[1], 'question is required')
 * ```
 */
export const storedProblems = (d: any) => storedChecks(d).map(([, e]) => e);
/**
 * details must be a non-empty array of non-blank strings or {label, items, ordered?} objects (items: non-empty strings). Returns the
 * first error, or null.
 *
 * @example
 * ```ts
 * import { detailsError } from './raise-core.ts'
 * assert.equal(detailsError(['a', { label: 'Steps', items: ['x'] }]), null)
 * assert.match(detailsError([]), /^details must be a non-empty array/)
 * assert.match(detailsError([{ label: 'L', items: ['x'], extra: 1 }]), /unknown key extra/)
 * ```
 */
export function detailsError(v: any) {
  if (!Array.isArray(v) || !v.length) return "details must be a non-empty array (leave it out when there is nothing)";
  for (let n = 0; n < v.length; n++) {
    const e = v[n], at = "details[" + n + "]";
    if (typeof e === "string") { if (!e.trim()) return at + " is a blank string"; continue; }
    if (!e || typeof e !== "object" || Array.isArray(e)) return at + " must be a string or {\"label\",\"items\",\"ordered\"?}";
    for (const k of Object.keys(e)) if (!["label", "items", "ordered"].includes(k)) return at + " has unknown key " + k + " (allowed: label, items, ordered)";
    if (typeof e.label !== "string" || !e.label.trim()) return at + ".label must be a non-empty string";
    if (!Array.isArray(e.items) || !e.items.length || e.items.some((x: any) => typeof x !== "string" || !x.trim())) return at + ".items must be a non-empty array of non-empty strings";
    if ("ordered" in e && typeof e.ordered !== "boolean") return at + ".ordered must be true or false";
  }
  return null;
}
/**
 * details (already valid per detailsError) as plain text lines for the chat card: "- item", "Label:", "1. item".
 *
 * @example
 * ```ts
 * import { detailsText } from './raise-core.ts'
 * assert.equal(detailsText(['a', { label: 'Steps', items: ['x', 'y'], ordered: true }]), '- a\nSteps:\n1. x\n2. y')
 * ```
 */
export const detailsText = (v: any) => v.flatMap((e: any) => typeof e === "string" ? ["- " + e]
  : [e.label + ":", ...e.items.map((x: any, i: any) => (e.ordered ? i + 1 + ". " : "- ") + x)]).join("\n");
/**
 * True when two commit shas name the same commit: case-insensitive, one a prefix of the other, comparing at least 7 characters.
 *
 * @example
 * ```ts
 * import { sameSha } from './raise-core.ts'
 * assert.equal(sameSha('abc1234ff', 'ABC1234'), true)
 * assert.equal(sameSha('abc12', 'abc12'), false)
 * assert.equal(sameSha(null, 'abc1234'), false)
 * ```
 */
export const sameSha = (a: any, b: any) => {
  if (!a || !b) return false;
  const x = String(a).toLowerCase(), y = String(b).toLowerCase();
  const n = Math.min(x.length, y.length);
  return n >= 7 && x.slice(0, n) === y.slice(0, n);
};
/** An undo-pass card (kind undo_pass) carries what revert-check needs: the exact sha, a PR group, the flagged hunks and the two fixed options. */
export function undoPassError(d: any): string | null {
  if (d.undo_pass !== undefined && !isUndoPassCard(d)) return "undo_pass is only for kind undo_pass cards (ab build undo-pass)";
  if (!isUndoPassCard(d)) return null;
  const how = " (build it with ab build undo-pass --pr N --worktree <path>)";
  if (isBlank(d.sha) || !/^[0-9a-f]{7,40}$/i.test(d.sha.trim())) return "undo-pass cards must include sha (7-40 hex commit SHA)" + how;
  if (!/^(?:[\w.-]+)?#\d+$/.test(String(d.group ?? ""))) return "undo-pass cards need a PR group (#1234 or repo#1234)" + how;
  const hunks = d.undo_pass?.hunks;
  if (!Array.isArray(hunks) || !hunks.length || hunks.some((h: any) => isBlank(h?.path) || isBlank(h?.lines) || !Array.isArray(h?.sample_lines))) return "undo_pass.hunks must list each flagged hunk as {path, lines, sample_lines}" + how;
  const ids = (d.options ?? []).map((o: any) => o?.id).join(",");
  if (ids !== UNDO_PASS_YES + ",hold") return "undo-pass cards have exactly the options " + UNDO_PASS_YES + " and hold" + how;
  return null;
}
export const isQaOrReviewCard = (d: any) => d?.raised_by === "QA" || /^qa-/i.test(String(d?.id ?? "")) || d?.kind === "review";
/**
 * True when a card asks about pushing a commit to a PR: "push"/"pushed" in its id, title or question, with a pr:/mypr: group or a
 * PR/branch/commit mention. Never for undo-pass, bot-setup, QA or review cards, or "push hold" wording.
 *
 * @example
 * ```ts
 * import { isPushCard } from './raise-core.ts'
 * assert.equal(isPushCard({ group: '#12', title: 'Push the fix to #12' }), true)
 * assert.equal(isPushCard({ group: 'bots', title: 'Push the fix to #12' }), false)
 * ```
 */
export const isPushCard = (d: any) => {
  // An undo-pass card asks to push a commit that is not stamped yet (Eric's pass is what clears it), so no push rule applies to it.
  if (isUndoPassCard(d)) return false;
  // Bot-setup cards (no group, or group "bots"/"setup") are about the board itself, never a git push on a PR:
  // "grok-pr-..." ids plus "push them to the board" tripped the sha rule (Grok Bot raise refused, Dec 1 7:50 PM).
  if (isSetupGroup(d.group)) return false;
  // A QA "ready" card (the board's review-ready card, or QA's own) asks Eric to look over a PR; it never asks for a push. Its title carries the
  // PR's title, so #2520 "Add employee app device push token endpoints" read as a push card and the stamp gate refused it on every pass
  // (qa-2520-ready-9c8ce2a, review:rows-backend/2520 stuck in ready_card_refused, Dec 21-22 2026).
  if (QA_READY_ANY.test(String(d.id ?? ""))) return false;
  // Any QA or review card (ready, drafts, ...) is about reviewing a PR, never a push: qa-pr-2562-drafts (a teammate PR, unstamped sha) was refused
  // as unstamped_commit for its wording and QA had to reword it (Dec 24 2026 1:06 PM ET).
  if (isQaOrReviewCard(d)) return false;
  const text = [d.id, d.title, d.question].filter(Boolean).join(" ");
  if (/\bpush[\s-]+hold\b/i.test(text)) return false;
  return /\bpush(?:ed)?\b/i.test(text) && (/^(?:pr|mypr):/i.test(d.group ?? "") || /#\d+|\bpr\b|\bbranch\b|\bcommit\b|\bpush\s+(?:it|now|this|the|fixes|to)\b/i.test(text));
};

/**
 * Routine Push / Don't-push cards are retired (Eric, Dec 10 2026, spec sec. 5): his plan approval or decision authorizes implementing,
 * testing, committing and pushing within its scope (src/authorization.ts; hooks/bin/write-approval --authorization). A card whose only
 * question is push-or-hold is refused; a genuine decision (a behavior change outside the approved scope) is a decision card instead.
 */
export const PUSH_CARD_RETIRED = 'push cards are retired: an approved plan or decision already authorizes the push (ab auth check --pr N; hooks/bin/write-approval --action push --sha <HEAD> --authorization auto), and the standing fix kinds use write-approval --standing. If the change departs from what Eric approved, raise a decision card (ab build decision) that explains the change and asks about it, not about pushing';
export function routinePushCardError(d: any): string | null {
  if (!isPushCard(d)) return null;
  const opts = Array.isArray(d.options) ? d.options : [];
  const label = (o: any) => String(o?.label ?? o?.id ?? '');
  const push = opts.filter((o: any) => /^\s*push\b/i.test(label(o)) || o?.id === 'push');
  const hold = opts.filter((o: any) => /\b(don'?t push|do not push|hold|defer|not yet|wait|later)\b/i.test(label(o)) || o?.id === 'hold');
  return push.length >= 1 && push.length + hold.length === opts.length ? 'raise: ' + PUSH_CARD_RETIRED : null;
}

/** A push card names a commit; one that is not the group's stamped SHA (or whose PR head moved) is hidden as stale the moment it lands (cardStale), so
 * it is refused before anything is written: Eric must never be told of a card he cannot see (Engineer push cards, Dec 9-11 2026). */
export function unstampedPushError(d: any, b: any): string | null {
  if (!isPushCard(d) || isBlank(d.group) || isBlank(d.sha)) return null;
  const sha = d.sha.trim().slice(0, 9), stamp = b?.stamps?.[d.group];
  const fix = ' Use ab push-card --bot <name> --pr N --worktree <path> < prose.json: it runs the checks, stamps ' + d.group + ' and raises the card in one step. Do not stamp by hand. Nothing was written.';
  if (!stamp) return 'commit ' + sha + " isn't stamped; run the local checks first (hooks/bin/ci)." + fix;
  const stale = cardStale(d, { stamps: b.stamps, heads: b.heads });
  return stale.stale ? 'commit ' + sha + " isn't stamped (" + stale.reason + '); run the local checks first (hooks/bin/ci).' + fix : null;
}
export const BOT_ID_PREFIX: Record<string, string> = { Planner: "planner-", QA: "qa-", Engineer: "engineer-", "dr eggbot": "eggbot-", "Grok Bot": "grok-" };
export function prefixesFor(bot: any) {
  if (bot === "dr eggbot") return ["eggbot-", "dr-eggbot-"];
  const p = BOT_ID_PREFIX[bot];
  return p ? [p] : [];
}
export function parseGroup(g: any) {
  const s = String(g ?? "").trim();
  let m = /^(?:ticket:)?(ROWS-\d+)$/i.exec(s);
  if (m) return { kind: "ticket", key: m[1].toUpperCase() };
  m = /^#(\d+)$/.exec(s);
  if (m) return { kind: "pr", number: m[1], repo: null };
  m = /^([A-Za-z0-9._-]+)#(\d+)$/.exec(s);
  if (m) return { kind: "pr", repo: m[1], number: m[2] };
  return null;
}
// Bot-setup cards (about the bots themselves, not a ticket or PR) may leave group out, or use one of these, and may have no link.
export const SETUP_GROUPS = new Set(["bots", "setup"]);
// ONE test for "this is a bot-setup card": left out, null, "", any case of bots/setup, or the literal "bots/setup" the refusal text names.
// groupLinkError used to check only undefined or exact "bots"/"setup" while the push and post rules used this looser test, so a setup
// card with group "" / null / "Bots" passed those and was refused missing_group (Grok Bot push card, Dec 4 2026 11:51 AM ET).
export const isSetupGroup = (g: any) => g === undefined || g === null || (typeof g === "string" && (!g.trim() || /^(?:bots|setup|bots\/setup)$/i.test(g.trim())));
export const TICKET_OR_PR_URL = /^https:\/\/(?:linear\.app\/|github\.com\/[^/]+\/[^/]+\/pull\/)/i;
/**
 * Checks a card's group and card_ref (link) and returns {rule, msg} (rule missing_group, missing_link, bad_link or link_mismatch), or
 * null. group must be a ticket (ROWS-1234), a PR (#1234 or repo#1234), or a bot-setup group (left out, "bots", "setup").
 * Mutates d: a set setup group becomes "bots"; a missing card_ref is filled from a ticket or rows-backend PR group; a ticket group with
 * a ROWSHR PR link is regrouped under that PR.
 *
 * @example
 * ```ts
 * import { groupLinkError } from './raise-core.ts'
 * const d: any = { group: '#12' }
 * assert.equal(groupLinkError(d), null)
 * assert.equal(d.card_ref, 'https://github.com/ROWSHR/rows-backend/pull/12')
 * assert.equal(groupLinkError({ group: 'misc' }).rule, 'missing_group')
 * ```
 */
export function groupLinkError(d: any) {
  const url = typeof d.card_ref === "string" ? d.card_ref.trim() : "";
  if (isSetupGroup(d.group)) {
    if (d.group !== undefined) d.group = "bots";
    // A ticket or PR link still needs its matching group; only a setup card goes without either.
    if (url && TICKET_OR_PR_URL.test(url)) return { rule: "missing_group", msg: "group is required and must be a ticket key (ROWS-1234) or a PR (#1234 or repo#1234) when card_ref is a ticket or PR link" };
    if (url && !/^https?:\/\/\S+$/i.test(url)) return { rule: "bad_link", msg: "card_ref must be an http(s) URL when set" };
    return null;
  }
  const g = parseGroup(d.group);
  if (!g) return { rule: "missing_group", msg: "group is required and must be a ticket key (ROWS-1234) or a PR (#1234 or repo#1234), or \"bots\" (or leave group out) for a bot-setup card about the board itself, got " + JSON.stringify(d.group) };
  if (!url) {
    // The link follows from the group for a ticket or a rows-backend PR, so fill it in instead of refusing (Planner left it out, Dec 1 2026).
    const derived = g.kind === "ticket" ? "https://linear.app/rows/issue/" + g.key
      : (!g.repo || g.repo.toLowerCase() === "rows-backend") ? "https://github.com/ROWSHR/rows-backend/pull/" + g.number : "";
    if (!derived) return { rule: "missing_link", msg: "card_ref (or link) is required: a Linear URL for a ticket group, or a GitHub URL for a PR group" };
    d.card_ref = derived;
    return null;
  }
  if (g.kind === "ticket") {
    // A ticket group with a PR link is a card about that PR: regroup it under the PR instead of refusing
    // (Engineer slack-draft group ROWS-5266 + PR 2025 link was refused as bad_link, Dec 2 2026 2:47 PM ET).
    const pr = /^https:\/\/github\.com\/ROWSHR\/([^/]+)\/pull\/(\d+)(?:\/|$|\?|#)/i.exec(url);
    if (pr) { d.group = pr[1].toLowerCase() === "rows-backend" ? "#" + pr[2] : pr[1] + "#" + pr[2]; return null; }
    const m = /^https:\/\/linear\.app\/rows\/issue\/(ROWS-\d+)(?:\/|$|\?)/i.exec(url);
    if (!m) return { rule: "bad_link", msg: "card_ref must be a Linear URL starting with https://linear.app/rows/issue/" + g.key };
    if (m[1].toUpperCase() !== g.key) return { rule: "link_mismatch", msg: "card_ref ticket key must match group " + g.key };
    return null;
  }
  const m = /^https:\/\/github\.com\/ROWSHR\/([^/]+)\/pull\/(\d+)(?:\/|$|\?)/i.exec(url);
  if (!m) return { rule: "bad_link", msg: "card_ref must be a GitHub URL of the form https://github.com/ROWSHR/<repo>/pull/<number>" };
  if (m[2] !== g.number) return { rule: "link_mismatch", msg: "card_ref PR number must match group" };
  if (g.repo && g.repo.toLowerCase() !== m[1].toLowerCase()) return { rule: "link_mismatch", msg: "card_ref repo must match group " + g.repo };
  return null;
}
/**
 * what_happens_after's error, or null: required, with at least AFTER_MIN_WORDS (4) plain words besides ids.
 *
 * @example
 * ```ts
 * import { afterError } from './raise-core.ts'
 * assert.equal(afterError('Engineer merges the PR today'), null)
 * assert.match(afterError('ok'), /at least 4 plain words/)
 * ```
 */
export function afterError(t: any) {
  if (typeof t !== "string" || !t.trim()) return "what_happens_after is required, in plain words";
  if (words(t).length < AFTER_MIN_WORDS) return "what_happens_after needs at least " + AFTER_MIN_WORDS + " plain words";
  return null;
}
/**
 * The options error of a card, or null. Needs at least two options, none preselected, except: a free-text card (allowCustom, no
 * options), a findings review card, or a GitHub comment card (posts from its own post_text). Slack drafts must have no options.
 *
 * @example
 * ```ts
 * import { optionsShapeError } from './raise-core.ts'
 * assert.match(optionsShapeError({ options: [{ id: 'a', label: 'A' }] }), /at least two options/)
 * assert.equal(optionsShapeError({ allowCustom: true }), null)
 * ```
 */
export function optionsShapeError(d: any) {
  if (isSlackDraft(d)) return Array.isArray(d.options) && d.options.length ? "slack_draft cards use Send to Slack / Don't send, not options" : null;
  const freeText = d.allowCustom === true && (!Array.isArray(d.options) || d.options.length === 0);
  if (freeText) return null;
  if (isPerFindingReviewCard(d) && (!Array.isArray(d.options) || d.options.length === 0)) return null;
  // A GitHub comment card posts from its own field (Post / Don't post): it needs no options of its own.
  if (githubDraftOf(d) !== null && !(Array.isArray(d.options) && d.options.length >= 2)) return null;
  if (!Array.isArray(d.options) || d.options.length < 2) return "need at least two options with unique ids (or a free-text card: allowCustom true and no options)";
  if (d.options.some((o: any) => o && (o.selected === true || o.preselected === true || o.default === true))) return "options must not be preselected";
  return null;
}
/** options[].hands_to (src/routing.ts handsToOf): another board bot, on a plain single-choice option that posts nothing to GitHub. */
export function handsToError(d: any): string | null {
  for (const o of Array.isArray(d.options) ? d.options : []) {
    if (o?.hands_to === undefined) continue;
    if (!BOARD_BOTS.has(o.hands_to)) return "options[" + JSON.stringify(String(o?.id ?? "")) + "].hands_to must be one of Planner, QA, Engineer, dr eggbot, Grok Bot";
    if (o.hands_to === d.raised_by) return "options[" + JSON.stringify(String(o?.id ?? "")) + "].hands_to names the card's own author; leave it out (answers already go to the author)";
    if (d.multiSelect === true) return "hands_to works on single-choice cards only (multiSelect picks go to the author)";
    if (!isBlank(o.post_text) || !isBlank(o.path)) return "hands_to cannot be on an option that posts to GitHub";
  }
  return null;
}
export const fail = (rule: any, msg: any) => ({ rule, msg });
/**
 * New-write / re-raise checks, run by writeRaise after the author is filled: raised_by is a board bot, the id has that bot's prefix,
 * then Slack draft, what_happens_after, options and hands_to, group and link (groupLinkError, which may fill or change group/card_ref),
 * a PR group for review cards, and priority. Returns the first failure as {rule, msg} (msg starts with `cmd: `), or null. Does not infer
 * the author from the id prefix. scriptStatement: a script's kind "statement" card skips the Slack and options checks.
 *
 * @example
 * ```ts
 * import { raiseShapeError } from './raise-core.ts'
 * assert.equal(raiseShapeError({ id: 'qa-x' }, 'raise').rule, 'no_bot')
 * assert.equal(raiseShapeError({ id: 'x-1', raised_by: 'QA' }, 'raise').rule, 'bad_id_prefix')
 * ```
 */
export function raiseShapeError(d: any, cmd: any, scriptStatement = false) {
  if (!BOARD_BOTS.has(d.raised_by)) return fail("no_bot", cmd + ": --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> is required (or set raised_by in the JSON). A re-raise may omit it only when the card already has a stored author.");
  const prefixes = prefixesFor(d.raised_by);
  if (!prefixes.some((p: any) => String(d.id || "").startsWith(p))) return fail("bad_id_prefix", cmd + ": id must start with " + BOT_ID_PREFIX[d.raised_by] + " when the author is " + d.raised_by);
  const statement = scriptStatement && d.kind === 'statement';   // only a script's card: `ab raise` never accepts a statement kind
  const slack = statement ? null : slackDraftError(d);
  if (slack) return fail("bad_slack_draft", cmd + ": " + slack);
  const after = afterError(d.what_happens_after);
  if (after) return fail("no_after", cmd + ": " + after);
  const opts = statement ? null : optionsShapeError(d) ?? handsToError(d);
  if (opts) return fail("bad_options", cmd + ": " + opts);
  const gl = groupLinkError(d);
  if (gl) return fail(gl.rule, cmd + ": " + gl.msg);
  if (Array.isArray(d.post_comments) && d.post_comments.length && (parseGroup(d.group)?.kind !== "pr" || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/i.test(String(d.card_ref ?? ""))))
    return fail("review_card_needs_pr", cmd + ": a review card (post_comments) needs a PR group (#1234 or repo#1234) and the matching GitHub PR link in card_ref; a re-raise that leaves them out keeps the stored ones");
  if (!isPriority(d.priority)) return fail("no_priority", cmd + ": priority is required and must be high, medium or low");
  return null;
}
/** Every problem on a card in one pass, as [rule, message] pairs, so ONE correction fixes the lot (each check alone stops at its first
 *  error: Engineer's card was refused five rules on five tries in 22s, Dec 7 2026 4:25 PM ET). Best effort, on a copy; never changes a verdict.
 *  Used by the ab refusal text and by the card builders' preflight.
 *
 * @example
 * ```ts
 * import { allRaiseProblems } from './raise-core.ts'
 * const rules = allRaiseProblems({ foo: 1 }).map(([rule]) => rule)
 * assert.ok(rules.includes('unknown_field') && rules.includes('no_context') && rules.includes('no_priority'))
 * ```
 */
export function allRaiseProblems(input: any): [string, string][] {
  const out: [string, string][] = [];
  const add = (r: string, m: any) => { if (m && !out.some((x) => x[0] === r && x[1] === String(m))) out.push([r, String(m)]); };
  try {
    const d = structuredClone(input); delete d.link;
    for (const k of Object.keys(d)) if (!ALLOWED.has(k) && k !== "video") add("unknown_field", "unknown field " + k + " (allowed: " + [...ALLOWED].join(", ") + ", link)");
    if (d.options !== undefined && !Array.isArray(d.options)) add("bad_options", "options must be an array when set");
    if (!Array.isArray(d.options)) d.options = [];
    const ids = d.options.map((o: any) => o?.id);
    if (d.options.some((o: any) => !o?.id || !o?.label) || new Set(ids).size !== ids.length || ids.includes("custom")) add("bad_options", "options need unique id+label (and string post_text when set); 'custom' is reserved");
    if (input.link && !d.card_ref) d.card_ref = input.link;
    if (typeof d.context === 'string') d.context = splitLongParagraphs(d.context);
    if (Array.isArray(d.details)) d.details = splitLongDetails(d.details);
    splitProseFields(d);
    add("post_approval_fields", inferPrcAnswersComment(d));
    for (const [r, e] of raiseChecks(d)) add(r as string, e);
    if (d.section !== "assistant") { add("no_after", afterError(d.what_happens_after)); add("bad_options", optionsShapeError(d)); }
    const gl = groupLinkError(d); if (gl) add(gl.rule, gl.msg);
    if (!isPriority(d.priority)) add("no_priority", "priority is required and must be high, medium or low");
  } catch { /* best effort */ }
  return out;
}
/**
 * A new empty board document: updated_at at the epoch, no decisions, empty glance lists.
 *
 * @example
 * ```ts
 * import { EMPTY_BOARD } from './raise-core.ts'
 * assert.deepEqual(EMPTY_BOARD().decisions, [])
 * assert.equal(EMPTY_BOARD().updated_at, '1970-01-01T00:00:00.000Z')
 * ```
 */
export const EMPTY_BOARD = () => ({ updated_at: new Date(0).toISOString(), decisions: [] as Json[], glance: { waiting: [], tickets: [], others: [], mine: [] } });

// ---- the raise pipeline ----

/**
 * Every check and normalisation of a raise that needs no board: id, options, flags, details, per-field lint (raiseChecks), finding context,
 * quiet swap, code fences, ticket links, Slack-draft misuse. Returns the first refusal as a Fail (exit code 2), or null. Mutates d: long
 * paragraphs split, empty details dropped, options defaulted to [], assistant fields trimmed, a string answers_comment.pr made a number,
 * QA's post texts quiet-swapped, code fenced, ticket/PR refs linked, context trimmed. `cmd` is "raise", "assistant" or "slack-draft"; it
 * words the messages, and "assistant" adds the assistant rules. opts.statement: a script's kind "statement" card skips the diagram,
 * raw-ticket, what_happens_after, link and Slack checks.
 *
 * @example
 * ```ts
 * import { lintRaise } from './raise-core.ts'
 * const f: any = lintRaise({ id: 'Bad Id' }, 'raise')
 * assert.equal(f.rule, 'bad_id')
 * assert.match(f.msg, /use "bad-id"/)
 * ```
 */
export function lintRaise(d: Json, cmd: string, opts: { statement?: boolean } = {}): Fail | null {
  const asAssistant = cmd === 'assistant';
  const statement = !!opts.statement && d.kind === 'statement';
  if (!ID_RE.test(d.id || '')) {
    // Say which id failed and hand back a fixed one, so the bot retries right the first time (Planner sent an uppercase ticket key, Dec 1 2026).
    const fixed = String(d.id ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 81);
    return refuse('bad_id', 'id must be lowercase-kebab, 3-81 chars (got ' + JSON.stringify(String(d.id ?? '').slice(0, 100)) + ')' + (ID_RE.test(fixed) ? '; use "' + fixed + '"' : ''));
  }
  if (typeof d.context === 'string') d.context = splitLongParagraphs(d.context);
  splitProseFields(d);
  // Same for details: an over-long detail entry or list item becomes several at sentence ends
  // (Engineer raise refused for 295- and 314-char details items, Dec 1 2026 8:22 PM ET).
  if (Array.isArray(d.details)) d.details = splitLongDetails(d.details);
  // An empty details list says nothing: drop it instead of refusing (Planner's planner-rows-6233-ncs-rates refused twice for details: [], Dec 15 2026 8:53 AM ET).
  if (Array.isArray(d.details) && !d.details.length) delete d.details;
  if (d.options !== undefined && !Array.isArray(d.options)) return refuse('bad_options', 'options must be an array when set');
  d.options = Array.isArray(d.options) ? d.options : [];
  const freeText = d.allowCustom === true && d.options.length === 0;
  if (asAssistant && !freeText && !isPerFindingReviewCard(d) && d.options.length < 2) return refuse('bad_options', "assistant: need at least two options (usual set: Apply it, Don't apply, Change it)");
  const ids = d.options.map((o: Json) => o.id);
  if (d.options.length && (d.options.some((o: Json) => !o.id || !o.label || ('post_text' in o && typeof o.post_text !== 'string')) || new Set(ids).size !== ids.length || ids.includes('custom'))) return refuse('bad_options', "options need unique id+label (and string post_text when set); 'custom' is reserved");
  for (const k of ['multiSelect', 'allowCustom', 'pinned']) if (k in d && typeof d[k] !== 'boolean') return refuse('bad_flag', k + ' must be true or false');
  if ('details' in d) { const e = detailsError(d.details); if (e) return refuse('bad_details', e); }
  if ('priority' in d && !isPriority(d.priority)) return refuse('bad_priority', 'priority must be high, medium or low');
  // A card that says "No answer needed" with nothing to pick or post is a notice, not a question (Eric, eggbot-checkup-2026-12-08, Dec 8 2026 9:39 AM ET).
  if (!statement && !freeText && !isSlackDraft(d) && githubDraftOf(d) === null && d.options.length === 0
    && !(Array.isArray(d.post_comments) && d.post_comments.length > 0) && /no answer needed/i.test(String(d.what_happens_after ?? '')))
    return refuse('nothing_to_answer', 'nothing for Eric to answer: post it with ab say --ref ' + d.id);
  if (asAssistant) {
    const e = assistantFieldError(d);
    if (e) return refuse('assistant_fields', 'assistant: ' + e);
    for (const k of ['rule', 'seen', 'proposed_fix', 'bot']) if (typeof d[k] === 'string') d[k] = d[k].trim();
    if (d.fixes) d.fixes = d.fixes.map((f: Json) => ({ id: f.id.trim(), seen: f.seen.trim(), proposed: f.proposed.trim() }));
  }
  // A script statement (a placeholder, a notice) is not a decision for Eric: quoted review text may mention a ticket or a timeline word.
  // A PR number given as "1838" or "#1838" is the PR number (Engineer raise refused, Dec 2 2026 10:15 AM ET).
  if (d.answers_comment && typeof d.answers_comment === 'object' && typeof d.answers_comment.pr === 'string' && /^#?\d+$/.test(d.answers_comment.pr.trim())) d.answers_comment.pr = Number(d.answers_comment.pr.trim().replace('#', ''));
  const prcErr = inferPrcAnswersComment(d);
  if (prcErr) return refuse('post_approval_fields', prcErr);
  const checks = raiseChecks(d).filter(([rule]) => !(statement && (rule === 'missing_diagram' || rule === 'raw_ticket_text')));
  // Name a missing what_happens_after in the same refusal, so one retry fixes everything (Engineer needed 4 tries, Dec 2 2026 10:15 AM ET).
  const after = statement ? null : afterError(d.what_happens_after);
  if (checks.length) return refuse(checks[0][0] as string, [...checks.map(([, e]) => e), ...(after ? [after] : [])].join('\nab: '));
  // New and re-raised findings must carry the story Eric reads before deciding (never posted).
  for (const [i, c] of (Array.isArray(d.post_comments) ? d.post_comments : []).entries()) { const e = missingContextError(c, `post_comments[${i}]`); if (e) return refuse('no_finding_context', e); }
  // The quiet-swap trim is QA's review-comment style only: Engineer's replies (and every other bot's drafts) post as written
  // (it cut Engineer's #2446 Bugbot reply to "`updateOrCreateQuietly()`", Eric t1315u, Dec 13 2026 4:01 PM ET).
  if (authorOf(d) === QUIET_SWAP_AUTHOR) {
    for (const c of Array.isArray(d.post_comments) ? d.post_comments : []) applyQuietSwap(c);
    if (typeof d.post_text === 'string') d.post_text = quietSwapText(d.post_text);
    for (const o of d.options) if (typeof o.post_text === 'string') o.post_text = quietSwapText(o.post_text);
  }
  applyCodeFences(d);
  if (!statement) linkCardRefs(d);
  const links = statement ? null : cardTicketLinkError(d);
  if (links) return refuse('ticket_link', links);
  if (!statement) {
    const slackMisuse = misplacedSlackDraftError(d);
    if (slackMisuse) return refuse('use_slack_draft', cmd + ': ' + slackMisuse);
  }
  d.context = d.context.trim();
  return null;
}

export type RaiseOpts = {
  cmd: string;
  now?: Date;
  /** Script cards only: a `kind: 'statement'` card needs no options and no answer from Eric. `ab raise` never sets it. */
  statement?: boolean;
  /** CLI --video: copies the file and returns the stored path (may exit the process itself on a bad file). */
  video?: (id: string) => string;
  /**
   * Not read by writeRaise. The declined-draft callback that is used is sqlBoardIO's own `onDeclined` option (passed to storeRows): a re-raise
   * of a draft Eric declined is dropped there, and the CLI says so on stderr and logs it.
   */
  onDeclined?: (x: { repo: string; pr: number; row: Json; cardId: string | null }) => void;
  /** `ab raise --check`: run every refusal the real write runs (cleared, archived, lifecycle, stored-card shape rules), then stop before
   *  storing. --check used to skip raiseShapeError, so a bad group passed --check and was refused missing_group on the real raise
   *  (Grok Bot push card, Dec 4 2026 11:51 AM ET). */
  dryRun?: boolean;
};

/**
 * The tail of a cleared-id refusal. A cleared PR-comment placeholder (engineer-prc-<pr>-<comment>[-n]) has no card left to `ab reply` on, so
 * the generic tail sent Engineer nowhere and it retried: name the route that works, a note on the comment's wake item (ab say --ref prc:...).
 * Engineer re-raised engineer-prc-2365-4865303493 after the Dec 10 2026 Engineer-revamp clear and woke Grok Bot, 4:28 PM ET.
 */
function clearedTail(d: Json): string {
  const m = /^engineer-prc-(\d{3,6})-(r?\d+)(?:-\d+)?$/.exec(String(d.id));
  if (!m) return TERMINAL_TAIL;
  const repo = /github\.com\/[^/]+\/([^/]+)\/pull\//.exec(String(d.card_ref ?? d.link ?? ''))?.[1] ?? /^([\w.-]+)#\d+$/.exec(String(d.group ?? ''))?.[1] ?? 'rows-backend';
  return 'Terminal (exit 4): do not retry, and do not raise the same ask under another id. This PR comment\'s card was taken down on purpose. To report what you did on the comment, run ab say --ref prc:' + repo + '/' + m[1] + ':' + m[2] + ' "text".';
}

// QA "ready" cards (Dec 15 2026): QA raised qa-pr-2439-ready-879ee09 and qa-2439-ready-879ee09 for the same PR and commit, because it uses both
// id formats. One format is stored, qa-pr-<N>-ready-<sha>, and a second open ready card for the same PR and commit is refused.
const QA_READY_ID = /^qa-(pr-)?(\d+)-ready-([0-9a-f]{7,40})$/i;
/** The PR and commit a QA ready card id names, in either format, or null. */
export function qaReadyKey(id: unknown): { pr: string; sha: string; short: boolean } | null {
  const m = QA_READY_ID.exec(String(id ?? ''));
  return m ? { pr: m[2], sha: m[3].toLowerCase(), short: !m[1] } : null;
}
/**
 * The id a raise is stored under: qa-<N>-ready-<sha> becomes qa-pr-<N>-ready-<sha>, unless that short id is already on the board (raised before
 * this rule), which keeps its id so re-raising it still updates that card. Any other id is returned as is.
 *
 * @example
 * ```ts
 * import { storedQaReadyId } from './raise-core.ts'
 * assert.equal(storedQaReadyId({ decisions: [] }, 'qa-12-ready-abcdef1'), 'qa-pr-12-ready-abcdef1')
 * assert.equal(storedQaReadyId({ decisions: [{ id: 'qa-12-ready-abcdef1' }] }, 'qa-12-ready-abcdef1'), 'qa-12-ready-abcdef1')
 * ```
 */
export function storedQaReadyId(b: Json, id: string): string {
  if (!qaReadyKey(id)?.short) return id;
  return (Array.isArray(b?.decisions) ? b.decisions : []).some((x: Json) => x?.id === id) ? id : canonicalQaReadyId(id);
}
/** qa-<N>-ready-<sha> stored as qa-pr-<N>-ready-<sha>. */
export const canonicalQaReadyId = (id: string): string => { const k = qaReadyKey(id); return k?.short ? 'qa-pr-' + k.pr + '-ready-' + k.sha : id; };

// One QA ready card per PR (Eric, Dec 17 2026 4:41 PM ET, card eggbot-bots-qa-ready-dedupe: "Yes, enforce one ready card per commit"): QA raised
// qa-pr-2538-ready (commit only in its sha field) and qa-pr-2538-ready-7b18331 for the same commit, and both sat on Home. A ready card is also
// qa-pr-<N>-ready with no commit in the id (its sha field then names the commit); a second one for the same commit is refused, and a raise of a ready
// card replaces every other open ready card for that PR (another commit, or none known).
const QA_READY_ANY = /^qa-(pr-)?(\d+)-ready(?:-([0-9a-f]{7,40}))?$/i;
/** The PR and commit of a QA ready card (the commit from its id, else its sha field; null when neither names one), or null for any other card. */
export function qaReadyCard(d: Json): { pr: string; sha: string | null } | null {
  const m = QA_READY_ANY.exec(String(d?.id ?? ''));
  if (!m) return null;
  const sha = m[3] ?? (typeof d?.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(d.sha) ? d.sha : null);
  return { pr: m[2], sha: sha ? sha.toLowerCase() : null };
}

/**
 * A new QA ready card whose PR and commit (from its id, either format) already have an open ready card under another id: the refusal message
 * naming that card, or null. An answered or replaced card does not block, and neither does another commit. sha is the new card's sha field,
 * used when its id names no commit.
 *
 * @example
 * ```ts
 * import { openQaReadyDuplicate } from './raise-core.ts'
 * const open = [{ id: 'qa-pr-12-ready-abcdef1' }]
 * assert.match(openQaReadyDuplicate(open, 'qa-12-ready-abcdef1'), /repeats the open QA ready card qa-pr-12-ready-abcdef1/)
 * assert.equal(openQaReadyDuplicate(open, 'qa-12-ready-1234567'), null)
 * ```
 */
export function openQaReadyDuplicate(cards: Json[], id: string, sha?: unknown): string | null {
  const ready = qaReadyCard({ id, sha });
  if (!ready?.sha) return null;
  const open = (Array.isArray(cards) ? cards : []).find((x: Json) => {
    const o = x?.id !== id && !x?.answer && !x?.superseded_by ? qaReadyCard(x) : null;
    return !!o?.sha && o.pr === ready.pr && sameSha(o.sha, ready.sha!);
  });
  return open ? 'refusing: ' + id + ' repeats the open QA ready card ' + open.id + ' for #' + ready.pr + ' at ' + ready.sha + '. Update that card by re-raising its id. ' + TERMINAL_TAIL : null;
}

/**
 * The refusal for raising an id whose card is closed for good, or null: cleared by Eric, answered and archived, sent out, or answered with a final
 * answer. `ab raise` and `ab build --raise` (with or without --check) run it before any field rule, so a bot learns the card is closed, and what to do
 * instead, before it fixes formatting on a card it can never raise (GB-330: Engineer re-raised engineer-prc-2446-blk-conflict-ff1ff19, Dec 29 2026).
 * A card the script closed (answered_by 'script', e.g. a blocker placeholder pr-watch cleared) names its open next generation (`<id>-<n>`) when there
 * is one; a card Eric answered (app, chat or voice, a dismissal) says he did, with his answer. A card his note cleared is left to writeRaise
 * (it reopens when the ask changed). Exit 4, terminal for this id.
 *
 * @example
 * ```ts
 * import { closedCardRefusal } from './raise-core.ts'
 * const io = { load: () => ({ b: { decisions: [
 *   { id: 'engineer-prc-7-blk-conflict-abcdef1', answer: { answer: 'script', answer_label: 'Cleared: this blocker is gone.', answered_by: 'script' } },
 *   { id: 'engineer-prc-7-blk-conflict-abcdef1-2', kind: 'statement' },
 *   { id: 'engineer-pr-7-merge', answer: { answer: 'keep', answer_label: 'Keep it failing', answered_by: 'chat' } },
 * ] } }), isCleared: () => false, archived: () => false } as any
 * assert.match(closedCardRefusal(io, { id: 'engineer-prc-7-blk-conflict-abcdef1' })!.msg, /raise engineer-prc-7-blk-conflict-abcdef1-2 instead/)
 * assert.match(closedCardRefusal(io, { id: 'engineer-pr-7-merge' })!.msg, /Eric answered it \(chat\): "Keep it failing"/)
 * assert.equal(closedCardRefusal(io, { id: 'engineer-new' }), null)
 * ```
 */
export function closedCardRefusal(io: Pick<BoardIO, 'load' | 'isCleared' | 'archived'>, d: Json): Fail | null {
  const id = String(d?.id ?? '');
  if (!id) return null;
  const f = io.load();
  const list: Json[] = 'b' in f && Array.isArray(f.b.decisions) ? f.b.decisions : [];
  const prev = list.find((x) => x?.id === id);
  if (!prev) {
    if (io.isCleared(id)) return refuse('cleared', 'refusing: ' + id + ' was cleared before. ' + clearedTail(d), 4);
    if (io.archived(id)) return refuse('archived', 'refusing: ' + id + ' was answered and archived. ' + TERMINAL_TAIL, 4);
    return null;
  }
  if (sentOut(prev)) return refuse('already_sent', 'refusing: ' + id + ' ' + sentOutReason(prev), 4);
  if (!prev.answer || clearedByNote(prev)) return null;
  const label = String(prev.answer.answer_label ?? prev.answer.answer ?? '').slice(0, 160);
  if (prev.answer.answered_by === 'script') {
    const gen = (x: Json) => typeof x?.id === 'string' && x.id.startsWith(id + '-') && /^\d+$/.test(x.id.slice(id.length + 1));
    const next = list.filter((x) => gen(x) && !x.answer && !x.superseded_by && !sentOut(x)).sort((a, b) => Number(b.id.slice(id.length + 1)) - Number(a.id.slice(id.length + 1)))[0];
    return refuse('answered', 'refusing: ' + id + ' is closed: the script closed it ("' + label + '"), not Eric, and a closed id is never raised again. '
      + (next ? 'This blocker\'s open card is ' + next.id + ': raise ' + next.id + ' instead (same content, that id).'
        : 'If the blocker came back, the latest pr-watch wake names the card to raise (ab context --bot Engineer); if it is gone, there is nothing to raise.')
      + ' Terminal for ' + id + ' (exit 4): do not retry this id.', 4);
  }
  return refuse('answered', 'refusing: ' + id + ' is already answered; never restore an answered decision. Eric answered it (' + String(prev.answer.answered_by ?? 'app') + '): "' + label
    + '". Apply his answer; do not ask him again under another id. ' + TERMINAL_TAIL, 4);
}

/**
 * The board part of a raise, atomic (see the header): refuses a cleared or archived id, applies the shared reraise() lifecycle, the shape rules that
 * need the stored card (author, group, link kept on a re-raise), stamps created_at / updated_at / reraised_at and stores the board. d must have
 * passed lintRaise. Returns the stored card, or the refusal with the exit code `ab` gives it (board untouched).
 * Side effects (through io, in one transaction): writes the board document; a new qa-<N>-ready-<sha> id is stored as qa-pr-<N>-ready-<sha>
 * (d.id is changed); older open push cards for the same group at another sha, older open QA ready cards for the same PR, and
 * open PR-comment placeholders this card names are marked superseded_by it. o.video may copy a file. o.dryRun stops before any write.
 * Declined findings: post_comments are run through carryDeclined only for a group shaped "pr:<repo>/<n>", which raiseShapeError then refuses
 * (missing_group), so in practice nothing is carried here; declined rows are handled when the board is stored (sqlBoardIO, storeRows).
 * Exit codes: 2 for field rules, 4 for terminal refusals (cleared, archived, duplicate QA ready, lifecycle, retired push card), 6 when the
 * write fails (NOT POSTED).
 *
 * @no-example writes the board document through io
 */
export function writeRaise(io: BoardIO, d: Json, o: RaiseOpts): RaiseOk | Fail {
  const now = () => (o.now ?? new Date()).toISOString();
  const title = d.title.trim();
  return io.tx((): RaiseOk | Fail => {
    const f = io.load();
    if ('error' in f) return refuse(undefined, f.error);
    const b = f.b;
    b.decisions = Array.isArray(b.decisions) ? b.decisions : [];
    // A short-format id already on the board keeps its id, so re-raising it still updates that card.
    d.id = storedQaReadyId(b, d.id);
    if (io.isCleared(d.id)) return refuse('cleared', 'refusing: ' + d.id + ' was cleared before. ' + clearedTail(d), 4);
    const prGroup = /^pr:([^/]+)\/(\d+)$/.exec(d.group || '');
    if (prGroup && Array.isArray(d.post_comments)) d.post_comments = carryDeclined(declinedForPr(b, prGroup[1], Number(prGroup[2])), d.post_comments).comments;
    const k = b.decisions.findIndex((x: Json) => x.id === d.id);
    if (k < 0 && io.archived(d.id)) return refuse('archived', 'refusing: ' + d.id + ' was answered and archived. ' + TERMINAL_TAIL, 4);
    const dupReady = k < 0 ? openQaReadyDuplicate(b.decisions, d.id, d.sha) : null;
    if (dupReady) return refuse('duplicate_qa_ready', dupReady, 4);
    // The shared card lifecycle decides: a final answer is never restored; a card his note cleared comes back fresh when
    // the ask changed (his old answer asks stay as history under a retired id); an unchanged re-raise keeps his note parked.
    const again = reraise(k >= 0 ? b.decisions[k] : undefined, d);
    if (!again.ok) return (again.rule === 'answered' && closedCardRefusal(io, d)) || refuse(again.rule, 'refusing: ' + d.id + ' ' + again.reason, 4);
    // His answer the bot has not read yet must survive the reopen: it is returned (unread_answers) and stays NEW in ab context.
    let unreadAnswers: RaiseOk['unreadAnswers'] = [];
    if (again.reopened) {
      const readAt = io.itemReadAt('decision:' + d.id);
      const retired = new Set(retireAnswerAsks(b, d.id));
      unreadAnswers = (b.asks ?? []).filter((a: Json) => retired.has(a.id) && readAt < a.at).map((a: Json) => ({ id: a.id, at: a.at, text: a.text }));
    }
    if (Array.isArray(d.post_comments)) carryPendingBot(k >= 0 ? b.decisions[k].post_comments : undefined, d.post_comments, findingNumber, new Date(), true);
    // A re-raise updates the finding's existing row: keep each finding's row reference by number (same file).
    if (k >= 0 && Array.isArray(d.post_comments)) d.post_comments.forEach((c: Json, i: number) => {
      const was = (b.decisions[k].post_comments ?? []).find((q: Json, j: number) => findingNumber(q, j) === findingNumber(c, i));
      if (was && typeof was.review === 'string' && !c.review && was.path === c.path) c.review = was.review;
    });
    if (k >= 0 && o.cmd !== 'assistant' && b.decisions[k].section === 'assistant') return refuse('assistant_misuse', 'raise: ' + d.id + ' is a Dr. Assistant card; use ab assistant');
    if (k >= 0 && o.cmd === 'assistant' && b.decisions[k].section !== 'assistant') return refuse('assistant_misuse', 'assistant: ' + d.id + ' is already a Home decision; use a new id');
    if (d.repeat_of !== undefined) {
      d.repeat_of = d.repeat_of.trim();
      if (!io.cardKnown(b, d.repeat_of)) return refuse('unknown_repeat_of', 'repeat_of: no open, answered or archived card ' + d.repeat_of);
    } else if (k >= 0 && b.decisions[k].repeat_of) d.repeat_of = b.decisions[k].repeat_of;
    d.card_ref = d.card_ref ?? null;
    // A re-raise that leaves out group / card_ref keeps the stored ones (like raised_by and priority); an explicit value wins.
    if (k >= 0) {
      if (d.group === undefined && b.decisions[k].group !== undefined) d.group = b.decisions[k].group;
      if (d.card_ref === null && b.decisions[k].card_ref) d.card_ref = b.decisions[k].card_ref;
    }
    if (typeof d.svg === 'string') d.svg = sanitizeSvg(d.svg);
    if (!('raised_by' in d) && k >= 0 && b.decisions[k].raised_by) d.raised_by = b.decisions[k].raised_by;
    fillAuthor(d);
    const shape = raiseShapeError(d, o.cmd, o.statement);
    if (shape) return refuse(shape.rule, shape.msg);
    const retired = routinePushCardError(d);
    if (retired) return refuse('push_card_retired', retired, 4);
    const unstamped = unstampedPushError(d, b);
    if (unstamped) return refuse('unstamped_commit', unstamped);
    if (o.dryRun) return { ok: true, d, stored: d, created: k < 0, unreadAnswers, updated_at: '' };
    if (o.video) d.video = o.video(d.id);
    else if (k >= 0 && typeof b.decisions[k].video === 'string') d.video = b.decisions[k].video;
    // created_at and updated_at go last, side by side. New: updated_at = created_at. Re-raise: updated_at = now,
    // and the stored created_at wins over a passed one (a passed one only fills a card that has none).
    const created = (k >= 0 && b.decisions[k].created_at) || d.created_at || (k >= 0 ? undefined : now());
    delete d.created_at;
    if (created) d.created_at = created;
    d.updated_at = k >= 0 ? now() : created;
    // reraised_at moves on a re-raise only (updated_at also moves on an answer): a claim from an earlier copy never closes this one.
    delete d.reraised_at;
    if (k >= 0) d.reraised_at = d.updated_at;
    // title goes first after id.
    const { id, title: _t, ...rest } = d;
    const stored: Json = { id, title, ...rest };
    if (k >= 0) b.decisions[k] = stored;
    else b.decisions.push(stored);
    if (isPushCard(stored) && stored.group && stored.sha) {
      for (const prev of b.decisions) {
        if (prev.id !== stored.id && !prev.answer && !prev.superseded_by && isPushCard(prev) && prev.group === stored.group && (!prev.sha || !sameSha(prev.sha, stored.sha))) {
          prev.superseded_by = stored.id;
          if (!prev.stale_reason) prev.stale_reason = 'SHA moved to ' + stored.sha.slice(0, 9);
        }
      }
    }
    const ready = qaReadyCard(stored);
    if (ready) {
      for (const prev of b.decisions) {
        const o = prev.id !== stored.id && !prev.answer && !prev.superseded_by ? qaReadyCard(prev) : null;
        if (o && o.pr === ready.pr) {
          prev.superseded_by = stored.id;
          if (!prev.stale_reason) prev.stale_reason = 'Replaced by ' + stored.id + ' (one QA ready card per PR)';
        }
      }
    }
    // A real card that names a comment replaces Engineer's leftover "handling" placeholder for it.
    if (stored.kind !== 'statement' && !PRC_ID.test(String(stored.id))) {
      for (const prev of b.decisions) {
        const m = prev.id !== stored.id && !prev.answer && !prev.superseded_by && isPrCommentPlaceholder(prev) ? PRC_ID.exec(String(prev.id)) : null;
        if (m && cardNamesComment(stored, '', m[2], Number(m[1]))) {
          prev.superseded_by = stored.id;
          if (!prev.stale_reason) prev.stale_reason = 'Replaced by ' + stored.id;
        }
      }
    }
    let updated_at: string;
    try { updated_at = io.save(b); } catch (e: any) { return refuse('not_posted', 'NOT POSTED: card ' + d.id + ' could not be written (' + String(e?.message ?? e).slice(0, 200) + ')', 6); }
    return { ok: true, d, stored, created: k < 0, unreadAnswers, updated_at };
  });
}

/**
 * The ui_log row (and ticket event) of a board operation: `ab` logs raise after it knows whether the live server serves the card.
 * Inserts JSON.stringify(line) into ui_log, then logEvent(db, {...line, ...ev}) (src/ticket-events.ts). Returns the logged JSON.
 *
 * @no-example writes ui_log and ticket event rows
 */
export function writeLog(db: DatabaseSync, line: Json, ev: Json = {}): string {
  const json = JSON.stringify(line);
  db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(json);
  logEvent(db, { ...line, ...ev });
  return json;
}

/** The post-write check's default report: a review row on Eric's turn that no card on his Home shows (hydrateRows rules this out, so it is a board bug). */
export const reportHiddenRows = (gaps: HiddenRow[]): void => {
  for (const g of gaps) console.error(`ab: visibility check: ${g.repo}#${g.pr} ${g.row} is ${rowVisibilityLabel({ state: 'hidden', card: g.card, why: g.why })}`);
};

/**
 * A card id the board knows: on the board (open or answered), archived, or cleared (kept in ui_tombstones so ab restore can bring it back). Used by repeat_of.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { cardKnownIn } from './raise-core.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec('CREATE TABLE archive_cards (card_id TEXT); CREATE TABLE ui_tombstones (card_id TEXT)')
 * db.prepare('INSERT INTO archive_cards VALUES (?)').run('qa-old')
 * assert.equal(cardKnownIn(db, { decisions: [{ id: 'qa-open' }] }, 'qa-open'), true)
 * assert.equal(cardKnownIn(db, { decisions: [] }, 'qa-old'), true)
 * assert.equal(cardKnownIn(db, { decisions: [] }, 'qa-new'), false)
 * ```
 */
export function cardKnownIn(db: DatabaseSync, b: Json, id: string): boolean {
  return (b.decisions ?? []).some((x: Json) => x.id === id) || !!db.prepare('SELECT 1 FROM archive_cards WHERE card_id = ?').get(id) || !!db.prepare('SELECT 1 FROM ui_tombstones WHERE card_id = ?').get(id);
}
/**
 * SQL storage: the board document in ui_doc, tombstones, the archive and the read marks, with the transaction a raise needs (BoardIO).
 * load() hydrates review rows (an empty board when there is no row; {error} when the JSON is corrupt). save() stamps updated_at,
 * folds review rows (storeRows, which may call o.onDeclined), drops read-time marks, stamps authors (throws NoAuthorError for a new card or
 * bot reply with no bot), writes ui_doc, dismisses notices of cards that left Home, then reports review rows Home cannot show (o.onHiddenRows,
 * default stderr). tx() runs fn in one BEGIN IMMEDIATE transaction and rolls back when it returns ok:false.
 *
 * @no-example reads and writes the board database
 */
export function sqlBoardIO(db: DatabaseSync, o: { onDeclined?: RaiseOpts['onDeclined']; now?: () => Date; where?: string; onHiddenRows?: (gaps: HiddenRow[]) => void } = {}): BoardIO {
  return {
    tx: (fn) => {
      let r: ReturnType<typeof fn> | undefined;
      try {
        tx(db, () => {
          r = fn();
          if (!r.ok) throw rollback;
        });
      } catch (e) { if (e !== rollback) throw e; }
      return r!;
    },
    load() {
      const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
      if (!row) return { b: EMPTY_BOARD() };
      try { return { b: hydrateRows(JSON.parse(row.json)) }; } catch { return { error: 'board is corrupt in ' + (o.where ?? 'the database') + '; refusing to read or write it' }; }
    },
    save(b) {
      b.updated_at = (o.now?.() ?? new Date()).toISOString();
      // One record per drafted review: its Home card is folded into it and card findings are references to its rows (src/review-rows.ts).
      storeRows(b, o.onDeclined);
      // Read-time marks (src/merge-only-cards.ts, src/base-gate.ts) are never stored.
      delete b.merge_only; delete b.card_newer; delete b.base_gated;
      try {
        const prev = (db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined)?.json;
        stampAuthors(b, () => prev);
        const next = JSON.stringify(b);
        db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at").run(next, b.updated_at);
        // A card that left Eric's Home takes the notifications linked to it with it (src/notices.ts dismissNoticesOfClosedCards).
        try { dismissNoticesOfClosedCards(db, prev, next, b.updated_at); } catch { /* never fails the board write */ }
        return b.updated_at;
      } finally {
        hydrateRows(b);
        // Post-write check: every review row on his turn is on a card Home shows (ericsTurn open).
        const gaps = hiddenPendingRows(b);
        if (gaps.length) (o.onHiddenRows ?? reportHiddenRows)(gaps);
      }
    },
    isCleared(id) {
      const row = db.prepare('SELECT json FROM ui_tombstones WHERE card_id = ? ORDER BY id DESC LIMIT 1').get(id) as { json: string } | undefined;
      return !!row && !JSON.parse(row.json).restored;
    },
    archived: (id) => !!db.prepare('SELECT 1 FROM archive_cards WHERE card_id = ?').get(id),
    itemReadAt: (key) => (db.prepare('SELECT read_at FROM ui_item_read WHERE item_key = ?').get(key) as { read_at?: string } | undefined)?.read_at ?? '',
    cardKnown: (b, id) => cardKnownIn(db, b, id),
  };
}
const rollback = Symbol('rollback');
