// Pure, no imports, so the server (src/page-notes.ts) and the page share it.
// A note body split into sub-cards for the Notes tab: one per top-level markdown list item (`- `, `* ` or `1. ` at column 0),
// with everything nested under it (sub-bullets, the Links line, continuation and blank lines) inside that item. Text before,
// between and after the list stays plain text. Lines inside fenced code blocks are never bullets.
// Each item has a stable key, so Eric's flag and collapse state (ui_page_note_items) follows the item across re-posts.

/** One top-level list item: its header (the bold title, or the whole first line), its nested body (dedented, marker
 * stripped, ready for Markdown), its stable key, and its source: the item's exact text in the note body (marker line and
 * every nested line, without the line break after it), which the per-bullet editor opens and replaceNoteItem swaps. */
export type NoteItem = { key: string; header: string; body: string; source: string };
/** One exact run of a note body: a text run or one item (with its unique key), and the line break that follows it ("" for the
 * last). Concatenating every span's src + sep gives the body back byte for byte (noteSpans). */
export type NoteSpan = { kind: "text" | "item"; src: string; sep: string; key?: string };
/** A run of the body: plain markdown, or one item. */
export type NotePart = { kind: "text"; text: string } | { kind: "item"; item: NoteItem };
/** Eric's saved state for one item. Defaults (not stored): expanded, not flagged. */
export type NoteItemState = { flagged: boolean; collapsed: boolean };
/** Saved item state for every note that has any: note id -> item key -> state. */
export type NoteItemsState = Record<string, Record<string, NoteItemState>>;

/** Longest item key the server stores. */
export const NOTE_ITEM_KEY_MAX = 120;

const ITEM_RE = /^([-*]|\d{1,9}[.)])[ \t]+(?=\S)/;
const FENCE_RE = /^\s*(```|~~~)/;
const TICKET_RE = /\bROWS-\d+\b/;
const LINKS_RE = /^\s*(?:[-*+][ \t]+|\d{1,9}[.)][ \t]+)?(?:\*\*|__)?Links\b/i;
const BOLD_RE = /^\*\*(.+?)\*\*:?(?:\s+|$)/;

/**
 * A short, stable hash of an item header: FNV-1a over the lowercased, whitespace-collapsed text, in base 36.
 *
 * @example
 * ```ts
 * import { headerHash } from './noteItems.ts'
 * assert.equal(headerHash('**Pay rule**'), headerHash('  **pay   RULE** '))
 * assert.notEqual(headerHash('Pay rule'), headerHash('Tax rule'))
 * assert.match(headerHash('x'), /^[0-9a-z]+$/)
 * ```
 */
export function headerHash(header: string): string {
  const s = header.toLowerCase().replace(/\s+/g, " ").trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/**
 * The stable key of one item, before duplicates in the same note are told apart (splitNoteBody does that).
 * The item's own ticket: the first ROWS-<n> on its "Links:" line (a ticket named earlier in the item is often only related),
 * else a ROWS-<n> in its first line, else "h" + headerHash of the first line.
 *
 * @example
 * ```ts
 * import { itemKey } from './noteItems.ts'
 * assert.equal(itemKey(['- **Pay rule**', '  - Noah linked ROWS-7506.', '  - Links: [ROWS-6810](https://x/ROWS-6810) · [ROWS-6811](https://x)']), 'ROWS-6810')
 * assert.equal(itemKey(['- ROWS-12: fix login', '  - see ROWS-99']), 'ROWS-12')
 * assert.match(itemKey(['- **No ticket here**']), /^h[0-9a-z]+$/)
 * ```
 */
export function itemKey(lines: string[]): string {
  for (const l of lines) {
    if (!LINKS_RE.test(l.replace(ITEM_RE, ""))) continue;
    const t = l.match(TICKET_RE);
    if (t) return t[0];
  }
  const first = lines[0] ?? "";
  return first.match(TICKET_RE)?.[0] ?? `h${headerHash(first.replace(ITEM_RE, ""))}`;
}

/** Header and body of an item from its raw lines (first line starts with the marker). */
function itemOf(lines: string[]): { header: string; body: string } {
  const m = lines[0].match(ITEM_RE)!;
  const indent = m[0].length;
  const first = lines[0].slice(indent);
  const bold = first.match(BOLD_RE);
  const header = bold ? `**${bold[1]}**` : first;
  const rest = bold ? first.slice(bold[0].length) : "";
  const nested = lines.slice(1).map((l) => {
    const lead = l.match(/^[ \t]*/)![0].length;
    return l.slice(Math.min(lead, indent));
  });
  const body = [rest, ...nested].join("\n").replace(/^\s*\n/, "").trimEnd();
  return { header, body };
}

const BREAK_RE = /\r\n|\r|\n/;

/**
 * Splits a note body into its exact runs: text, and one span per top-level list item, each followed by its separator, so
 * joining every `src + sep` gives the body back byte for byte (any line-break style). An item's src is its marker line and
 * nested lines; blank lines after it belong to its sep, so replacing the src keeps the blank-line separation. Item spans carry
 * the same unique key splitNoteBody gives the item (splitNoteBody is built on this).
 *
 * @example
 * ```ts
 * import { noteSpans } from './noteItems.ts'
 * const body = 'Intro.\r\n\r\n- **One**\n  - Links: [ROWS-1](u)\n- Two\n\nAfter.\n'
 * const spans = noteSpans(body)
 * assert.deepEqual(spans.map((s) => s.kind), ['text', 'item', 'item', 'text'])
 * assert.equal(spans[1].key, 'ROWS-1')
 * assert.deepEqual([spans[1].src, spans[1].sep], ['- **One**\n  - Links: [ROWS-1](u)', '\n'])
 * assert.deepEqual([spans[2].src, spans[2].sep], ['- Two', '\n\n'])
 * assert.equal(spans.map((s) => s.src + s.sep).join(''), body)
 * ```
 */
export function noteSpans(body: string): NoteSpan[] {
  // Lines and the exact break after each one ("" after the last line).
  const bits = body.split(/(\r\n|\r|\n)/);
  const lines: string[] = [];
  const breaks: string[] = [];
  for (let i = 0; i < bits.length; i += 2) {
    lines.push(bits[i]);
    breaks.push(bits[i + 1] ?? "");
  }
  const groups: { kind: "text" | "item"; from: number; to: number }[] = [];
  let cur: (typeof groups)[number] | null = null;
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isFence = FENCE_RE.test(line);
    if (!fence && ITEM_RE.test(line)) {
      cur = { kind: "item", from: i, to: i + 1 };
      groups.push(cur);
    } else if (cur?.kind === "item" && (fence || !ends(line, lines[cur.to - 1]))) {
      cur.to = i + 1;
    } else if (cur?.kind === "text") {
      cur.to = i + 1;
    } else {
      cur = { kind: "text", from: i, to: i + 1 };
      groups.push(cur);
    }
    if (isFence) fence = !fence;
  }
  const seen = new Set<string>();
  return groups.map((g) => {
    // An item's trailing blank lines go to its separator.
    let to = g.to;
    if (g.kind === "item") while (to - 1 > g.from && !lines[to - 1].trim()) to--;
    let src = "";
    for (let i = g.from; i < to; i++) src += lines[i] + (i < to - 1 ? breaks[i] : "");
    let sep = "";
    for (let i = to - 1; i < g.to; i++) sep += (i >= to ? lines[i] : "") + breaks[i];
    const span: NoteSpan = { kind: g.kind, src, sep };
    if (g.kind === "item") {
      const own = lines.slice(g.from, to);
      let key = itemKey(own);
      if (seen.has(key)) key = `${key}~${headerHash(itemOf(own).header)}`;
      const base = key;
      for (let n = 2; seen.has(key); n++) key = `${base}~${n}`;
      seen.add(key);
      span.key = key.slice(0, NOTE_ITEM_KEY_MAX);
    }
    return span;
  });
}

/**
 * Splits a note body into plain-text runs and top-level list items (one sub-card each), with item keys unique within the note
 * (a repeat gets "~" + its header hash, then "~2", "~3"... in order). A body with no top-level list is one text part, unchanged.
 * A blank line followed by a column-0 line that is not a bullet ends the item; a heading or fence at column 0 always does.
 * Each item also carries its exact source text (noteSpans), which the per-bullet editor opens.
 *
 * @example
 * ```ts
 * import { splitNoteBody } from './noteItems.ts'
 * const parts = splitNoteBody('Intro.\n\n- **One**\n  - a\n  - Links: [ROWS-1](u)\n- Two\n  more\n\nAfter.')
 * assert.deepEqual(parts.map((p) => p.kind), ['text', 'item', 'item', 'text'])
 * assert.deepEqual(parts[1], { kind: 'item', item: { key: 'ROWS-1', header: '**One**', body: '- a\n- Links: [ROWS-1](u)', source: '- **One**\n  - a\n  - Links: [ROWS-1](u)' } })
 * assert.equal(parts[2].item.body, 'more')
 * assert.equal(parts[2].item.source, '- Two\n  more')
 * assert.equal(parts[3].text, 'After.')
 * assert.deepEqual(splitNoteBody('Just text.\n```\n- not a bullet\n```'), [{ kind: 'text', text: 'Just text.\n```\n- not a bullet\n```' }])
 * ```
 */
export function splitNoteBody(body: string): NotePart[] {
  const spans = noteSpans(body);
  if (!spans.some((s) => s.kind === "item")) return [{ kind: "text", text: body }];
  const parts: NotePart[] = [];
  for (const s of spans) {
    const lines = s.src.split(BREAK_RE);
    if (s.kind === "text") {
      const text = lines.join("\n").trim();
      if (text) parts.push({ kind: "text", text });
      continue;
    }
    const { header, body: itemBody } = itemOf(lines);
    parts.push({ kind: "item", item: { key: s.key!, header, body: itemBody, source: s.src } });
  }
  return parts;
}

/**
 * The copyable id of one item: the note's id and the item's key, e.g. "grok-pods-2026-12-29-employees ROWS-6810". Unique within
 * the note and stable across re-posts, like the key its flag and collapse state are saved under.
 *
 * @example
 * ```ts
 * import { noteItemId } from './noteItems.ts'
 * assert.equal(noteItemId('grok-pods-2026-12-29-employees', 'ROWS-6810'), 'grok-pods-2026-12-29-employees ROWS-6810')
 * ```
 */
export function noteItemId(noteId: string, key: string): string {
  return `${noteId} ${key}`;
}

/**
 * The note body with one item's text replaced and everything else byte for byte as it was. The new text is the item's markdown
 * (marker line and nested lines); blank lines before it and trailing whitespace are dropped, and when its first line is no
 * longer a top-level bullet the item's original marker is put back, so it stays a bullet. Returns the new body and the key the
 * edited item has in it (it changes when, say, its Links-line ticket did), or null when the text is blank or no item has
 * that key.
 *
 * @example
 * ```ts
 * import { replaceNoteItem } from './noteItems.ts'
 * const body = 'Intro.\n\n- **A**\n  - Links: ROWS-1\n- **B**\n  - Links: ROWS-2\n\nAfter.'
 * assert.deepEqual(replaceNoteItem(body, 'ROWS-1', '- **A2**\n  - Links: ROWS-1\n'), { body: 'Intro.\n\n- **A2**\n  - Links: ROWS-1\n- **B**\n  - Links: ROWS-2\n\nAfter.', key: 'ROWS-1' })
 * assert.deepEqual(replaceNoteItem(body, 'ROWS-2', '**B**\n  - Links: ROWS-3'), { body: 'Intro.\n\n- **A**\n  - Links: ROWS-1\n- **B**\n  - Links: ROWS-3\n\nAfter.', key: 'ROWS-3' })
 * assert.equal(replaceNoteItem(body, 'ROWS-1', '  \n '), null)
 * assert.equal(replaceNoteItem(body, 'ROWS-9', '- x'), null)
 * ```
 */
export function replaceNoteItem(body: string, key: string, text: string): { body: string; key: string } | null {
  const spans = noteSpans(body);
  const at = spans.findIndex((s) => s.kind === "item" && s.key === key);
  let next = text.replace(/^(?:[ \t]*(?:\r\n|\r|\n))+/, "").trimEnd();
  if (at < 0 || !next.trim()) return null;
  if (!ITEM_RE.test(next)) next = spans[at].src.match(ITEM_RE)![0] + next.replace(/^[ \t]+/, "");
  const out = spans.map((s, i) => (i === at ? next : s.src) + s.sep).join("");
  // The spans before it are unchanged, so the edited item is still span number `at`.
  return { body: out, key: noteSpans(out)[at].key! };
}

/** Whether a line (not a bullet, not in a fence) ends the open item, whose last line so far is `last`: a column-0 heading or
 * fence, or column-0 text after a blank line. */
function ends(line: string, last: string): boolean {
  if (!line.trim() || /^[ \t]/.test(line)) return false;
  if (/^(#|```|~~~)/.test(line)) return true;
  return !last.trim();
}

/**
 * The saved state of one item, or the default (expanded, not flagged).
 *
 * @example
 * ```ts
 * import { itemState } from './noteItems.ts'
 * const s = { 'n-1': { 'ROWS-1': { flagged: true, collapsed: false } } }
 * assert.deepEqual(itemState(s, 'n-1', 'ROWS-1'), { flagged: true, collapsed: false })
 * assert.deepEqual(itemState(s, 'n-1', 'ROWS-2'), { flagged: false, collapsed: false })
 * assert.deepEqual(itemState(undefined, 'n-2', 'x'), { flagged: false, collapsed: false })
 * ```
 */
export function itemState(state: NoteItemsState | undefined, noteId: string, key: string): NoteItemState {
  return state?.[noteId]?.[key] ?? { flagged: false, collapsed: false };
}
