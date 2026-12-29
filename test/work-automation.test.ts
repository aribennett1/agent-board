// Track B gaps (Eric's spec t1254u, Dec 10 2026): Pint-only failures run ops/pint-fix, conflicts run one ordinary merge (a base the head is merely behind is FYI only since Dec 18 2026)
// through dev-merge-loop.sh --merge-one, and QA's after-ready steps (auto-merge, label, tier reviewers) run in code. Fake jobs, fake gh, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { getWork, unownedWork, PUSH_SETTLE_MS, type PrWorkDeps } from '../src/work-ledger.ts';
import { _resetCiPatterns } from '../src/ci-checks.ts';
import type { Job, JobResult, JobRunner } from '../src/work-jobs.ts';
import { planReviewers, requestTierReviewers, afterReady, READY_LABEL } from '../src/pr-ready-steps.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-07T15:00:00.000Z'); // Monday 10 AM ET
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const run = (name: string, conclusion: string | null, id = 111) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${id}/job/9` });
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);

const dir = mkdtempSync(join(tmpdir(), 'work-auto-'));
writeFileSync(join(dir, 'p.json'), JSON.stringify({ platform: ['The runner has received'], real: ['Failed asserting'], categories: { pint: ['Pint\\s+failed'], test: ['Failed asserting'] } }));
process.env.AB_CI_PATTERNS = join(dir, 'p.json');
_resetCiPatterns();

function prData(n: number, o: Json = {}): Json {
  return {
    url: `https://github.com/ROWSHR/rows-backend/pull/${n}`, number: n, headRefOid: o.sha ?? SHA, isDraft: !!o.draft, title: `PR ${n}`, author: { login: 'aribennett1' },
    mergeable: o.mergeable ?? 'MERGEABLE', baseRefName: 'dev', headRefName: `ericb/pr-${n}`, updatedAt: new Date(T0).toISOString(),
    baseRef: { compare: { behindBy: o.behind ?? 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [] } } } }] },
  };
}

/** Fake background runner: records starts; results are set by the test per op. */
function fakeJobs() {
  const started: { op: string; cmd: string; args: string[] }[] = [];
  const results: Record<string, JobResult | 'running'> = {};
  const jobs: JobRunner = {
    start: (op, _id, cmd, args, at, sha) => { started.push({ op, cmd, args }); return { dir: `/fake/${op}/${started.length}`, started_at: at, op, sha } as Job; },
    result: (job) => results[job.op] ?? 'running',
  };
  return { jobs, started, results };
}

function setup(prs: { number: number; takeover?: boolean }[], data: Record<number, Json>, work: PrWorkDeps = {}) {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  const deps = { listPrs: async () => prs.map((p) => ({ repo: 'rows-backend', ...p })), prData: (_r: string, n: number) => data[n] ?? null, work };
  return { db, sent, run: (ms: number) => runPrWatch(db, at(ms), send, deps) };
}
const wakeText = (sent: PrWatchPayload[]) => sent.map((p: Json) => [p.text, ...((p.items ?? []) as Json[]).map((i) => i.ref)].join('\n')).join('\n');

test('gap 1: a Pint-only failure on Eric\'s PR runs ops/pint-fix once, wakes nobody, and resolves when the check passes at the pushed head', async () => {
  const f = fakeJobs();
  const data = { 60: prData(60) };
  const e = setup([{ number: 60 }], data, { failureLog: async () => 'Pint failed on 2 files', jobs: f.jobs });
  await e.run(0);
  data[60] = prData(60, { checks: [run('lint', 'FAILURE')] });
  await e.run(5 * MIN);
  assert.equal(f.started.length, 1);
  assert.match(f.started[0].cmd, /ops\/pint-fix$/);
  assert.deepEqual(f.started[0].args, ['--pr', '60', '--branch', 'ericb/pr-60', '--sha', SHA]);
  const w = getWork(e.db, 'ci:rows-backend/60:lint')!;
  assert.equal(w.owner, 'script');
  assert.equal(w.waiting_on, 'pint_fix');
  await e.run(10 * MIN);
  assert.equal(f.started.length, 1, 'one run per head');
  assert.equal(e.sent.length, 0, 'Engineer is not woken while the script owns it');
  f.results.pint_fix = { rc: 0, out: `ok\npushed ${SHA2} 2\n` };
  await e.run(15 * MIN);
  assert.equal(getWork(e.db, 'ci:rows-backend/60:lint')!.waiting_on, 'pint_fix_pushed');
  data[60] = prData(60, { sha: SHA2, checks: [run('lint', null, 2)] });
  await e.run(20 * MIN);
  data[60] = prData(60, { sha: SHA2, checks: [run('lint', 'SUCCESS', 2)] });
  await e.run(25 * MIN);
  const done = getWork(e.db, 'ci:rows-backend/60:lint')!;
  assert.equal(done.state, 'resolved');
  assert.match(done.evidence!, /passed/);
  assert.equal(e.sent.length, 0);
  assert.deepEqual(unownedWork(e.db, at(25 * MIN)), []);
});

test('gap 1: Pint still failing at the head it pushed goes to Engineer, never a second run', async () => {
  const f = fakeJobs();
  const data = { 61: prData(61) };
  const e = setup([{ number: 61 }], data, { failureLog: async () => 'Pint failed', jobs: f.jobs, lastCall: () => undefined, claudeRunning: () => false });
  await e.run(0);
  data[61] = prData(61, { checks: [run('lint', 'FAILURE')] });
  await e.run(5 * MIN);
  f.results.pint_fix = { rc: 0, out: `pushed ${SHA2} 1` };
  await e.run(10 * MIN);
  data[61] = prData(61, { sha: SHA2, checks: [run('lint', 'FAILURE', 3)] });
  await e.run(15 * MIN);
  assert.equal(f.started.length, 1);
  const w = getWork(e.db, 'ci:rows-backend/61:lint')!;
  assert.equal(w.owner, 'Engineer');
  assert.equal(JSON.parse(w.detail!).pint_fix_failed, 'Pint still fails at the head it pushed');
  assert.match(wakeText(e.sent), /rows-backend#61 failed check "lint" at bbbbbbb/, 'Engineer is woken for the new head');
});

test('gap 1: a failing pint-fix run (Pint changed nothing) goes to Engineer with the reason; a mixed failure is Engineer\'s from the start', async () => {
  const f = fakeJobs();
  const data = { 62: prData(62), 63: prData(63) };
  const logs: Record<string, string> = { '1': 'Pint failed', '2': 'Pint failed', '3': 'Failed asserting that false is true' };
  const e = setup([{ number: 62 }, { number: 63 }], data, { failureLog: async (u) => logs[/runs\/(\d+)/.exec(u)![1]], jobs: f.jobs, lastCall: () => undefined, claudeRunning: () => false });
  await e.run(0);
  data[62] = prData(62, { checks: [run('lint', 'FAILURE', 1)] });
  data[63] = prData(63, { checks: [run('lint', 'FAILURE', 2), run('test', 'FAILURE', 3)] });
  await e.run(5 * MIN);
  assert.equal(f.started.length, 1, 'only the Pint-only PR runs the script');
  assert.match(wakeText(e.sent), /rows-backend#63 failed check "lint"/);
  f.results.pint_fix = { rc: 5, out: 'pint-fix: Pint changed nothing' };
  await e.run(16 * MIN);
  assert.match(wakeText(e.sent), /#62 failed check "lint".*Pint changed nothing/);
  assert.equal(f.started.length, 1);
});

test('gap 1: a takeover PR (not aribennett1) never runs pint-fix', async () => {
  const f = fakeJobs();
  const data = { 64: prData(64) };
  const e = setup([{ number: 64, takeover: true }], data, { failureLog: async () => 'Pint failed', jobs: f.jobs });
  await e.run(0);
  data[64] = prData(64, { checks: [run('lint', 'FAILURE')] });
  await e.run(5 * MIN);
  assert.equal(f.started.length, 0);
});

test('gap 2: a conflict runs dev-merge-loop.sh --merge-one; a clean push resolves it from GitHub; a real conflict wakes Engineer with --resolve', async () => {
  const f = fakeJobs();
  const data = { 70: prData(70), 71: prData(71) };
  const e = setup([{ number: 70 }, { number: 71 }], data, { jobs: f.jobs, lastCall: () => undefined, claudeRunning: () => false });
  await e.run(0);
  data[70] = prData(70, { mergeable: 'CONFLICTING', behind: 2 });
  await e.run(5 * MIN);
  assert.deepEqual(f.started.map((s) => s.args), [['--merge-one', 'ericb/pr-70']]);
  assert.match(f.started[0].cmd, /dev-merge-loop\.sh$/);
  assert.equal(getWork(e.db, 'conflict:rows-backend/70')!.waiting_on, 'merge_attempt');
  assert.equal(e.sent.length, 0, 'no Engineer wake while the merge runs');
  f.results.merge = { rc: 0, out: 'ericb/pr-70: pushed ' + SHA2 };
  await e.run(10 * MIN);
  assert.equal(getWork(e.db, 'conflict:rows-backend/70')!.waiting_on, 'merge_pushed');
  data[70] = prData(70, { sha: SHA2 });
  await e.run(15 * MIN);
  assert.equal(getWork(e.db, 'conflict:rows-backend/70')!.state, 'resolved');
  assert.equal(e.sent.length, 0);

  data[71] = prData(71, { mergeable: 'CONFLICTING', behind: 2 });
  await e.run(20 * MIN);
  f.results.merge = { rc: 10, out: 'ericb/pr-71: conflict app/X.php' };
  await e.run(31 * MIN);
  assert.equal(f.started.length, 2);
  assert.match(wakeText(e.sent), /real merge conflict.*dev-merge-loop\.sh --resolve ericb\/pr-71/);
  assert.equal(getWork(e.db, 'conflict:rows-backend/71')!.owner, 'Engineer');
  await e.run(45 * MIN);
  assert.equal(f.started.length, 2, 'no second attempt at the same head');
});

test('merge-one exit 11 (no conflict, nothing pushed): concluded without waking Engineer, waits on GitHub, never retried at that head, resolves from GitHub', async () => {
  const f = fakeJobs();
  const data = { 75: prData(75) };
  const e = setup([{ number: 75 }], data, { jobs: f.jobs, lastCall: () => undefined, claudeRunning: () => false });
  await e.run(0);
  data[75] = prData(75, { mergeable: 'CONFLICTING', behind: 2 });
  await e.run(5 * MIN);
  assert.deepEqual(f.started.map((s) => s.args), [['--merge-one', 'ericb/pr-75']]);
  f.results.merge = { rc: 11, out: 'ericb/pr-75: clean (no conflict), nothing merged or pushed' };
  await e.run(10 * MIN);
  let w = getWork(e.db, 'conflict:rows-backend/75')!;
  assert.equal(w.owner, 'script');
  assert.equal(w.state, 'waiting');
  assert.equal(w.waiting_on, 'merge_no_conflict');
  assert.equal(JSON.parse(w.detail!).merge_concluded.rc, 11);
  // GitHub still shows the conflict at the same head, well past the push-settle window: no retry, no wake
  await e.run(10 * MIN + PUSH_SETTLE_MS + 5 * MIN);
  await e.run(10 * MIN + 3 * PUSH_SETTLE_MS);
  assert.equal(f.started.length, 1, 'no second merge-one at the same head');
  assert.equal(e.sent.length, 0, 'exit 11 never wakes Engineer');
  w = getWork(e.db, 'conflict:rows-backend/75')!;
  assert.equal(w.owner, 'script');
  assert.equal(w.waiting_on, 'merge_no_conflict');
  data[75] = prData(75);
  await e.run(10 * MIN + 3 * PUSH_SETTLE_MS + 5 * MIN);
  assert.equal(getWork(e.db, 'conflict:rows-backend/75')!.state, 'resolved');
  assert.equal(e.sent.length, 0);
});

test('behind base is FYI only (Eric, Dec 18 2026 9:20 AM ET): the board never merges dev in just because a PR is behind, and wakes nobody', async () => {
  const f = fakeJobs();
  const data = { 72: prData(72, { behind: 3, checks: [run('test', null)] }) };
  const e = setup([{ number: 72 }], data, { jobs: f.jobs });
  await e.run(0);
  data[72] = prData(72, { behind: 3, checks: [run('test', 'SUCCESS')] });
  await e.run(10 * MIN);
  await e.run(2 * 24 * 60 * MIN);
  assert.equal(f.started.filter((s) => s.op === 'merge').length, 0, 'no merge-one for a head merely behind its base');
  const w = getWork(e.db, 'behind:rows-backend/72')!;
  assert.equal(w.owner, 'script');
  assert.equal(w.waiting_on, 'behind_fyi');
  assert.equal(e.sent.length, 0, 'behind never wakes Engineer');
  data[72] = prData(72, { sha: SHA2, behind: 4, checks: [run('test', 'SUCCESS')] });
  await e.run(3 * 24 * 60 * MIN);
  assert.equal(f.started.filter((s) => s.op === 'merge').length, 0, 'a new head that is behind is not merged either');
  assert.equal(e.sent.length, 0);
  data[72] = prData(72, { sha: SHA2, behind: 0, checks: [run('test', 'SUCCESS')] });
  await e.run(3 * 24 * 60 * MIN + 5 * MIN);
  assert.equal(getWork(e.db, 'behind:rows-backend/72')!.state, 'resolved');
});

test('behind base that turns into a conflict is still handled as a conflict: merge-one runs, a real conflict goes to Engineer with --resolve', async () => {
  const f = fakeJobs();
  const data = { 73: prData(73, { behind: 3, checks: [run('test', 'SUCCESS')] }) };
  const e = setup([{ number: 73 }], data, { jobs: f.jobs });
  await e.run(0);
  assert.equal(f.started.filter((s) => s.op === 'merge').length, 0);
  data[73] = prData(73, { behind: 3, mergeable: 'CONFLICTING', checks: [run('test', 'SUCCESS')] });
  await e.run(5 * MIN);
  assert.deepEqual(f.started.filter((s) => s.op === 'merge').map((s) => s.args), [['--merge-one', 'ericb/pr-73']]);
});

test('gap 3: marking a draft ready turns on auto-merge and the label, then requests tier reviewers once the gate labels the tier', async () => {
  const qa = [{ sha: 'aaaaaaa', verdict: 'approve' }];
  const calls: string[] = [];
  let tierReady = false;
  const data = { 80: prData(80, { draft: true, checks: [run('test', 'SUCCESS')] }) };
  const e = setup([{ number: 80 }], data, {
    markReady: async () => (calls.push('ready'), true), qaRecords: () => qa,
    afterReady: async () => (calls.push('auto-merge+label'), { autoMerge: true, label: true }),
    requestReviewers: async () => (calls.push('reviewers'), tierReady ? { done: true, requested: true, tier: 2, need: 2, have: [], add: ['vladutdb', 'abucurows'], reason: 'requesting' } : { done: false, requested: false, tier: null, need: 0, have: [], add: [], reason: 'no_tier_label' }),
  });
  await e.run(0); // seeding pass: quiet
  await e.run(1 * MIN);
  assert.deepEqual(calls.slice(0, 2), ['ready', 'auto-merge+label']);
  assert.equal(getWork(e.db, 'ready:rows-backend/80')!.waiting_on, 'review_tier');
  data[80] = prData(80, { checks: [run('test', 'SUCCESS')] });
  await e.run(5 * MIN);
  assert.equal(getWork(e.db, 'ready:rows-backend/80')!.state, 'waiting');
  tierReady = true;
  await e.run(10 * MIN);
  const w = getWork(e.db, 'ready:rows-backend/80')!;
  assert.equal(w.state, 'resolved');
  assert.match(w.evidence!, /tier 2 needs 2.*requested vladutdb, abucurows/);
  await e.run(15 * MIN);
  const n = calls.filter((c) => c === 'reviewers').length;
  await e.run(20 * MIN);
  assert.equal(calls.filter((c) => c === 'reviewers').length, n, 'no reviewer calls after it resolved');
});

test('planReviewers: tier N asks for exactly N, counts people already asked or approved, always includes a required approver, swaps the author', () => {
  const cfg = { tiers: { '1': { human_approvals: 1, required_approvers: [] }, '3': { human_approvals: 3, required_approvers: ['zedatrix'], author_fallback_approvers: { zedatrix: 'allenmabraham' } } } };
  const pr = (labels: string[], asked: string[] = [], approved: string[] = [], author = 'aribennett1') => ({ author: { login: author }, labels: labels.map((name) => ({ name })), reviewRequests: asked.map((login) => ({ login })), latestReviews: approved.map((login) => ({ author: { login }, state: 'APPROVED' })) });
  const first = () => 0;
  assert.equal(planReviewers(pr([]), cfg).reason, 'no_tier_label');
  assert.deepEqual(planReviewers(pr(['review-tier:1']), cfg, first).add, ['alexmglover']);
  const t3 = planReviewers(pr(['review-tier:3'], ['zedatrix']), cfg, first);
  assert.deepEqual(t3.add, ['alexmglover', 'joelsaxton1'], 'the gate already asked zedatrix: two more, never more');
  assert.deepEqual(planReviewers(pr(['review-tier:3'], ['vladutdb'], ['abucurows']), cfg, first).add, ['zedatrix'], 'one asked + one approved + the required one = 3');
  assert.deepEqual(planReviewers(pr(['review-tier:3'], ['vladutdb']), cfg, first).add, ['zedatrix', 'alexmglover']);
  assert.deepEqual(planReviewers(pr(['review-tier:3'], ['vladutdb', 'abucurows', 'alexmglover']), cfg, first).add, ['zedatrix'], 'required approver even when N is met');
  assert.deepEqual(planReviewers(pr(['review-tier:3'], [], [], 'zedatrix'), cfg, first).add, ['allenmabraham', 'alexmglover', 'joelsaxton1'], 'author swapped for the fallback');
  assert.deepEqual(planReviewers(pr(['review-tier:0']), { tiers: { '0': { human_approvals: 0 } } }).add, []);
});

test('afterReady and requestTierReviewers use gh pr merge --auto --squash, the label, the base\'s gate config and --add-reviewer', async () => {
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ author: { login: 'aribennett1' }, labels: [{ name: 'review-tier:2' }], reviewRequests: [], latestReviews: [], baseRefName: 'dev', state: 'OPEN', isDraft: false });
    if (args[0] === 'api') return JSON.stringify({ tiers: { '2': { human_approvals: 2, required_approvers: [] } } });
    return '';
  };
  assert.deepEqual(await afterReady('rows-backend', 90, gh), { autoMerge: true, label: true });
  assert.deepEqual(calls[0], ['pr', 'merge', '90', '--repo', 'ROWSHR/rows-backend', '--auto', '--squash']);
  assert.deepEqual(calls[1], ['pr', 'edit', '90', '--repo', 'ROWSHR/rows-backend', '--add-label', READY_LABEL]);
  const r = await requestTierReviewers('rows-backend', 90, gh, () => 0);
  assert.equal(r.done, true);
  assert.match(calls.find((c) => c[0] === 'api')![1], /contents\/\.github\/review-gate\/config\.json\?ref=dev$/);
  assert.deepEqual(calls.at(-1), ['pr', 'edit', '90', '--repo', 'ROWSHR/rows-backend', '--add-reviewer', 'alexmglover,joelsaxton1']);
});

import { devMergeExit } from '../src/dev-merge.ts';
test('dev-merge --only exit codes: 0 pushed or up to date, 10 conflict, 11 clean probe, 1 anything else', () => {
  assert.equal(devMergeExit('pushed'), 0);
  assert.equal(devMergeExit('up_to_date'), 0);
  assert.equal(devMergeExit('conflict'), 10);
  assert.equal(devMergeExit('clean'), 11);
  for (const s of ['check_failed', 'push_failed', 'skipped', 'error', undefined] as const) assert.equal(devMergeExit(s), 1);
});

test('one script run box-wide: a second conflict waits (merge_queued) until the first merge finishes', async () => {
  const f = fakeJobs();
  const data = { 73: prData(73), 74: prData(74) };
  const e = setup([{ number: 73 }, { number: 74 }], data, { jobs: f.jobs });
  await e.run(0);
  data[73] = prData(73, { mergeable: 'CONFLICTING', behind: 2 });
  data[74] = prData(74, { mergeable: 'CONFLICTING', behind: 2 });
  await e.run(5 * MIN);
  assert.equal(f.started.length, 1);
  assert.equal(getWork(e.db, 'conflict:rows-backend/74')!.waiting_on, 'merge_queued');
  f.results.merge = { rc: 0, out: 'pushed' };
  data[73] = prData(73, { sha: SHA2 });
  await e.run(10 * MIN);
  assert.equal(getWork(e.db, 'conflict:rows-backend/73')!.state, 'resolved');
  await e.run(11 * MIN);
  assert.deepEqual(f.started.map((s) => s.args[1]), ['ericb/pr-73', 'ericb/pr-74']);
});
