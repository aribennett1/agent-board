import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { openWork } from '../src/work-ledger.ts';
import { cancelNotDevTests, TEST_WORKFLOW, type ActionsRun } from '../src/not-dev-ci.ts';
import { _resetCiPatterns } from '../src/ci-checks.ts';

// GB-353 (Eric, Dec 31 2026 10:48 AM ET): the board cancels the test runs of any of Eric's PRs that is eligible for "Not Ready For Tests" (not based on dev),
// labeled or not, and adds the label when it is missing. rows-backend#2943: base alexb/rows-7112-remaining-bank-activity-types, Laravel Tests run 52992879135.
type Json = Record<string, any>;
const T0 = Date.parse('2026-12-31T15:43:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const LABEL = 'Not Ready For Tests 🚧';
const STACK = 'alexb/rows-7112-remaining-bank-activity-types';

const dir = mkdtempSync(join(tmpdir(), 'not-dev-ci-'));
const patterns = join(dir, 'ci-patterns.json');
writeFileSync(patterns, JSON.stringify({ platform: ['The runner has received'], real: ['Failed asserting'], categories: {} }));
process.env.AB_CI_PATTERNS = patterns;
_resetCiPatterns();

const check = (name: string, run: number, status: string, conclusion: string | null = null, startedAt = new Date(T0).toISOString()) =>
  ({ __typename: 'CheckRun', name, status, conclusion, startedAt, detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${run}/job/${run}1` });

function prData(n: number, o: Json = {}): Json {
  return {
    url: 'https://github.com/ROWSHR/rows-backend/pull/' + n, number: n, headRefOid: o.sha ?? 'a'.repeat(40), isDraft: !!o.draft, title: 'PR ' + n, author: { login: o.author ?? 'aribennett1' },
    labels: { nodes: (o.labels ?? []).map((name: string) => ({ name })) }, mergeable: 'MERGEABLE', baseRefName: o.base ?? STACK, headRefName: o.branch ?? 'ericb/pr-' + n,
    updatedAt: new Date(T0).toISOString(), baseRef: { compare: { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: o.rollup ?? 'PENDING', contexts: { nodes: o.checks ?? [] } } } }] },
  };
}
const ghRun = (id: number, workflowName: string, o: Partial<ActionsRun> = {}): ActionsRun =>
  ({ databaseId: id, workflowName, status: 'in_progress', event: 'pull_request', headBranch: 'ericb/pr-2943', headSha: 'a'.repeat(40), ...o });

/** A pr-watch harness: the PR data, GitHub's run list and open-PR list are all in memory; every gh read and write is recorded. */
function setup(data: Record<number, Json>, o: { runs?: ActionsRun[]; writesOn?: boolean } = {}) {
  const db = open(':memory:');
  const state = { runs: o.runs ?? [], writesOn: o.writesOn ?? true, fresh: null as Json[] | null };
  const calls: string[] = [], cancelled: string[] = [], labeled: number[] = [], reran: string[] = [], sent: PrWatchPayload[] = [], lines: string[] = [];
  const gh = async (args: string[]) => {
    calls.push(args.slice(0, 2).join(' '));
    if (args[0] === 'run') return JSON.stringify(state.runs.filter((r) => r.headSha === args[args.indexOf('--commit') + 1]));
    const branch = args[args.indexOf('--head') + 1];
    return JSON.stringify(state.fresh ?? Object.values(data).filter((d) => d.headRefName === branch).map((d) => ({ number: d.number, baseRefName: d.baseRefName, headRefOid: d.headRefOid, author: d.author })));
  };
  const deps = {
    listPrs: async () => Object.keys(data).map((n) => ({ repo: 'rows-backend', number: Number(n) })), prData: (_r: string, n: number) => data[n] ?? null,
    work: {
      failureLog: async () => 'Failed asserting that false is true.', rerun: async () => true, lastCall: () => null, grokSend: async () => true,
      rerunRun: async (_r: string, id: string) => (reran.push(id), true), addLabel: async (_r: string, n: number) => (labeled.push(n), true), unlabel: async () => true,
      jobs: { start: () => null, result: () => 'running' },
      notDevCi: {
        gh, writesOn: () => state.writesOn, log: (l: string) => lines.push(l),
        cancel: async (_r: string, id: string) => {
          cancelled.push(id);
          for (const r of state.runs) if (String(r.databaseId) === id) r.status = 'completed';
          return true;
        },
      },
    },
  };
  const log = console.log;
  return {
    db, state, calls, cancelled, labeled, reran, sent, lines,
    run: async (ms: number) => { console.log = () => {}; try { return await runPrWatch(db, at(ms), async (p: PrWatchPayload) => (sent.push(p), true), deps as any); } finally { console.log = log; } },
  };
}

test('TEST_WORKFLOW: the rows-backend test workflows, never Review Gate, Release Gate or Assign requested reviewers', () => {
  for (const w of ['Laravel Tests', 'Playwright Tests', 'Flaky Test Check', 'Profile Tests', 'Demo Seeder Test', 'Payroll Acceptance', 'Breaking API Check', 'Breaking API Check Tests', 'Review Gate Tests', 'Release Train Tests']) assert.ok(TEST_WORKFLOW.test(w), w);
  for (const w of ['Review Gate', 'Release Gate', 'Release Train', 'Assign requested reviewers', 'Hotfix sibling proof', 'Node Version Guard', 'msodbcsql18 Pin Check', 'Publish CI PHP PDF Image', 'Cursor Bugbot']) assert.ok(!TEST_WORKFLOW.test(w), w);
});

test('an eligible PR without the label: label added and its test runs cancelled; Review Gate, reviewers, Bugbot and finished runs untouched; nobody woken', async () => {
  const data = { 2943: prData(2943, { draft: true, checks: [check('test', 52992879135, 'IN_PROGRESS'), check('Cursor Bugbot', 9, 'IN_PROGRESS')] }) };
  const e = setup(data, { runs: [ghRun(52992879135, 'Laravel Tests'), ghRun(52992879110, 'Playwright Tests', { status: 'queued' }), ghRun(52992879301, 'Review Gate', { event: 'pull_request_target' }),
    ghRun(3, 'Assign requested reviewers'), ghRun(4, 'Flaky Test Check', { status: 'completed' }), ghRun(5, 'Laravel Tests', { headBranch: 'someone/else' }),
    ghRun(6, 'Playwright Tests', { event: 'workflow_dispatch', status: 'queued' }), ghRun(7, 'Laravel Tests', { event: 'push' }), ghRun(8, 'Laravel Tests', { event: 'workflow_dispatch', headBranch: 'dev' })] });
  await e.run(0);
  assert.deepEqual(e.labeled, [2943]);
  assert.deepEqual(e.cancelled, ['52992879135', '52992879110', '6'], 'a test run started by hand on the PR\'s head too; never a push run or one on dev');
  assert.deepEqual(e.calls, ['run list', 'pr list']);
  assert.ok(e.lines.some((l) => /cancelled run 52992879135 \(Laravel Tests\) on rows-backend#2943: base alexb\/rows-7112/.test(l)));
  assert.equal(e.sent.length, 0);
  assert.equal(openWork(e.db, { pr: 'rows-backend#2943' }).length, 0);
  // The next pass: GitHub shows the runs cancelled. Nothing is cancelled twice, no failed check is recorded, nobody is woken.
  data[2943] = prData(2943, { draft: true, labels: [LABEL], checks: [check('test', 52992879135, 'COMPLETED', 'CANCELLED'), check('Cursor Bugbot', 9, 'COMPLETED', 'SUCCESS')] });
  await e.run(2 * MIN);
  assert.equal(e.cancelled.length, 3);
  assert.equal(e.sent.length, 0);
  assert.equal(openWork(e.db, { pr: 'rows-backend#2943' }).length, 0);
});

test('an eligible PR that already has the label: runs cancelled, no label edit', async () => {
  const e = setup({ 2943: prData(2943, { labels: [LABEL], checks: [check('test', 1, 'QUEUED')] }) }, { runs: [ghRun(1, 'Laravel Tests', { status: 'queued' })] });
  await e.run(0);
  assert.deepEqual(e.cancelled, ['1']);
  assert.deepEqual(e.labeled, []);
});

test('PRs based on dev (draft or not) and other authors\' PRs: no gh call, nothing cancelled', async () => {
  const checks = [check('test', 1, 'IN_PROGRESS')];
  const e = setup({ 10: prData(10, { base: 'dev', checks }), 11: prData(11, { base: 'dev', draft: true, checks }), 12: prData(12, { author: 'alexbucur', checks }) },
    { runs: [ghRun(1, 'Laravel Tests', { headBranch: 'ericb/pr-10' }), ghRun(1, 'Laravel Tests', { headBranch: 'ericb/pr-11' }), ghRun(1, 'Laravel Tests', { headBranch: 'ericb/pr-12' })] });
  await e.run(0);
  assert.deepEqual(e.calls, []);
  assert.deepEqual(e.cancelled, []);
});

test('later passes: a rerun or a run that appears late is cancelled; a quiet head is not probed after 10 minutes; a new push is probed again', async () => {
  const data = { 2943: prData(2943, { labels: [LABEL] }) };
  const e = setup(data);
  await e.run(0); // new head, no runs listed yet (a run waiting on its concurrency group shows no check run)
  assert.deepEqual(e.calls, ['run list']);
  e.state.runs.push(ghRun(7, 'Laravel Tests', { status: 'pending' }));
  await e.run(3 * MIN); // still inside the new-head window: found and cancelled with no check run in the data
  assert.deepEqual(e.cancelled, ['7']);
  e.calls.length = 0;
  await e.run(12 * MIN); // quiet head, window over: no GitHub call at all
  assert.deepEqual(e.calls, []);
  // Someone reruns the run: its new attempt shows in the PR data and is cancelled again.
  e.state.runs[0].status = 'queued';
  data[2943] = prData(2943, { labels: [LABEL], checks: [check('test', 7, 'COMPLETED', 'CANCELLED'), check('test', 7, 'QUEUED', null, new Date(T0 + 13 * MIN).toISOString())] });
  await e.run(14 * MIN);
  assert.deepEqual(e.cancelled, ['7', '7']);
  // A new push: a new head is probed again, its run cancelled.
  e.calls.length = 0;
  data[2943] = prData(2943, { labels: [LABEL], sha: 'b'.repeat(40) });
  e.state.runs.push(ghRun(8, 'Playwright Tests', { headSha: 'b'.repeat(40), status: 'queued' }));
  await e.run(20 * MIN);
  assert.deepEqual(e.cancelled, ['7', '7', '8']);
});

test('only completed runs: nothing to cancel, no PR re-read', async () => {
  const e = setup({ 2943: prData(2943, { labels: [LABEL], checks: [check('Cursor Bugbot', 9, 'IN_PROGRESS')] }) }, { runs: [ghRun(1, 'Laravel Tests', { status: 'completed' })] });
  await e.run(0);
  assert.deepEqual(e.calls, ['run list']);
  assert.deepEqual(e.cancelled, []);
});

test('fresh state wins: retargeted to dev, head moved, or another open PR on the branch is based on dev', async () => {
  for (const [fresh, why] of [
    [[{ number: 2943, baseRefName: 'dev', headRefOid: 'a'.repeat(40) }], /based on dev now/],
    [[{ number: 2943, baseRefName: STACK, headRefOid: 'c'.repeat(40) }], /head moved/],
    [[{ number: 2943, baseRefName: STACK, headRefOid: 'a'.repeat(40) }, { number: 2950, baseRefName: 'dev', headRefOid: 'a'.repeat(40) }], /#2950 on ericb\/pr-2943 is based on dev/],
    [[], /no longer open/],
  ] as [Json[], RegExp][]) {
    const e = setup({ 2943: prData(2943, { labels: [LABEL], checks: [check('test', 1, 'IN_PROGRESS')] }) }, { runs: [ghRun(1, 'Laravel Tests')] });
    e.state.fresh = fresh;
    await e.run(0);
    assert.deepEqual(e.cancelled, []);
    assert.ok(e.lines.some((l) => why.test(l)), e.lines.join('\n'));
  }
});

test('GitHub writes off: nothing is read or cancelled (gh-guard would hold the cancel)', async () => {
  const e = setup({ 2943: prData(2943, { labels: [LABEL], checks: [check('test', 1, 'IN_PROGRESS')] }) }, { runs: [ghRun(1, 'Laravel Tests')], writesOn: false });
  await e.run(0);
  assert.deepEqual(e.calls, []);
  assert.deepEqual(e.cancelled, []);
  // The default reads the switch file: GITHUB_WRITES=off there stops it too.
  const file = join(dir, 'github-writes.env');
  writeFileSync(file, 'GITHUB_WRITES=off\n');
  const prev = process.env.AB_GITHUB_WRITES_FILE;
  process.env.AB_GITHUB_WRITES_FILE = file;
  try {
    const calls: string[] = [];
    const out = await cancelNotDevTests(open(':memory:'), { repo: 'rows-backend', number: 2943 }, prData(2943, { checks: [check('test', 1, 'IN_PROGRESS')] }), at(0),
      { gh: async (a) => (calls.push(a.join(' ')), '[]'), cancel: async () => true });
    assert.deepEqual([out, calls], [[], []]);
  } finally { if (prev === undefined) delete process.env.AB_GITHUB_WRITES_FILE; else process.env.AB_GITHUB_WRITES_FILE = prev; }
});

test('the default cancel is `gh run cancel <id> --repo ROWSHR/<repo>` with GH_GUARD_PR=<the PR> (gh-guard verifies the run against that PR)', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'not-dev-ci-gh-'));
  const log = join(bin, 'calls.log');
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nif [ "$1" = run ] && [ "$2" = cancel ]; then echo "guard=[\${GH_GUARD_PR:-}] $*" >> '${log}'; exit 0; fi\necho '[]'\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = bin + ':' + prevPath;
  try {
    const fresh = [{ number: 2943, baseRefName: STACK, headRefOid: 'a'.repeat(40) }];
    const out = await cancelNotDevTests(open(':memory:'), { repo: 'rows-backend', number: 2943 }, prData(2943, { checks: [check('test', 52992879135, 'IN_PROGRESS')] }), at(0), {
      writesOn: () => true, log: () => {},
      gh: async (a) => JSON.stringify(a[0] === 'run' ? [ghRun(52992879135, 'Laravel Tests')] : fresh),
    });
    assert.deepEqual(out, ['52992879135']);
    const line = readFileSync(log, 'utf8').trim();
    assert.equal(line, 'guard=[2943] run cancel 52992879135 --repo ROWSHR/rows-backend');
  } finally { process.env.PATH = prevPath; }
});

test('dry run: lists what it would cancel, cancels nothing and writes no state', async () => {
  const db = open(':memory:');
  const lines: string[] = [], cancels: string[] = [];
  const fresh = [{ number: 2943, baseRefName: STACK, headRefOid: 'a'.repeat(40) }];
  const out = await cancelNotDevTests(db, { repo: 'rows-backend', number: 2943 }, prData(2943, { checks: [check('test', 1, 'IN_PROGRESS')] }), at(0), {
    dryRun: true, writesOn: () => false, log: (l) => lines.push(l), cancel: async (_r, id) => (cancels.push(id), true),
    gh: async (a) => JSON.stringify(a[0] === 'run' ? [ghRun(1, 'Laravel Tests'), ghRun(2, 'Review Gate', { event: 'pull_request_target' })] : fresh),
  });
  assert.deepEqual(out, ['1']);
  assert.deepEqual(cancels, []);
  assert.match(lines.join('\n'), /would cancel run 1 \(Laravel Tests, in_progress\)/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pr_watch_meta WHERE key LIKE 'not_dev_ci:%'").get()!.n, 0);
});

test('retargeted to dev: the runs the board cancelled are no failure and no wake; they are rerun once, then read as usual', async () => {
  const data = { 2943: prData(2943, { labels: [LABEL], checks: [check('test', 1, 'IN_PROGRESS'), check('pint', 2, 'COMPLETED', 'SUCCESS')] }) };
  const e = setup(data, { runs: [ghRun(1, 'Laravel Tests')] });
  await e.run(0);
  assert.deepEqual(e.cancelled, ['1']);
  // Retargeted to dev at the same head: GitHub still shows run 1's attempt CANCELLED (a base change starts no pull_request run).
  data[2943] = prData(2943, { base: 'dev', rollup: 'FAILURE', checks: [check('test', 1, 'COMPLETED', 'CANCELLED'), check('pint', 2, 'COMPLETED', 'SUCCESS')] });
  await e.run(3 * MIN);
  assert.deepEqual(e.reran, ['1']);
  assert.equal(e.sent.length, 0, 'no Engineer wake for the board\'s own cancel');
  assert.deepEqual(openWork(e.db, { pr: 'rows-backend#2943' }).filter((w) => w.kind === 'failed_check' || w.kind === 'infra_check'), []);
  assert.equal(e.cancelled.length, 1, 'a PR based on dev is never cancelled');
  await e.run(6 * MIN);
  assert.deepEqual(e.reran, ['1'], 'rerun once');
  // The rerun's attempt fails for real: that is a failure like any other.
  data[2943] = prData(2943, { base: 'dev', rollup: 'FAILURE', checks: [check('test', 1, 'COMPLETED', 'CANCELLED'), check('test', 1, 'COMPLETED', 'FAILURE', new Date(T0 + 7 * MIN).toISOString()), check('pint', 2, 'COMPLETED', 'SUCCESS')] });
  await e.run(9 * MIN);
  assert.ok(openWork(e.db, { pr: 'rows-backend#2943' }).some((w) => w.kind === 'failed_check'));
});
