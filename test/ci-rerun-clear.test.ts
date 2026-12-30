// Board idea 113 (Eric via QA, Dec 30 2026 ~1:59 PM ET): Eric's draft rows-backend#2897 kept `ci:rows-backend/2897:test waiting ci_running` and
// `draft:rows-backend/2897 waiting prereq:checks_running` after the board's rerun of `test` went green, and `ab gh-refresh` did not clear them.
// The rerun keeps the Actions run id (52795815844) and gives the job a new id, so GitHub's rollup can list the first attempt next to the rerun.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { getWork, observeWork, setWork, settleStaleChecks, workDue, type PrWorkDeps } from '../src/work-ledger.ts';
import { _resetCiPatterns } from '../src/ci-checks.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-30T17:00:00.000Z'); // Wednesday 12:00 PM ET, QA's pass at ffa5990
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const SHA = 'ffa59906244526bdaa2e306adea87dc570289a16';
const RUN = 52795815844;
const N = 2897;
/** One attempt of `test` in run RUN: the first attempt is job 163420507389, the rerun a new job id, started later. */
const attempt = (conclusion: string | null, job: number, startedMs: number) => ({ __typename: 'CheckRun', name: 'test', status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion,
  startedAt: new Date(T0 + startedMs).toISOString(), detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${RUN}/job/${job}` });
const green = (name: string) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: new Date(T0).toISOString(), detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/1/job/${name.length}` });
const FIRST = 163420507389, RERUN = 163420599999;

const dir = mkdtempSync(join(tmpdir(), 'ci-rerun-clear-'));
writeFileSync(join(dir, 'p.json'), JSON.stringify({ platform: ["The action '[^']*' has timed out after \\d+ minutes"], real: ['Failed asserting'], categories: {} }));
process.env.AB_CI_PATTERNS = join(dir, 'p.json');
_resetCiPatterns();

function prData(checks: Json[], o: Json = {}): Json {
  return {
    url: `https://github.com/ROWSHR/rows-backend/pull/${N}`, number: N, headRefOid: o.sha ?? SHA, isDraft: o.draft ?? true, title: 'Lunch minimum before rounding', author: { login: 'aribennett1' },
    mergeable: 'MERGEABLE', baseRefName: 'dev', headRefName: 'ericb/ROWS-7156-lunch-minimum', updatedAt: new Date(T0).toISOString(),
    baseRef: { compare: { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [green('lint'), green('phpstan'), ...checks] } } } }] },
  };
}

function setup(data: { current: Json }) {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const marked: number[] = [];
  const reruns: string[] = [];
  const work: PrWorkDeps = {
    failureLog: async () => "##[error]The action 'Run tests' has timed out after 20 minutes.",
    rerun: async (a) => (reruns.push(a.runId), true),
    rerunRun: async (_repo, runId) => (reruns.push(`run:${runId}`), true),
    markReady: async (_repo, n) => (marked.push(n), true),
    afterReady: async () => ({ autoMerge: true, label: true }),
    qaRecords: () => [{ sha: SHA, verdict: 'approve' }],
    lastCall: () => undefined, claudeRunning: () => false,
  };
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: N }], prData: () => data.current, work };
  return { db, sent, marked, reruns, run: (ms: number) => runPrWatch(db, at(ms), async (p: PrWatchPayload) => (sent.push(p), true), deps) };
}

test('2897 shape: the rerun attempt passes while GitHub still lists the failed first attempt: pr-watch clears ci:<pr>:test and marks the QA-passed draft ready', async () => {
  const data = { current: prData([attempt(null, FIRST, 0)]) };
  const e = setup(data);
  await e.run(0);
  assert.equal(getWork(e.db, `draft:rows-backend/${N}`)!.waiting_on, 'prereq:checks_running');
  data.current = prData([attempt('FAILURE', FIRST, 0)]);
  await e.run(29 * MIN);
  const ci = `ci:rows-backend/${N}:test`;
  assert.deepEqual(e.reruns, [String(RUN)], 'the timed-out job is an infra failure: the board reruns its run once');
  assert.equal(getWork(e.db, ci)!.waiting_on, 'infra_rerun');
  // The rerun is running: the rollup lists the failed first attempt next to it (same run id, new job id).
  data.current = prData([attempt('FAILURE', FIRST, 0), attempt(null, RERUN, 29 * MIN + 40_000)]);
  await e.run(32 * MIN);
  assert.equal(getWork(e.db, ci)!.waiting_on, 'ci_running', 'the newest attempt is running: no escalation for the old failure');
  assert.equal(getWork(e.db, `draft:rows-backend/${N}`)!.waiting_on, 'prereq:checks_running');
  // The rerun went green 22m46s later; the first attempt is still listed as FAILURE.
  data.current = prData([attempt('FAILURE', FIRST, 0), attempt('SUCCESS', RERUN, 29 * MIN + 40_000)]);
  await e.run(53 * MIN);
  const done = getWork(e.db, ci)!;
  assert.equal(done.state, 'resolved');
  assert.equal(done.evidence, 'github: "test" passed at ffa5990');
  assert.deepEqual(e.marked, [N], 'the QA-passed draft is marked ready by the same pass');
  assert.equal(getWork(e.db, `draft:rows-backend/${N}`)!.waiting_on, 'github_ready_pending');
  assert.equal(e.reruns.length, 1, 'never a second rerun');
  assert.equal(e.sent.length, 0, 'nobody is woken');
});

for (const first of ['FAILURE', 'CANCELLED']) {
  test(`gh-refresh (settleStaleChecks): a stale ci_running item whose rerun passed (first attempt ${first}) resolves, and its draft becomes ready_due for pr-watch`, async () => {
    // The ledger as pr-watch left it at 12:32 PM ET, before the box was suspended (12:45 to 1:53 PM ET).
    const data = { current: prData([attempt(first, FIRST, 0), attempt(null, RERUN, 29 * MIN + 40_000)]) };
    const e = setup(data);
    await e.run(0); // pr-watch's first pass only seeds
    const t = at(32 * MIN).toISOString();
    const ci = `ci:rows-backend/${N}:test`, draft = `draft:rows-backend/${N}`;
    observeWork(e.db, { id: ci, kind: 'infra_check', pr: `rows-backend#${N}`, sha: SHA, owner: 'script', wake_key: `chk:rows-backend/${N}:test`, detail: { check: 'test', cls: 'infra', reruns: 1, rerun_run: String(RUN) } }, t);
    setWork(e.db, ci, { state: 'waiting', waiting_on: 'ci_running' }, 'check_running', t);
    observeWork(e.db, { id: draft, kind: 'draft', pr: `rows-backend#${N}`, sha: SHA, owner: 'script', detail: { label: 'draft', prerequisites: ['checks_running'] } }, t);
    setWork(e.db, draft, { state: 'waiting', waiting_on: 'prereq:checks_running' }, 'draft_prerequisites', t);
    data.current = prData([attempt(first, FIRST, 0), attempt('SUCCESS', RERUN, 29 * MIN + 40_000)]);
    const reads: string[] = [];
    const r = await settleStaleChecks(e.db, at(115 * MIN), { read: async (repo, n) => (reads.push(`${repo}#${n}`), data.current), qaRecords: () => [{ sha: SHA, verdict: 'approve' }], held: () => false });
    assert.deepEqual(reads, [`rows-backend#${N}`], 'one read of the PR');
    assert.deepEqual(r.resolved, [ci]);
    assert.deepEqual(r.drafts, [{ id: draft, prerequisites: [] }]);
    assert.equal(getWork(e.db, ci)!.evidence, 'github: "test" passed at ffa5990');
    assert.equal(getWork(e.db, draft)!.waiting_on, 'ready_due');
    assert.equal(workDue(e.db, `rows-backend#${N}`, at(115 * MIN)), true, 'ready_due makes pr-watch read the PR on its next pass');
    assert.equal(e.marked.length, 0, 'gh-refresh only reads GitHub: it never marks ready itself');
    await e.run(116 * MIN);
    assert.deepEqual(e.marked, [N], "pr-watch's next pass marks the draft ready");
    assert.deepEqual(e.reruns, [], 'a first attempt the rerun replaced is never rerun again');
  });
}

test('gh-refresh (settleStaleChecks): a rerun still running, failing again, or a new head is left to pr-watch; other draft prerequisites are recorded', async () => {
  const data = { current: prData([attempt('FAILURE', FIRST, 0), attempt(null, RERUN, 30 * MIN)]) };
  const e = setup(data);
  const t = at(32 * MIN).toISOString();
  const ci = `ci:rows-backend/${N}:test`, draft = `draft:rows-backend/${N}`;
  observeWork(e.db, { id: ci, kind: 'infra_check', pr: `rows-backend#${N}`, sha: SHA, owner: 'script', detail: { check: 'test' } }, t);
  setWork(e.db, ci, { state: 'waiting', waiting_on: 'ci_running' }, 'check_running', t);
  observeWork(e.db, { id: draft, kind: 'draft', pr: `rows-backend#${N}`, sha: SHA, owner: 'script' }, t);
  setWork(e.db, draft, { state: 'waiting', waiting_on: 'prereq:checks_running' }, 'draft_prerequisites', t);
  const settle = (ms: number, qa: { sha: string; verdict: string }[] = []) => settleStaleChecks(e.db, at(ms), { read: async () => data.current, qaRecords: () => qa, held: () => false });

  let r = await settle(40 * MIN);
  assert.deepEqual(r.running, [ci]);
  assert.equal(getWork(e.db, ci)!.waiting_on, 'ci_running');
  assert.equal(getWork(e.db, draft)!.waiting_on, 'prereq:checks_running,qa_pass_at_head', 'no QA pass at the head yet');

  data.current = prData([attempt('FAILURE', FIRST, 0), attempt('FAILURE', RERUN, 30 * MIN)]);
  r = await settle(55 * MIN);
  assert.deepEqual([r.resolved, r.running], [[], []], 'failing again: pr-watch escalates it');
  assert.equal(getWork(e.db, ci)!.state, 'waiting');
  assert.equal(getWork(e.db, draft)!.waiting_on, 'prereq:checks_failing,qa_pass_at_head');

  data.current = prData([green('test')], { sha: 'b'.repeat(40) });
  r = await settle(60 * MIN, [{ sha: SHA, verdict: 'approve' }]);
  assert.deepEqual([r.resolved, r.drafts], [[], []], 'a new head is pr-watch\'s observe step');
  assert.equal(getWork(e.db, ci)!.state, 'waiting');

  const fails = await settleStaleChecks(e.db, at(61 * MIN), { read: async () => { throw new Error('HTTP 502'); }, qaRecords: () => [] });
  assert.deepEqual(fails.errors, [`rows-backend#${N}: HTTP 502`]);
});
