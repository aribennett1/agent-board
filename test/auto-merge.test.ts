import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import {
  afterMergeArgs, autoMergeTick, carryConflictsOf, checkReasons, childrenOf, dryRunReport, ensureAutoMerge, followups, mergeArgs, mergeNoticeText, mergeReasons,
  recheckBeforeMerge, rememberBases, retargetArgs, reviewReasons, type AutoMergeDeps, type FollowRow,
} from '../src/auto-merge.ts';
import type { Job, JobResult, JobRunner } from '../src/work-jobs.ts';
import { openRows, recordHeldGh } from '../src/github-held.ts';

const file = join(mkdtempSync(join(tmpdir(), 'am-')), 'github-writes.env');
process.env.AB_GITHUB_WRITES_FILE = file;
const setSwitch = (on: boolean, allow = '') => writeFileSync(file, `GITHUB_WRITES=${on ? 'on' : 'off'}\nGITHUB_WRITES_ALLOW=${allow}\n`);
setSwitch(true);

const ERIC = 'aribennett1';
const SHA = 'b'.repeat(40);
const green = () => [
  { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { __typename: 'CheckRun', name: 'Cursor Bugbot', status: 'COMPLETED', conclusion: 'NEUTRAL' },
  { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SKIPPED' },
  { __typename: 'StatusContext', context: 'review-gate', state: 'SUCCESS' },
];
const pr = (o: Record<string, any> = {}) => ({
  number: 2682, url: 'https://github.com/ROWSHR/rows-backend/pull/2682', title: 'Editable earning codes', state: 'OPEN', isDraft: false, author: { login: ERIC },
  baseRefName: 'dev', headRefName: 'ericb/v1', headRefOid: SHA, labels: [], mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  reviewDecision: null, latestReviews: [{ author: { login: 'alexmglover' }, state: 'APPROVED' }], statusCheckRollup: green(), ...o,
});

// --- criteria: one rejection reason each -----------------------------------------------------------------------------------------------------------

test('a clean, green, approved PR of Eric\'s based on dev qualifies', () => {
  assert.deepEqual(mergeReasons(pr(), [ERIC]), []);
  assert.deepEqual(mergeReasons(pr({ author: { login: 'zachflower' } }), [ERIC, 'zachflower']), []);
});

test('each merge condition has its own rejection reason', () => {
  const cases: [Record<string, any>, string][] = [
    [{ author: { login: 'vladutdb' } }, 'author:vladutdb'],
    [{ state: 'CLOSED' }, 'state:CLOSED'],
    [{ isDraft: true }, 'draft'],
    [{ baseRefName: 'ericb/parent' }, 'base:ericb/parent'],
    [{ labels: [{ name: 'Not Ready For Tests 🚧' }] }, 'not_ready_label'],
    [{ labels: [{ name: 'Waiting for Frontend </>' }] }, 'waiting_for_frontend_label'],    [{ mergeable: 'CONFLICTING' }, 'mergeable:CONFLICTING'],
    [{ mergeable: 'UNKNOWN' }, 'mergeable:UNKNOWN'],
    [{ mergeStateStatus: 'BLOCKED' }, 'merge_state:BLOCKED'],
    [{ mergeStateStatus: 'BEHIND' }, 'merge_state:BEHIND'],
    [{ mergeStateStatus: 'DIRTY' }, 'merge_state:DIRTY'],
    [{ mergeStateStatus: 'UNSTABLE' }, 'merge_state:UNSTABLE'],
    [{ mergeStateStatus: 'UNKNOWN' }, 'merge_state:UNKNOWN'],
    [{ reviewDecision: 'REVIEW_REQUIRED' }, 'review_required'],
    [{ reviewDecision: 'CHANGES_REQUESTED' }, 'changes_requested'],
    [{ latestReviews: [{ author: { login: 'a' }, state: 'APPROVED' }, { author: { login: 'b' }, state: 'CHANGES_REQUESTED' }] }, 'changes_requested'],
    [{ latestReviews: [{ author: { login: 'a' }, state: 'COMMENTED' }] }, 'no_approval'],
    [{ latestReviews: [] }, 'no_approval'],
  ];
  for (const [o, why] of cases) assert.deepEqual(mergeReasons(pr(o), [ERIC]), [why], JSON.stringify(o));
});

test('checks: pending, queued, failed, cancelled, errored and missing checks all block; review-gate must be SUCCESS', () => {
  const run = (name: string, status: string, conclusion: string | null) => ({ __typename: 'CheckRun', name, status, conclusion });
  const gate = (state: string) => ({ __typename: 'StatusContext', context: 'review-gate', state });
  const base = [run('test', 'COMPLETED', 'SUCCESS'), gate('SUCCESS')];
  assert.deepEqual(checkReasons(base), []);
  assert.deepEqual(checkReasons([...base, run('pint', 'IN_PROGRESS', null)]), ['check_pending:pint']);
  assert.deepEqual(checkReasons([...base, run('pint', 'QUEUED', null)]), ['check_pending:pint']);
  assert.deepEqual(checkReasons([...base, run('pint', 'COMPLETED', 'FAILURE')]), ['check_failed:pint:FAILURE']);
  assert.deepEqual(checkReasons([...base, run('pint', 'COMPLETED', 'CANCELLED')]), ['check_failed:pint:CANCELLED']);
  assert.deepEqual(checkReasons([...base, run('pint', 'COMPLETED', 'TIMED_OUT')]), ['check_failed:pint:TIMED_OUT']);
  assert.deepEqual(checkReasons([run('test', 'COMPLETED', 'SUCCESS'), gate('PENDING')]), ['check_pending:review-gate', 'required_check_not_success:review-gate']);
  assert.deepEqual(checkReasons([run('test', 'COMPLETED', 'SUCCESS'), gate('ERROR')]), ['check_failed:review-gate:ERROR', 'required_check_not_success:review-gate']);
  assert.deepEqual(checkReasons([run('test', 'COMPLETED', 'SUCCESS')]), ['required_check_missing:review-gate']);
  assert.deepEqual(checkReasons([gate('SUCCESS'), run('test', 'COMPLETED', 'SKIPPED')]), ['required_check_not_success:test']);
  assert.deepEqual(checkReasons([]), ['no_checks', 'required_check_missing:review-gate', 'required_check_missing:test']);
  // #2899's shape: review-gate PENDING and BLOCKED
  assert.deepEqual(mergeReasons(pr({ mergeStateStatus: 'BLOCKED', statusCheckRollup: [run('test', 'COMPLETED', 'SUCCESS'), gate('PENDING')] }), [ERIC]),
    ['merge_state:BLOCKED', 'check_pending:review-gate', 'required_check_not_success:review-gate']);
});

test('a rerun that replaced a failed attempt counts as its newest attempt only', () => {
  const url = (job: number) => `https://github.com/ROWSHR/rows-backend/actions/runs/7/job/${job}`;
  const cs = [
    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-31T15:00:00Z', detailsUrl: url(1) },
    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-31T15:20:00Z', detailsUrl: url(2) },
    { __typename: 'StatusContext', context: 'review-gate', state: 'SUCCESS' },
  ];
  assert.deepEqual(checkReasons(cs), []);
});

test('reviewDecision null uses the latest review per reviewer', () => {
  assert.deepEqual(reviewReasons({ reviewDecision: null, latestReviews: [{ state: 'APPROVED' }, { state: 'DISMISSED' }] }), []);
  assert.deepEqual(reviewReasons({ reviewDecision: null, latestReviews: [{ state: 'DISMISSED' }] }), ['no_approval']);
});

test('the pinned-head re-check: head moved, a condition gone, already merged', () => {
  assert.deepEqual(recheckBeforeMerge(pr(), SHA, [ERIC]), []);
  assert.deepEqual(recheckBeforeMerge(pr({ headRefOid: 'c'.repeat(40) }), SHA, [ERIC]), ['head_moved']);
  assert.deepEqual(recheckBeforeMerge(pr({ mergeStateStatus: 'BLOCKED' }), SHA, [ERIC]), ['merge_state:BLOCKED']);
  assert.deepEqual(recheckBeforeMerge(pr({ state: 'MERGED' }), SHA, [ERIC]), ['already_merged']);
  assert.deepEqual(mergeArgs(2682, SHA), ['pr', 'merge', '2682', '--repo', 'ROWSHR/rows-backend', '--squash', '--match-head-commit', SHA]);
  assert.deepEqual(retargetArgs(2738), ['pr', 'edit', '2738', '--repo', 'ROWSHR/rows-backend', '--base', 'dev']);
  assert.deepEqual(afterMergeArgs({ child_branch: 'ericb/v2', merged_pr: 2682, merged_head: 'ericb/v1' }), ['--after-merge', 'ericb/v2', '--merged-pr', '2682', '--merged-head', 'ericb/v1']);
});

// --- the pass, with fakes --------------------------------------------------------------------------------------------------------------------------

type World = { open: Record<string, any>[]; merged: Record<string, any>[]; view?: (n: number) => Record<string, any> };
function fakes(w: World, o: { writeFails?: (args: string[]) => Error | null; jobs?: Map<string, JobResult | 'running'> } = {}) {
  const calls = { writes: [] as string[][], views: [] as number[], started: [] as string[][], woke: [] as { f: FollowRow; branches: string[] }[], logs: [] as string[] };
  const gh: AutoMergeDeps['gh'] = async (args) => {
    if (args[0] === 'pr' && args[1] === 'list' && args.includes('--base') && !args.includes('--author')) {
      const base = args[args.indexOf('--base') + 1];
      return JSON.stringify(w.open.filter((p) => p.baseRefName === base));
    }
    if (args[0] === 'pr' && args[1] === 'list') {
      const state = args[args.indexOf('--state') + 1];
      const author = args[args.indexOf('--author') + 1];
      return JSON.stringify((state === 'open' ? w.open : w.merged).filter((p) => p.author?.login === author));
    }
    if (args[0] === 'pr' && args[1] === 'view') { const n = Number(args[2]); calls.views.push(n); return JSON.stringify(w.view ? w.view(n) : w.open.find((p) => p.number === n)); }
    throw new Error('unexpected gh ' + args.join(' '));
  };
  const write: AutoMergeDeps['write'] = async (args) => {
    calls.writes.push(args);
    const e = o.writeFails?.(args); if (e) throw e;
    return '';
  };
  const results = o.jobs ?? new Map<string, JobResult | 'running'>();
  const jobs: JobRunner = {
    start: (op, id, cmd, args, at, sha) => { calls.started.push([cmd, ...args]); return { dir: `/tmp/job-${id}`, started_at: at, op, sha } as Job; },
    result: (job) => results.get(job.dir) ?? 'running',
  };
  const deps: AutoMergeDeps = { gh, write, jobs, authors: [ERIC, 'zachflower'], writesOpen: () => true, log: (l) => calls.logs.push(l),
    wakeConflict: async (f, branches) => { calls.woke.push({ f, branches }); return true; } };
  return { deps, calls, results };
}

const t0 = new Date('2026-12-31T16:00:00Z');
const later = (min: number) => new Date(t0.getTime() + min * 60_000);

test('first pass sets live_since: PRs merged earlier are never followed up', async () => {
  const db = open(':memory:');
  const { deps, calls } = fakes({ open: [pr({ number: 2738, headRefName: 'ericb/v2', baseRefName: 'dev', mergeStateStatus: 'BEHIND' })],
    merged: [{ number: 2600, headRefName: 'ericb/old', baseRefName: 'dev', mergedAt: '2026-12-30T10:00:00Z', author: { login: ERIC } }] });
  const r = await autoMergeTick(db, deps, t0);
  assert.deepEqual(r.detected, []);
  assert.deepEqual(followups(db), []);
  assert.deepEqual(calls.writes, []);
});

test('a qualifying PR is re-read and squash-merged with its head pinned; the PR stacked on it gets dev through --after-merge', async () => {
  const child = pr({ number: 2738, headRefName: 'ericb/v2', headRefOid: 'd'.repeat(40), baseRefName: 'ericb/v1', labels: [{ name: 'Not Ready For Tests 🚧' }], mergeStateStatus: 'BLOCKED' });
  const w: World = { open: [pr(), child], merged: [] };
  // the board has run before: live_since set and #2738's base (#2682's head) remembered
  const db2 = open(':memory:');
  ensureAutoMerge(db2);
  db2.prepare("INSERT INTO auto_merge_meta (key, value) VALUES ('live_since', ?)").run(later(-10).toISOString());
  rememberBases(db2, [child], later(-10).toISOString());
  const g = fakes(w);
  // GitHub merges it, retargets the child to dev and lists it merged
  const write = g.deps.write!;
  g.deps.write = async (args, n) => {
    const out = await write(args, n);
    if (args[1] === 'merge') { w.open = [{ ...child, baseRefName: 'dev' }]; w.merged = [{ number: 2682, headRefName: 'ericb/v1', baseRefName: 'dev', mergedAt: t0.toISOString(), author: { login: ERIC } }]; }
    return out;
  };
  const r = await autoMergeTick(db2, g.deps, t0);
  assert.deepEqual(r.merged, [2682]);
  assert.deepEqual(g.calls.views, [2682]);
  assert.deepEqual(g.calls.writes, [mergeArgs(2682, SHA)]);
  assert.deepEqual(g.calls.started, [['/workspace/eric-skills/ops/dev-merge-loop.sh', '--after-merge', 'ericb/v2', '--merged-pr', '2682', '--merged-head', 'ericb/v1']]);
  assert.equal(followups(db2)[0].state, 'running');
  // the run finishes: dev merged and pushed; the notice goes to Eric
  const job = JSON.parse(followups(db2)[0].job!) as Job;
  g.results.set(job.dir, { rc: 0, out: 'dev-merge: pushed ...\nafter-merge-result: pushed ' + 'e'.repeat(40) + '\n' });
  await autoMergeTick(db2, g.deps, later(1));
  assert.equal(followups(db2)[0].state, 'merged');
  const n = db2.prepare('SELECT bot, text, link FROM ui_notifications').all() as { bot: string; text: string; link: string }[];
  assert.equal(n.length, 1);
  assert.equal(n[0].bot, 'Grok Bot');
  assert.equal(n[0].text, mergeNoticeText(2682, 'Editable earning codes', [{ child_pr: 2738, state: 'merged' }]));
  assert.match(n[0].text, /\[#2682\]\(https:\/\/github.com\/ROWSHR\/rows-backend\/pull\/2682\) \(squash\)/);
  // idempotent: nothing more happens
  await autoMergeTick(db2, g.deps, later(2));
  assert.equal(g.calls.writes.length, 1);
  assert.equal(g.calls.started.length, 1);
  assert.equal((db2.prepare('SELECT count(*) AS c FROM ui_notifications').get() as { c: number }).c, 1);
});

// GitHub after a merge of `parent`: every open PR based on its head is retargeted to dev (delete_branch_on_merge) and the parent is listed merged.
const githubMerges = (w: World, parent: Record<string, any>, at: Date) => {
  w.open = w.open.filter((p) => p.number !== parent.number).map((p) => (p.baseRefName === parent.headRefName ? { ...p, baseRefName: 'dev' } : p));
  w.merged = [{ number: parent.number, headRefName: parent.headRefName, baseRefName: 'dev', mergedAt: at.toISOString(), author: { login: ERIC } }];
};

test('first pass: a PR merged on the very first pass still brings its stacked child up to dev (bases saved before the merge)', async () => {
  const db = open(':memory:');
  const parent = pr({ number: 1, headRefName: 'ericb/a' });
  const child = pr({ number: 2, headRefName: 'ericb/b', headRefOid: 'd'.repeat(40), baseRefName: 'ericb/a', mergeStateStatus: 'BLOCKED' });
  const w: World = { open: [parent, child], merged: [] };
  const g = fakes(w);
  const write = g.deps.write!;
  g.deps.write = async (args, n) => { const out = await write(args, n); if (args[1] === 'merge') githubMerges(w, parent, t0); return out; };
  const r = await autoMergeTick(db, g.deps, t0);
  assert.deepEqual(r.merged, [1]);
  assert.deepEqual(followups(db).map((f) => [f.merged_pr, f.child_pr, f.child_branch]), [[1, 2, 'ericb/b']]);
  assert.deepEqual(g.calls.started.map((s) => s.slice(1)), [['--after-merge', 'ericb/b', '--merged-pr', '1', '--merged-head', 'ericb/a']]);
  g.results.set((JSON.parse(followups(db)[0].job!) as Job).dir, { rc: 0, out: 'after-merge-result: up_to_date\n' });
  await autoMergeTick(db, g.deps, later(1));
  const n = db.prepare('SELECT text FROM ui_notifications').all() as { text: string }[];
  assert.equal(n.length, 1);
  assert.doesNotMatch(n[0].text, /No PR was stacked/);
  assert.match(n[0].text, /\[#2\]\(.*\): already up to date with dev/);
});

test('a child opened after the pass listed PRs, whose parent the board merges in that same pass, is still followed up', async () => {
  const db = open(':memory:');
  ensureAutoMerge(db);
  db.prepare("INSERT INTO auto_merge_meta (key, value) VALUES ('live_since', ?)").run(later(-10).toISOString());
  const parent = pr({ number: 1, headRefName: 'ericb/a' });
  const child = pr({ number: 3, headRefName: 'ericb/c', baseRefName: 'ericb/a', mergeStateStatus: 'BLOCKED' });
  const w: World = { open: [parent], merged: [] };
  // Eric opens #3 on #1's branch between the open-PR list and the re-read
  w.view = (n) => { if (!w.open.some((p) => p.number === 3)) w.open = [...w.open, child]; return w.open.find((p) => p.number === n)!; };
  const g = fakes(w);
  const write = g.deps.write!;
  g.deps.write = async (args, n) => { const out = await write(args, n); if (args[1] === 'merge') githubMerges(w, parent, t0); return out; };
  const r = await autoMergeTick(db, g.deps, t0);
  assert.deepEqual(r.merged, [1]);
  assert.deepEqual(followups(db).map((f) => [f.merged_pr, f.child_pr]), [[1, 3]]);
  assert.equal(g.calls.started.length, 1);
});

test('a PR labeled "Waiting for Frontend </>" is never merged: at the first check, at the re-check, and in the dry run', async () => {
  const held = pr({ number: 2903, headRefName: 'ericb/w', labels: [{ name: 'Waiting for Frontend </>' }] });
  const dry = fakes({ open: [held], merged: [] });
  const d = await autoMergeTick(open(':memory:'), { ...dry.deps, dryRun: true }, t0);
  assert.match(dryRunReport(d), /#2903 ericb\/w\tqualifies: no \(waiting_for_frontend_label\)/);
  const f = fakes({ open: [held], merged: [] });
  await autoMergeTick(open(':memory:'), f.deps, t0);
  assert.deepEqual(f.calls.views, []);
  assert.deepEqual(f.calls.writes, []);
  // labeled after the list was read: the re-check stops it
  const g = fakes({ open: [pr({ number: 2903, headRefName: 'ericb/w' })], merged: [], view: () => held });
  await autoMergeTick(open(':memory:'), g.deps, t0);
  assert.deepEqual(g.calls.views, [2903]);
  assert.deepEqual(g.calls.writes, []);
  assert.ok(g.calls.logs.some((l) => /waiting_for_frontend_label/.test(l)));
});

test('a merge gh-guard held is not queued for replay; the next pass re-reads, re-checks and only then tries again', async () => {
  const db = open(':memory:');
  // the held queue keeps other callers' held writes (and auto-merge's retarget), never auto-merge's merge
  recordHeldGh(db, mergeArgs(7, SHA), undefined, 'auto-merge');
  recordHeldGh(db, retargetArgs(8), undefined, 'auto-merge');
  recordHeldGh(db, mergeArgs(9, SHA), undefined, 'work-ledger');
  assert.deepEqual(openRows(db, 'gh').map((r) => r.pr), ['rows-backend#8', 'rows-backend#9']);
  let hold = true;
  let fresh = pr();
  const w: World = { open: [pr()], merged: [], view: () => fresh };
  const g = fakes(w, { writeFails: () => (hold ? new Error('gh-guard: held \'pr merge\': GitHub writes are paused (GITHUB_WRITES=off). Nothing was written') : null) });
  const r = await autoMergeTick(db, g.deps, t0);
  assert.deepEqual(r.failed, [{ pr: 2682, error: 'held by the GitHub writes switch' }]);
  assert.equal(g.calls.writes.length, 1);
  // writes back on, but the PR changed meanwhile: the next pass re-checks and does not merge
  hold = false;
  fresh = pr({ reviewDecision: 'CHANGES_REQUESTED' });
  await autoMergeTick(db, g.deps, later(1));
  assert.equal(g.calls.writes.length, 1, g.calls.logs.join('\n'));
  assert.ok(g.calls.logs.some((l) => /no longer qualifies at the re-check: changes_requested/.test(l)), g.calls.logs.join('\n'));
  // and once it qualifies again it merges on the next pass (no MERGE_RETRY_MS wait after a hold)
  fresh = pr();
  const r3 = await autoMergeTick(db, g.deps, later(2));
  assert.deepEqual(r3.merged, [2682]);
  assert.equal(g.calls.writes.length, 2);
  assert.ok(g.calls.views.length >= 4);
});

test('the re-check stops a merge when the head moved or a condition changed; nothing is written', async () => {
  const db = open(':memory:');
  ensureAutoMerge(db);
  db.prepare("INSERT INTO auto_merge_meta (key, value) VALUES ('live_since', ?)").run(later(-10).toISOString());
  const moved = fakes({ open: [pr()], merged: [], view: () => pr({ headRefOid: 'c'.repeat(40) }) });
  await autoMergeTick(db, moved.deps, t0);
  assert.deepEqual(moved.calls.writes, []);
  assert.ok(moved.calls.logs.some((l) => /head_moved/.test(l)));
  const db2 = open(':memory:');
  const blocked = fakes({ open: [pr()], merged: [], view: () => pr({ reviewDecision: 'CHANGES_REQUESTED' }) });
  await autoMergeTick(db2, blocked.deps, t0);
  assert.deepEqual(blocked.calls.writes, []);
});

test('writes held: nothing is merged and the reason says so', async () => {
  const db = open(':memory:');
  const f = fakes({ open: [pr()], merged: [] });
  const r = await autoMergeTick(db, { ...f.deps, writesOpen: () => false }, t0);
  assert.deepEqual(r.checked[0].reasons, ['writes_held']);
  assert.deepEqual(f.calls.writes, []);
  assert.deepEqual(f.calls.views, []);
});

test('never another author\'s PR, never a PR not based on dev', async () => {
  const db = open(':memory:');
  const f = fakes({ open: [pr({ number: 1, author: { login: 'zachflower' }, baseRefName: 'ericb/x' })], merged: [] });
  const r = await autoMergeTick(db, { ...f.deps, authors: [ERIC] }, t0);
  assert.deepEqual(r.checked, []);
  assert.deepEqual(f.calls.writes, []);
});

test('a merge that fails but GitHub shows merged counts as done; a real failure is retried only after MERGE_RETRY_MS', async () => {
  const db = open(':memory:');
  let merged = false;
  const w: World = { open: [pr()], merged: [], view: () => (merged ? pr({ state: 'MERGED' }) : pr()) };
  const f = fakes(w, { writeFails: () => { merged = true; return new Error('GraphQL: Pull request is already merged'); } });
  const r = await autoMergeTick(db, f.deps, t0);
  assert.deepEqual(r.merged, [2682]);
  const db2 = open(':memory:');
  const g = fakes({ open: [pr()], merged: [] }, { writeFails: () => new Error('GraphQL: Base branch was modified') });
  const r2 = await autoMergeTick(db2, g.deps, t0);
  assert.deepEqual(r2.failed.map((x) => x.pr), [2682]);
  await autoMergeTick(db2, g.deps, later(2));
  assert.equal(g.calls.writes.length, 1);
  await autoMergeTick(db2, g.deps, later(11));
  assert.equal(g.calls.writes.length, 2);
});

test('follow-up detection: a merge by Eric (not the board) is found; children by remembered base and by current base', async () => {
  const db = open(':memory:');
  const a = pr({ number: 10, headRefName: 'ericb/a', baseRefName: 'ericb/top', mergeStateStatus: 'BLOCKED' });
  const b = pr({ number: 11, headRefName: 'ericb/b', baseRefName: 'ericb/top', mergeStateStatus: 'BLOCKED' });
  const w: World = { open: [a, b, pr({ number: 12, headRefName: 'ericb/c', baseRefName: 'ericb/a', mergeStateStatus: 'BLOCKED' })], merged: [] };
  const f = fakes(w);
  await autoMergeTick(db, f.deps, t0); // live_since; bases remembered
  w.open = [{ ...a, baseRefName: 'dev' }, b, w.open[2]]; // GitHub retargeted #10, not #11 (head branch still there)
  w.merged = [{ number: 9, headRefName: 'ericb/top', baseRefName: 'dev', mergedAt: later(1).toISOString(), author: { login: ERIC } }];
  const r = await autoMergeTick(db, f.deps, later(2));
  assert.deepEqual(r.detected, [9]);
  assert.deepEqual(followups(db).map((x) => x.child_pr), [10, 11]);
  // #11 is retargeted by the board (exactly gh pr edit --base dev); #10 gets its dev merge started
  assert.deepEqual(f.calls.writes, [retargetArgs(11)]);
  assert.deepEqual(f.calls.started.map((s) => s[2]), ['ericb/a']);
  assert.deepEqual(childrenOf(db, 'ericb/top', 9, w.open).map((p) => p.number), [10, 11]);
  // processed once
  const again = await autoMergeTick(db, f.deps, later(3));
  assert.deepEqual(again.detected, []);
});

test('a conflict (exit 10) wakes Engineer with --resolve and posts a notice; exit 12 names the stacked branches; exit 3 retries later', async () => {
  const db = open(':memory:');
  const child = pr({ number: 20, headRefName: 'ericb/kid', baseRefName: 'ericb/top', mergeStateStatus: 'BLOCKED' });
  const w: World = { open: [child], merged: [] };
  const f = fakes(w);
  await autoMergeTick(db, f.deps, t0);
  w.open = [{ ...child, baseRefName: 'dev' }];
  w.merged = [{ number: 19, headRefName: 'ericb/top', baseRefName: 'dev', mergedAt: later(1).toISOString(), author: { login: ERIC } }];
  await autoMergeTick(db, f.deps, later(2));
  const job = JSON.parse(followups(db)[0].job!) as Job;
  f.results.set(job.dir, { rc: 3, out: 'push: held' });
  await autoMergeTick(db, f.deps, later(3));
  assert.equal(followups(db)[0].state, 'pending');
  assert.equal(f.calls.started.length, 1);
  await autoMergeTick(db, f.deps, later(9)); // after FOLLOW_RETRY_MS: started again
  assert.equal(f.calls.started.length, 2);
  const job2 = JSON.parse(followups(db)[0].job!) as Job;
  f.results.set(job2.dir, { rc: 10, out: 'dev-merge: conflict merging origin/dev ...\nResolve it with: dev-merge-loop.sh --resolve ericb/kid\n' });
  await autoMergeTick(db, f.deps, later(10));
  assert.equal(followups(db)[0].state, 'conflict');
  assert.deepEqual(f.calls.woke.map((x) => x.branches), [['ericb/kid']]);
  const n = db.prepare('SELECT text FROM ui_notifications').all() as { text: string }[];
  assert.equal(n.length, 1);
  assert.match(n[0].text, /hit a conflict.*Engineer/);
  assert.deepEqual(carryConflictsOf('x\ncarry-down-conflict: ericb/g1 #31 base ericb/kid\ncarry-down-conflict: ericb/g2 #32 base ericb/kid\ncarry-down-conflict: ericb/g1 #31 base ericb/kid\n'), ['ericb/g1', 'ericb/g2']);
});

test('a conflict wake that did not go out is tried again each pass until delivered', async () => {
  const db = open(':memory:');
  const child = pr({ number: 20, headRefName: 'ericb/kid', baseRefName: 'ericb/top', mergeStateStatus: 'BLOCKED' });
  const w: World = { open: [child], merged: [] };
  const f = fakes(w);
  let deliver = false;
  f.deps.wakeConflict = async (row, branches) => { f.calls.woke.push({ f: row, branches }); return deliver; };
  await autoMergeTick(db, f.deps, t0);
  w.open = [{ ...child, baseRefName: 'dev' }];
  w.merged = [{ number: 19, headRefName: 'ericb/top', baseRefName: 'dev', mergedAt: later(1).toISOString(), author: { login: ERIC } }];
  await autoMergeTick(db, f.deps, later(2));
  f.results.set((JSON.parse(followups(db)[0].job!) as Job).dir, { rc: 12, out: 'carry-down-conflict: ericb/g1 #31 base ericb/kid\n' });
  await autoMergeTick(db, f.deps, later(3));
  assert.equal(followups(db)[0].state, 'carry_conflict');
  assert.match(followups(db)[0].detail!, /^wake_pending/);
  deliver = true;
  await autoMergeTick(db, f.deps, later(4));
  assert.match(followups(db)[0].detail!, /^woken/);
  assert.deepEqual(f.calls.woke.at(-1)!.branches, ['ericb/g1']);
  const before = f.calls.woke.length;
  await autoMergeTick(db, f.deps, later(5));
  assert.equal(f.calls.woke.length, before);
});

test('dry run writes nothing (no GitHub write, no job, no DB row) and reports reasons and pending follow-ups', async () => {
  const db = open(':memory:');
  const f = fakes({ open: [pr(), pr({ number: 2899, headRefName: 'ericb/z', mergeStateStatus: 'BLOCKED', statusCheckRollup: [{ __typename: 'StatusContext', context: 'review-gate', state: 'PENDING' }, { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] })], merged: [] });
  const r = await autoMergeTick(db, { ...f.deps, dryRun: true }, t0);
  assert.deepEqual(f.calls.writes, []);
  assert.deepEqual(f.calls.started, []);
  assert.deepEqual(f.calls.views, []);
  assert.equal((db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE name LIKE 'auto_merge_%'").get() as { c: number }).c, 0);
  const text = dryRunReport(r);
  assert.match(text, /#2682 ericb\/v1\tqualifies: yes/);
  assert.match(text, /#2899 ericb\/z\tqualifies: no \(merge_state:BLOCKED, check_pending:review-gate, required_check_not_success:review-gate\)/);
  assert.match(text, /pending follow-ups: none/);
});

test('a follow-up child no longer open is dropped; the writes switch off holds it (the label alone does not)', async () => {
  const db = open(':memory:');
  const child = pr({ number: 20, headRefName: 'ericb/kid', baseRefName: 'ericb/top', labels: [{ name: 'Not Ready For Tests 🚧' }], mergeStateStatus: 'BLOCKED' });
  const w: World = { open: [child], merged: [] };
  const f = fakes(w);
  await autoMergeTick(db, f.deps, t0);
  w.open = [{ ...child, baseRefName: 'dev' }];
  w.merged = [{ number: 19, headRefName: 'ericb/top', baseRefName: 'dev', mergedAt: later(1).toISOString(), author: { login: ERIC } }];
  setSwitch(false);
  try {
    await autoMergeTick(db, f.deps, later(2));
    assert.equal(f.calls.started.length, 0);
    assert.equal(followups(db)[0].detail, 'held by the GitHub writes switch');
  } finally { setSwitch(true); }
  await autoMergeTick(db, f.deps, later(8));
  assert.equal(f.calls.started.length, 1); // labeled, but based on dev now: worked
  const db2 = open(':memory:');
  const g = fakes({ open: [child], merged: [] });
  await autoMergeTick(db2, g.deps, t0);
  g.deps.gh = (async (args: string[]) => (args[1] === 'list' && args.includes('merged') ? JSON.stringify([{ number: 19, headRefName: 'ericb/top', baseRefName: 'dev', mergedAt: later(1).toISOString(), author: { login: ERIC } }]) : args[1] === 'list' ? '[]' : '{}')) as AutoMergeDeps['gh'];
  await autoMergeTick(db2, g.deps, later(2));
  assert.deepEqual(followups(db2).map((x) => x.state), []); // closed before the merge was seen: no child found
});
