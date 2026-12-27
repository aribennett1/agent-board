import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { backfillTicketEvents, repairEventBots, repairNotifyEvents } from './ticket-events.ts';
import { migratePrNotes } from './pr-note.ts';
import { assertNotLiveDb } from './test-run.ts';

export const BOTS = ['planner', 'engineer', 'qa', 'ops', 'chief'] as const;
export const AUTHORS = [...BOTS, 'human', 'script'] as const;
export type Bot = (typeof BOTS)[number];
export type Author = (typeof AUTHORS)[number];

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

/**
 * Opens (creating when missing) the board database at path: WAL mode, foreign keys on, a 5 s busy timeout, schema.sql applied, then every
 * migration and repair (notifications, attention, client writes, pr-watch, wake, ticket events, PR notes). Under NODE_ENV=test it throws
 * when path is the live board.db (assertNotLiveDb).
 *
 * @no-example creates and migrates a database file
 */
export function open(path: string): DatabaseSync {
  // timeout: concurrent bot CLIs queue on the write lock instead of failing
  assertNotLiveDb(path);
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(schema);
  migrateNotifications(db);
  migrateAttention(db);
  migrateClientWrites(db);
  migratePrWatch(db);
  migrateWake(db);
  backfillTicketEvents(db);
  repairEventBots(db);
  repairNotifyEvents(db);
  migratePrNotes(db);
  return db;
}

/** Existing DBs may have no notifications table column, or the old read_at name. */
export function migrateNotifications(db: DatabaseSync) {
  const cols = (db.prepare('PRAGMA table_info(ui_notifications)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.length) return;
  if (cols.includes('read_at') && !cols.includes('cleared_at')) db.exec('ALTER TABLE ui_notifications RENAME COLUMN read_at TO cleared_at');
  else if (!cols.includes('cleared_at')) db.exec('ALTER TABLE ui_notifications ADD COLUMN cleared_at TEXT');
  // title: a complete short line of a statement (ab say; --title or the first sentence when it fits); null for an ab notify note.
  for (const t of ['ui_notifications', 'archive_ui_notifications']) {
    const c = (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((x) => x.name);
    if (c.length && !c.includes('title')) db.exec(`ALTER TABLE ${t} ADD COLUMN title TEXT`);
  }
}

/** Existing DBs may have pr_attention without woken_at (the Engineer wake timestamp). */
export function migrateAttention(db: DatabaseSync) {
  const cols = (db.prepare("PRAGMA table_info(pr_attention)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.length) return;
  if (!cols.includes('woken_at')) db.exec('ALTER TABLE pr_attention ADD COLUMN woken_at TEXT');
}


/** Existing DBs may have client_writes without closed (the write was an answer on a closed card). */
export function migrateClientWrites(db: DatabaseSync) {
  const cols = (db.prepare('PRAGMA table_info(client_writes)').all() as { name: string }[]).map((c) => c.name);
  if (cols.length && !cols.includes('closed')) db.exec('ALTER TABLE client_writes ADD COLUMN closed INTEGER NOT NULL DEFAULT 0');
  if (cols.length && !cols.includes('finding')) db.exec('ALTER TABLE client_writes ADD COLUMN finding INTEGER');
}

/**
 * Existing DBs may have pr_watch_seen without delivery / detail. Rows already sent are labelled: 'seeded' when they were marked sent by the
 * first pass (sent_at is the stored 'seeded' time, or the time its PR was first read before that), otherwise 'sent'. Safe to run again.
 */
export function migratePrWatch(db: DatabaseSync) {
  const cols = (db.prepare('PRAGMA table_info(pr_watch_seen)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.length) return;
  if (!cols.includes('delivery')) db.exec('ALTER TABLE pr_watch_seen ADD COLUMN delivery TEXT');
  if (!cols.includes('detail')) db.exec('ALTER TABLE pr_watch_seen ADD COLUMN detail TEXT');
  const seeded = (db.prepare("SELECT value FROM pr_watch_meta WHERE key = 'seeded'").get() as { value: string } | undefined)?.value;
  if (seeded) {
    db.prepare(`UPDATE pr_watch_seen SET delivery = 'seeded' WHERE delivery IS NULL AND sent_at IS NOT NULL AND sent_at <= ?1
      AND (sent_at = ?1 OR sent_at = (SELECT seeded_at FROM pr_watch_prs p WHERE p.pr = pr_watch_seen.pr))`).run(seeded);
  }
  db.exec("UPDATE pr_watch_seen SET delivery = 'sent' WHERE delivery IS NULL AND sent_at IS NOT NULL");
  const sql = ((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pr_watch_seen'").get() as { sql: string } | undefined)?.sql ?? '');
  if (sql && !sql.includes("'conflict'")) {
    db.exec(`CREATE TABLE pr_watch_seen_new (
      pr TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('review_comment','review','issue_comment','failed_check','conflict','base_behind','missing_approvals','resolved_unfixed','stuck_draft')),
      ext_id TEXT NOT NULL, author TEXT NOT NULL, url TEXT, snippet TEXT NOT NULL DEFAULT '',
      first_seen TEXT NOT NULL, sent_at TEXT, delivery TEXT, detail TEXT, PRIMARY KEY (pr, kind, ext_id));
      INSERT INTO pr_watch_seen_new SELECT pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail FROM pr_watch_seen;
      DROP TABLE pr_watch_seen;
      ALTER TABLE pr_watch_seen_new RENAME TO pr_watch_seen;
      CREATE INDEX IF NOT EXISTS pr_watch_pending ON pr_watch_seen(pr) WHERE sent_at IS NULL;`);
  }
}

/**
 * Existing DBs may have wake_targets without the per-item columns and bot_wake_log without kind (src/wake-kind.ts). Safe to run again; old rows stay fyi.
 * Also adds handoff_notes.seen, context_reads.bot / session_id and wake_outbox.payload / state_keys when missing. Tables that do not exist are skipped.
 * @no-example alters the tables of an existing board DB, covered by every open()
 */
export function migrateWake(db: DatabaseSync) {
  // Handoff notes written before the brief's since-your-handoff delta keep seen NULL (everything prints in full).
  const handoff = (db.prepare('PRAGMA table_info(handoff_notes)').all() as { name: string }[]).map((c) => c.name);
  if (handoff.length && !handoff.includes('seen')) db.exec('ALTER TABLE handoff_notes ADD COLUMN seen TEXT');
  const add = (table: string, col: string, ddl: string) => {
    const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    if (cols.length && !cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  };
  add('wake_targets', 'wake_kind', "TEXT NOT NULL DEFAULT 'fyi'");
  for (const c of ['item_kind', 'item_ref', 'comment_id', 'branch_sha_at_wake', 'rewoken_at', 'cause']) add('wake_targets', c, 'TEXT');
  for (const c of ['bot', 'session_id']) add('context_reads', c, 'TEXT'); // who made each read (src/context-reads.ts)
  add('bot_wake_log', 'kind', 'TEXT');
  add('wake_outbox', 'payload', 'TEXT');
  add('wake_outbox', 'state_keys', 'TEXT'); // a held wake's claimed dedup keys (src/bot-wake.ts holdWake)
}
