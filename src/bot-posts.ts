import type { DatabaseSync } from 'node:sqlite';
import { hydrateRows } from './review-rows.ts';
import { BOARD_BOTS, raisedByOf, type BoardBot } from '../ui/src/raisedBy.ts';

// The board, not the bot, decides whether a bot posted: a post exists only if its row is in the DB. Nothing here reads a bot's chat text.
// Sources (one query, allPosts): cards in the board doc, cards kept as JSON after ab clear (ui_tombstones) or the daily prune (archive_cards),
// and notifications (ab say / ab notify) including cleared and pruned ones, so Eric dismissing a note never erases the fact it was posted.
// Derived task cards (task:, card:) are not bot posts.

export type BotPost = { bot: BoardBot; kind: 'card' | 'notice'; id: string; title: string; at: string; link: string | null };
type Raw = BotPost & { text?: string };
type Json = Record<string, any>;

const rows = (db: DatabaseSync, sql: string): Json[] => db.prepare(sql).all() as Json[];
const parse = (s: unknown): Json | null => {
  try {
    const v = JSON.parse(String(s));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
};
const ms = (iso: string) => (Number.isNaN(Date.parse(iso)) ? 0 : Date.parse(iso));
const line = (s: string) => s.split('\n').find((l) => l.trim())?.trim() ?? '';

function cardPost(c: Json | null): Raw | null {
  if (!c || typeof c.id !== 'string' || /^(task|card):/.test(c.id)) return null;
  const bot = raisedByOf(c);
  const at = c.reraised_at ?? c.created_at;
  if (!bot || typeof at !== 'string') return null;
  return { bot, kind: 'card', id: c.id, title: String(c.title ?? c.id), at, link: `#decision/${c.id}` };
}

/** Every post, from stored rows only. The ONE query behind botPosts, postedSince and rewake's acting check. */
export function allPosts(db: DatabaseSync, o: { bot?: BoardBot; after?: string; kinds?: ('card' | 'notice')[] } = {}): Raw[] {
  const kinds = o.kinds ?? ['card', 'notice'];
  const out: Raw[] = [];
  if (kinds.includes('card')) {
    const raw = parse(rows(db, "SELECT json FROM ui_doc WHERE key = 'board'")[0]?.json);
    const board = raw ? hydrateRows(raw) : null;
    const cards = [
      ...((board?.decisions as Json[] | undefined) ?? []),
      ...rows(db, 'SELECT json FROM archive_cards').map((r) => parse(r.json)),
      ...rows(db, 'SELECT json FROM ui_tombstones').map((r) => parse(r.json)?.card),
    ];
    const byId = new Map<string, Raw>();
    for (const c of cards) {
      const p = cardPost(c);
      if (p && (!byId.has(p.id) || ms(p.at) > ms(byId.get(p.id)!.at))) byId.set(p.id, p);
    }
    out.push(...byId.values());
  }
  if (kinds.includes('notice')) {
    for (const t of ['ui_notifications', 'archive_ui_notifications']) {
      for (const r of rows(db, `SELECT id, bot, text, link, title, created_at FROM ${t}`)) {
        if (!(BOARD_BOTS as readonly string[]).includes(r.bot)) continue;
        out.push({ bot: r.bot, kind: 'notice', id: String(r.id), title: r.title || line(String(r.text)), at: r.created_at, link: r.link ?? null, text: String(r.text) });
      }
    }
    // A bot's statement that answered no question of Eric's is an activity-log row (src/notices.ts), still that bot's post: proof readers
    // (pr-opened-watch qaProofOf, rewake) and the bot-status "last post" see it exactly like a notice. Script rows are not a bot's post.
    for (const r of rows(db, "SELECT id, bot, text, json_extract(data, '$.link') AS link, json_extract(data, '$.title') AS title, item_key, at FROM activity_log WHERE source = 'bot' AND text IS NOT NULL")) {
      if (!(BOARD_BOTS as readonly string[]).includes(r.bot)) continue;
      out.push({ bot: r.bot, kind: 'notice', id: `activity-${r.id}`, title: r.title || line(String(r.text)), at: r.at, link: r.link ?? r.item_key ?? null, text: String(r.text) });
    }
  }
  return out.filter((p) => (!o.bot || p.bot === o.bot) && (!o.after || p.at > o.after));
}

const strip = ({ text: _t, ...p }: Raw): BotPost => p;
const newest = (a: Raw, b: Raw) => ms(b.at) - ms(a.at);

/** The latest post per board bot. A bot with no post is left out. */
export function botPosts(db: DatabaseSync): BotPost[] {
  const latest = new Map<BoardBot, Raw>();
  for (const p of allPosts(db)) if (!latest.has(p.bot) || newest(latest.get(p.bot)!, p) > 0) latest.set(p.bot, p);
  return BOARD_BOTS.filter((b) => latest.has(b)).map((b) => strip(latest.get(b)!));
}

/** The newest post by `bot` made after `afterIso`, or null. */
export function postedSince(db: DatabaseSync, bot: BoardBot, afterIso: string): BotPost | null {
  const [p] = allPosts(db, { bot, after: afterIso }).sort(newest);
  return p ? strip(p) : null;
}

/** Reads the row back: a card id in the board doc, the archive or a tombstone, a notification id, or a Notes-tab note id. */
export function postExists(db: DatabaseSync, kind: 'card' | 'notice' | 'note', id: string): boolean {
  if (kind === 'note') return Boolean(db.prepare('SELECT 1 FROM ui_page_notes WHERE id = ?').get(id));
  if (kind === 'notice') return ['ui_notifications', 'archive_ui_notifications'].some((t) => db.prepare(`SELECT 1 FROM ${t} WHERE id = ?`).get(Number(id)));
  return allPosts(db, { kinds: ['card'] }).some((p) => p.id === id);
}

export type Confirmed = { kind: 'card' | 'notice' | 'note'; id: string; at: string; link: string | null };

/**
 * After a write commits: re-read the post. Returns what to print, or null when the row cannot be read back (the caller exits non-zero).
 * link: the card's board URL (#decision/<id>), the Notes tab (#notes) for a note, or, for a notice, the board URL. The bot argument is unused.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { confirmPost } from './bot-posts.ts'
 * const db = open(':memory:')
 * assert.equal(confirmPost(db, 'card', 'd1', 'QA', '2026-12-01T00:00:00Z', 'http://board/'), null) // no such card
 * const id = String(db.prepare("INSERT INTO ui_notifications (bot, text, created_at) VALUES ('QA', 'Done.', '2026-12-01T00:00:00Z')").run().lastInsertRowid)
 * assert.deepEqual(confirmPost(db, 'notice', id, 'QA', '2026-12-01T00:00:00Z', 'http://board/'), { kind: 'notice', id, at: '2026-12-01T00:00:00Z', link: 'http://board' })
 * ```
 */
export function confirmPost(db: DatabaseSync, kind: 'card' | 'notice' | 'note', id: string, _bot: BoardBot, at: string, baseUrl: string): Confirmed | null {
  if (!postExists(db, kind, id)) return null;
  const base = baseUrl.replace(/\/+$/, '');
  return { kind, id, at, link: kind === 'card' ? `${base}/#decision/${id}` : kind === 'note' ? `${base}/#notes` : base };
}

/**
 * The one stderr line for a confirmed post.
 *
 * @example
 * ```ts
 * import { postedLine } from './bot-posts.ts'
 * assert.equal(postedLine({ kind: 'card', id: 'd1', at: '2026-12-01T00:00:00Z', link: 'http://board/#decision/d1' }), 'POSTED card d1 2026-12-01T00:00:00Z http://board/#decision/d1')
 * ```
 */
export const postedLine = (p: Confirmed) => `POSTED ${p.kind} ${p.id} ${p.at} ${p.link}`;
