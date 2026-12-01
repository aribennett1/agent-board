// Shared by `ab say` (the notice title) and the sidebar notifications (the title line). Pure: no React, no DOM.

const MAX_VISIBLE = 100;
// A markdown link or a bare URL: kept whole, and counted by its visible text.
const ATOM = /\[([^\]]+)\]\(([^)\s]+)\)|https?:\/\/[^\s)<]+[^\s)<.,;:!?'"]/g;

/** The first sentence of a notice as markdown source, cut at a word boundary (with an ellipsis) past MAX_VISIBLE visible
 *  characters. Links are never split: they count as their visible label and are kept or dropped whole. */
export function firstSentence(text: string, max = MAX_VISIBLE): string {
  const units: { raw: string; vis: number }[] = [];
  let ended = false;
  const plain = (chunk: string) => {
    const end = chunk.search(/[.!?](?=\s|$)|\n/);
    const part = end < 0 ? chunk : chunk.slice(0, chunk[end] === "\n" ? end : end + 1);
    for (const w of part.split(/(\s+)/)) if (w) units.push({ raw: w, vis: w.length });
    if (end >= 0) ended = true;
  };
  let last = 0;
  for (const m of text.trim().matchAll(ATOM)) {
    const at = m.index ?? 0;
    plain(text.trim().slice(last, at));
    if (ended) break;
    units.push({ raw: m[0], vis: (m[1] ?? m[0]).length });
    last = at + m[0].length;
  }
  if (!ended) plain(text.trim().slice(last));
  let len = 0;
  let out = "";
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (len + u.vis > max && out.trim()) return `${out.replace(/[\s,;:\-]+$/, "")}…`;
    out += u.raw;
    len += u.vis;
  }
  return out.trim();
}
