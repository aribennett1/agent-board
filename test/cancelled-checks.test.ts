import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { getWork, draftPrerequisites, type PrWorkDeps } from '../src/work-ledger.ts';
import { ciState, checksRunning, classifyFailure, _resetCiPatterns } from '../src/ci-checks.ts';

// rows-backend#2361 (Eric, Engineer chat t768u, Dec 13 2026 11:23 AM ET: "We should be dealing with canceled tests"): Flaky Test Check (Run 8)
// hit the 30-minute job timeout and ended CANCELLED while the other 14 checks passed; the board ignored it and the PR sat in checks_missing.

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-13T16:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const run = (name: string, conclusion: string | null, id = 49068960920) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${id}/job/150937976391` });
const dir = mkdtempSync(join(tmpdir(), 'cancelled-checks-'));
const patterns = join(dir, 'ci-patterns.json');
writeFileSync(patterns, JSON.stringify({ platform: ['The runner (was lost|has received|lost communication)'], real: ['Failed asserting'], categories: {} }));
process.env.AB_CI_PATTERNS = patterns;
_resetCiPatterns();

function prData(n: number, checks: Json[], sha = '995fb42f2a7f5312b4684a381dd86bbc3c09dd2f'): Json {
  return {
    url: `https://github.com/ROWSHR/rows-backend/pull/${n}`, number: n, headRefOid: sha, isDraft: false, title: `PR ${n}`, author: { login: 'aribennett1' },
    mergeable: 'MERGEABLE', baseRefName: 'dev', headRefName: 'ericb/ROWS-6543-durations-in-seconds', updatedAt: new Date(T0).toISOString(),
    baseRef: { compare: { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
  };
}
const green = Array.from({ length: 14 }, (_, i) => run(i < 9 ? `Flaky Test Check (Run ${i < 7 ? i + 1 : i + 2})` : ['Detect Modified Tests', 'Prepare Test Environment', 'test', 'phpstan', 'pint'][i - 9], 'SUCCESS'));
const run8 = run('Flaky Test Check (Run 8)', 'CANCELLED');

function setup(data: Record<number, Json>, work: PrWorkDeps = {}) {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 2361 }], prData: (_r: string, n: number) => data[n] ?? null, work };
  return { db, sent, run: (ms: number) => runPrWatch(db, at(ms), send, deps) };
}

test('#2361: a lone CANCELLED check at the head (14 others green) is a failure, not checks_missing', () => {
  const ci = ciState(prData(2361, [...green, run8]));
  assert.deepEqual(ci.failed.map((f) => [f.name, f.conclusion]), [['Flaky Test Check (Run 8)', 'CANCELLED']]);
  assert.equal(ci.green, false);
  assert.deepEqual(ci.active, []);
  const pre = draftPrerequisites(prData(2361, [...green, run8]), [], false);
  assert.ok(pre.includes('checks_failing'));
  assert.ok(!pre.includes('checks_missing'));
  assert.deepEqual(classifyFailure({ conclusion: 'CANCELLED', log: '' }), { cls: 'infra', category: 'infra', rule: 'conclusion:cancelled' });
});

test('#2361: the ledger reruns a lone CANCELLED check as infra on Eric\'s PR and never wakes Engineer', async () => {
  const reruns: Json[] = [];
  const data: Record<number, Json> = { 2361: prData(2361, green) };
  const e = setup(data, { failureLog: async () => '', rerun: async (a) => (reruns.push(a), true) });
  await e.run(0);
  data[2361] = prData(2361, [...green, run8]);
  await e.run(5 * MIN);
  assert.deepEqual(reruns.map((a) => [a.pr, a.runId, a.check, a.sha.slice(0, 9)]), [['rows-backend#2361', '49068960920', 'Flaky Test Check (Run 8)', '995fb42f2']]);
  const w = getWork(e.db, 'ci:rows-backend/2361:Flaky Test Check (Run 8)')!;
  assert.equal(w.kind, 'infra_check');
  assert.equal(w.waiting_on, 'infra_rerun');
  assert.equal(JSON.parse(w.detail ?? '{}').rule, 'conclusion:cancelled');
  assert.equal(e.sent.length, 0, 'an infra rerun is the script\'s, not Engineer\'s');
});

test('pr-watch emits a failed_check for a lone CANCELLED check on a teammate-style (no ledger) run', async () => {
  const data: Record<number, Json> = { 2361: prData(2361, green) };
  const e = setup(data, { own: false } as PrWorkDeps);
  await e.run(0);
  data[2361] = prData(2361, [...green, run8]);
  await e.run(5 * MIN);
  const evs = e.sent.flatMap((p) => p.prs.flatMap((g) => g.events)).filter((x) => x.kind === 'failed_check');
  assert.deepEqual(evs.map((x) => [x.check, x.snippet]), [['Flaky Test Check (Run 8)', 'Flaky Test Check (Run 8): cancelled']]);
});

test('a fail-fast CANCELLED sibling of a real FAILURE is left out: only the FAILURE is failed, and it is not rerun as infra', async () => {
  const checks = [...green.slice(0, 5), run('Flaky Test Check (Run 5)', 'FAILURE'), run8, run('Flaky Test Check (Run 9)', 'CANCELLED')];
  assert.deepEqual(ciState(prData(2361, checks)).failed.map((f) => f.name), ['Flaky Test Check (Run 5)']);
  const reruns: Json[] = [];
  const data: Record<number, Json> = { 2361: prData(2361, green) };
  const e = setup(data, { failureLog: async () => 'Failed asserting that 1 matches 2.', rerun: async (a) => (reruns.push(a), true) });
  await e.run(0);
  data[2361] = prData(2361, checks);
  await e.run(5 * MIN);
  assert.equal(reruns.length, 0);
  assert.equal(getWork(e.db, 'ci:rows-backend/2361:Flaky Test Check (Run 8)'), undefined);
  const evs = e.sent.flatMap((p) => p.prs.flatMap((g) => g.events)).filter((x) => x.kind === 'failed_check');
  assert.deepEqual(evs.map((x) => x.check), ['Flaky Test Check (Run 5)']);
});

test('a CANCELLED check while another check is still running is held by active, like any failure', async () => {
  const checks = [...green.slice(0, 5), run8, run('test', null)];
  const ci = ciState(prData(2361, checks));
  assert.deepEqual([ci.failed.map((f) => f.name), ci.active], [['Flaky Test Check (Run 8)'], ['test']]);
  assert.equal(checksRunning(prData(2361, checks)), true);
  const reruns: Json[] = [];
  const data: Record<number, Json> = { 2361: prData(2361, green) };
  const e = setup(data, { failureLog: async () => '', rerun: async (a) => (reruns.push(a), true) });
  await e.run(0);
  data[2361] = prData(2361, checks);
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 0, 'held while test runs');
  assert.equal(reruns.length, 0, 'no rerun while CI still runs at the head');
  assert.equal(getWork(e.db, 'ci:rows-backend/2361:Flaky Test Check (Run 8)')?.waiting_on, 'ci_running');
  data[2361] = prData(2361, [...green.slice(0, 5), run8, run('test', 'SUCCESS', 222)]);
  await e.run(10 * MIN);
  assert.deepEqual(reruns.map((a) => a.runId), ['49068960920'], 'rerun once CI at the head finished');
  assert.equal(getWork(e.db, 'ci:rows-backend/2361:Flaky Test Check (Run 8)')?.waiting_on, 'infra_rerun');
  assert.equal(e.sent.length, 0);
});

test('a CANCELLED check whose own run still has a started job is never rerun (GitHub refuses a run in progress), even past the CI hold cap', async () => {
  const reruns: Json[] = [];
  const checks = [...green.slice(0, 5), run8, run('Flaky Test Check (Run 9)', null)];
  const data: Record<number, Json> = { 2361: prData(2361, green) };
  const e = setup(data, { failureLog: async () => '', rerun: async (a) => (reruns.push(a), true) });
  await e.run(0);
  data[2361] = prData(2361, checks);
  await e.run(5 * MIN);
  await e.run(40 * MIN);
  assert.equal(reruns.length, 0);
  assert.equal(e.sent.length, 0, 'Engineer is not handed an infra rerun the board is waiting to make');
  assert.equal(getWork(e.db, 'ci:rows-backend/2361:Flaky Test Check (Run 8)')?.waiting_on, 'ci_running');
});
