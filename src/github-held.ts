import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { errText, ghWrite, setHeldRecorder } from './gh.ts';
import { isHeldError, readGithubWrites } from './github-writes.ts';
import { backoffMs } from './post-retry.ts';
import { recordActivity } from './activity.ts';

// The held queue behind the GitHub writes switch (Eric, Dec 16 2026 1:19 PM ET, Engineer's queue plan: "I'm authorizing you to build it and push it").
// While GITHUB_WRITES=off, gh-guard and the push hook exit 3 ("held"). Nothing here decides that; this file only keeps what was held and lets it out:
//   gh    an automatic board write (ready, labels incl. the not-ready unlabel, reruns, reviewers, PR description edits): recorded from src/gh.ts when
//         gh-guard holds it, replayed as-is once writes are on. Each row on its own, retried with backoff, never blocking another.
//   post  a Post Eric tapped (reply card, review comment): counted here; the card itself waits in its post_hold (src/post-retry.ts HELD_NEXT_AT) and
//         the 60 s post sweep posts it once writes are on. A reply that says "in the PR description" waits until no description edit is still held.
//   push  a branch of Eric's open PRs whose worktree has commits origin lacks. No queue needed: the branch is the held item. Once writes are on, the
//         owning bot (Engineer) gets one wake per branch, at most PUSH_AT_ONCE branches out at a time, to merge the base in with dev-merge-loop.sh and push.
// The chip ("GitHub writes paused · N held") counts the rows not yet out (src/github-writes.ts heldCount).

export const PUSH_AT_ONCE = 3;
export const MAX_ATTEMPTS = 8;
/** gh callers that are Eric's approved posts: their own outbox retries them (src/github-post.ts, src/review-auto-post.ts). */
const POST_CALLERS = new Set(['review-auto-post', 'github-post']);
const OPEN = "('held', 'retry', 'sending', 'woken')";

export type HeldRow = { id: number; kind: 'gh' | 'post' | 'push'; key: string; pr: string | null; label: string; args: string | null; input: string | null; state: string; attempts: number; next_try_at: string | null; last_error: string | null; created_at: string; updated_at: string };

export function migrateGithubHeld(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS github_held (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL UNIQUE, pr TEXT, label TEXT NOT NULL, args TEXT, input TEXT,
    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_try_at TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
}

/** "repo#N" a gh call is about: pr <verb> N --repo O/R, or a pulls|issues/N api path. */
export function prOfArgs(args: string[]): string | null {
  const i = args.findIndex((a) => a === '--repo' || a === '-R');
  let repo = i >= 0 ? (args[i + 1] ?? '').split('/').pop() ?? '' : '';
  let n = args[0] === 'pr' && /^\d+$/.test(args[2] ?? '') ? args[2] : null;
  const m = args.map((a) => /repos\/[^/]+\/([^/]+)\/(?:pulls|issues)\/(\d+)/.exec(a)).find(Boolean);
  if (m) { repo ||= m[1]; n ??= m[2]; }
  return repo && n ? repo + '#' + n : null;
}

const upsert = (db: DatabaseSync, r: { kind: HeldRow['kind']; key: string; pr: string | null; label: string; args?: string[] | null; input?: string | null }, at: string) => {
  migrateGithubHeld(db);
  db.prepare(`INSERT INTO github_held (kind, key, pr, label, args, input, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'held', ?, ?)
    ON CONFLICT(key) DO UPDATE SET state = 'held', attempts = 0, next_try_at = NULL, last_error = NULL, updated_at = excluded.updated_at WHERE github_held.state IN ('done', 'failed')`)
    .run(r.kind, r.key, r.pr, r.label.slice(0, 200), r.args ? JSON.stringify(r.args) : null, r.input ?? null, at, at);
};

/** A gh call gh-guard held (src/gh.ts calls this). The replay of a row (caller github-held) is not recorded again: its row is already there. */
export function recordHeldGh(db: DatabaseSync, args: string[], input: string | undefined, caller: string, at = new Date().toISOString()): void {
  if (caller === 'github-held') return;
  const kind = POST_CALLERS.has(caller) ? 'post' : 'gh';
  const key = kind + ':' + createHash('sha256').update(JSON.stringify([args, input ?? null])).digest('hex').slice(0, 24);
  const label = kind === 'post' ? 'Post: gh ' + args.slice(0, 2).join(' ') : 'gh ' + args.filter((a) => !a.startsWith('If-')).slice(0, 4).join(' ');
  try { upsert(db, { kind, key, pr: prOfArgs(args), label, args: kind === 'gh' ? args : null, input: kind === 'gh' ? input ?? null : null }, at); } catch (e) { console.error('github-held: could not record a held write: ' + errText(e)); }
}

/** Point src/gh.ts at this db: every gh-guard hold the board's own gh calls get becomes a row. */
export const wireHeldRecorder = (db: DatabaseSync) => setHeldRecorder((args, input, caller) => recordHeldGh(db, args, input, caller));

export const openRows = (db: DatabaseSync, kind?: HeldRow['kind']): HeldRow[] => {
  migrateGithubHeld(db);
  return db.prepare('SELECT * FROM github_held WHERE state IN ' + OPEN + (kind ? ' AND kind = ?' : '') + ' ORDER BY id').all(...(kind ? [kind] : [])) as HeldRow[];
};

/** A reply that points at the PR description waits until that PR has no description edit still held (Engineer's plan, rule 4). */
export function waitsOnDescription(db: DatabaseSync, pr: string | null, text: string): boolean {
  if (!pr || !/\bPR description\b|\bdescription of the PR\b/i.test(text)) return false;
  return openRows(db, 'gh').some((r) => r.pr === pr && /"edit"/.test(r.args ?? '') && /"--body(-file)?"/.test(r.args ?? ''));
}

export type BranchInfo = { branch: string; pr: string; base: string; notReady: boolean };
export type HeldDeps = {
  /** Eric's open PR branches (and the PRs he took over): src/dev-merge.ts openPrs. */
  listBranches: () => Promise<BranchInfo[]>;
  /** Commits a branch's worktree has that origin lacks (src/live-work.ts defaultEnv), null when it has no worktree. */
  unpushed: (branch: string) => number | null;
  /** Replays one held gh write. */
  gh?: (args: string[], input?: string) => Promise<string>;
  /** One wake to a branch's bot: writes are back on, push it. Returns whether it went out. */
  wakePush: (b: BranchInfo, commits: number) => Promise<boolean>;
  /** Runs right after the switch turns on (the post sweeps). */
  afterOn?: () => Promise<unknown>;
  file?: string;
};

/** Branches with unpushed commits become push rows; pushed (or gone) ones are done. A "Not Ready For Tests" PR is never a held push (no pushes to it). */
export async function refreshPushes(db: DatabaseSync, deps: HeldDeps, at: string): Promise<void> {
  migrateGithubHeld(db);
  const branches = await deps.listBranches();
  const live = new Set<string>();
  for (const b of branches) {
    const n = b.notReady ? 0 : deps.unpushed(b.branch) ?? 0;
    if (n > 0) { live.add('push:' + b.branch); upsert(db, { kind: 'push', key: 'push:' + b.branch, pr: b.pr, label: b.branch + ' (' + n + ' unpushed)' }, at); }
  }
  for (const r of openRows(db, 'push')) if (!live.has(r.key)) db.prepare("UPDATE github_held SET state = 'done', updated_at = ? WHERE id = ?").run(at, r.id);
}

const setRow = (db: DatabaseSync, id: number, p: Partial<Pick<HeldRow, 'state' | 'attempts' | 'next_try_at' | 'last_error'>>, at: string) => {
  const keys = Object.keys(p) as (keyof typeof p)[];
  db.prepare('UPDATE github_held SET ' + keys.map((k) => k + ' = ?').join(', ') + ', updated_at = ? WHERE id = ?').run(...keys.map((k) => p[k] ?? null), at, id);
};

let lastOn: boolean | null = null;
let running = false;

/** One pass: off = keep the held pushes current; on = let everything out, each item on its own. Safe to run any time (one pass at a time). */
export async function githubHeldTick(db: DatabaseSync, deps: HeldDeps, now = new Date()): Promise<{ on: boolean; sent: number; failed: number; woke: number }> {
  const out = { on: readGithubWrites(deps.file).on, sent: 0, failed: 0, woke: 0 };
  if (running) return out;
  running = true;
  try {
    const at = now.toISOString();
    const turnedOn = out.on && lastOn === false;
    lastOn = out.on;
    await refreshPushes(db, deps, at).catch((e) => console.error('github-held: could not list branches: ' + errText(e)));
    if (!out.on) return out;
    // Posts: their own outbox posts them now (HELD_NEXT_AT is due once writes are on); the rows were only the count.
    db.prepare("UPDATE github_held SET state = 'done', updated_at = ? WHERE kind = 'post' AND state IN " + OPEN).run(at);
    if (turnedOn) await deps.afterOn?.().catch((e) => console.error('github-held: post sweep failed: ' + errText(e)));
    const gh = deps.gh ?? ((args: string[], input?: string) => ghWrite(args, 'github-held', 'replay ' + args.slice(0, 2).join(' '), input));
    const due = openRows(db, 'gh').filter((r) => r.state === 'held' || (r.state === 'retry' && (!r.next_try_at || Date.parse(r.next_try_at) <= now.getTime())));
    await Promise.allSettled(due.map(async (r) => {
      setRow(db, r.id, { state: 'sending' }, at);
      try {
        await gh(JSON.parse(r.args ?? '[]'), r.input ?? undefined);
        setRow(db, r.id, { state: 'done', last_error: null }, new Date().toISOString());
        out.sent++;
      } catch (e) {
        if (isHeldError(e)) { setRow(db, r.id, { state: 'held' }, at); return; } // switched off again mid-pass
        const attempts = r.attempts + 1;
        if (attempts >= MAX_ATTEMPTS) {
          setRow(db, r.id, { state: 'failed', attempts, last_error: errText(e) }, at);
          recordActivity(db, { kind: 'github_writes.failed', category: 'internal', bot: null, source: 'script', pr: r.pr, text: 'Held GitHub write gave up after ' + attempts + ' tries: ' + r.label + ' (' + errText(e) + ')', data: { row: r.id }, at });
          out.failed++;
        } else setRow(db, r.id, { state: 'retry', attempts, last_error: errText(e), next_try_at: new Date(now.getTime() + backoffMs(attempts)).toISOString() }, at);
      }
    }));
    // Pushes: a few branches at a time, one wake each; the next ones go once those are pushed (their rows turn done above).
    const pushes = openRows(db, 'push');
    const free = PUSH_AT_ONCE - pushes.filter((r) => r.state === 'woken').length;
    if (free > 0) {
      const branches = new Map((await deps.listBranches().catch(() => [] as BranchInfo[])).map((b) => [b.branch, b]));
      for (const r of pushes.filter((p) => p.state === 'held').slice(0, free)) {
        const b = branches.get(r.key.slice('push:'.length));
        if (!b) continue;
        if (await deps.wakePush(b, deps.unpushed(b.branch) ?? 0).catch(() => false)) { setRow(db, r.id, { state: 'woken' }, at); out.woke++; }
      }
    }
    return out;
  } finally { running = false; }
}

let kick: (() => void) | null = null;
/** Run a pass now (the board's Turn on button), else within the loop's period. */
export const kickGithubHeld = () => kick?.();

export function startGithubHeldLoop(db: DatabaseSync, deps: HeldDeps, everyMs = 15_000): () => void {
  migrateGithubHeld(db);
  wireHeldRecorder(db);
  const run = () => { void githubHeldTick(db, deps).catch((e) => console.error('github-held pass failed: ' + errText(e))); };
  kick = run;
  const t = setInterval(run, everyMs);
  t.unref?.();
  run();
  return () => { clearInterval(t); kick = null; };
}

/** For tests: forget the last seen switch state. */
export const resetGithubHeldState = () => { lastOn = null; running = false; };
