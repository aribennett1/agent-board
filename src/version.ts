import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * SHA-256 of everything the UI shows (tasks, notes, cards, the board document, project, derived card state, message receipts, notifications, Notes-tab notes and their sub-card flag/collapse state, and whether the wake webhook is on). Stable until that content changes.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { boardVersion } from './version.ts'
 * import { postNote, setNoteItems } from './page-notes.ts'
 * const db = open(':memory:')
 * postNote(db, { id: 'grok-prep', bot: 'Grok Bot', title: 'Prep', body: '- One' }, '2026-12-01T00:00:00Z')
 * const v = boardVersion(db)
 * assert.equal(boardVersion(db), v)
 * setNoteItems(db, 'grok-prep', ['h1'], { flagged: true }, '2026-12-01T01:00:00Z')
 * assert.notEqual(boardVersion(db), v)
 * ```
 */
export function boardVersion(db: DatabaseSync, webhookConfigured = false): string {
  const tasks = db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const notes = db.prepare('SELECT id, task_id, author, kind, body, supersedes_id FROM notes ORDER BY id').all();
  const cards = db.prepare('SELECT id, task_id, kind, body, resolved_at FROM cards ORDER BY id').all();
  const ui = db.prepare('SELECT key, json FROM ui_doc ORDER BY key').all();
  const derived = db.prepare('SELECT * FROM ui_derived_state ORDER BY decision_id').all();
  const receipts = [db.prepare('SELECT * FROM ui_ask_delivered ORDER BY ask_id').all(), db.prepare('SELECT * FROM ui_item_read ORDER BY item_key').all()];
  const feed = db.prepare('SELECT key, json FROM ui_feed ORDER BY key').all();
  const notifications = db.prepare('SELECT * FROM ui_notifications ORDER BY id').all();
  const pageNotes = db.prepare('SELECT * FROM ui_page_notes ORDER BY id').all();
  const noteItems = db.prepare('SELECT note_id, item_key, flagged, collapsed FROM ui_page_note_items ORDER BY note_id, item_key').all();
  return createHash('sha256').update(JSON.stringify({ tasks, notes, cards, ui, derived, receipts, notifications, pageNotes, noteItems, feed, webhookConfigured })).digest('hex');
}
