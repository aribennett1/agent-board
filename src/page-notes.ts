import type { DatabaseSync } from 'node:sqlite';
import { BOARD_BOTS, ID_RE, prefixesFor, BOT_ID_PREFIX } from './raise-core.ts';
import { noticeTitleError } from './first-sentence.ts';
import type { PageNote } from '../ui/src/pageNote.ts';

export type { PageNote };

// General notes (the Notes tab, `ab note`): a bot posts or replaces one by id; Eric edits its body or dismisses it in the UI.
// Not a card, so nothing here is ever "your turn", in a badge or on the favicon. The table is ui_page_notes (schema.sql);
// this file is the only code that reads or writes it. Pure apart from the DB handle.
//
// Edit rule: `body` is what Eric reads. Until he edits, a bot re-post replaces it (and `bot_body`). Once he has edited it
// (`edited_at` set), a re-post only replaces `bot_body`, the bot's latest version, and `body` stays his until he picks "Use <bot>'s version".

export const NOTE_BODY_MAX = 20_000;
export const NOTE_USAGE = 'usage: ab note <id> --title "short line" --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> [--check] [--body "..."] < body.md  |  ab note <id> --dismiss [--reason "..."]  |  ab note <id> --restore';

export type NoteIn = { id: string; bot: string; title: string; body: string };
export type NoteStatus = 'created' | 'updated' | 'unchanged';

const COLS = 'id, bot, title, body, bot_body, posted_at, created_at, edited_at, cleared_at';
const get = (db: DatabaseSync, id: string) => db.prepare(`SELECT ${COLS} FROM ui_page_notes WHERE id = ?`).get(id) as PageNote | undefined;

/** The first thing wrong with a note a bot posts, as {rule, error}, or null. Same id, bot and title rules as a card or statement. */
export function noteError(n: Partial<NoteIn>): { rule: string; error: string } | null {
  const bad = (rule: string, error: string) => ({ rule, error: `note: ${error}` });
  if (typeof n.bot !== 'string' || !BOARD_BOTS.has(n.bot)) return bad(n.bot === undefined ? 'no_bot' : 'bad_bot', '--bot <Planner|QA|Engineer|dr eggbot|Grok Bot> is required');
  if (typeof n.id !== 'string' || !ID_RE.test(n.id)) return bad('bad_id', `id must be lowercase-kebab, 3-81 chars (got ${JSON.stringify(String(n.id ?? '').slice(0, 100))})`);
  if (!prefixesFor(n.bot).some((p: string) => n.id!.startsWith(p))) return bad('bad_id_prefix', `id must start with ${BOT_ID_PREFIX[n.bot]} when the author is ${n.bot}`);
  if (typeof n.title !== 'string' || !n.title.trim()) return bad('note_no_title', '--title is required: a short one-line name for the note');
  const te = noticeTitleError(n.title);
  if (te) return bad('note_bad_title', te);
  if (typeof n.body !== 'string' || !n.body.trim()) return bad('note_no_body', 'the body is required: write the markdown on stdin (ab note <id> --title ... --bot ... < body.md) or pass --body "..."');
  if (n.body.trim().length > NOTE_BODY_MAX) return bad('note_too_long', `the body is ${n.body.trim().length} characters; keep it to ${NOTE_BODY_MAX} or fewer`);
  return null;
}

/** Creates the note, or replaces the bot's version of it (see the edit rule above). The same content again changes nothing. A dismissed note stays dismissed. */
export function postNote(db: DatabaseSync, n: NoteIn, at: string): { note: PageNote; status: NoteStatus; kept_edit: boolean } {
  const title = n.title.trim();
  const body = n.body.trim();
  const old = get(db, n.id);
  if (!old) {
    db.prepare(`INSERT INTO ui_page_notes (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)`).run(n.id, n.bot, title, body, body, at, at);
    return { note: get(db, n.id)!, status: 'created', kept_edit: false };
  }
  if (old.bot === n.bot && old.title === title && old.bot_body === body) return { note: old, status: 'unchanged', kept_edit: old.edited_at !== null };
  db.prepare('UPDATE ui_page_notes SET bot = ?, title = ?, bot_body = ?, body = CASE WHEN edited_at IS NULL THEN ? ELSE body END, posted_at = ? WHERE id = ?').run(n.bot, title, body, body, at, n.id);
  return { note: get(db, n.id)!, status: 'updated', kept_edit: old.edited_at !== null };
}

/** Eric's edit of the body. Null when there is no such note. Text equal to the bot's version is not an edit, so the bot's next re-post replaces it again. */
export function editNote(db: DatabaseSync, id: string, body: string, at: string): PageNote | null {
  const old = get(db, id);
  const text = body.trim();
  if (!old || !text || text.length > NOTE_BODY_MAX) return null;
  db.prepare('UPDATE ui_page_notes SET body = ?, edited_at = ? WHERE id = ?').run(text, text === old.bot_body ? null : at, id);
  return get(db, id)!;
}

/** Drops Eric's edit: the body is the bot's latest version again. */
export function useBotVersion(db: DatabaseSync, id: string): PageNote | null {
  if (!get(db, id)) return null;
  db.prepare('UPDATE ui_page_notes SET body = bot_body, edited_at = NULL WHERE id = ?').run(id);
  return get(db, id)!;
}

const tomb = (db: DatabaseSync, id: string, line: Record<string, unknown>) =>
  db.prepare('INSERT INTO ui_tombstones (card_id, json) VALUES (?, ?)').run(`note:${id}`, JSON.stringify({ id: `note:${id}`, ...line }));

/** Dismisses a live note and keeps it as a tombstone line {id: "note:<id>", reason, at, note}. False when there is no live note by that id. */
export function dismissNote(db: DatabaseSync, id: string, at: string, reason = 'dismissed'): boolean {
  const note = get(db, id);
  if (!note || note.cleared_at) return false;
  db.prepare('UPDATE ui_page_notes SET cleared_at = ? WHERE id = ?').run(at, id);
  tomb(db, id, { reason, at, note });
  return true;
}

/** Brings a dismissed note back, as it was (his edit included), and appends {id, restored, at}. False when it is not dismissed. */
export function restoreNote(db: DatabaseSync, id: string, at: string): boolean {
  const note = get(db, id);
  if (!note?.cleared_at) return false;
  db.prepare('UPDATE ui_page_notes SET cleared_at = NULL WHERE id = ?').run(id);
  tomb(db, id, { restored: at, at });
  return true;
}

/** What the board sends: every live note, newest post first, then the last few dismissed ones (for Restore). */
export const DISMISSED_SHOWN = 20;
export function listNotes(db: DatabaseSync): PageNote[] {
  const live = db.prepare(`SELECT ${COLS} FROM ui_page_notes WHERE cleared_at IS NULL ORDER BY posted_at DESC, id`).all() as PageNote[];
  const gone = db.prepare(`SELECT ${COLS} FROM ui_page_notes WHERE cleared_at IS NOT NULL ORDER BY cleared_at DESC, id LIMIT ?`).all(DISMISSED_SHOWN) as PageNote[];
  return [...live, ...gone];
}
