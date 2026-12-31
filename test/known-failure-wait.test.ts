// DE-72: a failed check a bot diagnosed as not caused by the PR (not_ours / platform) or as a known flake waits as known_failure at that head:
// no dispatch loop, no refused-rerun loop, at most one board rerun for a platform failure on Eric's own PR, none on teammates' PRs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { getWork, setWork, type PrWorkDeps } from '../src/work-ledger.ts';
import { _resetCiPatterns } from '../src/ci-checks.ts';
import { failureSignature, itemDiagnosisKey, recordDiagnosis } from '../src/ci-diagnosis.ts';
import { abEnv } from './helpers.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-07T15:00:00.000Z'); // Monday 10 AM ET
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const dir = mkdtempSync(join(tmpdir(), 'known-failure-'));
const patterns = join(dir, 'ci-patterns.json');
writeFileSync(patterns, JSON.stringify({ platform: ['The runner (was lost|has received|lost communication)'], real: ['Failed asserting'], categories: {} }));
process.env.AB_CI_PATTERNS = patterns;
_resetCiPatterns();

const SHA = 'ec3c6cf45858653205a849c24f014f385f98d3be';
const LOG_FLAKE = [
  'test\tRun tests\t2026-12-30T15:01:02.1Z   FAILED  Tests\\Feature\\JobApplicationControllerTest > it has no state withholding form',
  'test\tRun tests\t2026-12-30T15:01:02.2Z   Failed asserting that 1 is identical to 0.',
  'test\tRun tests\t2026-12-30T15:01:02.3Z   at tests/Feature/JobApplicationControllerTest.php:6370',
].join('\n');
const LOG_NONE = 'test\tRun tests\t2026-12-31T02:00:00Z Installing dependencies\ntest\tRun tests\t2026-12-31T02:00:09Z Done in 3s';
const LOG_PLATFORM = 'test\tSet up job\t2026-12-31T02:00:00Z The runner has received a shutdown signal.';

function prData(n: number, checks: Json[], author = 'aribennett1'): Json {
  return { url: 'https://github.com/ROWSHR/rows-backend/pull/' + n, number: n, headRefOid: SHA, isDraft: false, title: 'PR ' + n, author: { login: author }, mergeable: 'MERGEABLE', baseRefName: 'dev',
    headRefName: 'ericb/pr-' + n, updatedAt: at(0).toISOString(), baseRef: { compare: { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] } };
}
const failed = (runId: number, job = 9) => ({ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${runId}/job/${job}` });
const running = (runId: number, job = 10) => ({ __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: null, detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${runId}/job/${job}` });

type Opts = { log: string; attempt?: number | null; rerunOk?: boolean; author?: string; dbPath?: string; work?: PrWorkDeps };
function setup(n: number, o: Opts) {
  const db = open(o.dbPath ?? ':memory:');
  const sent: PrWatchPayload[] = [];
  const reruns: Json[] = [];
  const attempts: string[] = [];
  const takeover = !!o.author && o.author !== 'aribennett1';
  const data: Record<number, Json> = { [n]: prData(n, [], o.author) };
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: n, ...(takeover ? { takeover: true } : {}) }], prData: (_r: string, k: number) => data[k] ?? null,
    work: { failureLog: async () => o.log, rerun: async (a: Json) => (reruns.push(a), o.rerunOk ?? false), runAttempt: async (_r: string, id: string) => (attempts.push(id), o.attempt === undefined ? 1 : o.attempt),
      grokSend: async () => true, lastCall: () => null, claudeRunning: () => false, phpCheckBranches: () => new Set<string>(), ...o.work } };
  const id = `ci:rows-backend/${n}:test`;
  return { db, sent, reruns, attempts, data, id, w: () => getWork(db, id)!, d: () => JSON.parse(getWork(db, id)!.detail ?? '{}'),
    fail: (runId = 5, job = 9) => { data[n] = prData(n, [failed(runId, job)], o.author); },
    run: (ms: number) => runPrWatch(db, at(ms), async (p) => (sent.push(p), true), deps) };
}
const itemsOf = (sent: PrWatchPayload[]) => sent.flatMap((p: Json) => (p.items ?? p.wake?.items ?? []) as Json[]);
const testItems = (sent: PrWatchPayload[], n: number) => itemsOf(sent).filter((i) => decodeURIComponent(String(i.key)).includes(`rows-backend/${n}:test`));
const knownLines = (db: ReturnType<typeof open>) => (db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE kind = 'work.known_failure'").get() as { n: number }).n;
const waitsKnown = (w: Json) => [w.owner, w.state, w.waiting_on];

test('#2754 shape: ab ci-diagnosis on an item with no signature is stored against the item and head, and the ledger honors it (run already at attempt 2: no rerun)', async () => {
  const dbPath = join(dir, 'board-2754.db');
  const e = setup(2754, { log: LOG_NONE, attempt: 2, rerunOk: true, dbPath });
  await e.run(0);
  e.fail(52879040606);
  await e.run(5 * MIN);
  assert.equal(e.d().signature, null, 'the log named no failure line');
  assert.equal(e.w().owner, 'Engineer');
  const ab = (...a: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...a], { encoding: 'utf8', env: abEnv({ AGENT_BOARD_DB: dbPath, AGENT_BOT: undefined }) });
  const r = ab('ci-diagnosis', e.id, '--verdict', 'not_ours', '--summary', 'CI Postgres out of shared memory; platform failure', '--bot', 'Engineer');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
  assert.deepEqual([out.signature, out.verdict, out.per_item, out.sha], [itemDiagnosisKey(e.id, SHA), 'not_ours', true, SHA]);
  const before = e.sent.length;
  for (const ms of [10, 13, 45, 120, 240, 400]) await e.run(ms * MIN);
  assert.deepEqual(waitsKnown(e.w()), ['script', 'waiting', 'known_failure']);
  assert.equal(e.reruns.length, 0, 'the run was already rerun (attempt 2): no further rerun');
  assert.deepEqual(e.attempts, ['52879040606'], 'the attempt is read once per check and head');
  assert.equal(testItems(e.sent.slice(before), 2754).length, 0, 'Engineer is not dispatched again');
  assert.equal(knownLines(e.db), 1, 'one work.known_failure line');
  assert.notEqual(e.w().state, 'escalated');
});

test('#2737 shape: a flaky verdict after not_ours does not start reruns; the refused platform rerun is asked once', async () => {
  const sig = failureSignature('test', LOG_FLAKE)!;
  const e = setup(2737, { log: LOG_FLAKE, attempt: 1, rerunOk: false });
  recordDiagnosis(e.db, { signature: sig, verdict: 'not_ours', summary: 'known flake JobApplicationControllerTest', bot: 'Engineer', pr: 'rows-backend#2600', sha: 'b'.repeat(40), at: at(0).toISOString() });
  await e.run(0);
  e.fail(52778499101);
  await e.run(5 * MIN);
  assert.deepEqual(waitsKnown(e.w()), ['script', 'waiting', 'known_failure']);
  assert.equal(e.reruns.length, 1, 'one platform rerun asked; ci-rerun refused it');
  assert.equal(e.d().rerun_refused_sha, SHA);
  // Engineer re-records the same signature as flaky at this head (01:43:42Z): nothing pulls it out of the wait.
  recordDiagnosis(e.db, { signature: sig, verdict: 'flaky', summary: 'random company state sometimes has a withholding form', bot: 'Engineer', pr: 'rows-backend#2737', sha: SHA, at: at(6 * MIN).toISOString() });
  const before = e.sent.length;
  for (let ms = 8; ms < 300; ms += 3) await e.run(ms * MIN);
  assert.equal(e.reruns.length, 1, 'no rerun requested after the flaky verdict');
  assert.deepEqual(waitsKnown(e.w()), ['script', 'waiting', 'known_failure']);
  assert.equal(testItems(e.sent.slice(before), 2737).length, 0, 'no dispatch');
  assert.equal(knownLines(e.db), 1);
});

test('an item already escalated at this head with a refused rerun settles into known_failure on a flaky verdict, with no rerun', async () => {
  const sig = failureSignature('test', LOG_FLAKE)!;
  const e = setup(2738, { log: LOG_FLAKE, attempt: 1, rerunOk: false });
  await e.run(0);
  e.fail(7001);
  await e.run(5 * MIN);
  assert.equal(e.w().owner, 'Engineer');
  // The state #2737 was in on Dec 31: escalated, cls code after a refused rerun of a flaky verdict.
  setWork(e.db, e.id, { state: 'escalated', card_id: 'grok-work-escalation-engineer-620ea76a6f', detail: JSON.stringify({ ...e.d(), cls: 'code', rule: 'rerun_refused:known_flaky:' + sig }) }, 'escalated:dispatches exhausted', at(6 * MIN).toISOString());
  recordDiagnosis(e.db, { signature: sig, verdict: 'flaky', summary: 'known flake', bot: 'Engineer', pr: 'rows-backend#2738', sha: SHA, at: at(6 * MIN).toISOString() });
  const before = e.sent.length;
  for (let ms = 8; ms < 120; ms += 3) await e.run(ms * MIN);
  assert.deepEqual(waitsKnown(e.w()), ['script', 'waiting', 'known_failure']);
  assert.equal(e.w().card_id, null);
  assert.equal(e.reruns.length, 0, 'a flake is never rerun');
  assert.equal(testItems(e.sent.slice(before), 2738).length, 0);
});

test('a refused infra rerun is never requested again for that check and head, whatever the diagnosis says afterwards', async () => {
  const e = setup(2801, { log: LOG_PLATFORM, attempt: 1, rerunOk: false });
  await e.run(0);
  e.fail(8001);
  await e.run(5 * MIN);
  assert.equal(e.reruns.length, 1);
  assert.equal(e.d().rerun_refused_sha, SHA);
  for (let ms = 8; ms < 60; ms += 3) await e.run(ms * MIN);
  assert.equal(e.reruns.length, 1, 'not asked again while Engineer has it');
  recordDiagnosis(e.db, { signature: e.d().signature ?? itemDiagnosisKey(e.id, SHA), verdict: 'not_ours', summary: 'runner shutdown', bot: 'Engineer', pr: 'rows-backend#2801', sha: SHA, at: at(61 * MIN).toISOString() });
  for (let ms = 62; ms < 200; ms += 3) await e.run(ms * MIN);
  assert.equal(e.reruns.length, 1, 'a later not_ours verdict does not ask again');
  assert.deepEqual(waitsKnown(e.w()), ['script', 'waiting', 'known_failure']);
});

test("platform diagnosis on Eric's PR: one board rerun at attempt 1; failing again it waits as known_failure, never a second rerun or a dispatch loop", async () => {
  const e = setup(2802, { log: LOG_NONE, attempt: 1, rerunOk: true });
  await e.run(0);
  e.fail(9001);
  await e.run(5 * MIN);
  recordDiagnosis(e.db, { signature: itemDiagnosisKey(e.id, SHA), verdict: 'not_ours', summary: 'PHP worker segfault, exit 139', bot: 'Engineer', pr: 'rows-backend#2802', sha: SHA, at: at(6 * MIN).toISOString() });
  await e.run(10 * MIN);
  assert.equal(e.reruns.length, 1, 'one rerun through ops/ci-rerun');
  assert.deepEqual([e.reruns[0].runId, e.reruns[0].check, e.reruns[0].sha], ['9001', 'test', SHA]);
  assert.equal(e.w().waiting_on, 'infra_rerun');
  e.data[2802] = prData(2802, [running(9001)]);
  await e.run(13 * MIN);
  e.fail(9001, 11); // attempt 2 failed the same way
  const before = e.sent.length;
  for (let ms = 30; ms < 400; ms += 7) await e.run(ms * MIN);
  assert.equal(e.reruns.length, 1, 'never a second rerun for the same check and head');
  assert.deepEqual(waitsKnown(e.w()), ['script', 'waiting', 'known_failure']);
  assert.equal(testItems(e.sent.slice(before), 2802).length, 0);
  assert.equal(knownLines(e.db), 1);
});

test('platform diagnosis when the run was already rerun (attempt > 1): no rerun, just known_failure; an unknown attempt is not rerun either', async () => {
  for (const attempt of [2, null]) {
    const e = setup(2803, { log: LOG_NONE, attempt, rerunOk: true });
    await e.run(0);
    e.fail(9101);
    await e.run(5 * MIN);
    recordDiagnosis(e.db, { signature: itemDiagnosisKey(e.id, SHA), verdict: 'not_ours', summary: 'platform', bot: 'Engineer', pr: 'rows-backend#2803', sha: SHA, at: at(6 * MIN).toISOString() });
    for (let ms = 10; ms < 200; ms += 10) await e.run(ms * MIN);
    assert.equal(e.reruns.length, 0, String(attempt));
    assert.deepEqual(waitsKnown(e.w()), ['script', 'waiting', 'known_failure']);
  }
});

test("a teammate's PR (taken over) is never rerun: a not_ours or flaky diagnosis just waits as known_failure", async () => {
  for (const verdict of ['not_ours', 'flaky'] as const) {
    const e = setup(2804, { log: LOG_PLATFORM, attempt: 1, rerunOk: true, author: 'zachflower' });
    await e.run(0);
    e.fail(9201);
    await e.run(5 * MIN);
    recordDiagnosis(e.db, { signature: itemDiagnosisKey(e.id, SHA), verdict, summary: 'platform', bot: 'Engineer', pr: 'rows-backend#2804', sha: SHA, at: at(6 * MIN).toISOString() });
    const before = e.sent.length;
    for (let ms = 10; ms < 200; ms += 10) await e.run(ms * MIN);
    assert.equal(e.reruns.length, 0, verdict);
    assert.equal(e.attempts.length, 0);
    assert.deepEqual(waitsKnown(e.w()), ['script', 'waiting', 'known_failure'], verdict);
    assert.equal(testItems(e.sent.slice(before), 2804).length, 0);
  }
});

test("a known flake diagnosed on another PR: Engineer handles it once at this head (no rerun), then it waits as known_failure instead of a redispatch", async () => {
  const sig = failureSignature('test', LOG_FLAKE)!;
  const lastCall = { v: null as string | null };
  const e = setup(2805, { log: LOG_FLAKE, attempt: 1, rerunOk: true, work: { lastCall: () => lastCall.v } });
  recordDiagnosis(e.db, { signature: sig, verdict: 'flaky', summary: 'random company state', bot: 'Engineer', pr: 'rows-backend#2600', sha: 'b'.repeat(40), at: at(0).toISOString() });
  await e.run(0);
  e.fail(9301);
  await e.run(5 * MIN);
  const first = testItems(e.sent, 2805);
  assert.equal(first.length, 1, 'Engineer gets it once');
  assert.match(String(first[0].ref), /known flaky test/i);
  assert.match(String(first[0].ref), /standing flaky OK/);
  // Engineer ran and reported (its wake target closed by a board write) without pushing or recording a diagnosis.
  e.db.prepare("UPDATE wake_targets SET state = 'acted'").run();
  lastCall.v = at(10 * MIN).toISOString();
  for (let ms = 8; ms < 500; ms += 6) await e.run(ms * MIN);
  assert.equal(testItems(e.sent, 2805).length, 1, 'never dispatched again at this head: ' + JSON.stringify(e.sent.map((p: Json) => [p.event, p.reason, (p.items ?? p.wake?.items ?? []).map((i: Json) => i.ref)]))
    + JSON.stringify(e.db.prepare('SELECT at, from_state, to_state, waiting_on, reason FROM work_transitions WHERE item_id = ? ORDER BY id').all(e.id)));
  assert.equal(e.reruns.length, 0, 'a flake is never rerun');
  assert.deepEqual(waitsKnown(e.w()), ['script', 'waiting', 'known_failure']);
  assert.notEqual(e.w().state, 'escalated');
});
