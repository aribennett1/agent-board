// Pure, no imports, so the server (src/page-notes.ts) and the page share it.
// A note body split into sub-cards for the Notes tab: one per top-level markdown list item (`- `, `* ` or `1. ` at column 0),
// with everything nested under it (sub-bullets, the Links line, continuation and blank lines) inside that item. Text before,
// between and after the list stays plain text. Lines inside fenced code blocks are never bullets.
// Each item has a stable key, so Eric's flag and collapse state (ui_page_note_items) follows the item across re-posts.

/** One top-level list item: its header (the bold title, or the whole first line), its nested body (dedented, marker
 * stripped, ready for Markdown) and its stable key. */
export type NoteItem = { key: string; header: string; body: string };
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

/**
 * Splits a note body into plain-text runs and top-level list items (one sub-card each), with item keys unique within the note
 * (a repeat gets "~" + its header hash, then "~2", "~3"... in order). A body with no top-level list is one text part, unchanged.
 * A blank line followed by a column-0 line that is not a bullet ends the item; a heading or fence at column 0 always does.
 *
 * @example
 * ```ts
 * import { splitNoteBody } from './noteItems.ts'
 * const parts = splitNoteBody('Intro.\n\n- **One**\n  - a\n  - Links: [ROWS-1](u)\n- Two\n  more\n\nAfter.')
 * assert.deepEqual(parts.map((p) => p.kind), ['text', 'item', 'item', 'text'])
 * assert.deepEqual(parts[1], { kind: 'item', item: { key: 'ROWS-1', header: '**One**', body: '- a\n- Links: [ROWS-1](u)' } })
 * assert.equal(parts[2].item.body, 'more')
 * assert.equal(parts[3].text, 'After.')
 * assert.deepEqual(splitNoteBody('Just text.\n```\n- not a bullet\n```'), [{ kind: 'text', text: 'Just text.\n```\n- not a bullet\n```' }])
 * ```
 */
export function splitNoteBody(body: string): NotePart[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const raw: ({ kind: "text"; lines: string[] } | { kind: "item"; lines: string[] })[] = [];
  let cur: (typeof raw)[number] | null = null;
  let fence = false;
  for (const line of lines) {
    const isFence = FENCE_RE.test(line);
    if (!fence && ITEM_RE.test(line)) {
      cur = { kind: "item", lines: [line] };
      raw.push(cur);
    } else if (cur?.kind === "item" && (fence || !ends(line, cur.lines))) {
      cur.lines.push(line);
    } else if (cur?.kind === "text") {
      cur.lines.push(line);
    } else {
      cur = { kind: "text", lines: [line] };
      raw.push(cur);
    }
    if (isFence) fence = !fence;
  }
  if (!raw.some((r) => r.kind === "item")) return [{ kind: "text", text: body }];
  const seen = new Map<string, number>();
  const parts: NotePart[] = [];
  for (const r of raw) {
    if (r.kind === "text") {
      const text = r.lines.join("\n").trim();
      if (text) parts.push({ kind: "text", text });
      continue;
    }
    const { header, body: itemBody } = itemOf(r.lines);
    let key = itemKey(r.lines);
    if (seen.has(key)) key = `${key}~${headerHash(header)}`;
    const base = key;
    for (let n = 2; seen.has(key); n++) key = `${base}~${n}`;
    seen.set(key, 1);
    parts.push({ kind: "item", item: { key: key.slice(0, NOTE_ITEM_KEY_MAX), header, body: itemBody } });
  }
  return parts;
}

/** Whether a line (not a bullet, not in a fence) ends the open item: a column-0 heading or fence, or column-0 text after a blank line. */
function ends(line: string, item: string[]): boolean {
  if (!line.trim() || /^[ \t]/.test(line)) return false;
  if (/^(#|```|~~~)/.test(line)) return true;
  return !item[item.length - 1].trim();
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
