// Phase 2 pilot: deterministic Claude dispatch for failing checks (cost audit Dec 29 2026: Engineer turns that launched Claude Code cost
// $62.27 of Grok inference around $52.27 of Claude Code on Dec 29; on Dec 27-29, 41 failing-check launches cost $53.31 of Grok in the
// launching turns around $30.84 of Claude, and 40 of them ran without --then, so a result-review turn followed as well).
//
// Board event -> deterministic dispatcher -> Claude Code -> structured result -> deterministic board update, for one narrow case: a failed
// check on one of Eric's own PRs that the work ledger has classified as a code failure in a category with a standing-OK push (phpstan,
// coverage, test), first dispatch at this head. Instead of waking Engineer's main session (which spawns a subagent that briefs the item,
// writes a task file and runs claude-launch), the ledger's dispatch step writes the task from the facts it already holds and runs
//   ops/claude-launch --ticket <ROWS-n from the branch> --worktree <the clean worktree on the branch> --task-file <file> --pr <n>
//     --bot Engineer --then standing-push:<kind>
// The launcher keeps every guard (own branch, ticket in branch, preflight, permissions, per-worktree lock); a clean run with commits pushes
// through ops/standing-push (hooks/bin/ci, write-approval --standing, hooks/bin/push) and writes the handoff; anything else (failed,
// stuck, no commit, a test fix touching more than tests/) wakes Engineer through the board as any Claude result does. The item is marked
// dispatched exactly as an Engineer wake marks it (lease, attempts, backoff), so a check still red after the lease goes to Engineer.
// Everything not eligible, or any launch refusal or error, goes to Engineer unchanged in the same pass. Off unless AB_CLAUDE_DISPATCH=on.
import type { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emit } from './telemetry.ts';
import { feedPrs, findFeedPr } from './feed-prs.ts';

type Json = Record<string, any>;
export type DispatchConfig = { on: boolean; categories: Set<string>; cmd: string; repoDir: string; tasksDir: string; prefixes: string[] };
/** The standing-OK kind ops/standing-push takes for each failure category the pilot handles. */
export const STANDING_OF: Record<string, string> = { phpstan: 'phpstan', coverage: 'coverage', test: 'test' };

/**
 * Pilot settings from the environment: AB_CLAUDE_DISPATCH (on | off, default off), AB_CLAUDE_DISPATCH_CATEGORIES (default
 * phpstan,coverage,test; only kinds in STANDING_OF count), AB_CLAUDE_DISPATCH_CMD (default /workspace/eric-skills/ops/claude-launch),
 * ROWS_BACKEND_DIR (the repo whose worktrees are searched, default /workspace/rows-backend), AB_CLAUDE_DISPATCH_TASKS_DIR (default
 * /workspace/agent-board-data/tasks), OWN_BRANCH_PREFIXES (default ericb/,arib/, as claude-launch).
 *
 * @example
 * ```ts
 * import { claudeDispatchConfig } from './claude-dispatch.ts'
 * assert.equal(claudeDispatchConfig({}).on, false)
 * const c = claudeDispatchConfig({ AB_CLAUDE_DISPATCH: 'on', AB_CLAUDE_DISPATCH_CATEGORIES: 'phpstan, pint' })
 * assert.deepEqual([c.on, [...c.categories]], [true, ['phpstan']])
 * ```
 */
export function claudeDispatchConfig(env: Record<string, string | undefined> = process.env): DispatchConfig {
  const list = (v: string | undefined, d: string) => String(v ?? d).split(',').map((s) => s.trim()).filter(Boolean);
  return {
    on: env.AB_CLAUDE_DISPATCH?.trim().toLowerCase() === 'on',
    categories: new Set(list(env.AB_CLAUDE_DISPATCH_CATEGORIES, 'phpstan,coverage,test').filter((c) => c in STANDING_OF)),
    cmd: env.AB_CLAUDE_DISPATCH_CMD?.trim() || '/workspace/eric-skills/ops/claude-launch',
    repoDir: env.ROWS_BACKEND_DIR?.trim() || '/workspace/rows-backend',
    tasksDir: env.AB_CLAUDE_DISPATCH_TASKS_DIR?.trim() || '/workspace/agent-board-data/tasks',
    prefixes: list(env.OWN_BRANCH_PREFIXES, 'ericb/,arib/'),
  };
}

export type PilotItem = { id: string; kind: string; owner: string | null; pr: string; sha: string | null; attempts: number; detail: Json };
export type PrFacts = { branch: string | null; head_sha: string | null } | null;

/**
 * Why an item is not for the pilot (null: eligible): a failed check owned by Engineer, classified code in a configured category, first
 * dispatch, not already dispatched to Claude at this head, on an open PR whose head is the item's head and whose branch is one of Eric's
 * and names a ROWS ticket.
 *
 * @example
 * ```ts
 * import { claudeDispatchConfig, pilotSkipReason } from './claude-dispatch.ts'
 * const cfg = claudeDispatchConfig({ AB_CLAUDE_DISPATCH: 'on' })
 * const w = { id: 'ci:rows-backend/12:phpstan', kind: 'failed_check', owner: 'Engineer', pr: 'rows-backend#12', sha: 'abc1234', attempts: 0, detail: { cls: 'code', category: 'phpstan', check: 'phpstan' } }
 * const pr = { branch: 'ericb/ROWS-77-fix', head_sha: 'abc1234' }
 * assert.equal(pilotSkipReason(w, pr, cfg), null)
 * assert.equal(pilotSkipReason({ ...w, detail: { ...w.detail, category: 'unknown' } }, pr, cfg), 'category_unknown')
 * assert.equal(pilotSkipReason({ ...w, attempts: 1 }, pr, cfg), 'redispatch')
 * assert.equal(pilotSkipReason({ ...w, detail: { ...w.detail, claude_dispatch_sha: 'abc1234' } }, pr, cfg), 'already_dispatched_at_head')
 * assert.equal(pilotSkipReason(w, { branch: 'teammate/ROWS-77', head_sha: 'abc1234' }, cfg), 'not_own_branch')
 * assert.equal(pilotSkipReason(w, { ...pr, head_sha: 'fff0000' }, cfg), 'head_moved')
 * ```
 */
export function pilotSkipReason(w: PilotItem, pr: PrFacts, cfg: DispatchConfig): string | null {
  if (!cfg.on) return 'off';
  if (w.kind !== 'failed_check') return 'not_failed_check';
  if (w.owner !== 'Engineer') return 'not_engineer';
  if (w.detail.cls !== 'code') return 'not_code_failure';
  if (!cfg.categories.has(String(w.detail.category))) return 'category_' + String(w.detail.category ?? 'none');
  if (w.attempts > 0) return 'redispatch';
  if (!w.sha) return 'no_head';
  if (w.detail.claude_dispatch_sha === w.sha) return 'already_dispatched_at_head';
  if (!pr?.branch) return 'pr_not_in_feed';
  if (pr.head_sha && !pr.head_sha.startsWith(w.sha) && !w.sha.startsWith(pr.head_sha)) return 'head_moved';
  if (!cfg.prefixes.some((p) => pr.branch!.startsWith(p))) return 'not_own_branch';
  if (!/ROWS-\d+/i.test(pr.branch)) return 'no_ticket_in_branch';
  return null;
}

/**
 * The clean worktree of `repoDir` that has `branch` checked out, from `git worktree list --porcelain` output, or null (none, or it has
 * uncommitted changes per `isClean`). The pilot never creates or changes a worktree.
 *
 * @example
 * ```ts
 * import { worktreeFor } from './claude-dispatch.ts'
 * const list = 'worktree /repo\nHEAD 1\nbranch refs/heads/dev\n\nworktree /tmp/pr-12\nHEAD 2\nbranch refs/heads/ericb/ROWS-77-fix\n'
 * assert.equal(worktreeFor(list, 'ericb/ROWS-77-fix', () => true), '/tmp/pr-12')
 * assert.equal(worktreeFor(list, 'ericb/ROWS-77-fix', () => false), null)
 * assert.equal(worktreeFor(list, 'ericb/other', () => true), null)
 * ```
 */
export function worktreeFor(porcelain: string, branch: string, isClean: (wt: string) => boolean): string | null {
  let wt: string | null = null;
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) wt = line.slice(9);
    else if (line === 'branch refs/heads/' + branch && wt) return isClean(wt) ? wt : null;
  }
  return null;
}

/**
 * The task file text for one failing check: deterministic for the same facts (no clock). It names the PR, branch, head, check and its
 * classification, the run to read, what the standing push allows, and that the launcher pushes (the run commits and does not push).
 *
 * @example
 * ```ts
 * import { pilotTask } from './claude-dispatch.ts'
 * const t = pilotTask({ pr: 'rows-backend#12', number: 12, branch: 'ericb/ROWS-77-fix', sha: 'abc1234', ticket: 'ROWS-77', check: 'phpstan', category: 'phpstan', rule: 'phpstan:Found \\\\d+ errors', run: 'https://github.com/o/r/actions/runs/9/job/8', kind: 'phpstan' })
 * assert.match(t, /^# Fix the failing check "phpstan" on rows-backend#12 \(ROWS-77\)\n/)
 * assert.match(t, /gh run view 9 --repo ROWSHR\/rows-backend --log-failed/)
 * assert.match(t, /Commit the fix on ericb\/ROWS-77-fix\. Do not push/)
 * assert.doesNotMatch(t, /only files under tests\//)
 * assert.match(pilotTask({ pr: 'rows-backend#12', number: 12, branch: 'b', sha: 's', ticket: 'ROWS-1', check: 'test', category: 'test', rule: 'real:x', run: '', kind: 'test' }), /only files under tests\//)
 * ```
 */
export function pilotTask(f: { pr: string; number: number; branch: string; sha: string; ticket: string; check: string; category: string; rule: string; run: string; kind: string }): string {
  const runId = /\/actions\/runs\/(\d+)/.exec(f.run)?.[1];
  const testsOnly = f.kind === 'test' || f.kind === 'coverage';
  return [
    `# Fix the failing check "${f.check}" on ${f.pr} (${f.ticket})`,
    '',
    `The board's work ledger classified this CI failure on Eric's PR as a code failure (category ${f.category}, rule ${f.rule}) at head ${f.sha.slice(0, 9)}.`,
    `Branch: ${f.branch}. Read the failing log first: ${runId ? `gh run view ${runId} --repo ROWSHR/rows-backend --log-failed` : 'gh pr checks ' + f.number + ' --repo ROWSHR/rows-backend'}${f.run ? ` (${f.run})` : ''}.`,
    '',
    '## What to do',
    `- Make "${f.check}" pass with the smallest correct change; reproduce it locally first with the scoped php-check interface the launcher notes.`,
    testsOnly ? `- This is pushed under the standing ${f.kind} OK, which allows only files under tests/. If the real fix needs code outside tests/, make no commit and say why in your final message: Engineer takes it from there.` : `- This is pushed under the standing ${f.kind} OK. Change only what the failure needs.`,
    `- Commit the fix on ${f.branch}. Do not push: when you finish clean with a commit, the launcher runs ops/standing-push (ci, approval, push) and writes the handoff.`,
    '- If the failure is not in this PR\'s code (flaky, infrastructure, a base-branch problem), make no commit and say so in your final message.',
    '',
    `(Dispatched by the board's Claude dispatch pilot, src/claude-dispatch.ts, instead of an Engineer wake.)`,
  ].join('\n') + '\n';
}

export type PilotDeps = {
  env?: Record<string, string | undefined>;
  /** git in a directory: stdout or null on failure. */
  git?: (dir: string, args: string[]) => string | null;
  /** Runs the launcher; returns its exit code and stdout. */
  launch?: (cmd: string, args: string[]) => { status: number | null; stdout: string };
  prFacts?: (db: DatabaseSync, pr: string) => PrFacts;
  write?: (path: string, text: string) => void;
};
export type PilotResult = { launched: { id: string; launch_id: string | null; status: string }[]; skipped: { id: string; reason: string }[] };

const defaultGit = (dir: string, args: string[]): string | null => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? r.stdout : null;
};
const defaultLaunch = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000, env: { ...process.env, AB_TELEMETRY_ACTOR: 'script' } });
  return { status: r.status, stdout: r.stdout ?? '' };
};
const defaultPrFacts = (db: DatabaseSync, pr: string): PrFacts => {
  const [repo, n] = pr.split('#');
  const p = findFeedPr(feedPrs(db).prs, repo, Number(n));
  return p ? { branch: p.branch ?? null, head_sha: p.head_sha ?? null } : null;
};

/**
 * Try the pilot on each item: eligible ones (pilotSkipReason, a clean worktree on the branch) get a task file and one claude-launch with
 * --then standing-push:<kind>; started or queued counts as launched. Returns what was launched and why the rest were skipped (off,
 * ineligible, no clean worktree, launcher refused or failed); the caller wakes Engineer for every skipped item as before. One telemetry
 * event per launch attempt (kind claude_dispatch.pilot: outcome started | queued | refused | error, meta launch_id). Never throws.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { claudeDispatchPilot } from './claude-dispatch.ts'
 * const db = new DatabaseSync(':memory:')
 * const w = { id: 'ci:rows-backend/12:phpstan', kind: 'failed_check', owner: 'Engineer', pr: 'rows-backend#12', sha: 'abc1234', attempts: 0, detail: { cls: 'code', category: 'phpstan', check: 'phpstan', run: '' } }
 * const calls: string[][] = []
 * const deps = { env: { AB_CLAUDE_DISPATCH: 'on', ROWS_BACKEND_DIR: '/repo' }, prFacts: () => ({ branch: 'ericb/ROWS-77-fix', head_sha: 'abc1234' }), write: () => {},
 *   git: (_d: string, a: string[]) => a[0] === 'worktree' ? 'worktree /tmp/pr-12\nHEAD 1\nbranch refs/heads/ericb/ROWS-77-fix\n' : '',
 *   launch: (_c: string, a: string[]) => { calls.push(a); return { status: 0, stdout: '{"status":"started","launch_id":"L1"}\n' } } }
 * const r = claudeDispatchPilot(db, [w], deps)
 * assert.deepEqual(r.launched, [{ id: w.id, launch_id: 'L1', status: 'started' }])
 * assert.ok(calls[0].join(' ').includes('--ticket ROWS-77 --worktree /tmp/pr-12'))
 * assert.ok(calls[0].join(' ').endsWith('--pr 12 --bot Engineer --then standing-push:phpstan'))
 * assert.deepEqual(claudeDispatchPilot(db, [w], { ...deps, env: {} }).skipped, [{ id: w.id, reason: 'off' }])
 * ```
 */
export function claudeDispatchPilot(db: DatabaseSync, items: PilotItem[], deps: PilotDeps = {}): PilotResult {
  const out: PilotResult = { launched: [], skipped: [] };
  let cfg: DispatchConfig;
  try { cfg = claudeDispatchConfig(deps.env ?? process.env); } catch { return { launched: [], skipped: items.map((w) => ({ id: w.id, reason: 'config_error' })) }; }
  const git = deps.git ?? defaultGit;
  let porcelain: string | null | undefined;
  for (const w of items) {
    try {
      const pr = cfg.on && w.kind === 'failed_check' ? (deps.prFacts ?? defaultPrFacts)(db, w.pr) : null;
      const skip = pilotSkipReason(w, pr, cfg);
      if (skip) { out.skipped.push({ id: w.id, reason: skip }); continue; }
      if (porcelain === undefined) porcelain = git(cfg.repoDir, ['worktree', 'list', '--porcelain']);
      const wt = porcelain ? worktreeFor(porcelain, pr!.branch!, (d) => git(d, ['status', '--porcelain']) === '') : null;
      if (!wt) { out.skipped.push({ id: w.id, reason: 'no_clean_worktree' }); continue; }
      const kind = STANDING_OF[String(w.detail.category)];
      const number = Number(w.pr.split('#')[1]);
      const ticket = /ROWS-\d+/i.exec(pr!.branch!)![0].toUpperCase();
      const text = pilotTask({ pr: w.pr, number, branch: pr!.branch!, sha: w.sha!, ticket, check: String(w.detail.check ?? ''), category: String(w.detail.category), rule: String(w.detail.rule ?? ''), run: String(w.detail.run ?? ''), kind });
      const file = join(cfg.tasksDir, `claude-dispatch-${number}-${String(w.detail.check ?? 'check').replace(/[^\w.-]+/g, '-')}-${w.sha!.slice(0, 9)}.md`);
      (deps.write ?? ((p, t) => { mkdirSync(cfg.tasksDir, { recursive: true }); writeFileSync(p, t, { mode: 0o600 }); }))(file, text);
      const args = ['--ticket', ticket, '--worktree', wt, '--task-file', file, '--pr', String(number), '--bot', 'Engineer', '--then', 'standing-push:' + kind];
      const r = (deps.launch ?? defaultLaunch)(cfg.cmd, args);
      let j: Json = {};
      try { j = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}'); } catch { j = {}; }
      const status = String(j.status ?? (r.status === 0 ? 'started' : 'error'));
      const ok = r.status === 0 && (status === 'started' || status === 'queued');
      emit({ source: 'automation', kind: 'claude_dispatch.pilot', outcome: ok ? status : status === 'refused' ? 'refused' : 'error', bot: 'Engineer', pr: String(number), repo: w.pr.split('#')[0], sha: w.sha,
        correlation_id: w.id, work_category: 'product_dev', meta: { item: w.id, launch_id: j.launch_id ?? null, kind, category: w.detail.category, check: w.detail.check ?? null, reason: ok ? null : String(j.reason ?? '').slice(0, 200), exit: r.status } });
      if (ok) out.launched.push({ id: w.id, launch_id: j.launch_id ?? null, status });
      else out.skipped.push({ id: w.id, reason: 'launch_' + status });
    } catch (e) {
      out.skipped.push({ id: w.id, reason: 'error:' + String((e as Error)?.message ?? e).slice(0, 80) });
    }
  }
  return out;
}
