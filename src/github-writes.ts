import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { recordActivity } from './activity.ts';
import { isNotReady, notReadyEntries } from './not-ready.ts';

// The GitHub writes switch (Eric, Dec 16 2026 1:19 PM ET, Engineer's queue plan: "I'm authorizing you to build it and push it"). One settings file,
// /workspace/agent-board-data/github-writes.env, with GITHUB_WRITES=on|off and GITHUB_WRITES_ALLOW=<branch or PR number>,... (exceptions). It replaced
// the push-freeze file. The checkpoints that enforce it live in eric-skills (hooks/bin/_github_writes.py, read by push, git-guard and gh-guard), so
// nothing else needs to know: while off a rows-backend push or any gh write exits 3 (held). Only Eric flips it: the board chip, or a bot running
// "ab writes on|off" with his own words. This file reads and writes the same format.

/** Read each time, so a test (or a restart-free move) can point it elsewhere with AB_GITHUB_WRITES_FILE. */
export const githubWritesFile = (): string => process.env.AB_GITHUB_WRITES_FILE ?? '/workspace/agent-board-data/github-writes.env';
export const HELD_EXIT = 3;
/** gh-guard's and the push hook's words for a held write (eric-skills hooks/bin/_github_writes.py). */
export const HELD_TEXT = /GitHub writes are paused/;
export const isHeldError = (e: unknown): boolean => HELD_TEXT.test(String((e as any)?.message ?? e ?? '') + ' ' + String((e as any)?.stderr ?? ''));

/** The board-maintained deny list beside the switch file: every PR number and branch that carries "Not Ready For Tests". The hooks read it too. */
export const denyFileOf = (file: string): string => join(dirname(file), 'github-writes-deny');
const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.replace(/^#/, ''));
export function readDeny(file = githubWritesFile()): string[] {
  try { return lines(readFileSync(denyFileOf(file), 'utf8')); } catch { return []; }
}

export type GithubWrites = { on: boolean; allow: string[]; file: string };

/** Missing file: on. A GITHUB_WRITES value other than "on": off (a typo never opens writes). Same rules as _github_writes.py. */
export function readGithubWrites(file = githubWritesFile()): GithubWrites {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { on: true, allow: [], file } : { on: false, allow: [], file }; }
  const vals: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    vals[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  const deny = new Set(readDeny(file)); // a labeled PR is never an exception, even while it is still listed
  const allow = (vals.GITHUB_WRITES_ALLOW ?? '').split(',').map((a) => a.trim().replace(/^#/, '')).filter((a) => a && !deny.has(a));
  return { on: (vals.GITHUB_WRITES ?? 'on').toLowerCase() === 'on', allow, file };
}

/**
 * Set GITHUB_WRITES, keeping the exceptions and comments; atomic (temp file + rename). One activity line says who flipped it and why (only when `db` is given).
 * @no-example rewrites the GitHub writes env file
 */
export function setGithubWrites(db: DatabaseSync | null, on: boolean, o: { by: string; said?: string | null; at?: string; file?: string }): GithubWrites {
  const file = o.file ?? githubWritesFile();
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { /* new file */ }
  const line = 'GITHUB_WRITES=' + (on ? 'on' : 'off');
  text = /^\s*GITHUB_WRITES\s*=.*$/m.test(text) ? text.replace(/^\s*GITHUB_WRITES\s*=.*$/m, line) : (text && !text.endsWith('\n') ? text + '\n' : text) + line + '\n';
  const tmp = file + '.tmp-' + process.pid;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
  if (db) recordActivity(db, { kind: on ? 'github_writes.on' : 'github_writes.off', category: 'internal', bot: null, text: 'GitHub writes turned ' + (on ? 'on' : 'off') + ' by ' + o.by + (o.said ? ': "' + o.said + '"' : ''), data: { by: o.by, ...(o.said ? { said: o.said } : {}) }, source: 'script', at: o.at });
  return readGithubWrites(file);
}

/**
 * Whether a write about this PR (and branch) may go out right now: the PR is not hands-off (not based on dev, src/not-ready.ts handsOffReason)
 * and writes are on, or it is an exception (number or branch in GITHUB_WRITES_ALLOW). The one board-side test: posts, held writes, held pushes and the chip count all ask it.
 */
export function writesOpenFor(db: DatabaseSync | null, pr: string | null | undefined, branch?: string | null, file = githubWritesFile()): boolean {
  const s = readGithubWrites(file);
  if (db && isNotReady(db, pr)) return false; // hands-off (not based on dev) whether the switch is on or off (Eric, Dec 17 2026 2:57 / 3:24 PM ET)
  if (s.on) return true;
  const n = pr ? pr.replace(/^.*[#/]/, '') : '';
  return (!!n && s.allow.includes(n)) || (!!branch && s.allow.includes(branch));
}

/** Items waiting for writes to come back on (the held queue), without the ones whose PR is an exception: those go out now. Zero until the queue table exists. */
export function heldCount(db: DatabaseSync): number {
  try {
    const rows = db.prepare("SELECT kind, key, pr FROM github_held WHERE state IN ('held', 'retry', 'sending', 'woken')").all() as { kind: string; key: string; pr: string | null }[];
    return rows.filter((r) => !writesOpenFor(db, r.pr, r.kind === 'push' ? r.key.slice('push:'.length) : null)).length;
  } catch { return 0; }
}

/** Removes exceptions from the GITHUB_WRITES_ALLOW line (comments and the rest of the file stay). Returns the entries it removed. */
export function removeAllow(entries: string[], file = githubWritesFile()): string[] {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const drop = new Set(entries);
  const removed: string[] = [];
  const out = text.split('\n').map((l) => {
    const m = /^(\s*GITHUB_WRITES_ALLOW\s*=)(.*)$/.exec(l);
    if (!m) return l;
    const keep = m[2].split(',').map((a) => a.trim()).filter((a) => { const hit = drop.has(a.replace(/^#/, '')); if (hit) removed.push(a); return !hit; });
    return m[1] + keep.join(',');
  }).join('\n');
  if (!removed.length) return [];
  const tmp = file + '.tmp-' + process.pid;
  writeFileSync(tmp, out);
  renameSync(tmp, file);
  return removed;
}

/**
 * Eric, Dec 16 2026 3:21 PM ET: "We're not pushing anything to a branch that says not ready for tests." Writes the deny list from the labeled PRs the board
 * knows (src/not-ready.ts) for the hooks to read, and takes any of them out of GITHUB_WRITES_ALLOW (one activity line each time). Cheap and idempotent.
 */
export function syncNotReadyAccess(db: DatabaseSync, file = githubWritesFile(), at?: string): string[] {
  const deny = [...new Set(notReadyEntries(db))].sort();
  const text = '# Board-maintained (src/github-writes.ts): PRs and branches labeled Not Ready For Tests. Never an exception to the writes switch.\n' + deny.join('\n') + (deny.length ? '\n' : '');
  let prev = ''; try { prev = readFileSync(denyFileOf(file), 'utf8'); } catch { /* none yet */ }
  if (prev !== text) { const tmp = denyFileOf(file) + '.tmp-' + process.pid; writeFileSync(tmp, text); renameSync(tmp, denyFileOf(file)); }
  const removed = removeAllow(deny, file);
  if (removed.length) recordActivity(db, { kind: 'github_writes.allow_removed', category: 'internal', bot: null, source: 'script', text: 'Removed ' + removed.join(', ') + ' from the GitHub writes exceptions: labeled Not Ready For Tests.', data: { removed }, at });
  return removed;
}

/**
 * What the board chip and GET /api/github-writes show: the switch and its exceptions (read from `file`) plus the count of held writes in `db`.
 * @no-example reads the GitHub writes env file from disk
 */
export function githubWritesView(db: DatabaseSync, file = githubWritesFile()): GithubWrites & { held: number } {
  return { ...readGithubWrites(file), held: heldCount(db) };
}
