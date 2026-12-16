import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { recordActivity } from './activity.ts';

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
  const allow = (vals.GITHUB_WRITES_ALLOW ?? '').split(',').map((a) => a.trim().replace(/^#/, '')).filter(Boolean);
  return { on: (vals.GITHUB_WRITES ?? 'on').toLowerCase() === 'on', allow, file };
}

/** Set GITHUB_WRITES, keeping the exceptions and comments; atomic (temp file + rename). One activity line says who flipped it and why. */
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

/** Items waiting for writes to come back on (the held queue). Zero until the queue table exists. */
export function heldCount(db: DatabaseSync): number {
  try { return Number((db.prepare("SELECT count(*) n FROM github_held WHERE state IN ('held', 'retry', 'sending', 'woken')").get() as { n: number }).n); } catch { return 0; }
}

/** What the board chip and GET /api/github-writes show. */
export function githubWritesView(db: DatabaseSync, file = githubWritesFile()): GithubWrites & { held: number } {
  return { ...readGithubWrites(file), held: heldCount(db) };
}
