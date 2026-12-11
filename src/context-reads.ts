// The unchanged-response mechanism (ab context --since <rev>) applied automatically (spec sec. 13 and 15 G): within one bot invocation
// (CURSOR_REQUEST_ID), the same context read whose result has the same rev prints only the "unchanged" line, so a bot never pays for the same
// view twice in one turn. --fresh prints it again. Targeted reads stay as they are; this never changes what Eric sees.
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const readArgsHash = (args: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(args.filter((a) => a !== '--fresh' && a !== '--no-mark'))).digest('hex').slice(0, 32);

/** The rev this invocation was last given for the same read, or null. */
export function priorRead(db: DatabaseSync, invocation: string | null | undefined, argsSha: string): string | null {
  if (!invocation) return null;
  try { return (db.prepare('SELECT rev FROM context_reads WHERE invocation_id = ? AND args_sha256 = ?').get(invocation, argsSha) as { rev: string } | undefined)?.rev ?? null; } catch { return null; }
}

export function rememberRead(db: DatabaseSync, invocation: string | null | undefined, argsSha: string, rev: string, at = new Date().toISOString()): void {
  if (!invocation) return;
  try {
    db.prepare('INSERT INTO context_reads (invocation_id, args_sha256, rev, at) VALUES (?, ?, ?, ?) ON CONFLICT(invocation_id, args_sha256) DO UPDATE SET rev = excluded.rev, at = excluded.at').run(invocation, argsSha, rev, at);
    db.prepare('DELETE FROM context_reads WHERE at < ?').run(new Date(Date.parse(at) - 2 * 86400_000).toISOString());
  } catch { /* a missed memo only costs a repeat read */ }
}
