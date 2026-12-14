// The unchanged-response mechanism (ab context --since <rev>) applied automatically (spec sec. 13 and 15 G), keyed by a memo key:
// - ab context: per calling bot (bot:<name>), so a bot whose board view has not moved since its last call, in this turn or an earlier one,
//   gets one "unchanged since rev N" line (Eric, Dec 14 2026, card eggbot-bots-spend-cap: "Cut empty re-wakes"). --fresh prints it again.
// - ab help / --help / rules / schema: per session (session:<id>, see sessionOf), so the same text is printed in full once per session and as
//   "unchanged (<hash>)" after that. Each call records the bot that made it. Targeted reads stay as they are; this never changes what Eric sees.
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const readArgsHash = (args: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(args.filter((a) => a !== '--fresh' && a !== '--no-mark'))).digest('hex').slice(0, 32);

/** A short stable id of a text (help, rules, schema). */
export const textHash = (text: string): string => 'h' + createHash('sha256').update(text).digest('hex').slice(0, 10);

/** ab context's memo key: the calling bot, across its turns. */
export const botMemoKey = (bot: string): string => `bot:${bot}`;

/**
 * A bot's session, as the Grok Bot runtime gives every command a bot runs: its conversation (CURSOR_CONVERSATION_ID), else its turn
 * (CURSOR_REQUEST_ID). Null outside a bot run (Eric or a script in a shell), which always gets the full text.
 */
export const sessionOf = (env: Record<string, string | undefined> = process.env): string | null =>
  env.CURSOR_CONVERSATION_ID?.trim() || env.CURSOR_REQUEST_ID?.trim() || null;

/** The rev this memo key was last given for the same read, or null. */
export function priorRead(db: DatabaseSync, key: string | null | undefined, argsSha: string): string | null {
  if (!key) return null;
  try { return (db.prepare('SELECT rev FROM context_reads WHERE invocation_id = ? AND args_sha256 = ?').get(key, argsSha) as { rev: string } | undefined)?.rev ?? null; } catch { return null; }
}

export type ReadWho = { bot?: string | null; session?: string | null };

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
