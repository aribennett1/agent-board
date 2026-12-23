import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { getWork, hangExcerpt, type PrWorkDeps } from '../src/work-ledger.ts';
import { failedAtHead, _resetCiPatterns } from '../src/ci-checks.ts';

// GB-273. Eric, Dec 15 2026 12:03 PM ET: "Yes. Preferably the script should also send the hang and save some AI use".
type Json = Record<string, any>;
const T0 = Date.parse('2026-12-15T14:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const dir = mkdtempSync(join(tmpdir(), 'cancelled-'));
const patterns = join(dir, 'ci-patterns.json');
writeFileSync(patterns, JSON.stringify({ platform: ['lost communication'], real: ['Failed asserting'], categories: {},
  known_hangs: [{ name: 'large historical import', check: '^test\\b', test: 'JobApplicationLargeHistoricalImportTest', runner: 'rows-mac-mini1' }] }));
process.env.AB_CI_PATTERNS = patterns;
_resetCiPatterns();

const check = (name: string, conclusion: string | null, o: Json = {}) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion,
  startedAt: o.startedAt ?? '2026-12-15T14:10:00Z', detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${o.run ?? 111}/job/${o.job ?? 9}` });
function prData(n: number, checks: Json[]): Json {
  return {
    url: `https://github.com/ROWSHR/rows-backend/pull/${n}`, number: n, headRefOid: 'e295ef7d96c096d818b395fe03956279c0ee5f5e', isDraft: false, title: `PR ${n}`, author: { login: 'aribennett1' },
    mergeable: 'MERGEABLE', baseRefName: 'dev', headRefName: `ericb/pr-${n}`, updatedAt: new Date(T0).toISOString(),
    baseRef: { compare: { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
  };
}
function setup(n: number, data: Record<number, Json>, work: PrWorkDeps) {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: n }], prData: (_r: string, k: number) => data[k] ?? null, work };
  return { db, sent, run: (ms: number) => runPrWatch(db, at(ms), send, deps as any) };
}

test('#2122: a cancelled test replaced by a newer run of test on the same head that passed is not a failure', () => {
  const cancelled = check('test', 'CANCELLED', { startedAt: '2026-12-15T14:54:55Z', run: 49568885293, job: 152628643794 });
  const passed = check('test', 'SUCCESS', { startedAt: '2026-12-15T16:36:17Z', run: 49568880330, job: 152631616151 });
  assert.deepEqual(failedAtHead([cancelled, passed]), []);
  const running = check('test', null, { startedAt: '2026-12-15T16:36:17Z' });
  assert.deepEqual(failedAtHead([cancelled, running]), [], 'newer run still running');
  assert.deepEqual(failedAtHead([cancelled]).length, 1, 'a cancelled check with no newer run still counts');
  const older = check('test', 'SUCCESS', { startedAt: '2026-12-15T14:00:00Z' });
  assert.deepEqual(failedAtHead([older, cancelled]).length, 1, 'an older passed run does not replace a later cancel');
});

test('#2122 ledger: the cancelled test filed as infra resolves quietly once the newer run passed', async () => {
  const cancelled = check('test', 'CANCELLED', { startedAt: '2026-12-15T14:54:55Z', run: 49568885293, job: 152628643794 });
  const data: Record<number, Json> = { 2122: prData(2122, [check('test', null)]) };
  const reruns: string[] = [];
  const e = setup(2122, data, { lastCall: () => null, failureLog: async () => null, cancelAnnotations: async () => 'Canceling since a higher priority waiting request exists', rerun: async (a) => (reruns.push(a.runId), true) });
  await e.run(0);
  data[2122] = prData(2122, [cancelled]);
  await e.run(5 * MIN);
  const before = getWork(e.db, 'ci:rows-backend/2122:test');
  assert.ok(before && before.state !== 'resolved', 'cancelled alone is filed');
  data[2122] = prData(2122, [cancelled, check('test', 'SUCCESS', { startedAt: '2026-12-15T16:36:17Z', run: 49568880330 })]);
  const n = e.sent.length;
  await e.run(10 * MIN);
  assert.equal(getWork(e.db, 'ci:rows-backend/2122:test')!.state, 'resolved');
  assert.equal(e.sent.length, n, 'no wake');
});

test('a check cancelled by the job timeout is a hang: Engineer gets it as a failing check with the likely hung test', async () => {
  const cancelled = check('test', 'CANCELLED', { startedAt: '2026-12-15T14:10:00Z', run: 777, job: 555 });
  const data: Record<number, Json> = { 60: prData(60, [check('test', null)]) };
  const reruns: string[] = [];
  const log = ['2026-12-15T14:10:01.0Z   ✓ it lists employees', '2026-12-15T14:10:02.0Z   ✓ it saves a position', '2026-12-15T14:10:03.0Z   it waits for the payroll lock'].join('\n');
  const e = setup(60, data, { lastCall: () => null, failureLog: async () => null,
    cancelAnnotations: async () => 'The job has exceeded the maximum execution time of 30 minutes', jobLog: async () => log,
    rerun: async (a) => (reruns.push(a.runId), true) });
  await e.run(0);
  data[60] = prData(60, [cancelled]);
  for (let t = 5; t <= 40; t += 5) await e.run(t * MIN);
  const w = getWork(e.db, 'ci:rows-backend/60:test')!;
  const d = JSON.parse(w.detail!);
  assert.equal(d.rule, 'timeout_hang');
  assert.equal(w.kind, 'failed_check');
  assert.equal(w.owner, 'Engineer');
  assert.match(d.hang, /likely hung test: it waits for the payroll lock/);
  assert.equal(reruns.length, 0, 'no infra rerun');
  assert.equal(w.state, 'assigned', 'handed to Engineer');
  assert.equal(e.db.prepare("select delivery from pr_watch_seen where pr='rows-backend#60' and kind='failed_check'").get()?.delivery, 'sent', 'the failed-check wake went to Engineer');
  const texts = e.sent.map((p) => JSON.stringify(p)).join('\n');
  assert.match(texts, /likely hung test: it waits for the payroll lock/);
});

test('a known hang gets the one infra rerun; hanging again after it goes to Engineer', async () => {
  const timedOut = (job: number) => check('test', 'CANCELLED', { run: 889, job });
  const data: Record<number, Json> = { 62: prData(62, [check('test', null)]) };
  const reruns: string[] = [];
  const e = setup(62, data, { lastCall: () => null, failureLog: async () => null, grokSend: async () => true,
    cancelAnnotations: async () => 'The job has exceeded the maximum execution time of 30 minutes',
    jobLog: async () => "Runner name: 'rows-mac-mini1'\n  ✓ step one\n  Tests\\Feature\\JobApplicationLargeHistoricalImportTest::test_fifteen_hundred_historical_rows_with_bad_rows_skipped_land_exactly\n",
    rerun: async (a) => (reruns.push(a.runId), true) });
  await e.run(0);
  data[62] = prData(62, [timedOut(1)]);
  await e.run(5 * MIN);
  await e.run(30 * MIN);
  assert.equal(reruns.length, 1);
  assert.match(JSON.parse(getWork(e.db, 'ci:rows-backend/62:test')!.detail!).rule, /^known_hang:/);
  data[62] = prData(62, [timedOut(2)]);
  await e.run(60 * MIN);
  await e.run(90 * MIN);
  assert.equal(reruns.length, 1, 'never a second rerun');
  const w = getWork(e.db, 'ci:rows-backend/62:test')!;
  assert.deepEqual([w.owner, w.kind, JSON.parse(w.detail!).rule], ['Engineer', 'failed_check', 'timeout_hang']);
});

test('a cancel for another reason keeps today\'s infra behavior', async () => {
  const cancelled = check('test', 'CANCELLED', { run: 888, job: 556 });
  const data: Record<number, Json> = { 61: prData(61, [check('test', null)]) };
  const reruns: string[] = [];
  // grokSend stubbed: without it the infra escalation woke the real Grok Bot on every npm test (Dec 17 2026, rows-backend#61 run 888).
  const e = setup(61, data, { lastCall: () => null, failureLog: async () => null, cancelAnnotations: async () => 'The run was canceled by a user', rerun: async (a) => (reruns.push(a.runId), true), grokSend: async () => true });
  await e.run(0);
  data[61] = prData(61, [cancelled]);
  await e.run(5 * MIN);
  await e.run(30 * MIN);
  const d = JSON.parse(getWork(e.db, 'ci:rows-backend/61:test')!.detail!);
  assert.equal(d.cls, 'infra');
  assert.equal(reruns.length, 1, 'infra rerun as before');
});

test('hangExcerpt falls back to the last 30 log lines', () => {
  const log = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
  const out = hangExcerpt(log.replace(/line (\d+)/g, '  ✓ step $1'));
  assert.match(out, /^last 30 log lines:/);
  assert.doesNotMatch(out, /step 10\n/);
  assert.match(out, /step 40$/);
});
