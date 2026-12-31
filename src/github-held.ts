import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { errText, ghWrite, setHeldRecorder } from './gh.ts';
import { isHeldError, readGithubWrites, syncNotReadyAccess, writesOpenFor } from './github-writes.ts';
import { cardPr } from './review-rows.ts';
import { HELD_NEXT_AT } from './post-retry.ts';
import { backoffMs } from './post-retry.ts';
import { recordActivity } from './activity.ts';
import { boxPauses, type PauseWindow } from './box-pause.ts';
import { reportFailure } from './failure-hook.ts';
import { wakeBot } from './bot-wake.ts';

// The held queue behind the GitHub writes switch (Eric, Dec 16 2026 1:19 PM ET, Engineer's queue plan: "I'm authorizing you to build it and push it").
// While GITHUB_WRITES=off, gh-guard and the push hook exit 3 ("held"). Nothing here decides that; this file only keeps what was held and lets it out:
//   gh    an automatic board write (ready, labels incl. the not-ready unlabel, reruns, reviewers, PR description edits): recorded from src/gh.ts when
//         gh-guard holds it, replayed as-is once writes are on. Each row on its own, retried with backoff, never blocking another.
//   post  a Post Eric tapped (reply card, review comment): counted here; the card itself waits in its post_hold (src/post-retry.ts HELD_NEXT_AT) and
//         the 60 s post sweep posts it once writes are on. A reply that says "in the PR description" waits until no description edit is still held.
//   push  a branch of Eric's open PRs whose worktree has commits origin lacks. No queue needed: the branch is the held item. Once writes are on, the
//         owning bot (Engineer) gets one wake per branch, at most PUSH_AT_ONCE branches out at a time, to push with hooks/bin/push (which merges the base in within the same push).
// The chip ("GitHub writes paused · N held") counts the rows not yet out (src/github-writes.ts heldCount).

export const PUSH_AT_ONCE = 3;
export const MAX_ATTEMPTS = 8;
/** A released push (row 'woken') still unpushed this long, box pauses left out, raises one alert (Eric, Dec 17 2026 4:40 PM ET, card eggbot-bots-push-release-alert: "Yes, alert after 30 minutes"). */
export const PUSH_UNACTED_MS = 30 * 60_000;
export const PUSH_UNACTED_KIND = 'github_writes.push_unacted';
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

/** A gh call gh-guard held (src/gh.ts calls this). The replay of a row (caller github-held) is not recorded again: its row is already there.
 * Auto-merge's own `gh pr merge` is not recorded at all: src/auto-merge.ts tries it again itself after a fresh re-check. */
export function recordHeldGh(db: DatabaseSync, args: string[], input: string | undefined, caller: string, at = new Date().toISOString(), guardPr?: number): void {
  if (caller === 'github-held' || POST_CALLERS.has(caller)) return; // a held Post is counted from its card (refreshPosts)
  // GB-354: auto-merge's held merge is never replayed as-is (the PR may have changed since); its next pass re-reads the PR and re-checks everything.
  if (caller === 'auto-merge' && args[0] === 'pr' && args[1] === 'merge') return;
  if (args[0] === 'run' && args[1] === 'cancel') return; // a test-run cancel (src/not-dev-ci.ts) is stale by the time writes are on: pr-watch decides again then
  const key = 'gh:' + createHash('sha256').update(JSON.stringify([args, input ?? null])).digest('hex').slice(0, 24);
  const label = 'gh ' + args.filter((a) => !a.startsWith('If-')).slice(0, 4).join(' ');
  try { upsert(db, { kind: 'gh', key, pr: prOfArgs(args) ?? (guardPr ? 'rows-backend#' + guardPr : null), label, args, input: input ?? null }, at); } catch (e) { console.error('github-held: could not record a held write: ' + errText(e)); }
}

/** Point src/gh.ts at this db: every gh-guard hold the board's own gh calls get becomes a row. */
export const wireHeldRecorder = (db: DatabaseSync) => setHeldRecorder((args, input, caller, guardPr) => recordHeldGh(db, args, input, caller, undefined, guardPr));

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
  /** The cards and review rows whose Post is held right now (the board document): { id, pr } each. */
  heldPosts?: () => { id: string; pr: string | null }[];
  /** Replays one held gh write. */
  gh?: (args: string[], input?: string, pr?: number) => Promise<string>;
  /** One wake to a branch's bot: writes are back on, push it. Returns whether it went out. */
  /** RELEASE names this release of the held push (github_held row id + the time the row became held), so each release wakes once on its own. */
  wakePush: (b: BranchInfo, commits: number, release?: string) => Promise<boolean>;
  /** Runs right after the switch turns on (the post sweeps). */
  afterOn?: () => Promise<unknown>;
  /** A released push sat unacted past PUSH_UNACTED_MS: the alert (default: the failure hook wakes Grok Bot, deduped 2 h). */
  alertPush?: (r: HeldRow, minutes: number) => void;
  file?: string;
};

/** The Posts held by the switch, read from the stored board document: a card's post_hold or a review row's auto_post waiting on HELD_NEXT_AT. */
export function heldPostsOf(b: Record<string, any>): { id: string; pr: string | null }[] {
  const out: { id: string; pr: string | null }[] = [];
  for (const d of Array.isArray(b.decisions) ? b.decisions : []) {
    if (d?.post_hold?.next_at !== HELD_NEXT_AT || d.posted) continue;
    const p = cardPr(d);
    out.push({ id: String(d.id), pr: p ? p.repo + '#' + p.pr : null });
  }
  for (const r of Array.isArray(b.reviews) ? b.reviews : [])
    for (const c of r?.comments ?? []) if (c?.auto_post?.state === 'posting' && c.auto_post.next_at === HELD_NEXT_AT) out.push({ id: r.repo + '#' + r.pr + ':' + c.id, pr: String(r.repo).replace(/^.*\//, '') + '#' + r.pr });
  return out;
}

/** One post row per held Post (so the chip counts the real thing); rows whose Post went out are done. */
function refreshPosts(db: DatabaseSync, deps: HeldDeps, at: string): void {
  const held = deps.heldPosts?.() ?? [];
  const live = new Set(held.map((h) => 'post:' + h.id));
  for (const h of held) upsert(db, { kind: 'post', key: 'post:' + h.id, pr: h.pr, label: 'Post held on ' + (h.pr ?? h.id) }, at);
  for (const r of openRows(db, 'post')) if (!live.has(r.key)) db.prepare("UPDATE github_held SET state = 'done', updated_at = ? WHERE id = ?").run(at, r.id);
}

/**
 * Branches with unpushed commits become push rows; pushed (or gone) ones are done. A "Not Ready For Tests" PR is never a held push (no pushes to it).
 * While the switch is on nothing holds a push, so a local commit Claude just made on an open PR is not a held push: it used to become a 'held' row and
 * wake Engineer with push_released seconds later, again after every push (12 wakes Dec 21-22 2026, #2649 x3, #2663 x3, #2652 x2). A row from while
 * writes were closed stays live while its branch is unpushed, so it is still released.
 */
export async function refreshPushes(db: DatabaseSync, deps: HeldDeps, at: string): Promise<void> {
  migrateGithubHeld(db);
  const branches = await deps.listBranches();
  const switchOn = readGithubWrites(deps.file).on;
  const openPush = new Set(openRows(db, 'push').map((r) => r.key));
  const live = new Set<string>();
  for (const b of branches) {
    const n = b.notReady ? 0 : deps.unpushed(b.branch) ?? 0;
    if (n <= 0) continue;
    const key = 'push:' + b.branch;
    if (switchOn && !openPush.has(key)) continue;
    live.add(key);
    upsert(db, { kind: 'push', key, pr: b.pr, label: b.branch + ' (' + n + ' unpushed)' }, at);
  }
  for (const r of openRows(db, 'push')) if (!live.has(r.key)) db.prepare("UPDATE github_held SET state = 'done', updated_at = ? WHERE id = ?").run(at, r.id);
}

const setRow = (db: DatabaseSync, id: number, p: Partial<Pick<HeldRow, 'state' | 'attempts' | 'next_try_at' | 'last_error'>>, at: string) => {
  const keys = Object.keys(p) as (keyof typeof p)[];
  db.prepare('UPDATE github_held SET ' + keys.map((k) => k + ' = ?').join(', ') + ', updated_at = ? WHERE id = ?').run(...keys.map((k) => p[k] ?? null), at, id);
};

/** Milliseconds between from and to that were not inside a box pause (nothing runs in a pause, Engineer included). */
export function awakeMs(pauses: PauseWindow[], from: number, to: number): number {
  let paused = 0;
  const merged = [...pauses].sort((a, b) => a.start - b.start).reduce<PauseWindow[]>((acc, p) => {
    const last = acc[acc.length - 1];
    if (last && p.start <= last.end) last.end = Math.max(last.end, p.end); else acc.push({ ...p });
    return acc;
  }, []);
  for (const p of merged) paused += Math.max(0, Math.min(p.end, to) - Math.max(p.start, from));
  return Math.max(0, to - from - paused);
}

/**
 * Released pushes nobody acted on: a 'woken' push row whose PR is still open to writes (not hands-off, switch or exception open) and whose branch
 * still has unpushed commits (else refreshPushes made it done) past PUSH_UNACTED_MS of awake time since the release. One activity line and one
 * alert per release (keyed by row id + release time, so a later release of the same branch alerts again); none while the box is paused.
 * Returns the rows alerted.
 */
export function alertUnactedPushes(db: DatabaseSync, rows: HeldRow[], deps: Pick<HeldDeps, 'alertPush'>, now: Date): HeldRow[] {
  const woken = rows.filter((r) => r.state === 'woken');
  if (!woken.length) return [];
  let pauses: PauseWindow[] = [];
  try { pauses = boxPauses(db, now); } catch { /* no activity log yet */ }
  if (pauses.some((p) => now.getTime() >= p.start && now.getTime() <= p.end)) return [];
  const out: HeldRow[] = [];
  for (const r of woken) {
    const released = Date.parse(r.updated_at);
    if (Number.isNaN(released)) continue;
    const ms = awakeMs(pauses, released, now.getTime());
    if (ms < PUSH_UNACTED_MS) continue;
    const mark = r.id + '@' + r.updated_at;
    if (db.prepare("SELECT 1 FROM activity_log WHERE kind = ? AND json_extract(data, '$.release') = ?").get(PUSH_UNACTED_KIND, mark)) continue;
    const minutes = Math.floor(ms / 60_000);
    const branch = r.key.slice('push:'.length);
    recordActivity(db, { kind: PUSH_UNACTED_KIND, category: 'internal', bot: 'Grok Bot', source: 'script', pr: r.pr, at: now.toISOString(),
      text: 'Released push sat unacted for ' + minutes + ' min: ' + branch + (r.pr ? ' (' + r.pr + ')' : '') + ' still has unpushed commits.', data: { row: r.id, release: mark } });
    (deps.alertPush ?? ((x: HeldRow) => void reportFailure(db, { kind: 'push.unacted', ref: x.key.slice('push:'.length), now,
      error: 'released push sat unacted over 30 minutes: ' + (x.pr ?? x.key) + ' still has unpushed commits; Engineer was woken to push it with hooks/bin/push',
      detail: x.label })))(r, minutes);
    out.push(r);
  }
  return out;
}

let lastOn: boolean | null = null;
let running = false;

/**
 * One pass: off = keep the held pushes current; on = let everything out, each item on its own. Safe to run any time (one pass at a time).
 * A released push wakes Engineer (wakePushRelease) to push with hooks/bin/push, which merges the PR's base in within the same push.
 * @no-example reads the GitHub writes switch file, lists branches and replays held gh writes; covered by test/github-held-open-writes.test.ts
 */
export async function githubHeldTick(db: DatabaseSync, deps: HeldDeps, now = new Date()): Promise<{ on: boolean; sent: number; failed: number; woke: number }> {
  const out = { on: readGithubWrites(deps.file).on, sent: 0, failed: 0, woke: 0 };
  if (running) return out;
  running = true;
  try {
    const at = now.toISOString();
    const turnedOn = out.on && lastOn === false;
    lastOn = out.on;
    syncNotReadyAccess(db, deps.file); // the deny list and the exceptions follow the labels (Eric, Dec 16 2026 3:21 PM ET)
    await refreshPushes(db, deps, at).catch((e) => console.error('github-held: could not list branches: ' + errText(e)));
    if (!out.on) refreshPosts(db, deps, at);
    // Writes off: only an exception's items (an allowed PR, never a labeled one) go out. Writes on: everything. Each item is its own.
    const open = (pr: string | null, branch?: string | null) => writesOpenFor(db, pr, branch, deps.file); // a hands-off PR waits even while writes are on
    if (out.on) for (const r of openRows(db, 'post')) if (open(r.pr)) setRow(db, r.id, { state: 'done' }, at); // a hands-off PR's held post stays held: it goes out once the PR is ready and based on dev
    // Posts: their own outbox posts them (isDue is open for an exception's PR); a pass now makes it right away, not at the next minute.
    if (turnedOn || (!out.on && openRows(db, 'post').some((r) => open(r.pr)))) await deps.afterOn?.().catch((e) => console.error('github-held: post sweep failed: ' + errText(e)));
    const gh = deps.gh ?? ((args: string[], input?: string, pr?: number) => ghWrite(args, 'github-held', 'replay ' + args.slice(0, 2).join(' '), input, pr));
    const due = openRows(db, 'gh').filter((r) => open(r.pr) && (r.state === 'held' || (r.state === 'retry' && (!r.next_try_at || Date.parse(r.next_try_at) <= now.getTime()))));
    await Promise.allSettled(due.map(async (r) => {
      setRow(db, r.id, { state: 'sending' }, at);
      try {
        await gh(JSON.parse(r.args ?? '[]'), r.input ?? undefined, Number(/#(\d+)$/.exec(r.pr ?? '')?.[1]) || undefined);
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
    const pushes = openRows(db, 'push').filter((r) => open(r.pr, r.key.slice('push:'.length)));
    try { alertUnactedPushes(db, pushes, deps, now); } catch (e) { console.error('github-held: unacted push check failed: ' + errText(e)); }
    const free = PUSH_AT_ONCE - pushes.filter((r) => r.state === 'woken').length;
    if (free > 0) {
      const branches = new Map((await deps.listBranches().catch(() => [] as BranchInfo[])).map((b) => [b.branch, b]));
      for (const r of pushes.filter((p) => p.state === 'held').slice(0, free)) {
        const b = branches.get(r.key.slice('push:'.length));
        if (!b) continue;
        // Keyed by the release event, not the branch: a second release of the same branch later the same day is a new wake (Dec 18 2026, #2519 and #2095).
        if (await deps.wakePush(b, deps.unpushed(b.branch) ?? 0, r.id + '@' + r.updated_at).catch(() => false)) { setRow(db, r.id, { state: 'woken' }, at); out.woke++; }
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

/**
 * The push-release wake to Engineer for one release of a held push. Deduped per release event (RELEASE = github_held row id + held time),
 * not per branch: a second release of the same branch within 24 h, even with the same unpushed count, wakes Engineer again. Returns whether
 * THIS release's wake went out (or was already delivered), so a wake that did not go out never marks the row woken
 * (Eric, Dec 21 2026 1:28 PM ET, card eggbot-bots-board-bugs-2026-12-21-plain: "Yes, fix both").
 */
export async function wakePushRelease(db: DatabaseSync, send: (p: Record<string, any>) => Promise<boolean>, b: BranchInfo, n: number, release?: string, now = new Date()): Promise<boolean> {
  const key = 'pr:' + b.pr.replace('#', '/'), link = 'https://github.com/ROWSHR/' + b.pr.replace('#', '/pull/');
  const mark = release ?? b.branch + '@' + n;
  const what = 'GitHub writes are open for this PR (the switch is on, or it is an exception). Push your held branch ' + b.branch + ' (' + b.pr + ', ' + n + ' unpushed commit' + (n === 1 ? '' : 's') + ') with hooks/bin/push, which merges origin/' + b.base +
    ' in within the same push. On a conflict, resolve it with /workspace/eric-skills/ops/dev-merge-loop.sh --resolve ' + b.branch + '.';
  const at = now.toISOString();
  const sent = await wakeBot<Record<string, any>>({
    db, send, kind: 'act', track: false, task: 'github-held-push', bot: 'engineer', at,
    items: [{ key, kind: 'pr', ref: b.pr + ' held push', pr: b.pr, link, state: 'github-writes-on release:' + mark }], refs: [key],
    payload: { event: 'github_writes.push_released', to_bot: 'Engineer', item_key: key, pr: b.pr, branch: b.branch, instruction: what },
    okLine: 'github-held: told Engineer to push ' + b.branch, failLine: "github-held: Engineer's webhook did not accept the push wake for " + b.branch,
  });
  if (sent && !db.prepare("SELECT 1 FROM activity_log WHERE kind = 'github_writes.push_released' AND json_extract(data, '$.key') = ? LIMIT 1").get(mark))
    recordActivity(db, { kind: 'github_writes.push_released', category: 'internal', bot: 'Grok Bot', source: 'script', itemKey: key, at,
      text: 'Writes open for this PR: told Engineer to push ' + b.branch + ' (' + b.pr + ', ' + n + ' unpushed).', data: { key: mark, release: mark, branch: b.branch, pr: b.pr, commits: n } });
  return sent;
}
