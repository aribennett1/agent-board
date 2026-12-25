import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { asksEric, pickReason, readReasonFacts, type BlockerLike } from './handed-reason.ts';
import { clockET, sinceWords, type BlockedItem, type HandedItem, type LiveRunInfo, type LiveWork } from '../ui/src/liveWork.ts';

// "Who is on this PR right now?", worked out on each board read from what already exists; nothing is stored.
// 1. Live Claude runs: eric-skills ops/claude-launch writes <CLAUDE_RUNS_DIR>/<launch id>/meta.json (status running, monitor_pid, claude_pid,
//    started_at, pr, ticket, bot, worktree, branch) and result.json when the run ends. A run is live when meta says running, there is no
//    result.json, and a monitor / claude pid (or the monitor's process group) is alive, or it started inside the launcher's dead-run grace
//    (CLAUDE_DEAD_GRACE_SEC, 120 s: the same test as `claude-launch --reap`). A dead run that was never reaped therefore stops looking live.
// 2. Unpushed commits: a git worktree on the PR's branch with commits that origin/<branch> does not have (one fast git call, cached).
// 3. The wake ledger: an open Engineer wake target for the PR. Something said or recorded on the PR since the wake = working; nothing and
//    woken over NOT_PICKED_UP_MS ago = not picked up; otherwise assigned.
// Strongest first: fixing, unpushed, then the ledger.

export const NOT_PICKED_UP_MS = 30 * 60_000;
export const DEAD_GRACE_MS = 120_000;
export const DEFAULT_RUNS_DIR = '/workspace/agent-board-data/claude-runs';
export const DEFAULT_REPO_DIR = '/workspace/rows-backend';

type Json = Record<string, any>;
export type LiveRun = { launch_id: string; bot: string; pr: number | null; ticket: string | null; branch: string | null; worktree: string | null; started_at: string; agent: string };

/** Everything outside the database a read touches, injectable for tests. */
export type LiveWorkEnv = {
  runsDir: string;
  now: Date;
  /** How long a directory scan is reused (ms); 0 in tests. */
  runsCacheMs: number;
  /** Whether a process is alive (kill 0). */
  alive: (pid: number) => boolean;
  /** Whether a process group is alive. */
  groupAlive: (pid: number) => boolean;
  /** Commits on HEAD of `worktree` that origin/<branch> lacks; null when unknown. */
  unpushed: (worktree: string, branch: string) => number | null;
  /** branch -> worktree path for every git worktree of the repo. */
  worktrees: () => Map<string, string>;
  /** Uncommitted paths in a worktree right now (git status --porcelain lines); null when unknown. Optional: absent = unknown. */
  dirty?: (worktree: string) => number | null;
  /** Whether a path exists on disk. Optional: absent = assume it exists (blocked rows are then not dropped for it). */
  exists?: (path: string) => boolean;
  /** A worktree's current HEAD sha; null when unknown. Optional: absent = unknown. */
  head?: (worktree: string) => string | null;
};

const kill0 = (pid: number, group: boolean) => { try { process.kill(group ? -pid : pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; } };
const isPid = (p: unknown): p is number => Number.isInteger(p) && (p as number) > 1;

const cache = new Map<string, { at: number; v: unknown }>();
function cached<T>(key: string, ttl: number, now: number, f: () => T): T {
  const hit = cache.get(key);
  if (hit && now - hit.at < ttl) return hit.v as T;
  const v = f();
  cache.set(key, { at: now, v });
  return v;
}
export const clearLiveWorkCache = () => cache.clear();

/** git processes this module started (tests read it to prove a cache hit spawns nothing). */
export let gitCalls = 0;
const git = (cwd: string, ...args: string[]) => { gitCalls++; return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); };

/** How long a git answer is reused while nothing it depends on changed (the server's 15s held-pushes loop used to re-run git for every branch each pass). */
export const GIT_STABLE_MS = 10 * 60_000;
const stamp = (p: string): string => { try { const st = statSync(p); return st.mtimeMs + ':' + st.size; } catch { return '-'; } };
/** A linked worktree's own git dir (its .git file says "gitdir: <dir>"), else <wt>/.git. */
const gitDirOf = (wt: string): string => { try { const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(wt, '.git'), 'utf8')); return m ? m[1].trim() : join(wt, '.git'); } catch { return join(wt, '.git'); } };
/** Reused until a stat says the inputs moved (a commit, a checkout, a push or fetch of origin/<branch>, a worktree added or removed), at most GIT_STABLE_MS. */
/** Changes when a worktree is added or removed, or any worktree checks out another branch (one stat per worktree HEAD). */
function worktreesStamp(repoDir: string): string {
  const dir = join(repoDir, '.git', 'worktrees');
  let names: string[] = [];
  try { names = readdirSync(dir).sort(); } catch { /* none */ }
  return [stamp(join(repoDir, '.git', 'HEAD')), stamp(dir), ...names.map((n) => n + '=' + stamp(join(dir, n, 'HEAD')))].join('|');
}
function cachedStable<T>(key: string, fingerprint: string, now: number, f: () => T): T {
  const hit = cache.get(key) as { at: number; v: unknown; fp?: string } | undefined;
  if (hit && hit.fp === fingerprint && now - hit.at < GIT_STABLE_MS) return hit.v as T;
  const v = f();
  cache.set(key, { at: now, v, fp: fingerprint } as { at: number; v: unknown });
  return v;
}

export function defaultEnv(now: Date = new Date()): LiveWorkEnv {
  const repoDir = process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR;
  const t = now.getTime();
  return {
    runsDir: process.env.CLAUDE_RUNS_DIR || DEFAULT_RUNS_DIR,
    now,
    runsCacheMs: 3_000,
    alive: (pid) => kill0(pid, false),
    groupAlive: (pid) => kill0(pid, true),
    unpushed: (wt, branch) => {
      const common = join(repoDir, '.git'), wtGit = gitDirOf(wt);
      const fp = [join(wtGit, 'HEAD'), join(wtGit, 'logs', 'HEAD'), join(common, 'refs', 'heads', branch), join(common, 'logs', 'refs', 'heads', branch),
        join(common, 'refs', 'remotes', 'origin', branch), join(common, 'logs', 'refs', 'remotes', 'origin', branch), join(common, 'packed-refs')].map(stamp).join('|');
      return cachedStable(`unpushed:${wt}:${branch}`, fp, t, () => {
        try {
          if (git(wt, 'rev-parse', '--abbrev-ref', 'HEAD') !== branch) return null;
          return Number(git(wt, 'rev-list', '--count', `origin/${branch}..HEAD`)) || 0;
        } catch { return null; }
      });
    },
    dirty: (wt) => cached(`dirty:${wt}`, 15_000, t, () => {
      try { return git(wt, 'status', '--porcelain').split('\n').filter(Boolean).length; } catch { return null; }
    }),
    exists: (p) => { try { return existsSync(p); } catch { return true; } },
    head: (wt) => {
      const wtGit = gitDirOf(wt), common = join(repoDir, '.git');
      // HEAD moves: a checkout rewrites <gitdir>/HEAD, a commit appends to <gitdir>/logs/HEAD; branch refs may live loose or packed.
      const fp = [join(wtGit, 'HEAD'), join(wtGit, 'logs', 'HEAD'), join(common, 'packed-refs')].map(stamp).join('|');
      return cachedStable(`head:${wt}`, fp, t, () => { try { return git(wt, 'rev-parse', 'HEAD') || null; } catch { return null; } });
    },
    worktrees: () => cachedStable('worktrees:' + repoDir, worktreesStamp(repoDir), t, () => {
      const out = new Map<string, string>();
      try {
        let wt = '';
        for (const line of git(repoDir, 'worktree', 'list', '--porcelain').split('\n')) {
          if (line.startsWith('worktree ')) wt = line.slice(9);
          else if (line.startsWith('branch refs/heads/') && wt) out.set(line.slice('branch refs/heads/'.length), wt);
        }
      } catch { /* no repo: no worktrees */ }
      return out;
    }),
  };
}

/** Runs that are live right now (see the top of this file). Newest first. */
export function liveRuns(env: LiveWorkEnv = defaultEnv()): LiveRun[] {
  return cached(`runs:${env.runsDir}`, env.runsCacheMs, env.now.getTime(), () => {
    let names: string[] = [];
    try { names = readdirSync(env.runsDir).filter((n) => !n.startsWith('lock-') && !n.startsWith('queue-')); } catch { return []; }
    const out: LiveRun[] = [];
    for (const n of names) {
      const dir = join(env.runsDir, n);
      if (existsSync(join(dir, 'result.json'))) continue;
      let m: Json;
      try { m = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')); } catch { continue; }
      if (m?.status !== 'running' || typeof m.started_at !== 'string' || Number.isNaN(Date.parse(m.started_at))) continue;
      const young = env.now.getTime() - Date.parse(m.started_at) < DEAD_GRACE_MS;
      const live = [m.monitor_pid, m.claude_pid].some((p) => isPid(p) && env.alive(p)) || (isPid(m.monitor_pid) && env.groupAlive(m.monitor_pid));
      if (!live && !young) continue;
      const pr = Number(m.pr);
      out.push({ launch_id: String(m.launch_id ?? n), bot: String(m.bot ?? 'Engineer'), pr: Number.isInteger(pr) && pr > 0 ? pr : null, ticket: m.ticket ? String(m.ticket) : null, branch: m.branch ? String(m.branch) : null, worktree: m.worktree ? String(m.worktree) : null, started_at: m.started_at, agent: String(m.label ?? m.agent ?? 'Claude Code') });
    }
    return out.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  });
}

type PrKey = { repo: string; repo_full?: string; number: number; branch?: string | null };

/** The live runs on one PR (by number, or by branch when the run named no PR). */
export const runsOn = (runs: LiveRun[], pr: PrKey): LiveRun[] => runs.filter((r) => (r.pr !== null ? r.pr === pr.number : !!r.branch && r.branch === pr.branch));

const refs = (pr: PrKey) => [`${pr.repo}#${pr.number}`, `${pr.repo_full ?? pr.repo}#${pr.number}`].map((s) => s.toLowerCase());

/** The bot said or recorded something on the PR after `since` (activity_log by that bot, or a pr_notes status note). */
export function activitySince(db: DatabaseSync, pr: PrKey, bot: string, since: string): boolean {
  const [a, b] = refs(pr);
  return !!(db.prepare("SELECT 1 FROM activity_log WHERE lower(pr) IN (?, ?) AND at > ? AND lower(bot) = lower(?) LIMIT 1").get(a, b, since, bot)
    ?? db.prepare('SELECT 1 FROM pr_notes WHERE lower(pr) IN (?, ?) AND set_at > ? LIMIT 1').get(a, b, since));
}

/** The ledger's view: an open Engineer wake target for the PR. */
export function ledgerWork(db: DatabaseSync, pr: PrKey, now: Date): LiveWork | null {
  const [a, b] = refs(pr);
  const wake = db.prepare("SELECT bot, woken_at FROM wake_targets WHERE kind = 'pr' AND lower(pr) IN (?, ?) AND state IN ('waiting','pending','woken') ORDER BY woken_at DESC LIMIT 1").get(a, b) as { bot: string; woken_at: string } | undefined;
  if (!wake || Number.isNaN(Date.parse(wake.woken_at))) return null;
  const at = clockET(wake.woken_at, now.getTime());
  if (activitySince(db, pr, wake.bot, wake.woken_at)) return { kind: 'working', bot: wake.bot, label: `${wake.bot}: working since ${at}`, since: wake.woken_at };
  const age = now.getTime() - Date.parse(wake.woken_at);
  if (age > NOT_PICKED_UP_MS) return { kind: 'not_picked_up', bot: wake.bot, label: `Not picked up: ${wake.bot} woken ${at}, ${sinceWords(age)} ago`, since: wake.woken_at };
  return { kind: 'assigned', bot: wake.bot, label: `${wake.bot}: woken ${at}, not started`, since: wake.woken_at };
}

/** The chip for one PR, strongest signal first; null when nobody is on it. */
export function liveWorkFor(db: DatabaseSync, pr: PrKey, env: LiveWorkEnv = defaultEnv(), runs: LiveRun[] = liveRuns(env)): LiveWork | null {
  const now = env.now;
  const mine = runsOn(runs, pr);
  if (mine.length) {
    const since = mine.map((r) => r.started_at).sort()[0];
    return { kind: 'fixing', bot: mine[0].bot, label: `${mine[0].bot}: fixing since ${clockET(since, now.getTime())}`, since };
  }
  const branch = pr.branch ?? null;
  const wt = branch ? env.worktrees().get(branch) : undefined;
  const n = wt && branch ? env.unpushed(wt, branch) : null;
  if (n && n > 0) return { kind: 'unpushed', bot: 'Engineer', label: `Engineer: ${n} unpushed commit${n === 1 ? '' : 's'}`, commits: n };
  return ledgerWork(db, pr, now);
}

/** bot_status's list of live runs, with the PR's title and link when the feed knows it. */
export function liveRunInfos(runs: LiveRun[], prs: { number: number; title?: string; link?: string }[]): LiveRunInfo[] {
  return runs.map((r) => {
    const p = r.pr !== null ? prs.find((x) => x.number === r.pr) : undefined;
    return { launch_id: r.launch_id, bot: r.bot, pr: r.pr, ticket: r.ticket, title: p?.title ?? null, link: p?.link ?? null, branch: r.branch, since: r.started_at };
  });
}

type FeedPr = { repo?: string; repo_full?: string; number: number; title?: string; link?: string; branch?: string | null };

/**
 * PRs handed to `bot` (woken, or dispatched by the work ledger) that no live run of its is on yet: the "Handed to Engineer" pill beside
 * the green "Fixing" pill. Sources: open wake_targets with kind pr (waiting, pending, woken) and work_items in state working with a
 * dispatched_at, both owned by the bot. One entry per PR, at its newest wake or dispatch (the same wake the row chip reads). A PR with a live
 * run (runsOn) is left out, so a PR is never in both pills. When the feed knows Eric's open PRs, a PR not among them (closed, merged) is left
 * out. Stalled = handed over NOT_PICKED_UP_MS ago and nothing since: no ab say / pr-status note on the PR and no unpushed commits (the row
 * chip's not_picked_up test). Also listed: a PR where the bot has an open question card waiting on Eric (my_status eric chip raised by the bot), as "your answer", never stalled. Oldest first.
 */
export function handedItems(db: DatabaseSync, bot: string, runs: LiveRun[], feed: FeedPr[] | null, env: LiveWorkEnv = defaultEnv(), blockersOf: (repoFull: string | undefined, n: number) => readonly BlockerLike[] = () => []): HandedItem[] {
  const now = env.now.getTime();
  const byPr = new Map<string, { repo: string; number: number; at: string }>();
  const add = (ref: unknown, at: unknown) => {
    const m = typeof ref === 'string' ? /^(?:[^/#\s]+\/)?([^/#\s]+)#(\d+)$/.exec(ref.trim()) : null;
    if (!m || typeof at !== 'string' || Number.isNaN(Date.parse(at))) return;
    const key = `${m[1].toLowerCase()}#${m[2]}`;
    const old = byPr.get(key);
    if (!old || Date.parse(at) > Date.parse(old.at)) byPr.set(key, { repo: m[1], number: Number(m[2]), at });
  };
  for (const t of db.prepare("SELECT pr, woken_at FROM wake_targets WHERE kind = 'pr' AND pr IS NOT NULL AND lower(bot) = lower(?) AND state IN ('waiting','pending','woken')").all(bot) as Json[]) add(t.pr, t.woken_at);
  let items: Json[] = [];
  try { items = db.prepare("SELECT pr, dispatched_at FROM work_items WHERE lower(owner) = lower(?) AND state = 'working' AND dispatched_at IS NOT NULL").all(bot) as Json[]; } catch { /* no ledger table yet */ }
  for (const w of items) add(w.pr, w.dispatched_at);
  // The owner's ledger items not sent yet (unassigned, or finished without being handled) and on hold, e.g. owner_cooldown: no wake and no dispatch, so
  // they were missing from Handed off (#2095 and five other conflicts, Dec 15 2026). Listed since the hold began (updated_at), never stalled.
  let held: Json[] = [];
  try { held = db.prepare("SELECT pr, updated_at FROM work_items WHERE lower(owner) = lower(?) AND state IN ('unassigned', 'finished_unhandled') AND dispatched_at IS NULL AND card_id IS NULL").all(bot) as Json[]; } catch { /* no ledger table yet */ }
  const heldKeys = new Set<string>();
  for (const w of held) {
    const m = typeof w.pr === 'string' ? /^([^/#\s]+)#(\d+)$/.exec(w.pr) : null;
    if (m && !byPr.has(`${m[1].toLowerCase()}#${m[2]}`)) heldKeys.add(`${m[1].toLowerCase()}#${m[2]}`);
    add(w.pr, w.updated_at);
  }
  // A question card the bot raised on one of Eric's PRs is the bot's work waiting on him: listed as "your answer: <card>" (handed-reason's card source), never as stalled.
  const onEric = new Set<string>();
  for (const p of feed ?? []) {
    const repo = p.repo ?? p.repo_full?.split('/').pop();
    const card = repo ? blockersOf(p.repo_full, p.number).find((x) => asksEric(x) && x.by?.toLowerCase() === bot.toLowerCase() && x.since) : undefined;
    if (!repo || !card) continue;
    if (!byPr.has(`${repo.toLowerCase()}#${p.number}`)) onEric.add(`${repo.toLowerCase()}#${p.number}`);
    add(`${repo}#${p.number}`, card.since);
  }

  const out: HandedItem[] = [];
  for (const [k, h] of byPr) {
    const p = feed?.find((x) => x.number === h.number && [x.repo, x.repo_full?.split('/').pop()].some((r) => r?.toLowerCase() === h.repo.toLowerCase()));
    if (feed && !p) continue;
    const key: PrKey = { repo: h.repo, repo_full: p?.repo_full, number: h.number, branch: p?.branch ?? null };
    if (runsOn(runs.filter((r) => r.bot.toLowerCase() === bot.toLowerCase()), key).length) continue;
    const wt = key.branch ? env.worktrees().get(key.branch) : undefined;
    const commits = wt && key.branch ? (env.unpushed(wt, key.branch) ?? 0) : 0;
    const stalled = !heldKeys.has(k) && !onEric.has(k) && now - Date.parse(h.at) > NOT_PICKED_UP_MS && commits === 0 && !activitySince(db, key, bot, h.at);
    // Taken = the bot said or recorded something on the PR since it was handed over, or it has unpushed commits there. A PR with a live run is not listed.
    const taken = commits > 0 || activitySince(db, key, bot, h.at);
    const waiting_on = pickReason(readReasonFacts(db, refs(key) as [string, string], { bot, woken_at: h.at, blockers: blockersOf(p?.repo_full, h.number), unpushed: commits, taken }));
    out.push({ label: `#${h.number}`, repo: h.repo, pr: h.number, title: p?.title ?? null, link: p?.link ?? null, woken_at: h.at, stalled, waiting_on });
  }
  return out.sort((a, b) => Date.parse(a.woken_at) - Date.parse(b.woken_at));
}

/** Completion outcomes that close a `claude:<launch_id>` item (waiting, failed, escalated, replied do not). */
const CLOSED_OUTCOMES = ['done', 'fixed', 'not_needed'] as const;
const safely = <T>(f: () => T, dflt: T): T => { try { return f(); } catch { return dflt; } };

/** The board DB facts a Blocked row is rechecked against. Each lookup guards a missing table (test DBs) and then answers false; no db = false. */
function blockedDbChecks(db: DatabaseSync | undefined) {
  const short = (repo: unknown) => (typeof repo === 'string' && repo.trim() ? repo.trim().split('/').pop()!.toLowerCase() : null);
  // pr_merged_seen / pr_opened_seen store the repo as configured (short or owner/name): compare short names. A run that names no repo matches any.
  const repoMatch = (stored: string, repo: string | null) => !repo || stored.split('/').pop()!.toLowerCase() === repo;
  return {
    /** `ab done` (or fixed / not_needed) was recorded on claude:<launch_id>. */
    done: (launchId: string): boolean => !!db && safely(() => !!db.prepare(`SELECT 1 FROM completion_records WHERE item_key = ? AND outcome IN (${CLOSED_OUTCOMES.map(() => '?').join(',')}) LIMIT 1`).get(`claude:${launchId}`, ...CLOSED_OUTCOMES), false),
    /** The PR is merged (pr_merged_seen) or closed (pr_opened_seen state 'closed'). */
    prGone: (pr: number, repoRaw: unknown): boolean => {
      if (!db) return false;
      const repo = short(repoRaw);
      const rows = [
        ...safely(() => db.prepare('SELECT repo FROM pr_merged_seen WHERE pr = ?').all(pr) as { repo: string }[], []),
        ...safely(() => db.prepare("SELECT repo FROM pr_opened_seen WHERE pr = ? AND state = 'closed'").all(pr) as { repo: string }[], []),
      ];
      return rows.some((r) => repoMatch(String(r.repo), repo));
    },
  };
}

/**
 * Blocked work (t1298u), from claude-launch's own files: blocked-<worktree>.json (the environment preflight refused a launch) and the newest
 * finished run per worktree whose result.json carries `blocked` (it ended with changes left uncommitted; reason infra_failure when the
 * worktree's last php-check was one). Dropped when a live run is on the worktree or a newer run started there. Ticket-only runs (no PR) are kept.
 *
 * Every row is rechecked against live state on each build (EGG-DEC25: rows of shipped runs whose worktrees were deleted stayed forever). Dropped when any holds:
 *   1. the worktree is gone from disk;
 *   2. the worktree is clean now (measured dirty count 0);
 *   3. run rows: the worktree's HEAD is no longer the run's head_after (committed, reset or moved on since); skipped when head_after is missing;
 *   4. "pushed with that head" = HEAD differs from head_after AND HEAD is on origin/<branch>. That is a strict subset of 3, so 3 already drops
 *      it and no extra git call is made. head_after already on origin with the edits on top is NOT a reason to drop: that work is still blocked;
 *   5. claude:<launch_id> has a completion record done / fixed / not_needed (needs `db`);
 *   6. the row's PR is merged (pr_merged_seen) or closed (pr_opened_seen state 'closed') (needs `db`).
 * Preflight rows have no run head or launch id: only 1, 2 and 6 apply.
 * The count shown is only ever the one measured now (env.dirty); the stored `uncommitted` in result.json / blocked-*.json is never shown.
 * A worktree that exists but cannot be measured keeps its row with uncommitted null and "uncommitted count unknown". Read-only; never throws.
 */
export function blockedItems(env: LiveWorkEnv = defaultEnv(), runs: LiveRun[] = liveRuns(env), db?: DatabaseSync): BlockedItem[] {
  return cached(`blocked:${env.runsDir}:${db ? 'db' : 'nodb'}`, env.runsCacheMs, env.now.getTime(), () => {
    let names: string[] = [];
    try { names = readdirSync(env.runsDir).filter((n) => !n.startsWith('lock-') && !n.startsWith('queue-')); } catch { return []; }
    const busy = new Set(runs.map((r) => r.worktree).filter(Boolean));
    const newest = new Map<string, { at: string; m: Json; res: Json | null }>();
    const pre: Json[] = [];
    for (const n of names) {
      const dir = join(env.runsDir, n);
      try {
        if (n.startsWith('blocked-')) { pre.push(JSON.parse(readFileSync(dir, 'utf8'))); continue; }
        const m = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
        if (typeof m?.worktree !== 'string' || typeof m.started_at !== 'string') continue;
        const old = newest.get(m.worktree);
        if (old && Date.parse(old.at) >= Date.parse(m.started_at)) continue;
        let res: Json | null = null;
        try { res = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')); } catch { res = null; }
        newest.set(m.worktree, { at: m.started_at, m, res });
      } catch { /* skip odd entries */ }
    }
    const out: BlockedItem[] = [];
    const pr = (v: unknown) => { const x = Number(v); return Number.isInteger(x) && x > 0 ? x : null; };
    const exists = (wt: string) => safely(() => env.exists?.(wt) ?? true, true);
    const dirty = (wt: string): number | null => safely(() => { const n = env.dirty?.(wt); return Number.isInteger(n) && (n as number) >= 0 ? (n as number) : null; }, null);
    const head = (wt: string) => safely(() => env.head?.(wt) ?? null, null);
    const checks = blockedDbChecks(db);
    /** Rules 1, 2 and 6, shared by both row kinds: the count measured now (null = unknown), or undefined to drop the row. */
    const recheck = (wt: string, prNo: number | null, repo: unknown): { n: number | null } | undefined => {
      if (!exists(wt)) return undefined;
      const n = dirty(wt);
      if (n === 0) return undefined;
      if (prNo !== null && checks.prGone(prNo, repo)) return undefined;
      return { n };
    };
    const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
    for (const [wt, { m, res }] of newest) {
      const b = res?.blocked;
      if (!b || busy.has(wt)) continue;
      if (m.launch_id && checks.done(String(m.launch_id))) continue;
      const headAfter = str(res?.head_after) ?? str(m.head_after);
      if (headAfter) { const h = head(wt); if (h && h !== headAfter) continue; }
      const live = recheck(wt, pr(m.pr), m.repo);
      if (!live) continue;
      const n = live.n;
      const reason = b.reason === 'infra_failure' ? 'infra_failure' : 'uncommitted_changes';
      const count = n === null ? 'uncommitted count unknown' : `${n} uncommitted`;
      out.push({ key: `blocked:run:${m.launch_id}`, bot: String(m.bot ?? 'Engineer'), pr: pr(m.pr), ticket: m.ticket ? String(m.ticket) : null, branch: m.branch ?? null, worktree: wt, reason,
        detail: reason === 'infra_failure' ? `php-check infra failure, ${count}` : `${count}, not committed`, since: String(m.ended_at ?? res?.ended_at ?? m.started_at), uncommitted: n });
    }
    for (const p of pre) {
      if (typeof p?.worktree !== 'string' || busy.has(p.worktree) || out.some((o) => o.worktree === p.worktree)) continue;
      const last = newest.get(p.worktree);
      if (last && Date.parse(last.at) > Date.parse(p.at)) continue;
      const live = recheck(p.worktree, pr(p.pr), p.repo);
      if (!live) continue;
      out.push({ key: `blocked:env:${p.worktree}`, bot: String(p.bot ?? 'Engineer'), pr: pr(p.pr), ticket: p.ticket ? String(p.ticket) : null, branch: p.branch ?? null, worktree: p.worktree,
        reason: 'env_preflight', detail: `environment: ${p.cause ?? 'preflight failed'}${live.n === null ? ', uncommitted count unknown' : ''}`, since: String(p.at), uncommitted: live.n });
    }
    return out.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
  });
}
