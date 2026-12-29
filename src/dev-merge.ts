import type { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { subprocessEvent } from './telemetry-board.ts';
import { errText, ghRun } from './gh.ts';
import { handsOffReason } from './not-ready.ts';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { addNote, addTask, deliver, expireStaleOpenWakes, getTask, setState, tx, type Clock, type Sender, type Wake } from './board.ts';

/** args 'shell' = run cmd through sh (push wrapper). */
export type Runner = (cmd: string, args: string[] | 'shell', cwd: string) => { code: number; out: string };
export type SdmEntry = { result: string; reason: string };
/** 'clean': a probe merged without a conflict, then undid the merge; nothing pushed. */
export type Status = 'pushed' | 'up_to_date' | 'clean' | 'conflict' | 'check_failed' | 'push_failed' | 'skipped' | 'error';
export type Result = { branch: string; base?: string; status: Status; sha?: string; files?: string[]; check?: string; output?: string; worktree?: string; sdm?: SdmEntry };

export const TASK = 'dev-merge';
/** An open dev_merge wake younger than this absorbs a new report; an older one is closed and a new wake goes out. */
export const DEV_MERGE_WAKE_ABSORB_MS = 2 * 3_600_000;
/** Append-only log written by hooks/bin/push --scheduled-dev-merge. */
export const DEFAULT_SDM_LOG = '/home/box/.local/state/eric-hooks/scheduled-dev-merge.jsonl';

export const spawnRun: Runner = (cmd, args, cwd) => {
  const opts = { cwd, encoding: 'utf8', maxBuffer: 256 << 20 } as const;
  const startedAt = Date.now();
  const r = args === 'shell' ? spawnSync(cmd, { ...opts, shell: true }) : spawnSync(cmd, args, opts);
  // Telemetry: category is the program (first word for shell lines), never the arguments or output.
  subprocessEvent({ category: `dev-merge.${args === 'shell' ? String(cmd).split(/\s+/)[0] : cmd}`, startedAt, code: r.status ?? null,
    outBytes: Buffer.byteLength(`${r.stdout ?? ''}${r.stderr ?? ''}`), parent: process.env.AB_TELEMETRY_PARENT ?? null, meta: { subcommand: args === 'shell' ? null : (args[0] ?? null), cwd_repo: cwd ? cwd.split('/').pop() ?? null : null } });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error?.message ?? ''}` };
};

const tail = (s: string, n = 40) => s.trimEnd().split('\n').slice(-n).join('\n');
// Branch names come from gh / argv and end up in a shell line: allow plain ref characters only.
const SAFE_BRANCH = /^(?!-)(?!.*\.\.)[\w./-]+$/;

/** Last jsonl line whose branch and head_sha match this push attempt. */
export function lastSdmEntry(logPath: string, branch: string, sha: string): SdmEntry | undefined {
  if (!existsSync(logPath)) return undefined;
  let found: SdmEntry | undefined;
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as { branch?: unknown; head_sha?: unknown; result?: unknown; reason?: unknown };
      if (j.branch === branch && j.head_sha === sha && typeof j.result === 'string') {
        found = { result: j.result, reason: typeof j.reason === 'string' ? j.reason : '' };
      }
    } catch { /* skip a truncated or foreign line */ }
  }
  return found;
}

/** One open PR: its head branch, the base branch it targets, and the listed PR branch it stacks on (if any). */
export type PlanRow = { branch: string; base: string; parent?: string; depth: number };

/**
 * Stack order, root to leaf: a PR whose base is another listed PR's branch comes right after
 * that parent, so dev goes into A, then A into B, then B into C. Roots keep their input order.
 * A base cycle (never valid on GitHub) leaves those branches out of the order; the caller reports them.
 *
 * @example
 * ```ts
 * import { stackOrder } from './dev-merge.ts'
 * const bases = { a: 'dev', b: 'a', c: 'b', x: 'dev' }
 * assert.deepEqual(stackOrder(['c', 'x', 'b', 'a'], (br) => bases[br]), [
 *   { branch: 'x', base: 'dev', parent: undefined, depth: 0 },
 *   { branch: 'a', base: 'dev', parent: undefined, depth: 0 },
 *   { branch: 'b', base: 'a', parent: 'a', depth: 1 },
 *   { branch: 'c', base: 'b', parent: 'b', depth: 2 },
 * ])
 * ```
 */
export function stackOrder(branches: string[], baseOf: (branch: string) => string): PlanRow[] {
  const listed = new Set(branches);
  const children = new Map<string, string[]>();
  for (const b of branches) {
    const base = baseOf(b);
    if (listed.has(base) && base !== b) children.set(base, [...(children.get(base) ?? []), b]);
  }
  const out: PlanRow[] = [];
  const seen = new Set<string>();
  const visit = (branch: string, depth: number, parent?: string) => {
    if (seen.has(branch)) return;
    seen.add(branch);
    out.push({ branch, base: baseOf(branch), parent, depth });
    for (const c of children.get(branch) ?? []) visit(c, depth + 1, branch);
  };
  for (const b of branches) if (!listed.has(baseOf(b)) || baseOf(b) === b) visit(b, 0);
  return out;
}

/** One open PR's head and base branch, as `gh pr list --json headRefName,baseRefName` reports them. */
export type OpenPr = { headRefName: string; baseRefName: string; /** Not based on dev (src/not-ready.ts handsOffReason; the label only when the base is unknown): no merge, no push (Eric, Dec 16 2026 11:18 AM ET; Dec 17 2:57 PM ET). */ notReady: boolean; number?: number };
/** Read-only gh: resolves with stdout (never stderr), rejects on failure. Default src/gh.ts ghRun (retries network blips). */
export type GhRead = (args: string[]) => Promise<string>;
const ghRead: GhRead = (args) => ghRun(args, 'dev-merge', args.slice(0, 2).join(' '));

/**
 * `owner/name` of the checkout's origin on GitHub (e.g. ROWSHR/rows-backend). Throws when origin is not a GitHub repo.
 * Runs `git remote get-url origin` in `repo` through `run` (default: a real subprocess).
 *
 * @example
 * ```ts
 * import { repoSlug } from './dev-merge.ts'
 * assert.equal(repoSlug('/repo', () => ({ code: 0, out: 'git@github.com:ROWSHR/rows-backend.git\n' })), 'ROWSHR/rows-backend')
 * assert.equal(repoSlug('/repo', () => ({ code: 0, out: 'https://github.com/o/widgets\n' })), 'o/widgets')
 * assert.throws(() => repoSlug('/repo', () => ({ code: 0, out: 'https://gitlab.com/o/w.git' })), /is not a GitHub repo/)
 * ```
 */
export function repoSlug(repo: string, run: Runner = spawnRun): string {
  const r = run('git', ['remote', 'get-url', 'origin'], repo);
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(r.out.trim());
  if (r.code !== 0 || !m) throw new Error(`origin of ${repo} is not a GitHub repo: ${tail(r.out, 3)}`);
  return `${m[1]}/${m[2]}`;
}

/**
 * Open PRs in `slug` by every author in `authors` (Eric plus the PRs he took over, from pr-authors.ts), read-only.
 * Listed per author in order; a branch already listed is kept once. Any gh failure rejects: no partial run. Rejects when `authors` is empty.
 * notReady: the PR is hands-off (src/not-ready.ts handsOffReason).
 * @no-example async, and lists PRs with gh unless a GhRead is injected, covered by test/dev-merge.test.ts
 */
export async function openPrs(slug: string, authors: string[], gh: GhRead = ghRead): Promise<OpenPr[]> {
  if (!authors.length) throw new Error('no PR authors to list');
  const seen = new Set<string>();
  const out: OpenPr[] = [];
  for (const author of authors) {
    const stdout = await gh(['pr', 'list', '--repo', slug, '--author', author, '--state', 'open', '--limit', '500', '--json', 'number,headRefName,baseRefName,isDraft,labels'])
      .catch((e) => { throw new Error(`gh pr list --author ${author}: ${errText(e)}`); });
    for (const p of JSON.parse(stdout) as (Omit<OpenPr, 'notReady'> & { labels?: { name: string }[]; isDraft?: boolean })[]) {
      if (!p.headRefName || !p.baseRefName || seen.has(p.headRefName)) continue;
      seen.add(p.headRefName);
      out.push({ headRefName: p.headRefName, baseRefName: p.baseRefName, notReady: !!handsOffReason(p), ...(Number.isInteger((p as any).number) ? { number: (p as any).number } : {}) });
    }
  }
  return out;
}

/** `{base}` in a push command line becomes this branch's PR base (already SAFE_BRANCH). */
const withBase = (cmd: string, base: string) => cmd.replaceAll('{base}', base);

/**
 * Merge each PR's own base, origin/<base>, into its branch (in the existing bot worktree
 * if one has it checked out and is clean at origin; otherwise a temp worktree, detached at
 * origin/<branch> when the bot's copy has unpushed or uncommitted work). On a conflict,
 * abort and report. Otherwise push (no force, no Pint/PHPStan/tests/CI/stamps), unless `probe` is set:
 * then a clean merge commit is undone (the same reset as an unpushed merge) and reported 'clean', nothing pushed.
 * Stacked PRs run root to leaf. When a branch is not cleanly up to date or pushed,
 * every branch stacked on it is skipped.
 * @no-example runs git (merge, push) on real worktrees and writes notes and a wake to the board DB, covered by test/dev-merge.test.ts
 */
export function devMerge(
  db: DatabaseSync,
  o: Clock & {
    send: Sender;
    branches: string[];
    repo: string;
    /** Each PR branch's base branch as GitHub reports it (baseRefName). */
    bases?: Record<string, string>;
    /** Base for a branch missing from `bases`; default `main`. */
    base?: string;
    worktreeRoot?: string;
    /** eric-hooks bin dir; default `<git-common-dir>/eric-hooks/bin` of the worktree. */
    hooksDir?: string;
    /** Full push command line; default `<hooksDir>/push --scheduled-dev-merge -u origin HEAD`. */
    pushCmd?: string;
    sdmLog?: string;
    run?: Runner;
    /** false: record nothing and wake nobody (one-branch attempt; the caller owns the result). Default true. */
    wake?: boolean;
    /** Conflict probe (Eric, Dec 29 2026 5:11 PM ET): never push; a clean merge is undone and reported 'clean'. */
    probe?: boolean;
  },
): { results: Result[]; wake: Wake | null } {
  const run = o.run ?? spawnRun;
  const fallback = o.base ?? 'main';
  if (!SAFE_BRANCH.test(fallback)) throw new Error(`invalid base branch "${fallback}"`);
  const baseOf = (b: string) => o.bases?.[b] ?? fallback;
  const root = o.worktreeRoot ?? join(tmpdir(), 'agent-board-dev-merge');
  const git = (args: string[], cwd: string) => {
    const r = run('git', args, cwd);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${tail(r.out, 10)}`);
    return r.out.trim();
  };

  git(['fetch', 'origin'], o.repo);
  const plan = stackOrder(o.branches, baseOf);
  const done = new Map<string, Result>();
  /** Path of the worktree (o.repo included) that has refs/heads/<branch> checked out, if any. */
  const checkedOutAt = (branch: string) => git(['worktree', 'list', '--porcelain'], o.repo).split('\n\n')
    .map((e) => e.split('\n')).find((l) => l.includes(`branch refs/heads/${branch}`))?.[0].slice('worktree '.length);
  const one = ({ branch, base, parent }: PlanRow): Result => {
    if (!SAFE_BRANCH.test(branch)) return { branch, base, status: 'error', output: 'unsafe branch name' };
    if (!SAFE_BRANCH.test(base)) return { branch, base, status: 'error', output: `unsafe base branch "${base}"` };
    const up = parent ? done.get(parent) : undefined;
    if (up && up.status !== 'pushed' && up.status !== 'up_to_date' && up.status !== 'clean') {
      return { branch, base, status: 'skipped', output: `parent ${parent} was not updated (${up.status})` };
    }
    const wt = join(root, branch.replace(/[^\w.-]/g, '-'));
    // A leftover worktree could carry stale state: remove it (no --force) or skip the branch.
    if (existsSync(wt) && run('git', ['worktree', 'remove', wt], o.repo).code !== 0) {
      return { branch, base, status: 'error', output: `could not remove leftover worktree ${wt}`, worktree: wt };
    }
    let r: Result;
    let inUse: string | undefined;
    /** Why the bot's own copy of the branch is left alone; set when the merge runs at origin/<branch> instead. */
    let leftAlone: string | undefined;
    try {
      // Never carry local commits: the merge is always made on origin/<branch>, so only the clean base merge is pushed.
      if (run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], o.repo).code !== 0) {
        git(['worktree', 'add', '-b', branch, wt, `origin/${branch}`], o.repo);
      } else if ((inUse = checkedOutAt(branch))) {
        // Checked out elsewhere (maybe o.repo itself): merge in place only into a clean tree sitting at origin/<branch>.
        if (git(['status', '--porcelain'], inUse)) leftAlone = `worktree ${inUse} has uncommitted changes`;
        else if (git(['rev-parse', 'HEAD'], inUse) !== git(['rev-parse', `origin/${branch}`], o.repo)) {
          const [behind, ahead] = git(['rev-list', '--left-right', '--count', `origin/${branch}...HEAD`], inUse).split(/\s+/);
          leftAlone = `worktree ${inUse} is not at origin/${branch} (ahead ${ahead} / behind ${behind})`;
        }
      } else {
        const ahead = Number(git(['rev-list', '--count', `origin/${branch}..refs/heads/${branch}`], o.repo));
        if (ahead) leftAlone = `local ${branch} has ${ahead} commit(s) not on origin`;
        else {
          git(['worktree', 'add', wt, branch], o.repo);
          git(['merge', '--ff-only', `origin/${branch}`], wt);
        }
      }
      // Unpushed or uncommitted work is not skipped any more (Eric, Dec 9 2026 2:52 PM ET): merge the base into
      // origin/<branch> in a detached temp worktree and push only that clean merge. The bot's copy is untouched;
      // it pulls origin before its next push. Its own commits still go through their own push path.
      if (leftAlone) git(['worktree', 'add', '--detach', wt, `origin/${branch}`], o.repo);
      // Fresh base tip: a parent pushed earlier in this run is what its child merges.
      git(['fetch', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], o.repo);
      const inPlace = !!inUse && !leftAlone;
      r = { branch, base, ...mergeAndPush(inPlace ? inUse! : wt, branch, base, { inPlace, detached: !!leftAlone }) };
      if (leftAlone) r.output = [r.output, `${leftAlone}, left untouched; merged at origin/${branch} instead (pull before the next push)`].filter(Boolean).join('\n');
    } catch (e) {
      r = { branch, base, status: 'error', output: (e as Error).message };
    }
    // Plain remove (no --force): a dirty worktree is left in place and reported.
    if (existsSync(wt) && run('git', ['worktree', 'remove', wt], o.repo).code !== 0) r.worktree = wt;
    return r;
  };
  const results = plan.map((row) => {
    const r = one(row);
    done.set(row.branch, r);
    return r;
  });
  const placed = new Set(plan.map((p) => p.branch));
  for (const branch of o.branches) {
    if (!placed.has(branch)) results.push({ branch, base: baseOf(branch), status: 'error', output: 'PR bases form a cycle' });
  }

  function mergeAndPush(wt: string, branch: string, base: string, { inPlace = false, detached = false } = {}): Omit<Result, 'branch'> {
    const before = git(['rev-parse', 'HEAD'], wt);
    const m = run('git', ['merge', '--no-edit', `origin/${base}`], wt);
    if (m.code !== 0) {
      const files = run('git', ['diff', '--name-only', '--diff-filter=U'], wt).out.trim().split('\n').filter(Boolean);
      run('git', ['merge', '--abort'], wt);
      return { status: 'conflict', files, output: files.length ? undefined : tail(m.out) };
    }
    const sha = git(['rev-parse', 'HEAD'], wt);
    if (sha === before) return { status: 'up_to_date', sha };
    // An unpushed merge is undone so the next run re-merges instead of seeing "up to date".
    // In place, never reset over edits made meanwhile: leave the merge commit and say so.
    const undo = (res: Omit<Result, 'branch'>): Omit<Result, 'branch'> => {
      if (inPlace && git(['status', '--porcelain'], wt)) {
        return { ...res, output: `${res.output ?? ''}\nnote: the merge commit was left locally in ${wt} because it has uncommitted changes`.trim() };
      }
      git(['reset', '--hard', before], wt);
      return res;
    };
    // Probe: report no conflict and push nothing; dev goes in only with a push made for another reason.
    if (o.probe) return undo({ status: 'clean', sha: before, output: 'clean (no conflict), nothing merged or pushed' });
    const hooks = o.hooksDir ?? join(resolve(wt, git(['rev-parse', '--git-common-dir'], wt)), 'eric-hooks', 'bin');
    // A detached temp worktree (the bot's copy has local work) names the branch in the refspec.
    const pushLine = o.pushCmd ?? `'${join(hooks, 'push')}' --scheduled-dev-merge ${detached ? `origin HEAD:refs/heads/${branch}` : '-u origin HEAD'}`;
    if (!o.pushCmd && !existsSync(join(hooks, 'push'))) {
      return undo({ status: 'push_failed', output: `no push hook at ${join(hooks, 'push')}; pass --push-cmd to push without hooks` });
    }
    const p = run(`${withBase(pushLine, base)} 2>&1`, 'shell', wt);
    const sdm = lastSdmEntry(o.sdmLog ?? DEFAULT_SDM_LOG, branch, sha);
    if (p.code !== 0 || sdm?.result === 'refused' || sdm?.result === 'push_failed') {
      const output = sdm
        ? `result: ${sdm.result}\nreason: ${sdm.reason}${p.out.trim() ? `\n${tail(p.out)}` : ''}`
        : tail(p.out);
      return undo({ status: 'push_failed', output, sdm });
    }
    return { status: 'pushed', sha, sdm };
  }

  return { results, wake: o.wake === false ? null : report(db, results, o, fallback) };
}

/**
 * Exit code of a one-branch attempt: 0 merged and pushed or up to date, 10 conflict, 11 clean probe (no conflict,
 * nothing merged or pushed), 1 anything else (including no result).
 *
 * @example
 * ```ts
 * import { devMergeExit } from './dev-merge.ts'
 * assert.deepEqual(['pushed', 'up_to_date', 'conflict', 'clean', 'push_failed', undefined].map(devMergeExit), [0, 0, 10, 11, 1, 1])
 * ```
 */
export const devMergeExit = (s: Status | undefined): number => (s === 'pushed' || s === 'up_to_date' ? 0 : s === 'conflict' ? 10 : s === 'clean' ? 11 : 1);

const BODY: Record<Status, (r: Result, base: string) => string> = {
  pushed: () => '',
  up_to_date: () => '',
  clean: () => '',
  conflict: (r, base) => `conflict merging origin/${base}, nothing pushed.\nfiles: ${r.files?.join(', ') || '(none listed)'}${r.output ? `\n${r.output}` : ''}`,
  check_failed: (r, base) => `check ${r.check} failed after merging origin/${base}, nothing pushed.\n${r.output}`,
  push_failed: (r) => `push failed.\n${r.output}`,
  skipped: (r) => `${r.output}, skipped, nothing pushed.`,
  error: (r) => `error: ${r.output}`,
};

/** One note per problem and at most one engineer wake, in one transaction. */
function report(db: DatabaseSync, results: Result[], o: Clock & { send: Sender }, base: string): Wake | null {
  const problems = results.filter((r) => r.status !== 'pushed' && r.status !== 'up_to_date' && r.status !== 'clean');
  if (!problems.length) return null;
  const wake = tx(db, (): Wake | null => {
    if (!getTask(db, TASK)) addTask(db, { id: TASK, title: 'Merge base branch into open PR branches', state: 'building' }, o);
    else if (getTask(db, TASK)!.state !== 'building') setState(db, { task: TASK, by: 'script', to: 'building' }, o);
    for (const r of problems) addNote(db, { task: TASK, author: 'script', kind: 'info', body: `${r.branch}: ${BODY[r.status](r, r.base ?? base)}` }, o);
    // Our own events are this batch: mark them handled so runWake never wakes for them again.
    const now = o.now().toISOString();
    const events = (db.prepare('SELECT id FROM events WHERE task_id = ? AND processed_at IS NULL').all(TASK) as { id: number }[]).map((e) => e.id);
    db.prepare('UPDATE events SET processed_at = ? WHERE task_id = ? AND processed_at IS NULL').run(now, TASK);
    // A recent open wake absorbs this report; an older one is closed first so it cannot swallow every later run
    // (wake #205, Dec 8 3:48 PM ET, stayed open and hid the Dec 9 8:01 AM run's 12 skipped branches).
    expireStaleOpenWakes(db, o, { task: TASK, olderThanMs: DEV_MERGE_WAKE_ABSORB_MS });
    if (db.prepare(`SELECT 1 FROM wakes WHERE task_id = ? AND bot = 'engineer' AND done_at IS NULL AND send_ok = 1`).get(TASK)) return null; // absorbed
    const cycle = getTask(db, TASK)!.cycle;
    const r = db.prepare('INSERT INTO wakes (task_id, bot, reason, event_ids, cycle, sent_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(TASK, 'engineer', 'dev_merge', JSON.stringify(events), cycle, now, now);
    return { id: Number(r.lastInsertRowid), task_id: TASK, bot: 'engineer', reason: 'dev_merge', cycle, rewake_of: null };
  });
  if (wake) deliver(db, wake, o.send);
  return wake;
}
