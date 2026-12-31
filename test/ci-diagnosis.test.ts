import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { getWork, type PrWorkDeps } from '../src/work-ledger.ts';
import { _resetCiPatterns } from '../src/ci-checks.ts';
import { diagnosisError, duplicateOf, failureLines, failureSignature, lookupDiagnosis, normalizeCheckName, recordDiagnosis } from '../src/ci-diagnosis.ts';
import { abEnv } from './helpers.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-07T15:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const dir = mkdtempSync(join(tmpdir(), 'ci-diagnosis-'));
const patterns = join(dir, 'ci-patterns.json');
writeFileSync(patterns, JSON.stringify({ platform: ['The runner (was lost|has received|lost communication)'], real: ['Failed asserting'], categories: {} }));
process.env.AB_CI_PATTERNS = patterns;
_resetCiPatterns();

// Two runs of one failing test: different job prefix, timestamps, durations, temp paths and shas; same failure.
const LOG_A = [
  'test (Run 1)\tRun tests\t2026-12-17T14:01:02.1234567Z   FAILED  Tests\\Feature\\VerifyApiScriptsTest > it runs the curl stub   ',
  'test (Run 1)\tRun tests\t2026-12-17T14:01:02.2Z   Failed asserting that 404 is identical to 200. (0.42s)',
  'test (Run 1)\tRun tests\t2026-12-17T14:01:02.3Z   at tests/Feature/VerifyApiScriptsTest.php:57 in /tmp/phpunit-8f3a/run',
  'test (Run 1)\tRun tests\t2026-12-17T14:01:03.0Z   Tests:    1 failed, 2310 passed (8123 assertions)',
  'test (Run 1)\tRun tests\t2026-12-17T14:01:03.0Z   Installing dependencies from lock file abc1234def',
  'test (Run 1)\tRun tests\t2026-12-17T14:01:04.0Z ##[error]Process completed with exit code 2.',
].join('\n');
const LOG_B = LOG_A.replaceAll('Run 1', 'Run 7').replaceAll('14:01', '15:44').replace('0.42s', '1.9s').replace('phpunit-8f3a', 'phpunit-77c1').replace('2310 passed', '2311 passed').replace('8123', '8130');
const LOG_OTHER = LOG_A.replace('VerifyApiScriptsTest > it runs the curl stub', 'PayOptionsTest > it rounds').replace('VerifyApiScriptsTest.php:57', 'PayOptionsTest.php:12');

test('normalized failure fingerprint: matrix runs, timestamps, durations, counts and temp paths do not change it; another test does', () => {
  assert.equal(normalizeCheckName('Flaky Test Check (Run 3)'), 'flaky test check');
  assert.equal(normalizeCheckName('Flaky Test Check (Run ' + '$' + '{{ matrix.run }})'), 'flaky test check');
  const a = failureSignature('Flaky Test Check (Run 1)', LOG_A), b = failureSignature('Flaky Test Check (Run 7)', LOG_B);
  assert.match(String(a), /^cf[0-9a-f]{14}$/);
  assert.equal(a, b, JSON.stringify([failureLines(LOG_A), failureLines(LOG_B)]));
  assert.notEqual(a, failureSignature('Flaky Test Check (Run 1)', LOG_OTHER));
  assert.notEqual(a, failureSignature('phpstan', LOG_A), 'another check is another failure');
  assert.equal(failureSignature('test', 'Installing dependencies\nDone in 3s'), null, 'no failure line, no signature (never a guess)');
  assert.equal(failureSignature('test', null), null);
  assert.ok(!failureLines(LOG_A).some((l) => /Process completed|Installing/.test(l)), 'noise lines are dropped');
});

test('a diagnosis is stored per signature, replaced by a newer one, and expires', () => {
  const db = open(':memory:');
  const sig = failureSignature('test', LOG_A)!;
  assert.equal(diagnosisError({ signature: sig, verdict: 'maybe', summary: 'x' }), '--verdict must be one of code, not_ours, flaky');
  assert.match(String(diagnosisError({ signature: sig, verdict: 'code', summary: 'a\nb' })), /one line/);
  assert.match(String(diagnosisError({ signature: 'nope', verdict: 'code', summary: 'x' })), /signature/);
  assert.equal(diagnosisError({ signature: sig, verdict: 'code', summary: 'stub returns 404' }), null);
  recordDiagnosis(db, { signature: sig, verdict: 'code', summary: 'first', bot: 'Engineer', at: at(0).toISOString() });
  const d = recordDiagnosis(db, { signature: sig, verdict: 'not_ours', summary: 'dev curl stub is broken on dev', bot: 'Engineer', pr: 'rows-backend#2446', at: at(MIN).toISOString(), ttlDays: 1 });
  assert.equal(d.verdict, 'not_ours');
  assert.equal(lookupDiagnosis(db, sig, at(2 * MIN).toISOString())?.summary, 'dev curl stub is broken on dev');
  assert.equal(lookupDiagnosis(db, sig, at(25 * 60 * MIN).toISOString()), null, 'expired after its ttl');
  assert.equal(lookupDiagnosis(db, null), null);
});

function prData(n: number, sha: string, checks: Json[]): Json {
  return { url: 'https://github.com/ROWSHR/rows-backend/pull/' + n, number: n, headRefOid: sha, isDraft: false, title: 'PR ' + n, author: { login: 'aribennett1' }, mergeable: 'MERGEABLE', baseRefName: 'dev',
    headRefName: 'ericb/pr-' + n, updatedAt: at(0).toISOString(), baseRef: { compare: { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] } };
}
const run = (name: string, id: number) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/ROWSHR/rows-backend/actions/runs/' + id + '/job/9' });
function setup(n: number, logs: Record<string, string>, work: PrWorkDeps = {}) {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const data: Record<number, Json> = { [n]: prData(n, 'aaaaaaa1', []) };
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: n }], prData: (_r: string, k: number) => data[k] ?? null,
    work: { failureLog: async (u: string) => logs[/runs\/(\d+)/.exec(u)?.[1] ?? ''] ?? null, rerun: async () => true, grokSend: async () => true, lastCall: () => null, ...work } };
  return { db, sent, data, run: (ms: number) => runPrWatch(db, at(ms), async (p) => (sent.push(p), true), deps) };
}
const itemsOf = (sent: PrWatchPayload[]) => sent.flatMap((p: Json) => (p.items ?? p.wake?.items ?? []) as Json[]);

test('duplicate failures: the same failure on 3 matrix runs of one head is one Engineer item; the others wait on it and take over when it clears', async () => {
  const e = setup(70, { 1: LOG_A, 2: LOG_B, 3: LOG_B.replaceAll('Run 7', 'Run 9') });
  await e.run(0);
  e.data[70] = prData(70, 'aaaaaaa1', [run('Flaky Test Check (Run 1)', 1), run('Flaky Test Check (Run 2)', 2), run('Flaky Test Check (Run 3)', 3)]);
  await e.run(5 * MIN);
  const ids = ['ci:rows-backend/70:Flaky Test Check (Run 1)', 'ci:rows-backend/70:Flaky Test Check (Run 2)', 'ci:rows-backend/70:Flaky Test Check (Run 3)'];
  const [w1, w2, w3] = ids.map((id) => getWork(e.db, id)!);
  assert.equal(w1.owner, 'Engineer');
  assert.deepEqual([w2.owner, w2.waiting_on, w3.waiting_on], ['script', 'duplicate_failure', 'duplicate_failure']);
  assert.equal(JSON.parse(w2.detail!).duplicate_of, ids[0]);
  const keys = itemsOf(e.sent).map((i) => decodeURIComponent(i.key));
  assert.ok(keys.some((k) => /Run 1/.test(k)) && !keys.some((k) => /Run (2|3)/.test(k)), 'only the first copy is worked: ' + JSON.stringify(keys));
  // Run 1 passes on a rerun; Runs 2 and 3 still fail: Run 2 takes over and goes back to Engineer.
  e.data[70] = prData(70, 'aaaaaaa1', [{ ...run('Flaky Test Check (Run 1)', 1), conclusion: 'SUCCESS' }, run('Flaky Test Check (Run 2)', 2), run('Flaky Test Check (Run 3)', 3)]);
  await e.run(10 * MIN);
  assert.equal(getWork(e.db, ids[1])!.owner, 'Engineer');
  assert.equal(getWork(e.db, ids[2])!.waiting_on, 'duplicate_failure');
});

test('a cached not_ours diagnosis on another PR: one board rerun; done, it waits and wakes nobody (one activity line); refused, it is no fix path and Engineer gets it; a code diagnosis rides on the wake', async () => {
  const sig = failureSignature('test', LOG_A)!;
  // The platform rerun is accepted: a known failure with an action, so it waits as known_failure at this head (DE-72) and nobody is woken.
  let reruns0 = 0;
  const e0 = setup(70, { 5: LOG_A }, { rerun: async () => (reruns0++, true), runAttempt: async () => 1 });
  recordDiagnosis(e0.db, { signature: sig, verdict: 'not_ours', summary: 'VerifyApiScriptsTest curl stub fails on dev', bot: 'Engineer', pr: 'rows-backend#2446', at: at(0).toISOString() });
  await e0.run(0);
  e0.data[70] = prData(70, 'bbbbbbb2', [run('test', 5)]);
  await e0.run(5 * MIN);
  assert.equal(getWork(e0.db, 'ci:rows-backend/70:test')!.waiting_on, 'infra_rerun');
  e0.data[70] = prData(70, 'bbbbbbb2', [{ ...run('test', 5), detailsUrl: 'https://github.com/ROWSHR/rows-backend/actions/runs/5/job/10' }]); // attempt 2 failed the same way
  await e0.run(30 * MIN);
  await e0.run(60 * MIN);
  const w0 = getWork(e0.db, 'ci:rows-backend/70:test')!;
  assert.deepEqual([w0.owner, w0.state, w0.waiting_on], ['script', 'waiting', 'known_failure']);
  assert.equal(reruns0, 1);
  assert.equal(itemsOf(e0.sent).length, 0, 'Engineer is not woken');
  assert.equal((e0.db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE kind = 'work.known_failure'").get() as { n: number }).n, 1, 'one activity line per item and head');

  // ci-rerun refuses a failure that is not the platform's (here a red base): asked once for the check and head, never again. With no action the
  // diagnosis is no fix path (DE-72 follow-up): Engineer is woken, and the wake says the diagnosis and that no fix path is recorded.
  let reruns = 0;
  const e = setup(71, { 5: LOG_A }, { rerun: async () => (reruns++, false), runAttempt: async () => 1 });
  recordDiagnosis(e.db, { signature: sig, verdict: 'not_ours', summary: 'VerifyApiScriptsTest curl stub fails on dev', bot: 'Engineer', pr: 'rows-backend#2446', at: at(0).toISOString() });
  await e.run(0);
  e.data[71] = prData(71, 'bbbbbbb2', [run('test', 5)]);
  await e.run(5 * MIN);
  await e.run(40 * MIN);
  const w = getWork(e.db, 'ci:rows-backend/71:test')!;
  assert.equal(w.owner, 'Engineer');
  assert.equal(reruns, 1, 'one rerun asked, refused, never again');
  const refs1 = itemsOf(e.sent).map((i) => String(i.ref));
  assert.ok(refs1.length >= 1 && refs1.every((r) => r.includes('Known failure ' + sig) && /No fix path yet: the board's rerun was refused/.test(r)), JSON.stringify(refs1));
  assert.equal(lookupDiagnosis(e.db, sig, at(41 * MIN).toISOString())!.hits, 1);

  const e2 = setup(72, { 6: LOG_A });
  recordDiagnosis(e2.db, { signature: sig, verdict: 'code', summary: 'the stub route was renamed; update the fixture URL', bot: 'Engineer', pr: 'rows-backend#2446', at: at(0).toISOString() });
  await e2.run(0);
  e2.data[72] = prData(72, 'ccccccc3', [run('test', 6)]);
  await e2.run(5 * MIN);
  const refs = itemsOf(e2.sent).map((i) => String(i.ref));
  assert.ok(refs.some((r) => r.includes('Known failure ' + sig) && r.includes('update the fixture URL')), JSON.stringify(refs));
});

test('ab ci-diagnosis records by work item id, refuses bad input, and lists', () => {
  const dbPath = join(dir, 'board.db');
  const db = open(dbPath);
  const sig = failureSignature('test', LOG_A)!;
  db.exec("CREATE TABLE IF NOT EXISTS work_items (id TEXT PRIMARY KEY, kind TEXT NOT NULL, pr TEXT NOT NULL, sha TEXT, owner TEXT, state TEXT NOT NULL, waiting_on TEXT, lease_until TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_try_at TEXT, card_id TEXT, wake_key TEXT, detail TEXT, first_seen_at TEXT NOT NULL, assigned_at TEXT, dispatched_at TEXT, updated_at TEXT NOT NULL, resolved_at TEXT, evidence TEXT)");
  db.prepare("INSERT INTO work_items (id, kind, pr, sha, owner, state, detail, first_seen_at, updated_at) VALUES (?, 'failed_check', 'rows-backend#9', 'abc1234', 'Engineer', 'assigned', ?, ?, ?)")
    .run('ci:rows-backend/9:test', JSON.stringify({ check: 'test', signature: sig }), at(0).toISOString(), at(0).toISOString());
  db.close();
  const ab = (...a: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...a], { encoding: 'utf8', env: abEnv({ AGENT_BOARD_DB: dbPath, AGENT_BOT: undefined }) });
  const bad = ab('ci-diagnosis', 'ci:rows-backend/9:test', '--verdict', 'maybe', '--summary', 'x', '--bot', 'Engineer');
  assert.equal(bad.status, 2, bad.stderr);
  const ok = ab('ci-diagnosis', 'ci:rows-backend/9:test', '--verdict', 'not_ours', '--summary', 'fails on dev too', '--bot', 'Engineer');
  assert.equal(ok.status, 0, ok.stderr);
  const out = JSON.parse(ok.stdout.trim().split('\n').at(-1)!);
  assert.deepEqual([out.signature, out.verdict, out.check, out.pr], [sig, 'not_ours', 'test', 'rows-backend#9']);
  const list = ab('ci-diagnosis', '--list');
  assert.equal(list.status, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout.trim().split('\n')[0]).summary, 'fails on dev too');
});

test('duplicateOf is null without a signature or head', () => {
  const db = open(':memory:');
  assert.equal(duplicateOf(db, { id: 'x', pr: 'p', sha: null }, 'cf00000000000000'), null);
  assert.equal(duplicateOf(db, { id: 'x', pr: 'p', sha: 'a' }, null), null);
});
