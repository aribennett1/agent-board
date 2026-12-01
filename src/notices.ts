import type { DatabaseSync } from 'node:sqlite';
import { notifyEvent } from './ticket-events.ts';

export type NoticeIn = { bot: string; text: string; link?: string | null; title?: string | null; next_update?: string | null; at?: string };

/** The one runtime writer of ui_notifications: inserts the row and records its bot.notify ticket event. Callers validate and own any transaction. */
export function postNotice(db: DatabaseSync, n: NoticeIn): { id: number; created_at: string } {
  const created_at = n.at ?? new Date().toISOString();
  const link = n.link ?? null;
  const id = Number(db.prepare('INSERT INTO ui_notifications (bot, text, next_update, link, title, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(n.bot, n.text, n.next_update ?? null, link, n.title ?? null, created_at).lastInsertRowid);
  notifyEvent(db, { id, bot: n.bot, text: n.text, link, created_at });
  return { id, created_at };
}

/** Sets cleared_at = at on uncleared ui_notifications rows: every one for "all", else the given id(s); null is a no-op. */
export function clearNotices(db: DatabaseSync, target: number | null | readonly number[] | 'all', at: string): void {
  if (target === null) return;
  if (target === 'all') { db.prepare('UPDATE ui_notifications SET cleared_at = ? WHERE cleared_at IS NULL').run(at); return; }
  const stmt = db.prepare('UPDATE ui_notifications SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL');
  for (const id of typeof target === 'number' ? [target] : new Set(target)) stmt.run(at, id);
}
