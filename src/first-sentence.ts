// Shared by `ab say` (the notice title) and the sidebar notifications (the title line). Pure: no React, no DOM.
// A title is always a complete short line: the first sentence when it fits, else no title. Never cut with an ellipsis.

export const MAX_VISIBLE = 100;
// A markdown link or a bare URL: kept whole, and counted by its visible text.
const ATOM = /\[([^\]]+)\]\(([^)\s]+)\)|https?:\/\/[^\s)<]+[^\s)<.,;:!?'"]/g;

/** Visible length of markdown source: a link counts as its label, a bare URL as itself. */
export function visibleLength(s: string): number {
  return s.replace(ATOM, (m, label) => label ?? m).length;
}

/** The first sentence of a notice as markdown source, in full. A sentence ends at . ! ? (before whitespace or the end) or a
 *  newline. Links are never split, so a "." inside a URL does not end it. */
export function firstSentence(text: string | null | undefined): string {
  if (typeof text !== "string") return "";
  const t = text.trim();
  let out = "";
  let last = 0;
  const plain = (chunk: string): boolean => {
    const end = chunk.search(/[.!?](?=\s|$)|\n/);
    out += end < 0 ? chunk : chunk.slice(0, chunk[end] === "\n" ? end : end + 1);
    return end >= 0;
  };
  for (const m of t.matchAll(ATOM)) {
    const at = m.index ?? 0;
    if (plain(t.slice(last, at))) return out.trim();
    out += m[0];
    last = at + m[0].length;
  }
  plain(t.slice(last));
  return out.trim();
}

/**
 * Why a given title cannot be used, or null: it must be one line of at most MAX_VISIBLE (100) visible characters.
 *
 * @example
 * ```ts
 * import { noticeTitleError } from './first-sentence.ts'
 * assert.equal(noticeTitleError('Deploy done'), null)
 * assert.equal(noticeTitleError('two\nlines'), 'title must be one line')
 * assert.match(noticeTitleError('a'.repeat(101)), /^title is 101 visible characters/)
 * ```
 */
export function noticeTitleError(title: string): string | null {
  if (/[\r\n]/.test(title)) return "title must be one line";
  const n = visibleLength(title.trim());
  return n > MAX_VISIBLE ? `title is ${n} visible characters; pass a short complete line of ${MAX_VISIBLE} or fewer` : null;
}

/**
 * The title to store: the explicit one (trimmed) when valid, else the first sentence when it fits, else "" (no title). An explicit
 * title that is invalid gives "", not the first sentence.
 *
 * @example
 * ```ts
 * import { noticeTitle } from './first-sentence.ts'
 * assert.equal(noticeTitle('Deployed the fix. More text here.'), 'Deployed the fix.')
 * assert.equal(noticeTitle('Deployed the fix.', ' Deploy '), 'Deploy')
 * assert.equal(noticeTitle('Deployed the fix.', 'two\nlines'), '')
 * ```
 */
export function noticeTitle(text: string, explicit?: string | null): string {
  if (explicit != null && explicit.trim()) return noticeTitleError(explicit) ? "" : explicit.trim();
  const s = firstSentence(text);
  return s && visibleLength(s) <= MAX_VISIBLE ? s : "";
}

/** A stored title that can be shown: present and not a legacy cut one ending in the ellipsis marker. */
export function isCompleteTitle(title?: string | null): title is string {
  return !!title && !!title.trim() && !/(…|\.\.\.)$/.test(title.trim());
}

/** The text left to show under the title line. Without a complete title, or when the text does not start with it, the full
 *  text. Never prefixed with an ellipsis. */
export function bodyAfterTitle(text: string | null | undefined, title?: string | null): string {
  if (typeof text !== "string") return "";
  const t = text.trim();
  if (!isCompleteTitle(title)) return t;
  const stem = title.trim();
  return t.startsWith(stem) ? t.slice(stem.length).trim() : t;
}
