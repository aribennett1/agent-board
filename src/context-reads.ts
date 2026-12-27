// The unchanged-response mechanism (ab context --since <rev>) applied automatically (spec sec. 13 and 15 G), keyed by a memo key:
// - ab context: per calling bot (bot:<name>), so a bot whose board view has not moved since its last call, in this turn or an earlier one,
//   gets one "unchanged since rev N" line (Eric, Dec 14 2026, card eggbot-bots-spend-cap: "Cut empty re-wakes"). --fresh prints it again.
// - ab help / --help / rules / schema: per session (session:<id>, see sessionOf), so the same text is printed in full once per session and as
//   "unchanged (<hash>)" after that. Each call records the bot that made it. Targeted reads stay as they are; this never changes what Eric sees.
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

/**
 * A 32-hex-char hash of a read's arguments, ignoring --fresh and --no-mark, so the same read with or without them shares one memo.
 *
 * @example
 * ```ts
 * import { readArgsHash } from './context-reads.ts'
 * assert.equal(readArgsHash(['context', '--fresh']), readArgsHash(['context']))
 * assert.equal(readArgsHash(['context']).length, 32)
 * ```
 */
export const readArgsHash = (args: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(args.filter((a) => a !== '--fresh' && a !== '--no-mark'))).digest('hex').slice(0, 32);

/** A short stable id of a text (help, rules, schema). */
export const textHash = (text: string): string => 'h' + createHash('sha256').update(text).digest('hex').slice(0, 10);

/**
 * ab context's memo key: the calling bot, across its turns.
 *
 * @example
 * ```ts
 * import { botMemoKey } from './context-reads.ts'
 * assert.equal(botMemoKey('QA'), 'bot:QA')
 * ```
 */
export const botMemoKey = (bot: string): string => `bot:${bot}`;

/**
 * A bot's session, as the Grok Bot runtime gives every command a bot runs: its conversation (CURSOR_CONVERSATION_ID), else its turn
 * (CURSOR_REQUEST_ID). Null outside a bot run (Eric or a script in a shell), which always gets the full text.
 *
 * @example
 * ```ts
 * import { sessionOf } from './context-reads.ts'
 * assert.equal(sessionOf({ CURSOR_CONVERSATION_ID: ' c1 ', CURSOR_REQUEST_ID: 'r1' }), 'c1')
 * assert.equal(sessionOf({ CURSOR_REQUEST_ID: 'r1' }), 'r1')
 * assert.equal(sessionOf({}), null)
 * ```
 */
export const sessionOf = (env: Record<string, string | undefined> = process.env): string | null =>
  env.CURSOR_CONVERSATION_ID?.trim() || env.CURSOR_REQUEST_ID?.trim() || null;

/**
 * The rev this memo key was last given for the same read, or null (also null without a key, or when the context_reads table is missing).
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { priorRead } from './context-reads.ts'
 * const db = new DatabaseSync(':memory:')
 * assert.equal(priorRead(db, 'bot:QA', 'abc'), null) // no table yet: never throws
 * db.exec('CREATE TABLE context_reads (invocation_id TEXT, args_sha256 TEXT, rev TEXT, at TEXT, bot TEXT, session_id TEXT, PRIMARY KEY (invocation_id, args_sha256))')
 * db.prepare('INSERT INTO context_reads (invocation_id, args_sha256, rev, at) VALUES (?, ?, ?, ?)').run('bot:QA', 'abc', 'r1', '2026-12-01T00:00:00.000Z')
 * assert.equal(priorRead(db, 'bot:QA', 'abc'), 'r1')
 * assert.equal(priorRead(db, 'bot:QA', 'other'), null)
 * ```
 */
export function priorRead(db: DatabaseSync, key: string | null | undefined, argsSha: string): string | null {
  if (!key) return null;
  try { return (db.prepare('SELECT rev FROM context_reads WHERE invocation_id = ? AND args_sha256 = ?').get(key, argsSha) as { rev: string } | undefined)?.rev ?? null; } catch { return null; }
}

export type ReadWho = { bot?: string | null; session?: string | null };

/**
 * Records the rev this memo key was given for this read (context_reads upsert, with the bot and session), and drops memo rows more than
 * 2 days older than `at`. Does nothing without a key; never throws.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { rememberRead, priorRead } from './context-reads.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec('CREATE TABLE context_reads (invocation_id TEXT, args_sha256 TEXT, rev TEXT, at TEXT, bot TEXT, session_id TEXT, PRIMARY KEY (invocation_id, args_sha256))')
 * rememberRead(db, 'bot:QA', 'abc', 'r1', '2026-12-01T00:00:00.000Z')
 * assert.equal(priorRead(db, 'bot:QA', 'abc'), 'r1')
 * assert.equal(priorRead(db, null, 'abc'), null)
 * ```
 */
export function rememberRead(db: DatabaseSync, key: string | null | undefined, argsSha: string, rev: string, at = new Date().toISOString(), who: ReadWho = {}): void {
  if (!key) return;
  try {
    db.prepare(`INSERT INTO context_reads (invocation_id, args_sha256, rev, at, bot, session_id) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(invocation_id, args_sha256) DO UPDATE SET rev = excluded.rev, at = excluded.at, bot = excluded.bot, session_id = excluded.session_id`)
      .run(key, argsSha, rev, at, who.bot ?? null, who.session ?? null);
    db.prepare('DELETE FROM context_reads WHERE at < ?').run(new Date(Date.parse(at) - 2 * 86400_000).toISOString());
  } catch { /* a missed memo only costs a repeat read */ }
}

/** The bot this session last named (its ab context --bot reads record it), or null. */
export function sessionBot(db: DatabaseSync, session: string | null): string | null {
  if (!session) return null;
  try { return (db.prepare('SELECT bot FROM context_reads WHERE session_id = ? AND bot IS NOT NULL ORDER BY at DESC LIMIT 1').get(session) as { bot: string } | undefined)?.bot ?? null; } catch { return null; }
}

/**
 * help / rules / schema: the full text on the first read in a session, then "<what>: unchanged (<hash>)" while the text stays the same.
 * Every call is recorded with its bot (the caller's own, else the one its session named). --fresh (fresh) prints it in full again.
 * Without a session nothing is remembered and the full text always comes back. Writes context_reads in `db`.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { onceInSession } from './context-reads.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec('CREATE TABLE context_reads (invocation_id TEXT, args_sha256 TEXT, rev TEXT, at TEXT, bot TEXT, session_id TEXT, PRIMARY KEY (invocation_id, args_sha256))')
 * const o = { what: 'ab help say', text: 'Usage: ab say ...', fresh: false, bot: 'QA', session: 's1', at: '2026-12-01T00:00:00.000Z' }
 * assert.equal(onceInSession(db, o).out, 'Usage: ab say ...')
 * const again = onceInSession(db, o)
 * assert.equal(again.unchanged, true)
 * assert.match(again.out, /^ab help say: unchanged \(h[0-9a-f]{10}\)\./)
 * assert.equal(onceInSession(db, { ...o, fresh: true }).out, 'Usage: ab say ...')
 * assert.equal(onceInSession(db, { ...o, session: null }).unchanged, false)
 * ```
 */
export function onceInSession(db: DatabaseSync, o: { what: string; text: string; fresh: boolean; bot: string | null; session: string | null; at?: string }):
  { out: string; unchanged: boolean; hash: string; bot: string | null } {
  // Keyed by what was read ("ab help say" for both ab help say and ab say --help), so either spelling counts as the first read.
  const hash = textHash(o.text), argsSha = readArgsHash([o.what]), key = o.session ? `session:${o.session}` : null;
  const bot = o.bot ?? sessionBot(db, o.session);
  const unchanged = !o.fresh && priorRead(db, key, argsSha) === hash;
  rememberRead(db, key, argsSha, hash, o.at, { bot, session: o.session });
  return { out: unchanged ? `${o.what}: unchanged (${hash}). Same text you already read in this session; pass --fresh to print it again.` : o.text, unchanged, hash, bot };
}


// ── Versioned snapshots: only what changed (Eric, Dec 17 2026: "Version context snapshots and return only changed information when possible") ──
// A read that a bot repeats (ab brief <item>) keeps its last few versions in context_snapshots, keyed by what was read and who read it. Each full
// print ends with its version. The same text again in the same session is one "unchanged" line (as for help); --since <version> prints only the
// lines added and removed since that version (or the full text when that version is gone or the change is most of the text); --fresh prints it all.
// A fresh subagent has no earlier version, so it never passes --since and always gets the full text.
const KEEP_VERSIONS = 5;
const DELTA_MAX_SHARE = 0.6;

export function ensureSnapshots(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS context_snapshots (memo_key TEXT NOT NULL, what TEXT NOT NULL, version TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL,
    PRIMARY KEY (memo_key, what, version))`);
}

function saveSnapshot(db: DatabaseSync, key: string, what: string, version: string, text: string, at: string): void {
  try {
    ensureSnapshots(db);
    db.prepare('INSERT INTO context_snapshots (memo_key, what, version, text, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(memo_key, what, version) DO UPDATE SET at = excluded.at').run(key, what, version, text, at);
    db.prepare(`DELETE FROM context_snapshots WHERE memo_key = ? AND what = ? AND version NOT IN (SELECT version FROM context_snapshots WHERE memo_key = ? AND what = ? ORDER BY at DESC LIMIT ${KEEP_VERSIONS})`).run(key, what, key, what);
    db.prepare('DELETE FROM context_snapshots WHERE at < ?').run(new Date(Date.parse(at) - 2 * 86400_000).toISOString());
  } catch { /* a missed snapshot only costs a full read later */ }
}

function snapshot(db: DatabaseSync, key: string, what: string, version: string): string | null {
  try { ensureSnapshots(db); return (db.prepare('SELECT text FROM context_snapshots WHERE memo_key = ? AND what = ? AND version = ?').get(key, what, version) as { text: string } | undefined)?.text ?? null; } catch { return null; }
}

/** Lines removed from and added to old -> new, in new's order (a multiset diff: a moved line is neither). */
export function lineDelta(oldText: string, newText: string): { added: string[]; removed: string[] } {
  const count = (lines: string[]) => { const m = new Map<string, number>(); for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1); return m; };
  const o = oldText.split('\n'), n = newText.split('\n');
  const left = count(o), right = count(n);
  const added = n.filter((l) => { const k = left.get(l) ?? 0; if (k > 0) { left.set(l, k - 1); return false; } return true; });
  const removed = o.filter((l) => { const k = right.get(l) ?? 0; if (k > 0) { right.set(l, k - 1); return false; } return true; });
  return { added, removed };
}

export type DeltaRead = { out: string; mode: 'full' | 'unchanged' | 'delta'; version: string };

/**
 * A repeatable read with versions. key: who it is for (bot:<name> plus the item, so two bots never share versions); what: the read ("ab brief rows-backend#2446").
 * since: the version the caller holds (--since). session: the caller's session, for the unchanged line.
 * Modes: full (text plus a version footer), unchanged (since is the current version, or the same session already got it), delta (only the
 * changed lines since `since`, when that snapshot is kept and the change is at most 60% of the text). Keeps the newest 5 versions per key and
 * read, for 2 days. Writes context_snapshots (created if missing) and context_reads in `db`.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { versionedRead } from './context-reads.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec('CREATE TABLE context_reads (invocation_id TEXT, args_sha256 TEXT, rev TEXT, at TEXT, bot TEXT, session_id TEXT, PRIMARY KEY (invocation_id, args_sha256))')
 * const base = { key: 'bot:QA:widgets#7', what: 'ab brief widgets#7', at: '2026-12-01T00:00:00.000Z' }
 * const v1 = versionedRead(db, { ...base, text: 'PR widgets#7\nCI: green\nReview: pending\nOwner: QA\nNext: review' })
 * assert.equal(v1.mode, 'full')
 * assert.equal(versionedRead(db, { ...base, text: 'PR widgets#7\nCI: green\nReview: pending\nOwner: QA\nNext: review', since: v1.version }).mode, 'unchanged')
 * const v2 = versionedRead(db, { ...base, text: 'PR widgets#7\nCI: red\nReview: pending\nOwner: QA\nNext: review', since: v1.version })
 * assert.equal(v2.mode, 'delta')
 * assert.match(v2.out, /^- CI: green\n\+ CI: red$/m)
 * ```
 */
export function versionedRead(db: DatabaseSync, o: { key: string; what: string; text: string; fresh?: boolean; since?: string | null; session?: string | null; bot?: string | null; at?: string }): DeltaRead {
  const at = o.at ?? new Date().toISOString();
  const version = textHash(o.text);
  const footer = `\n(${o.what} version ${version}; to check it again later and see only what changed: ${o.what} --since ${version})`;
  const full = (): DeltaRead => ({ out: o.text + footer, mode: 'full', version });
  saveSnapshot(db, o.key, o.what, version, o.text, at);
  const sessionKey = o.session ? `session:${o.session}` : null;
  const argsSha = readArgsHash([o.what, o.key]);
  const seenInSession = priorRead(db, sessionKey, argsSha);
  rememberRead(db, sessionKey, argsSha, version, at, { bot: o.bot ?? null, session: o.session ?? null });
  if (o.fresh) return full();
  const unchanged = { out: `${o.what}: unchanged since version ${version}. Same text you already have; pass --fresh to print it again.`, mode: 'unchanged' as const, version };
  if (o.since) {
    if (o.since === version) return unchanged;
    const prev = snapshot(db, o.key, o.what, o.since);
    if (prev === null) return full();
    const d = lineDelta(prev, o.text);
    const body = [...d.removed.map((l) => '- ' + l), ...d.added.map((l) => '+ ' + l)].join('\n');
    if (body.length > o.text.length * DELTA_MAX_SHARE) return full();
    return { out: `${o.what}: changed since version ${o.since} (now ${version}); only the changed lines (- removed, + added):\n${body}${footer}`, mode: 'delta', version };
  }
  return seenInSession === version ? unchanged : full();
}

