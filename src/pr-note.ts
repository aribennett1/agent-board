import type { DatabaseSync } from 'node:sqlite';
import { WAITING_ON, type Who } from './my-pr-status.ts';

// `ab pr-status <pr> --waiting-on <who> --note "..."`: Engineer's one-line note on a PR of Eric's, stored in pr_notes
// (one row per PR, the latest wins). The My PRs page reads it next to what the board works out itself (src/my-pr-status.ts).
// Parsing and the table access live here so bin/ab.mjs and the tests share them. Pure apart from the DB handle.

type WaitingOn = Who;
export const DEFAULT_REPO = 'ROWSHR/rows-backend';
export const NOTE_MAX = 280;
export const PR_STATUS_USAGE = 'usage: ab pr-status <pr> --waiting-on <eric|product|qa|ci|base|engineer|reviewers> --note "..." [--card <id>] [--bot <name>]  (<pr>: 2114, #2114, owner/repo#2114 or a pull URL)';

export type PrNote = { pr: string; bot: string; waiting_on: WaitingOn; note: string; card: string | null; set_at: string };

/** "rowshr/rows-backend#2114": the table key and how a feed row is looked up (lower case). */
export const prKey = (repoFull: string, number: number): string => `${repoFull}#${number}`.toLowerCase();

/** "2114", "#2114", "owner/repo#2114", "repo#2114" (owner ROWSHR) or a pull URL. Null when it is none of those. */
export function parsePrRef(raw: string): { repo: string; number: number } | null {
  const s = String(raw ?? '').trim();
  const make = (repo: string, n: string) => (Number(n) >= 1 ? { repo, number: Number(n) } : null);
  let m = /^#?(\d+)$/.exec(s);
  if (m) return make(DEFAULT_REPO, m[1]);
  m = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(s);
  if (m) return make(`${m[1]}/${m[2]}`, m[3]);
  m = /^([\w.-]+)#(\d+)$/.exec(s);
  if (m) return make(`ROWSHR/${m[1]}`, m[2]);
  m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(s);
  return m ? make(`${m[1]}/${m[2]}`, m[3]) : null;
}

/** The checked fields of an `ab pr-status` call, or the reason it is refused (the message is the usage error). `args` is the command's own arguments. */
export function parsePrNote(args: string[], defaultBot = 'Engineer'): { ok: true; repo: string; number: number; waiting_on: WaitingOn; note: string; card: string | null; bot: string } | { ok: false; error: string } {
  const rest = [...args];
  const take = (name: string): string | undefined | null => {
    const k = rest.indexOf(name);
    if (k < 0) return undefined;
    const v = rest[k + 1];
    if (v === undefined || v.startsWith('--')) return null;
    rest.splice(k, 2);
    return v;
  };
  const waiting = take('--waiting-on'), note = take('--note'), card = take('--card'), bot = take('--bot');
  const bad = (m: string) => ({ ok: false as const, error: `pr-status: ${m}\n${PR_STATUS_USAGE}` });
  if (waiting === null || note === null || card === null || bot === null) return bad('a flag is missing its value');
  const flagLeft = rest.find((a) => a.startsWith('--'));
  if (flagLeft) return bad(`unknown option ${flagLeft}`);
  if (rest.length !== 1) return bad(rest.length ? 'give exactly one PR' : 'the PR is required');
  const pr = parsePrRef(rest[0]);
  if (!pr) return bad(`"${rest[0]}" is not a PR (use 2114, #2114, owner/repo#2114 or a pull URL)`);
  if (waiting === undefined || !(WAITING_ON as readonly string[]).includes(waiting)) return bad(`--waiting-on must be one of ${WAITING_ON.join(', ')}`);
  const text = (note ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return bad('--note is required and cannot be blank');
  if (text.length > NOTE_MAX) return bad(`--note is ${text.length} characters; keep it to ${NOTE_MAX} or fewer`);
  if (card !== undefined && !card.trim()) return bad('--card cannot be blank');
  return { ok: true, ...pr, waiting_on: waiting as WaitingOn, note: text, card: card?.trim() ?? null, bot: (bot ?? defaultBot).trim() || defaultBot };
}

/** Stores the note; the newest write for a PR replaces the older one. */
export function savePrNote(db: DatabaseSync, repo: string, number: number, n: { bot: string; waiting_on: WaitingOn; note: string; card: string | null }, now: Date): PrNote {
  const pr = prKey(repo, number);
  const set_at = now.toISOString();
  db.prepare(`INSERT INTO pr_notes (pr, bot, waiting_on, note, card, set_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(pr) DO UPDATE SET bot = excluded.bot, waiting_on = excluded.waiting_on, note = excluded.note, card = excluded.card, set_at = excluded.set_at`)
    .run(pr, n.bot, n.waiting_on, n.note, n.card, set_at);
  return { pr, ...n, set_at };
}

export function readPrNotes(db: DatabaseSync): Map<string, PrNote> {
  return new Map((db.prepare('SELECT pr, bot, waiting_on, note, card, set_at FROM pr_notes').all() as PrNote[]).map((r) => [r.pr, r]));
}
