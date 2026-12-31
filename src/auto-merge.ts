import type { DatabaseSync } from 'node:sqlite';
import { recordActivity } from './activity.ts';
import { wakeBot } from './bot-wake.ts';
import { latestAttempts, supersededCancel } from './ci-checks.ts';
import { errText, ghRun, ghWrite, invalidateGhReads } from './gh.ts';
import { isHeldError, readGithubWrites, writesOpenFor } from './github-writes.ts';
import { NOT_READY_LABEL, notReadyLabelOf } from './not-ready.ts';
import { postNotice } from './notices.ts';
import { prAuthors } from './pr-authors.ts';
import { defaultJobs, type Job, type JobRunner } from './work-jobs.ts';

// The board merges Eric's mergeable rows-backend PRs itself, then brings the next stacked PR up to dev.
// Eric, Dec 31 2026 11:09 AM ET (ERIC_SAID): he had to merge #2682 (the bottom of a stack) by hand; once a PR can be merged the board should do it,
// then merge dev into what was the second PR, which now targets dev. Asked how wide (11:10 AM ET): "Auto-merge any of my PRs based on dev once it's mergeable".
//
// One poller (startAutoMerge, every AUTO_MERGE_EVERY_MS; AB_AUTO_MERGE=0 turns it off) does three things each pass:
//   1. merge: every open PR of Eric's (src/pr-authors.ts) based on dev that passes mergeReasons (no reason = qualifies) is re-read and re-checked
//      right before the merge (head SHA unchanged), then squash-merged with that head pinned (gh pr merge --squash --match-head-commit) through the
//      board's own gh write path, so gh-guard sees the board's call. The GitHub writes switch (writesOpenFor) is respected; already merged = done.
//   2. detect: Eric's PRs based on dev that GitHub shows merged after the feature went live (auto_merge_meta live_since, set on the first pass so
//      older merges are never processed), merged by the board, by Eric or by GitHub, each processed once (auto_merge_done).
//   3. follow up: for each merged PR, every open PR of Eric's whose base was its head branch (auto_merge_base remembers each open PR's bases, saved
//      at the start of each pass and again, for the PRs stacked on it, right before each merge, so a PR GitHub retargeted to dev is still found) or still is. One still on the old base is retargeted to dev (gh pr edit --base
//      dev); one based on dev gets dev merged in through eric-skills ops/dev-merge-loop.sh --after-merge (one branch, one merge commit, pushed through
//      hooks/bin/push, which carries it down the stack). A conflict (exit 10) or a stacked child's conflict during carry-down (exit 12) goes to
//      Engineer with the --resolve instruction and to Eric as a notice; never dropped.
// A notice for Eric (postNotice with his words, bot Grok Bot) says which PR the board merged and what happened to the PR(s) stacked on it.

type Json = Record<string, any>;

export const REPO = 'rows-backend';
export const REPO_FULL = 'ROWSHR/rows-backend';
export const DEV = 'dev';
export const AUTO_MERGE_EVERY_MS = 60_000;
export const BOT = 'Grok Bot';
export const ERIC_SAID = 'Eric, Dec 31 2026 11:09 AM ET: "I would want the board once a PR is able to be merged to automatically do that and then merge dev into what was the second PR into a branch that now is going to be the new first." 11:10 AM ET: "Auto-merge any of my PRs based on dev once it\'s mergeable"';
/** The dev review gate's required checks (ruleset "dev review gate"): each must be present at the head and SUCCESS. */
export const REQUIRED_CHECKS = ['review-gate', 'test'];
export const PR_FIELDS = 'number,url,title,state,isDraft,author,baseRefName,headRefName,headRefOid,labels,mergeable,mergeStateStatus,reviewDecision,latestReviews,statusCheckRollup,mergedAt';
/** The eric-skills dev-merge-loop.sh the follow-ups run (AB_DEV_MERGE_CMD overrides it, as for the work ledger). @no-example reads the environment */
export const DEV_MERGE_LOOP = () => process.env.AB_DEV_MERGE_CMD || '/workspace/eric-skills/ops/dev-merge-loop.sh';
/** A failed merge of the same head is tried again after this long (a refusal is logged once per head). */
export const MERGE_RETRY_MS = 10 * 60_000;
/** A follow-up step that was held (writes off), busy or refused a retarget is tried again after this long. */
export const FOLLOW_RETRY_MS = 5 * 60_000;
/** The merge notice waits for the follow-ups to conclude, at most this long. */
export const NOTICE_WAIT_MS = 45 * 60_000;
/** Remembered bases older than this are dropped. */
export const BASE_KEEP_MS = 60 * 86400_000;

const PASSED_RUN = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const nameOf = (c: Json): string => String(c?.__typename === 'StatusContext' ? c.context : c?.name ?? '');

/**
 * Every reason the PR's checks keep it from merging (empty = all green): each check's newest attempt (src/ci-checks.ts latestAttempts; a cancelled
 * run a newer run of the same check replaced is left out), CheckRun COMPLETED with SUCCESS / SKIPPED / NEUTRAL, StatusContext SUCCESS. Anything
 * pending, queued or in progress, or failed, errored, cancelled or timed out blocks. At least one check, and every REQUIRED_CHECKS name present and SUCCESS.
 *
 * @example
 * ```ts
 * import { checkReasons } from './auto-merge.ts'
 * const run = (name: string, status: string, conclusion: string | null) => ({ __typename: 'CheckRun', name, status, conclusion })
 * const gate = (state: string) => ({ __typename: 'StatusContext', context: 'review-gate', state })
 * assert.deepEqual(checkReasons([run('test', 'COMPLETED', 'SUCCESS'), run('Cursor Bugbot', 'COMPLETED', 'NEUTRAL'), gate('SUCCESS')]), [])
 * assert.deepEqual(checkReasons([run('test', 'COMPLETED', 'SUCCESS'), gate('PENDING')]), ['check_pending:review-gate', 'required_check_not_success:review-gate'])
 * assert.deepEqual(checkReasons([]), ['no_checks', 'required_check_missing:review-gate', 'required_check_missing:test'])
 * ```
 */
export function checkReasons(rollup: Json[] | null | undefined, required: string[] = REQUIRED_CHECKS): string[] {
  const all = Array.isArray(rollup) ? rollup : [];
  const cs = latestAttempts(all).filter((c) => !supersededCancel(c, all));
  const out: string[] = [];
  if (!cs.length) out.push('no_checks');
  for (const c of cs) {
    const n = nameOf(c) || '(unnamed)';
    if (c?.__typename === 'StatusContext') {
      const s = String(c.state ?? '');
      if (s === 'SUCCESS') continue;
      out.push(s === 'PENDING' || s === 'EXPECTED' || !s ? `check_pending:${n}` : `check_failed:${n}:${s}`);
    } else {
      if (String(c?.status ?? '') !== 'COMPLETED') { out.push(`check_pending:${n}`); continue; }
      const k = String(c?.conclusion ?? '');
      if (!PASSED_RUN.has(k)) out.push(`check_failed:${n}:${k || 'NONE'}`);
    }
  }
  for (const r of required) {
    const c = cs.find((x) => nameOf(x).toLowerCase() === r.toLowerCase());
    if (!c) out.push(`required_check_missing:${r}`);
    else if ((c.__typename === 'StatusContext' ? c.state : c.status === 'COMPLETED' ? c.conclusion : null) !== 'SUCCESS') out.push(`required_check_not_success:${r}`);
  }
  return out;
}

/**
 * Why the reviews keep the PR from merging (empty = approved). reviewDecision APPROVED passes; REVIEW_REQUIRED or CHANGES_REQUESTED never does.
 * GitHub gives null when the ruleset needs no review count (rows-backend dev): then at least one APPROVED among latestReviews (each reviewer's
 * latest review) and no CHANGES_REQUESTED there.
 *
 * @example
 * ```ts
 * import { reviewReasons } from './auto-merge.ts'
 * const r = (login: string, state: string) => ({ author: { login }, state })
 * assert.deepEqual(reviewReasons({ reviewDecision: 'APPROVED', latestReviews: [] }), [])
 * assert.deepEqual(reviewReasons({ reviewDecision: null, latestReviews: [r('a', 'APPROVED'), r('b', 'COMMENTED')] }), [])
 * assert.deepEqual(reviewReasons({ reviewDecision: null, latestReviews: [r('a', 'APPROVED'), r('b', 'CHANGES_REQUESTED')] }), ['changes_requested'])
 * assert.deepEqual(reviewReasons({ reviewDecision: '', latestReviews: [r('a', 'COMMENTED')] }), ['no_approval'])
 * assert.deepEqual(reviewReasons({ reviewDecision: 'REVIEW_REQUIRED', latestReviews: [r('a', 'APPROVED')] }), ['review_required'])
 * ```
 */
export function reviewReasons(pr: Json): string[] {
  const d = String(pr?.reviewDecision ?? '');
  if (d === 'APPROVED') return [];
  if (d === 'REVIEW_REQUIRED') return ['review_required'];
  if (d === 'CHANGES_REQUESTED') return ['changes_requested'];
  if (d) return [`review_decision:${d}`];
  const states = ((pr?.latestReviews ?? []) as Json[]).map((r) => String(r?.state ?? ''));
  if (states.includes('CHANGES_REQUESTED')) return ['changes_requested'];
  return states.includes('APPROVED') ? [] : ['no_approval'];
}

/**
 * Eric's hold on a PR whose backend must wait for the frontend: GitHub's label "Waiting for Frontend </>", matched by its words. Eric, Dec 31 2026
 * 10:10 AM ET, on #2903 (card engineer-prc-2903-5109732072): "Mark 2903 waiting on frontend with the GitHub label, turn off auto-merge". Never auto-merged.
 */
export const WAITING_FRONTEND_LABEL = /^waiting for frontend\b/i;

/**
 * Every reason a PR (gh pr view/list --json PR_FIELDS) may not be auto-merged; empty = it qualifies. Author in `authors` (Eric's, src/pr-authors.ts),
 * OPEN, not a draft, base dev, no "Not Ready For Tests" or "Waiting for Frontend" label, mergeable MERGEABLE and mergeStateStatus CLEAN, checkReasons, reviewReasons.
 * The GitHub writes switch is the caller's (it needs the board DB).
 *
 * @example
 * ```ts
 * import { mergeReasons } from './auto-merge.ts'
 * const green = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'StatusContext', context: 'review-gate', state: 'SUCCESS' }]
 * const pr = { number: 5, state: 'OPEN', isDraft: false, author: { login: 'aribennett1' }, baseRefName: 'dev', labels: [], mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
 *   reviewDecision: null, latestReviews: [{ author: { login: 'r' }, state: 'APPROVED' }], statusCheckRollup: green }
 * assert.deepEqual(mergeReasons(pr, ['aribennett1']), [])
 * assert.deepEqual(mergeReasons({ ...pr, author: { login: 'someone' } }, ['aribennett1']), ['author:someone'])
 * assert.deepEqual(mergeReasons({ ...pr, isDraft: true, baseRefName: 'ericb/x', mergeStateStatus: 'BLOCKED' }, ['aribennett1']), ['draft', 'base:ericb/x', 'merge_state:BLOCKED'])
 * assert.deepEqual(mergeReasons({ ...pr, labels: [{ name: 'Not Ready For Tests 🚧' }] }, ['aribennett1']), ['not_ready_label'])
 * assert.deepEqual(mergeReasons({ ...pr, labels: [{ name: 'Waiting for Frontend </>' }] }, ['aribennett1']), ['waiting_for_frontend_label'])
 * ```
 */
export function mergeReasons(pr: Json, authors: readonly string[]): string[] {
  const out: string[] = [];
  const login = String(pr?.author?.login ?? '');
  if (!authors.includes(login)) out.push(`author:${login || 'unknown'}`);
  if (pr?.state !== 'OPEN') out.push(`state:${pr?.state ?? 'unknown'}`);
  if (pr?.isDraft) out.push('draft');
  if (pr?.baseRefName !== DEV) out.push(`base:${pr?.baseRefName ?? 'unknown'}`);
  if (notReadyLabelOf(pr ?? {}) || ((pr?.labels ?? []) as Json[]).some((l) => NOT_READY_LABEL.test(String(l?.name ?? l ?? '')))) out.push('not_ready_label');
  if (((pr?.labels ?? []) as Json[]).some((l) => WAITING_FRONTEND_LABEL.test(String(l?.name ?? l ?? '')))) out.push('waiting_for_frontend_label');
  if (pr?.mergeable !== 'MERGEABLE') out.push(`mergeable:${pr?.mergeable ?? 'unknown'}`);
  if (pr?.mergeStateStatus !== 'CLEAN') out.push(`merge_state:${pr?.mergeStateStatus ?? 'unknown'}`);
  out.push(...checkReasons(pr?.statusCheckRollup));
  out.push(...reviewReasons(pr));
  return [...new Set(out)];
}

// --- state ---------------------------------------------------------------------------------------------------------------------------------------

/**
 * Creates the auto-merge tables when missing: auto_merge_meta (live_since), auto_merge_base (each open PR's bases seen), auto_merge_done (merged PRs
 * processed), auto_merge_attempt (the last merge try per PR and head) and auto_merge_followup (one row per merged PR and stacked child).
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { ensureAutoMerge } from './auto-merge.ts'
 * const db = new DatabaseSync(':memory:')
 * ensureAutoMerge(db); ensureAutoMerge(db)
 * assert.equal((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'auto_merge_%'").get() as { n: number }).n, 5)
 * ```
 */
export function ensureAutoMerge(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS auto_merge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS auto_merge_base (pr INTEGER NOT NULL, base TEXT NOT NULL, head TEXT NOT NULL, last_seen TEXT NOT NULL, PRIMARY KEY (pr, base));
    CREATE TABLE IF NOT EXISTS auto_merge_done (pr INTEGER PRIMARY KEY, head TEXT NOT NULL, sha TEXT, merged_at TEXT, by TEXT NOT NULL, processed_at TEXT NOT NULL, followed_at TEXT, notice_at TEXT, title TEXT);
    CREATE TABLE IF NOT EXISTS auto_merge_attempt (pr INTEGER PRIMARY KEY, sha TEXT NOT NULL, at TEXT NOT NULL, error TEXT);
    CREATE TABLE IF NOT EXISTS auto_merge_followup (merged_pr INTEGER NOT NULL, child_pr INTEGER NOT NULL, child_branch TEXT NOT NULL, merged_head TEXT NOT NULL,
      state TEXT NOT NULL, job TEXT, rc INTEGER, detail TEXT, next_try_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (merged_pr, child_pr));`);
}

export type FollowState = 'pending' | 'running' | 'merged' | 'up_to_date' | 'conflict' | 'carry_conflict' | 'failed' | 'gone' | 'skipped';
export type FollowRow = { merged_pr: number; child_pr: number; child_branch: string; merged_head: string; state: FollowState; job: string | null; rc: number | null; detail: string | null; next_try_at: string | null; created_at: string; updated_at: string };
/** A follow-up that is finished: nothing more runs for it. */
export const CONCLUDED: ReadonlySet<FollowState> = new Set(['merged', 'up_to_date', 'conflict', 'carry_conflict', 'failed', 'gone', 'skipped']);

const meta = (db: DatabaseSync, key: string): string | null => (db.prepare('SELECT value FROM auto_merge_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;

/**
 * Every open PR (from `open`, Eric's PRs) whose base was, or still is, `mergedHead` (the head branch of a PR that merged), by number. A PR GitHub
 * already retargeted to dev is found through auto_merge_base. The merged PR itself is never its own child.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { childrenOf, ensureAutoMerge, rememberBases } from './auto-merge.ts'
 * const db = new DatabaseSync(':memory:'); ensureAutoMerge(db)
 * rememberBases(db, [{ number: 2738, headRefName: 'ericb/v2', baseRefName: 'ericb/v1' }, { number: 9, headRefName: 'ericb/z', baseRefName: 'dev' }], '2026-12-31T16:00:00Z')
 * const now = [{ number: 2738, headRefName: 'ericb/v2', baseRefName: 'dev' }, { number: 9, headRefName: 'ericb/z', baseRefName: 'dev' }, { number: 11, headRefName: 'ericb/w', baseRefName: 'ericb/v1' }]
 * assert.deepEqual(childrenOf(db, 'ericb/v1', 2682, now).map((p) => p.number), [11, 2738])
 * ```
 */
export function childrenOf(db: DatabaseSync, mergedHead: string, mergedPr: number, open: Json[]): Json[] {
  const was = new Set((db.prepare('SELECT pr FROM auto_merge_base WHERE base = ?').all(mergedHead) as { pr: number }[]).map((r) => r.pr));
  return open.filter((p) => Number(p.number) !== mergedPr && (p.baseRefName === mergedHead || (was.has(Number(p.number)) && p.baseRefName === DEV)))
    .sort((a, b) => Number(a.number) - Number(b.number));
}

/**
 * Records each open PR's current base (and head) for this pass; old rows past BASE_KEEP_MS are dropped. Rows are kept per (pr, base), so a base
 * saved before a merge is still known once GitHub retargets the PR to dev.
 * @no-example writes auto_merge_base; covered by the childrenOf example and test/auto-merge.test.ts
 */
export function rememberBases(db: DatabaseSync, open: Json[], at: string): void {
  const up = db.prepare('INSERT INTO auto_merge_base (pr, base, head, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT(pr, base) DO UPDATE SET head = excluded.head, last_seen = excluded.last_seen');
  for (const p of open) if (Number(p.number) > 0 && p.baseRefName && p.headRefName) up.run(Number(p.number), String(p.baseRefName), String(p.headRefName), at);
  db.prepare('DELETE FROM auto_merge_base WHERE last_seen < ?').run(new Date(Date.parse(at) - BASE_KEEP_MS).toISOString());
}

/** All follow-up rows, oldest first. @no-example reads auto_merge_followup; covered by test/auto-merge.test.ts */
export const followups = (db: DatabaseSync, mergedPr?: number): FollowRow[] =>
  (mergedPr === undefined ? db.prepare('SELECT * FROM auto_merge_followup ORDER BY created_at, merged_pr, child_pr').all() : db.prepare('SELECT * FROM auto_merge_followup WHERE merged_pr = ? ORDER BY child_pr').all(mergedPr)) as FollowRow[];

const setFollow = (db: DatabaseSync, f: Pick<FollowRow, 'merged_pr' | 'child_pr'>, patch: Partial<FollowRow>, at: string) => {
  const cols = Object.keys(patch);
  db.prepare(`UPDATE auto_merge_followup SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE merged_pr = ? AND child_pr = ?`)
    .run(...cols.map((c) => (patch as any)[c] ?? null), at, f.merged_pr, f.child_pr);
};

// --- the pass ------------------------------------------------------------------------------------------------------------------------------------

export type AutoMergeDeps = {
  /** A gh read (stdout). */
  gh?: (args: string[]) => Promise<string>;
  /** A gh write through the board's own path (src/gh.ts ghWrite), for the PR number given. */
  write?: (args: string[], pr: number) => Promise<string>;
  jobs?: JobRunner;
  authors?: string[];
  /** The GitHub writes switch for a PR (default writesOpenFor with the board DB). */
  writesOpen?: (pr: number, branch: string) => boolean;
  /** Engineer's wake for a follow-up conflict; true once delivered. */
  wakeConflict?: (f: FollowRow, branches: string[]) => Promise<boolean>;
  /** Read only: list what would happen, write nothing (no GitHub write, no job, no DB row). */
  dryRun?: boolean;
  log?: (line: string) => void;
};

export type PrVerdict = { number: number; title: string; url: string; head: string; sha: string; base: string; reasons: string[] };
export type TickResult = { checked: PrVerdict[]; merged: number[]; failed: { pr: number; error: string }[]; detected: number[]; followups: FollowRow[] };

const defaultGh = (args: string[]) => ghRun(args, 'auto-merge', args.slice(0, 2).join(' '));
const defaultWrite = (args: string[], pr: number) => ghWrite(args, 'auto-merge', args.slice(0, 2).join(' '), undefined, pr);

/** The switch alone (on, or the PR / branch an exception): a follow-up's child may still carry the label it is about to lose. */
const switchOpenFor = (pr: number, branch: string): boolean => {
  const s = readGithubWrites();
  return s.on || s.allow.includes(String(pr)) || s.allow.includes(branch);
};

async function listOpen(gh: NonNullable<AutoMergeDeps['gh']>, authors: string[]): Promise<Json[]> {
  const seen = new Map<number, Json>();
  for (const a of authors) {
    const rows = JSON.parse(await gh(['pr', 'list', '--repo', REPO_FULL, '--author', a, '--state', 'open', '--limit', '100', '--json', PR_FIELDS])) as Json[];
    for (const p of rows) if (Number(p?.number) > 0) seen.set(Number(p.number), p);
  }
  return [...seen.values()].sort((x, y) => Number(x.number) - Number(y.number));
}

async function listMerged(gh: NonNullable<AutoMergeDeps['gh']>, authors: string[]): Promise<Json[]> {
  const out: Json[] = [];
  for (const a of authors) out.push(...(JSON.parse(await gh(['pr', 'list', '--repo', REPO_FULL, '--author', a, '--state', 'merged', '--base', DEV, '--limit', '30', '--json', 'number,headRefName,headRefOid,baseRefName,mergedAt,author,url,title'])) as Json[]));
  return out;
}

/** Open PRs (any author) based on `head`, read fresh: the children a merge of that head would move. */
const listStackedOn = (gh: NonNullable<AutoMergeDeps['gh']>, head: string) => {
  invalidateGhReads(`--base","${head}"`);
  return gh(['pr', 'list', '--repo', REPO_FULL, '--base', head, '--state', 'open', '--limit', '100', '--json', 'number,headRefName,baseRefName']).then((s) => JSON.parse(s) as Json[]);
};

/** The attempt error of a merge gh-guard held (GitHub writes off); src/github-held.ts never queues it, the next pass re-checks and tries again. */
export const HELD_WHY = 'held by the GitHub writes switch';

const viewPr = (gh:NonNullable<AutoMergeDeps['gh']>, n: number) => {
  invalidateGhReads(`pr view ${n} `); // the re-check must see GitHub now, never a cached read
  return gh(['pr', 'view', String(n), '--repo', REPO_FULL, '--json', PR_FIELDS]).then((s) => JSON.parse(s) as Json);
};

/**
 * Right before the merge: re-read the PR and re-check every condition, and that its head is still `sha`. Returns the reasons it no longer
 * qualifies (empty = merge now), plus 'already_merged' when GitHub shows it merged (done, nothing to write).
 *
 * @example
 * ```ts
 * import { recheckBeforeMerge } from './auto-merge.ts'
 * const green = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'StatusContext', context: 'review-gate', state: 'SUCCESS' }]
 * const pr = { number: 5, state: 'OPEN', isDraft: false, author: { login: 'aribennett1' }, baseRefName: 'dev', labels: [], mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
 *   reviewDecision: 'APPROVED', latestReviews: [], statusCheckRollup: green, headRefOid: 'b'.repeat(40) }
 * assert.deepEqual(recheckBeforeMerge(pr, 'b'.repeat(40), ['aribennett1']), [])
 * assert.deepEqual(recheckBeforeMerge(pr, 'a'.repeat(40), ['aribennett1']), ['head_moved'])
 * assert.deepEqual(recheckBeforeMerge({ ...pr, state: 'MERGED' }, 'b'.repeat(40), ['aribennett1']), ['already_merged'])
 * ```
 */
export function recheckBeforeMerge(fresh: Json, sha: string, authors: readonly string[]): string[] {
  if (fresh?.state === 'MERGED') return ['already_merged'];
  const r = mergeReasons(fresh, authors);
  if (String(fresh?.headRefOid ?? '') !== sha) r.unshift('head_moved');
  return r;
}

/**
 * The pinned squash merge: exactly this head, the repo's default title and message (no --delete-branch: the repo deletes head branches on merge).
 * @example
 * ```ts
 * import { mergeArgs } from './auto-merge.ts'
 * assert.deepEqual(mergeArgs(7, 'abc'), ['pr', 'merge', '7', '--repo', 'ROWSHR/rows-backend', '--squash', '--match-head-commit', 'abc'])
 * ```
 */
export const mergeArgs = (n: number, sha: string): string[] => ['pr', 'merge', String(n), '--repo', REPO_FULL, '--squash', '--match-head-commit', sha];
/**
 * The one retarget the board makes: a child of a merged PR that GitHub did not move to dev (gh-guard lets exactly this shape through).
 * @example
 * ```ts
 * import { retargetArgs } from './auto-merge.ts'
 * assert.deepEqual(retargetArgs(8), ['pr', 'edit', '8', '--repo', 'ROWSHR/rows-backend', '--base', 'dev'])
 * ```
 */
export const retargetArgs = (n: number): string[] => ['pr', 'edit', String(n), '--repo', REPO_FULL, '--base', DEV];
/**
 * The arguments of eric-skills ops/dev-merge-loop.sh --after-merge: dev into ONE child branch now based on dev, pushed (and carried down its stack).
 * @example
 * ```ts
 * import { afterMergeArgs } from './auto-merge.ts'
 * assert.deepEqual(afterMergeArgs({ child_branch: 'ericb/b', merged_pr: 7, merged_head: 'ericb/a' }), ['--after-merge', 'ericb/b', '--merged-pr', '7', '--merged-head', 'ericb/a'])
 * ```
 */
export const afterMergeArgs = (f: Pick<FollowRow, 'child_branch' | 'merged_pr' | 'merged_head'>): string[] => ['--after-merge', f.child_branch, '--merged-pr', String(f.merged_pr), '--merged-head', f.merged_head];

const prLink = (n: number) => `https://github.com/${REPO_FULL}/pull/${n}`;
const md = (n: number) => `[#${n}](${prLink(n)})`;

/**
 * One pass: merge what qualifies, detect merges (the board's and anyone's) since live_since, find their stacked children, and move each follow-up on.
 * With dryRun nothing is written anywhere (GitHub, jobs, board DB); the verdicts and pending follow-ups are returned.
 * @no-example calls GitHub and starts jobs; covered by test/auto-merge.test.ts with fakes
 */
export async function autoMergeTick(db: DatabaseSync | null, deps: AutoMergeDeps = {}, now = new Date()): Promise<TickResult> {
  const gh = deps.gh ?? defaultGh;
  const write = deps.write ?? defaultWrite;
  const jobs = deps.jobs ?? defaultJobs;
  const log = deps.log ?? ((l: string) => console.log(l));
  const authors = deps.authors ?? prAuthors(REPO);
  const dry = !!deps.dryRun;
  const at = now.toISOString();
  const writesOpen = deps.writesOpen ?? ((pr: number, branch: string) => writesOpenFor(db, `${REPO}#${pr}`, branch));
  const out: TickResult = { checked: [], merged: [], failed: [], detected: [], followups: [] };
  if (db && !dry) ensureAutoMerge(db);
  let liveSince = db ? (() => { try { return meta(db, 'live_since'); } catch { return null; } })() : null;
  if (!liveSince && db && !dry) { db.prepare('INSERT OR IGNORE INTO auto_merge_meta (key, value) VALUES (?, ?)').run('live_since', at); liveSince = at; log(`auto-merge: live since ${at}; earlier merges are not followed up`); }

  const open = await listOpen(gh, authors);
  // Every open PR's base is saved before any merge: GitHub retargets a child to dev the moment its parent merges (delete_branch_on_merge), so a
  // base first seen after the merge is already dev and the child would be lost (on the first pass, or a child opened since the last pass).
  if (db && !dry) rememberBases(db, open, at);
  // 1. merge
  for (const p of open.filter((x) => x.baseRefName === DEV)) {
    const n = Number(p.number);
    const reasons = mergeReasons(p, authors);
    if (!reasons.length && !writesOpen(n, String(p.headRefName))) reasons.push('writes_held');
    out.checked.push({ number: n, title: String(p.title ?? ''), url: String(p.url ?? prLink(n)), head: String(p.headRefName ?? ''), sha: String(p.headRefOid ?? ''), base: String(p.baseRefName), reasons });
    if (reasons.length || dry || !db) continue;
    const sha = String(p.headRefOid ?? '');
    const last = db.prepare('SELECT sha, at, error FROM auto_merge_attempt WHERE pr = ?').get(n) as { sha: string; at: string; error: string | null } | undefined;
    // A merge gh-guard held is not throttled: it was never tried, and this pass re-reads and re-checks everything below before trying again.
    if (last && last.sha === sha && last.error !== HELD_WHY && now.getTime() - Date.parse(last.at) < MERGE_RETRY_MS) continue;
    const fresh = await viewPr(gh, n).catch((e) => { log(`auto-merge: #${n} re-read failed: ${errText(e)}`); return null; });
    if (!fresh) continue;
    const again = recheckBeforeMerge(fresh, sha, authors);
    if (again[0] === 'already_merged') { log(`auto-merge: #${n} is already merged`); continue; } // detected below like any merge
    if (!again.length && !writesOpen(n, String(fresh.headRefName))) again.push('writes_held');
    if (again.length) { log(`auto-merge: #${n} no longer qualifies at the re-check: ${again.join(', ')}`); continue; }
    // The PRs stacked on it right now (one opened since listOpen included), saved before the merge for the same reason as above.
    const stacked = await listStackedOn(gh, String(fresh.headRefName)).catch((e) => { log(`auto-merge: #${n} stacked-PR read failed: ${errText(e)}`); return null; });
    if (!stacked) continue; // never merge without knowing what sits on it
    rememberBases(db, stacked, at);
    db.prepare('INSERT INTO auto_merge_attempt (pr, sha, at, error) VALUES (?, ?, ?, NULL) ON CONFLICT(pr) DO UPDATE SET sha = excluded.sha, at = excluded.at, error = NULL').run(n, sha, at);
    try {
      await write(mergeArgs(n, sha), n);
    } catch (e) {
      const after = await viewPr(gh, n).catch(() => null);
      if (after?.state !== 'MERGED') {
        const why = isHeldError(e) ? HELD_WHY : errText(e);
        db.prepare('UPDATE auto_merge_attempt SET error = ? WHERE pr = ?').run(why, n);
        out.failed.push({ pr: n, error: why });
        log(`auto-merge: gh pr merge #${n} at ${sha.slice(0, 12)} failed: ${why}`);
        continue;
      }
    }
    db.prepare('INSERT INTO auto_merge_done (pr, head, sha, merged_at, by, processed_at, title) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(pr) DO NOTHING').run(n, String(p.headRefName), sha, at, 'board', at, String(p.title ?? ''));
    recordActivity(db, { kind: 'auto_merge.merged', category: 'internal', bot: BOT, source: 'script', itemKey: `pr:${REPO}/${n}`, text: `Auto-merged ${REPO}#${n} (squash) at ${sha.slice(0, 12)}.`, data: { pr: n, sha, head: p.headRefName }, at });
    out.merged.push(n);
    log(`auto-merge: squash-merged #${n} at ${sha.slice(0, 12)}`);
  }

  // 2. detect merges since live_since (the board's own were recorded above) and 3. their children. A merge is recorded in auto_merge_done
  // first (followed_at NULL) and marked followed once its children are in auto_merge_followup, so a pass that fails half-way loses none.
  const merged = await listMerged(gh, authors);
  const openNow = out.merged.length ? await listOpen(gh, authors) : open; // after a merge GitHub may already have moved the children
  const live = liveSince ? Date.parse(liveSince) : NaN;
  const recent = merged.filter((m) => authors.includes(String(m?.author?.login ?? '')) && m.baseRefName === DEV && typeof m.mergedAt === 'string' && Date.parse(m.mergedAt) >= live);
  const toFollow: { n: number; head: string }[] = [];
  if (db && !dry) {
    const ins = db.prepare('INSERT INTO auto_merge_done (pr, head, sha, merged_at, by, processed_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(pr) DO NOTHING');
    for (const m of recent) {
      if (Number(ins.run(Number(m.number), String(m.headRefName ?? ''), String(m.headRefOid ?? ''), m.mergedAt, 'other', at).changes)) log(`auto-merge: #${m.number} was merged (not by the board) at ${m.mergedAt}`);
    }
    toFollow.push(...(db.prepare('SELECT pr AS n, head FROM auto_merge_done WHERE followed_at IS NULL ORDER BY pr').all() as { n: number; head: string }[]));
  } else {
    const done = new Set<number>(); try { if (db) for (const r of db.prepare('SELECT pr FROM auto_merge_done WHERE followed_at IS NOT NULL').all() as { pr: number }[]) done.add(r.pr); } catch { /* no tables yet */ }
    toFollow.push(...recent.filter((m) => !done.has(Number(m.number))).map((m) => ({ n: Number(m.number), head: String(m.headRefName ?? '') })));
  }
  for (const { n, head } of toFollow) {
    out.detected.push(n);
    let kids: Json[];
    try { kids = db ? childrenOf(db, head, n, openNow) : []; } catch { kids = []; }
    if (!kids.length && (!db || dry)) kids = openNow.filter((p) => p.baseRefName === head);
    for (const c of kids) {
      const row: FollowRow = { merged_pr: n, child_pr: Number(c.number), child_branch: String(c.headRefName), merged_head: head, state: 'pending', job: null, rc: null, detail: null, next_try_at: null, created_at: at, updated_at: at };
      if (db && !dry) db.prepare('INSERT INTO auto_merge_followup (merged_pr, child_pr, child_branch, merged_head, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(row.merged_pr, row.child_pr, row.child_branch, row.merged_head, 'pending', at, at);
      else out.followups.push(row);
      log(`auto-merge: #${c.number} ${c.headRefName} was stacked on #${n} (${head}): bringing it up to dev`);
    }
    if (db && !dry) db.prepare('UPDATE auto_merge_done SET followed_at = ? WHERE pr = ?').run(at, n);
  }
  if (db && !dry) rememberBases(db, openNow, at);
  if (!db || dry) {
    if (db) { try { out.followups.push(...followups(db).filter((f) => !CONCLUDED.has(f.state))); } catch { /* no tables yet */ } }
    return out;
  }

  // 3. move each open follow-up on, one dev-merge-loop run at a time (it takes the box's merge lock)
  const byNumber = new Map(openNow.map((p) => [Number(p.number), p]));
  for (const f of followups(db).filter((x) => !CONCLUDED.has(x.state) || (x.state === 'conflict' || x.state === 'carry_conflict') && x.detail?.startsWith('wake_pending'))) {
    await stepFollowup(db, f, byNumber.get(f.child_pr), { gh, write, jobs, log, wakeConflict: deps.wakeConflict }, now);
  }
  noticeMerges(db, now, log);
  out.followups = followups(db).filter((f) => !CONCLUDED.has(f.state));
  return out;
}

type StepDeps = Required<Pick<AutoMergeDeps, 'gh' | 'write' | 'jobs' | 'log'>> & Pick<AutoMergeDeps, 'wakeConflict'>;

/**
 * The branches of the carry-down conflicts dev-merge-loop.sh names ("carry-down-conflict: <branch> #<pr> base <parent>"), each once.
 * @example
 * ```ts
 * import { carryConflictsOf } from './auto-merge.ts'
 * assert.deepEqual(carryConflictsOf('x\ncarry-down-conflict: ericb/c #3 base ericb/b\n'), ['ericb/c'])
 * ```
 */
export const carryConflictsOf = (out: string): string[] => [...new Set(out.split('\n').map((l) => /^carry-down-conflict: (\S+)/.exec(l.trim())?.[1]).filter((b): b is string => !!b))];

async function stepFollowup(db: DatabaseSync, f: FollowRow, child: Json | undefined, d: StepDeps, now: Date): Promise<void> {
  const at = now.toISOString();
  if (f.state === 'conflict' || f.state === 'carry_conflict') {
    // Concluded, but Engineer's wake has not gone out yet (the child may still be marked hands-off for a pass): try again.
    const branches = f.state === 'carry_conflict' ? JSON.parse(f.detail?.slice('wake_pending:'.length) || '[]') : [f.child_branch];
    if (await (d.wakeConflict?.(f, branches) ?? Promise.resolve(false))) setFollow(db, f, { detail: (f.state === 'carry_conflict' ? 'woken:' + JSON.stringify(branches) : 'woken') }, at);
    return;
  }
  if (f.next_try_at && Date.parse(f.next_try_at) > now.getTime()) return;
  if (f.state === 'running') {
    const job = JSON.parse(f.job ?? 'null') as Job | null;
    const r = job ? d.jobs.result(job, now) : 'lost';
    if (r === 'running') return;
    if (r === 'lost') { setFollow(db, f, { state: 'failed', detail: 'the dev-merge-loop.sh --after-merge run never finished' }, at); d.log(`auto-merge: follow-up #${f.child_pr} run lost`); return; }
    const last = r.out.trim().split('\n').filter(Boolean).at(-1)?.slice(0, 200) ?? '';
    if (r.rc === 0) {
      const up = /after-merge-result: up_to_date/.test(r.out);
      setFollow(db, f, { state: up ? 'up_to_date' : 'merged', rc: 0, detail: last }, at);
      d.log(`auto-merge: follow-up #${f.child_pr} ${f.child_branch}: ${up ? 'already up to date with dev' : 'dev merged in and pushed'}`);
    } else if (r.rc === 10 || r.rc === 12) {
      const branches = r.rc === 10 ? [f.child_branch] : carryConflictsOf(r.out);
      const state = r.rc === 10 ? 'conflict' : 'carry_conflict';
      const woke = await (d.wakeConflict?.({ ...f, state }, branches) ?? Promise.resolve(false));
      setFollow(db, f, { state, rc: r.rc, detail: (woke ? 'woken' : 'wake_pending') + (r.rc === 12 ? ':' + JSON.stringify(branches) : '') }, at);
      const text = r.rc === 10
        ? `Merging dev into ${md(f.child_pr)} (stacked on ${md(f.merged_pr)}, which merged) hit a conflict: nothing was pushed, and Engineer has it to resolve with dev-merge-loop.sh --resolve.`
        : `Dev was merged into ${md(f.child_pr)} (stacked on ${md(f.merged_pr)}, which merged) and pushed, but carrying it down the stack conflicted on ${branches.join(', ') || 'a stacked PR'}: Engineer has it to resolve with dev-merge-loop.sh --resolve.`;
      postNotice(db, { bot: BOT, text, link: prLink(f.child_pr), ericSaid: ERIC_SAID, kind: 'auto_merge.followup_conflict', at });
      d.log(`auto-merge: follow-up #${f.child_pr} ${f.child_branch}: ${state} (exit ${r.rc}), Engineer ${woke ? 'woken' : 'wake pending'}`);
    } else if (r.rc === 3 || r.rc === 75) {
      setFollow(db, f, { state: 'pending', job: null, rc: r.rc, detail: r.rc === 3 ? 'held by the GitHub writes switch' : 'busy', next_try_at: new Date(now.getTime() + FOLLOW_RETRY_MS).toISOString() }, at);
    } else {
      setFollow(db, f, { state: 'failed', rc: r.rc, detail: `dev-merge-loop.sh --after-merge exit ${r.rc}: ${last}` }, at);
      d.log(`auto-merge: follow-up #${f.child_pr} ${f.child_branch} failed: exit ${r.rc}: ${last}`);
    }
    return;
  }
  // pending
  if (!child) { setFollow(db, f, { state: 'gone', detail: 'no longer an open PR of Eric\'s' }, at); return; }
  if (String(child.headRefName) !== f.child_branch) { setFollow(db, f, { state: 'skipped', detail: `head branch is now ${child.headRefName}` }, at); return; }
  if (!switchOpenFor(f.child_pr, f.child_branch)) { setFollow(db, f, { detail: 'held by the GitHub writes switch', next_try_at: new Date(now.getTime() + FOLLOW_RETRY_MS).toISOString() }, at); return; }
  if (child.baseRefName === f.merged_head) {
    // GitHub did not retarget it (the merged head branch is still there): the board moves it to dev (gh-guard lets exactly this edit through).
    try {
      await d.write(retargetArgs(f.child_pr), f.child_pr);
      setFollow(db, f, { detail: 'retargeted to dev', next_try_at: null }, at);
      d.log(`auto-merge: retargeted #${f.child_pr} from ${f.merged_head} to dev`);
    } catch (e) {
      setFollow(db, f, { detail: `retarget failed: ${isHeldError(e) ? 'held' : errText(e)}`, next_try_at: new Date(now.getTime() + FOLLOW_RETRY_MS).toISOString() }, at);
      d.log(`auto-merge: retarget of #${f.child_pr} to dev failed: ${errText(e)}`);
    }
    return; // the merge runs on a later pass, once GitHub shows it based on dev
  }
  if (child.baseRefName !== DEV) { setFollow(db, f, { state: 'skipped', detail: `base is now ${child.baseRefName}` }, at); return; }
  if (followups(db).some((x) => x.state === 'running')) return; // one dev-merge-loop run at a time
  const job = d.jobs.start('after_merge', `${REPO}#${f.child_pr}`, DEV_MERGE_LOOP(), afterMergeArgs(f), at, String(child.headRefOid ?? '') || null);
  if (!job) { setFollow(db, f, { detail: 'could not start dev-merge-loop.sh', next_try_at: new Date(now.getTime() + FOLLOW_RETRY_MS).toISOString() }, at); return; }
  setFollow(db, f, { state: 'running', job: JSON.stringify(job), detail: null, next_try_at: null }, at);
  d.log(`auto-merge: merging dev into #${f.child_pr} ${f.child_branch} (dev-merge-loop.sh --after-merge)`);
}

const OUTCOME: Record<string, string> = {
  merged: 'dev merged in and pushed', up_to_date: 'already up to date with dev', conflict: 'conflict merging dev, handed to Engineer',
  carry_conflict: 'dev merged in and pushed; a PR further down its stack conflicted, handed to Engineer', failed: 'the dev merge failed (see dev-merge.log)',
  gone: 'no longer open', skipped: 'left alone (its base or branch changed)', pending: 'dev merge still to come', running: 'dev merge in progress',
};

/**
 * The text of Eric's notice for a PR the board merged: the PR as a markdown link, squash, and what happened to each stacked PR.
 *
 * @example
 * ```ts
 * import { mergeNoticeText } from './auto-merge.ts'
 * const t = mergeNoticeText(2682, 'Editable earning codes', [{ child_pr: 2738, state: 'merged' }])
 * assert.match(t, /^Auto-merged \[#2682\]\(https:\/\/github\.com\/ROWSHR\/rows-backend\/pull\/2682\) \(squash\)/)
 * assert.match(t, /\[#2738\]\(.*\): dev merged in and pushed/)
 * assert.match(mergeNoticeText(7, '', []), /No PR was stacked on it\.$/)
 * ```
 */
export function mergeNoticeText(pr: number, title: string, rows: Pick<FollowRow, 'child_pr' | 'state'>[]): string {
  const head = `Auto-merged ${md(pr)} (squash)${title ? `: ${title}` : ''}.`;
  if (!rows.length) return `${head} No PR was stacked on it.`;
  return `${head} Next stacked PR${rows.length > 1 ? 's' : ''}: ${rows.map((r) => `${md(r.child_pr)}: ${OUTCOME[r.state] ?? r.state}`).join('; ')}.`;
}

function noticeMerges(db: DatabaseSync, now: Date, log: (l: string) => void): void {
  const rows = db.prepare("SELECT pr, processed_at, title FROM auto_merge_done WHERE by = 'board' AND notice_at IS NULL AND followed_at IS NOT NULL").all() as { pr: number; processed_at: string; title: string | null }[];
  for (const r of rows) {
    const fs = followups(db, r.pr);
    const waiting = fs.some((f) => !CONCLUDED.has(f.state));
    if (waiting && now.getTime() - Date.parse(r.processed_at) < NOTICE_WAIT_MS) continue;
    const at = now.toISOString();
    postNotice(db, { bot: BOT, text: mergeNoticeText(r.pr, r.title ?? '', fs), link: prLink(r.pr), ericSaid: ERIC_SAID, kind: 'auto_merge.merged', at });
    db.prepare('UPDATE auto_merge_done SET notice_at = ? WHERE pr = ?').run(at, r.pr);
    log(`auto-merge: notice posted for #${r.pr}`);
  }
}

/**
 * Engineer's wake for a follow-up conflict: exit 10 (dev into the child conflicts) or 12 (carry-down conflicted on a PR stacked below it). It names
 * each branch to resolve with dev-merge-loop.sh --resolve. Returns whether the webhook accepted it (false while the child is still hands-off).
 * @no-example sends a webhook through wakeBot; covered by test/auto-merge.test.ts with a fake send
 */
export async function wakeAfterMergeConflict(db: DatabaseSync, send: (p: Record<string, any>) => Promise<boolean>, f: FollowRow, branches: string[], now = new Date()): Promise<boolean> {
  const pr = `${REPO}#${f.child_pr}`, key = `pr:${REPO}/${f.child_pr}`;
  const list = branches.length ? branches : [f.child_branch];
  const what = f.state === 'carry_conflict'
    ? `${REPO}#${f.merged_pr} merged, so the board merged dev into ${f.child_branch} (${pr}, now based on dev) and pushed it; carrying that down the stack conflicted on ${list.join(', ')}. Resolve each with /workspace/eric-skills/ops/dev-merge-loop.sh --resolve <branch> (allowed on those stacked branches for this conflict), then push it as that command says.`
    : `${REPO}#${f.merged_pr} merged, so the board tried to merge dev into ${f.child_branch} (${pr}, now based on dev): it conflicts, nothing was pushed. Resolve it with /workspace/eric-skills/ops/dev-merge-loop.sh --resolve ${f.child_branch}, never a hand merge, then push as that command says.`;
  return wakeBot<Record<string, any>>({
    db, send, kind: 'act', track: false, task: 'auto-merge-followup', bot: 'engineer', at: now.toISOString(),
    items: [{ key, kind: 'pr', ref: `${pr} after-merge conflict`, pr, link: prLink(f.child_pr), state: `after-merge:${f.merged_pr}:${f.state}` }], refs: [key],
    payload: { event: 'auto_merge.followup_conflict', to_bot: 'Engineer', item_key: key, pr, branch: f.child_branch, branches: list, merged_pr: f.merged_pr, instruction: what },
    okLine: `auto-merge: told Engineer to resolve ${list.join(', ')}`, failLine: `auto-merge: Engineer's webhook did not accept the conflict wake for ${pr}`,
  });
}

/**
 * Starts the poller (every AUTO_MERGE_EVERY_MS); AB_AUTO_MERGE=0 turns it off (returns a no-op stop).
 * @no-example starts a timer that calls GitHub
 */
export function startAutoMerge(db: DatabaseSync, send: (p: Record<string, any>) => Promise<boolean>, start: (name: string, tick: () => Promise<unknown>, everyMs: number) => () => void): () => void {
  if (process.env.AB_AUTO_MERGE === '0') { console.log('auto-merge: off (AB_AUTO_MERGE=0)'); return () => {}; }
  return start('auto-merge', () => autoMergeTick(db, { wakeConflict: (f, branches) => wakeAfterMergeConflict(db, send, f, branches) }), AUTO_MERGE_EVERY_MS);
}

/**
 * The dry run's report: each of Eric's open PRs based on dev with qualifies yes/no and every reason it does not, then pending follow-ups.
 *
 * @example
 * ```ts
 * import { dryRunReport } from './auto-merge.ts'
 * const t = dryRunReport({ checked: [{ number: 5, title: 't', url: 'u', head: 'h', sha: 's', base: 'dev', reasons: [] }, { number: 6, title: 'x', url: 'u', head: 'h2', sha: 's', base: 'dev', reasons: ['draft', 'no_approval'] }], merged: [], failed: [], detected: [], followups: [] })
 * assert.match(t, /#5 h\tqualifies: yes/)
 * assert.match(t, /#6 h2\tqualifies: no \(draft, no_approval\)/)
 * assert.match(t, /pending follow-ups: none/)
 * ```
 */
export function dryRunReport(r: TickResult): string {
  const lines = [`Eric's open ${REPO} PRs based on dev (${r.checked.length}):`];
  for (const c of r.checked) lines.push(`#${c.number} ${c.head}\tqualifies: ${c.reasons.length ? `no (${c.reasons.join(', ')})` : 'yes'}\t${c.title}`);
  lines.push(r.followups.length ? 'pending follow-ups:' : 'pending follow-ups: none');
  for (const f of r.followups) lines.push(`#${f.child_pr} ${f.child_branch} after #${f.merged_pr} (${f.merged_head}) merged: ${f.state}${f.detail ? ` (${f.detail})` : ''}`);
  return lines.join('\n');
}
