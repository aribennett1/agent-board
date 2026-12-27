import type { DatabaseSync } from 'node:sqlite';
import { WAITING_ON, type Who } from './my-pr-status.ts';

// `ab pr-status <pr> --waiting-on <who> --note "..."`: Engineer's one-line note on a PR of Eric's, stored in pr_notes
// (one row per PR, the latest wins; waiting_on is a JSON list of kinds). The My PRs page reads it next to what the board works out itself (src/my-pr-status.ts).
// Parsing and the table access live here so bin/ab.mjs and the tests share them. Pure apart from the DB handle.

export const DEFAULT_REPO = 'ROWSHR/rows-backend';
export const NOTE_MAX = 280;
export const PR_STATUS_USAGE = 'usage: ab pr-status <pr> --waiting-on <eric|product|qa|ci|base|engineer|reviewers>[,...] --note "..." [--card <id>] [--bot <name>]  (--waiting-on may repeat or be comma separated; <pr>: 2114, #2114, owner/repo#2114 or a pull URL)';

/** head_sha: the PR head when the note was written (from the feed), so a note can be told apart from a push that came after it. Null on older notes. */
export type PrNote = { pr: string; bot: string; waiting_on: Who[]; note: string; card: string | null; set_at: string; head_sha?: string | null };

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

/**
 * The checked fields of an `ab pr-status` call, or the reason it is refused (the message is the usage error). `args` is the command's own arguments.
 * The note is whitespace-collapsed and at most 280 chars; --waiting-on repeats or is comma separated and is deduplicated; bot defaults to `defaultBot`.
 *
 * @example
 * ```ts
 * import { parsePrNote } from './pr-note.ts'
 * assert.deepEqual(parsePrNote(['#2114', '--waiting-on', 'qa,ci', '--note', 'Waiting  on QA.']),
 *   { ok: true, repo: 'ROWSHR/rows-backend', number: 2114, waiting_on: ['qa', 'ci'], note: 'Waiting on QA.', card: null, bot: 'Engineer' })
 * assert.match(parsePrNote(['2114', '--waiting-on', 'nobody', '--note', 'x']).error, /^pr-status: --waiting-on must be one or more of/)
 * assert.match(parsePrNote(['--note', 'x']).error, /^pr-status: the PR is required/)
 * ```
 */
export function parsePrNote(args: string[], defaultBot = 'Engineer'): { ok: true; repo: string; number: number; waiting_on: Who[]; note: string; card: string | null; bot: string } | { ok: false; error: string } {
  const rest = [...args];
  const take = (name: string): string | undefined | null => {
    const k = rest.indexOf(name);
    if (k < 0) return undefined;
    const v = rest[k + 1];
    if (v === undefined || v.startsWith('--')) return null;
    rest.splice(k, 2);
    return v;
  };
  const waits: string[] = [];
  for (let v = take('--waiting-on'); v !== undefined; v = take('--waiting-on')) {
    if (v === null) return { ok: false, error: `pr-status: a flag is missing its value\n${PR_STATUS_USAGE}` };
    waits.push(...v.split(',').map((x) => x.trim()));
  }
  const note = take('--note'), card = take('--card'), bot = take('--bot');
  const bad = (m: string) => ({ ok: false as const, error: `pr-status: ${m}\n${PR_STATUS_USAGE}` });
  if (note === null || card === null || bot === null) return bad('a flag is missing its value');
  const flagLeft = rest.find((a) => a.startsWith('--'));
  if (flagLeft) return bad(`unknown option ${flagLeft}`);
  if (rest.length !== 1) return bad(rest.length ? 'give exactly one PR' : 'the PR is required');
  const pr = parsePrRef(rest[0]);
  if (!pr) return bad(`"${rest[0]}" is not a PR (use 2114, #2114, owner/repo#2114 or a pull URL)`);
  const kinds = [...new Set(waits)];
  const wrong = kinds.find((k) => !(WAITING_ON as readonly string[]).includes(k));
  if (!kinds.length || wrong !== undefined) return bad(`--waiting-on must be one or more of ${WAITING_ON.join(', ')}${wrong ? ` (got "${wrong}")` : ''}`);
  const text = (note ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return bad('--note is required and cannot be blank');
  if (text.length > NOTE_MAX) return bad(`--note is ${text.length} characters; keep it to ${NOTE_MAX} or fewer`);
  if (card !== undefined && !card.trim()) return bad('--card cannot be blank');
  return { ok: true, ...pr, waiting_on: kinds as Who[], note: text, card: card?.trim() ?? null, bot: (bot ?? defaultBot).trim() || defaultBot };
}

/** The head SHA the feed last saw for one of Eric's PRs; null when the feed does not list it. */
export function feedHeadOf(db: DatabaseSync, repo: string, number: number): string | null {
  try {
    const row = db.prepare("SELECT json FROM ui_feed WHERE key = 'feed'").get() as { json: string } | undefined;
    const mine = row ? JSON.parse(row.json)?.mine : null;
    const hit = (Array.isArray(mine) ? mine : []).find((p: { repo_full?: string; number?: number }) => p?.number === number && prKey(String(p.repo_full ?? ''), number) === prKey(repo, number));
    return typeof hit?.head_sha === 'string' && hit.head_sha ? hit.head_sha : null;
  } catch { return null; }
}

/**
 * Stores the note and the head it was written against (feedHeadOf: null when the feed does not list the PR); the newest write for a PR replaces the older one.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { savePrNote } from './pr-note.ts'
 * const db = open(':memory:')
 * const n = savePrNote(db, 'ROWSHR/rows-backend', 2114, { bot: 'Engineer', waiting_on: ['qa'], note: 'Waiting on QA.', card: null }, new Date('2026-12-01T00:00:00Z'))
 * assert.deepEqual([n.pr, n.set_at, n.head_sha], ['rowshr/rows-backend#2114', '2026-12-01T00:00:00.000Z', null])
 * ```
 */
export function savePrNote(db: DatabaseSync, repo: string, number: number, n: { bot: string; waiting_on: Who[]; note: string; card: string | null }, now: Date): PrNote {
  const pr = prKey(repo, number);
  const set_at = now.toISOString();
  const head_sha = feedHeadOf(db, repo, number);
  db.prepare(`INSERT INTO pr_notes (pr, bot, waiting_on, note, card, set_at, head_sha) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pr) DO UPDATE SET bot = excluded.bot, waiting_on = excluded.waiting_on, note = excluded.note, card = excluded.card, set_at = excluded.set_at, head_sha = excluded.head_sha`)
    .run(pr, n.bot, JSON.stringify(n.waiting_on), n.note, n.card, set_at, head_sha);
  return { pr, ...n, set_at, head_sha };
}

/** The kinds a stored value holds: a JSON list, or the single word an older table kept. */
const kindsOf = (v: string): Who[] => {
  let list: unknown;
  try { list = v.trim().startsWith('[') ? JSON.parse(v) : v.split(','); } catch { list = []; }
  return (Array.isArray(list) ? list.map((x) => String(x).trim()) : []).filter((k): k is Who => (WAITING_ON as readonly string[]).includes(k));
};

export function readPrNotes(db: DatabaseSync): Map<string, PrNote> {
  const rows = db.prepare('SELECT pr, bot, waiting_on, note, card, set_at, head_sha FROM pr_notes').all() as (Omit<PrNote, 'waiting_on'> & { waiting_on: string })[];
  return new Map(rows.map((r) => [r.pr, { ...r, waiting_on: kindsOf(r.waiting_on) }]));
}

/**
 * pr_notes first had one kind per row under a CHECK that allows one word. Rebuild such a table without the CHECK, turning each
 * old value into a one-item JSON list. A table already in the new shape (or none) is left alone, so it is safe to run on every open.
 * @no-example rebuilds the pr_notes table of an existing board DB, covered by test/pr-note.test.ts
 */
export function migratePrNotes(db: DatabaseSync): void {
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pr_notes'").get() as { sql: string } | undefined)?.sql ?? '';
  if (!/CHECK/i.test(sql)) {
    // Notes written before head_sha existed keep a null head (src/pr-note.ts feedHeadOf). ab pr-status runs this too, so it never meets the old shape.
    if (sql && !/head_sha/.test(sql)) db.exec('ALTER TABLE pr_notes ADD COLUMN head_sha TEXT');
    return;
  }
  db.exec(`ALTER TABLE pr_notes RENAME TO pr_notes_old;
    CREATE TABLE pr_notes (pr TEXT PRIMARY KEY, bot TEXT NOT NULL, waiting_on TEXT NOT NULL, note TEXT NOT NULL, card TEXT, set_at TEXT NOT NULL, head_sha TEXT);
    INSERT INTO pr_notes (pr, bot, waiting_on, note, card, set_at) SELECT pr, bot, CASE WHEN substr(waiting_on, 1, 1) = '[' THEN waiting_on ELSE json_array(waiting_on) END, note, card, set_at FROM pr_notes_old;
    DROP TABLE pr_notes_old;`);
}
