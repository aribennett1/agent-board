// Pure, no imports, so the server (src/page-notes.ts) and the page share it.
// A note on the Notes tab (src/page-notes.ts). body is what Eric reads: the bot's text until he edits it. bot_body is the bot's latest.
export type PageNote = {
  id: string;
  bot: string;
  title: string;
  body: string;
  bot_body: string;
  posted_at: string;
  created_at: string;
  edited_at: string | null;
  cleared_at: string | null;
};

/**
 * The notes the Notes tab lists as live: every note not dismissed or cleared (cleared_at is null), in the order given.
 * The Notes nav badge counts this same list, so the badge and the tab always agree.
 *
 * @example
 * ```ts
 * import { activeNotes } from './pageNote.ts'
 * const n = (id: string, cleared_at: string | null) => ({ id, cleared_at })
 * assert.deepEqual(activeNotes([n('a', null), n('b', '2026-12-29T10:00:00.000Z'), n('c', null)]).map((x) => x.id), ['a', 'c'])
 * assert.equal(activeNotes([]).length, 0)
 * ```
 */
export function activeNotes<T extends Pick<PageNote, "cleared_at">>(notes: T[]): T[] {
  return notes.filter((n) => n.cleared_at === null);
}
