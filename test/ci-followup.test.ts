// DE-72 follow-up B (Eric, voice, Dec 31 2026 10:49 AM ET: "if there's a CI check, the board should be notifying engineer").
//   1. A failed check on Eric's PR based on dev reaches Engineer in the pass it fails, not when the whole run finishes (no pr-watch hold, no ledger
//      ci_running hold). The infra rerun path keeps its hold (GitHub refuses to rerun a run still in progress).
//   2. Checks failing on one PR and head are one wake; a check failing later at that head joins the open CI wake, and goes out in one follow-up wake
//      once Engineer is done with it.
//   3. Never silent after the dispatch cap: a failed check on Eric's own PR keeps being handed to Engineer, with backoff, until it is green or a fix
//      path is recorded. Synthetic fixtures shaped like rows-backend#2446 at 6ec1b96, #2754 and #2737.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { CI_FOLLOWUP_BACKOFF_MS, ESCALATION_KIND, getWork, MAX_DISPATCHES, setWork, type PrWorkDeps } from '../src/work-ledger.ts';
import { _resetCiPatterns } from '../src/ci-checks.ts';
import { writeCard } from '../src/card-write.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-07T15:30:00.000Z'); // Monday 10:30 AM ET
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const dir = mkdtempSync(join(tmpdir(), 'ci-followup-'));
const patterns = join(dir, 'ci-patterns.json');
writeFileSync(patterns, JSON.stringify({ platform: ['The runner (was lost|has received|lost communication)'], real: ['Failed asserting'], categories: {} }));
process.env.AB_CI_PATTERNS = patterns;
_resetCiPatterns();

const SHA = '6ec1b96efa89c5becb64e051259a421dc9a8ab63';
const job = (name: string, conclusion: string | null, run = 52991163809, id = name.length) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion,
  startedAt: '2026-12-07T15:32:25Z', detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${run}/job/${id}` });
function prData(n: number, checks: Json[], o: { base?: string; author?: string; sha?: string } = {}): Json {
  return { url: 'https://github.com/ROWSHR/rows-backend/pull/' + n, number: n, headRefOid: o.sha ?? SHA, isDraft: false, title: 'PR ' + n, author: { login: o.author ?? 'aribennett1' }, mergeable: 'MERGEABLE',
    baseRefName: o.base ?? 'dev', headRefName: 'ericb/pr-' + n, baseRef: { compare: { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] } };
}
function setup(n: number, work: PrWorkDeps = {}) {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const grok: Json[] = [];
  const data: Record<number, Json> = { [n]: prData(n, []) };
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: n }], prData: (_r: string, k: number) => data[k] ?? null,
    work: { failureLog: async () => null, rerun: async () => false, runAttempt: async () => 1, grokSend: async (p: Json) => (grok.push(p), true), lastCall: () => null, claudeRunning: () => false, phpCheckBranches: () => new Set<string>(), ...work } };
  return { db, sent, grok, data, set: (checks: Json[], o: Parameters<typeof prData>[2] = {}) => void (data[n] = prData(n, checks, o)), run: (ms: number) => runPrWatch(db, at(ms), async (p) => (sent.push(p), true), deps) };
}
const itemsOf = (p: Json): Json[] => (p.items ?? p.wake?.items ?? []) as Json[];
const keysOf = (p: Json) => itemsOf(p).map((i) => decodeURIComponent(String(i.key)));
const chk = (n: number, name: string) => `chk:rows-backend/${n}:${name}`;

test('#2446 at 6ec1b96: Flaky Test Check runs fail while `test` still runs: Engineer is woken in that pass, three failures in one wake; NCS Tests failing later joins the open CI wake; once Engineer is done, one follow-up wake lists only NCS Tests', async () => {
  const e = setup(2446);
  await e.run(0);
  const testRunning = job('test', null, 52991163705, 164074302403);
  // 10:39-10:42 AM ET: three Flaky Test Check runs fail; the Laravel `test` job is still in progress (started 10:32:25).
  e.set([testRunning, job('Flaky Test Check (Run 2)', 'FAILURE'), job('Flaky Test Check (Run 1)', 'FAILURE'), job('Flaky Test Check (Run 3)', 'FAILURE')]);
  await e.run(10 * MIN);
  assert.equal(e.sent.length, 1, 'woken at once, not after the run finishes');
  assert.deepEqual(keysOf(e.sent[0]).sort(), [chk(2446, 'Flaky Test Check (Run 1)'), chk(2446, 'Flaky Test Check (Run 2)'), chk(2446, 'Flaky Test Check (Run 3)')].map((k) => k.replace(/ /g, ' ')), 'all three in ONE wake');
  for (const r of [1, 2, 3]) assert.notEqual(getWork(e.db, `ci:rows-backend/2446:Flaky Test Check (Run ${r})`)!.waiting_on, 'ci_running', 'the ledger does not hold them on running CI');
  const notices = () => e.db.prepare("SELECT text FROM activity_log WHERE kind = 'ci.failed' ORDER BY id").all() as Json[];
  assert.equal(notices().length, 1);
  assert.match(notices()[0].text, /Engineer is on it/);
  // 10:48 AM ET: NCS Tests fails at the same head while Engineer still works the first wake: merged into it, no second wake, no ledger dispatch.
  e.set([testRunning, job('Flaky Test Check (Run 2)', 'FAILURE'), job('Flaky Test Check (Run 1)', 'FAILURE'), job('Flaky Test Check (Run 3)', 'FAILURE'), job('NCS Tests', 'FAILURE', 52991163705, 164073823261)]);
  for (const m of [18, 21, 24, 27, 30]) await e.run(m * MIN);
  assert.equal(e.sent.length, 1, 'no duplicate wake for NCS Tests while the CI wake of this head is open');
  assert.match(notices().at(-1)!.text, /NCS Tests.*Engineer is on it/s, 'it joined the open CI wake: Engineer is on it');
  // Engineer finished the first wake (its targets closed by its board write) and NCS Tests still fails: one follow-up wake, only NCS Tests.
  e.db.prepare("UPDATE wake_targets SET state = 'acted'").run();
  await e.run(33 * MIN);
  assert.equal(e.sent.length, 2);
  assert.deepEqual(keysOf(e.sent[1]), [chk(2446, 'NCS Tests')]);
  await e.run(36 * MIN);
  assert.equal(e.sent.length, 2, 'once');
});

test('#2104 shape: a check that joined the CI wake rides with it when Engineer never answered it (no lone wake), and several checks of one head get ONE follow-up statement', async () => {
  const e = setup(2104);
  await e.run(0);
  const fl = (r: number) => job(`Flaky Test Check (Run ${r})`, 'FAILURE', 52988515700, 100 + r);
  e.set([job('test', 'FAILURE', 52988515603, 1), fl(1), fl(2), job('NCS Tests', null, 52988515603, 2)]);
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1);
  e.set([job('test', 'FAILURE', 52988515603, 1), fl(1), fl(2), job('NCS Tests', 'FAILURE', 52988515603, 2)]);
  const woke = await sweep(e, chk(2104, 'NCS Tests'), 10, 12 * 60, 5);
  // Every wake that names NCS Tests also names the head's other failures: it never goes out alone.
  const ncsWakes = e.sent.filter((p) => keysOf(p).includes(chk(2104, 'NCS Tests')));
  assert.ok(ncsWakes.length >= 2, woke.join(','));
  assert.ok(ncsWakes.every((p) => keysOf(p).includes(chk(2104, 'test'))), JSON.stringify(ncsWakes.map(keysOf)));
  assert.equal((e.db.prepare("SELECT delivery FROM pr_watch_seen WHERE ext_id LIKE '%:NCS Tests'").get() as Json).delivery, 'merged');
  const lines = e.db.prepare("SELECT text FROM activity_log WHERE kind = 'work.ci_followup'").all() as Json[];
  assert.equal(lines.length, 1, 'one statement for the PR and head');
  assert.match(lines[0].text, /^rows-backend#2104 failed checks "test", "Flaky Test Check \(Run 1\)", "Flaky Test Check \(Run 2\)", "NCS Tests" at 6ec1b96 still fail after 3 wakes/);
});

test('the infra rerun path keeps its hold: a platform failure whose own run still has a job running is not rerun (nor woken) until that run finishes', async () => {
  const reruns: Json[] = [];
  const e = setup(2361, { failureLog: async () => 'Error: The runner has received a shutdown signal.', rerun: async (a) => (reruns.push(a), true) });
  await e.run(0);
  e.set([job('Flaky Test Check (Run 8)', 'FAILURE', 7, 1), job('Flaky Test Check (Run 9)', null, 7, 2)]);
  await e.run(5 * MIN);
  const id = 'ci:rows-backend/2361:Flaky Test Check (Run 8)';
  assert.deepEqual([getWork(e.db, id)!.owner, getWork(e.db, id)!.waiting_on], ['script', 'ci_running']);
  assert.equal(reruns.length, 0, 'GitHub refuses to rerun a run in progress');
  assert.equal(e.sent.length, 0, 'an infra failure is the script\'s, not Engineer\'s');
  e.set([job('Flaky Test Check (Run 8)', 'FAILURE', 7, 1), job('Flaky Test Check (Run 9)', 'SUCCESS', 7, 2)]);
  await e.run(10 * MIN);
  assert.equal(reruns.length, 1, 'rerun once its run finished');
  assert.equal(getWork(e.db, id)!.waiting_on, 'infra_rerun');
});

/** Passes every `step` minutes; before each, the rewake pass's part is played (a ledger-owned chk: target ends 30 minutes after its wake). Returns the minutes that woke Engineer on `key`. */
async function sweep(e: ReturnType<typeof setup>, key: string, from: number, to: number, step: number, each?: (m: number) => void): Promise<number[]> {
  const woke: number[] = [];
  for (let m = from; m <= to; m += step) {
    each?.(m);
    e.db.prepare("UPDATE wake_targets SET state = 'gave-up' WHERE state = 'waiting' AND woken_at <= ?").run(at((m - 30) * MIN).toISOString());
    const n0 = e.sent.length;
    await e.run(m * MIN);
    if (e.sent.slice(n0).some((p) => keysOf(p).includes(key))) woke.push(m);
  }
  return woke;
}

test('never silent after the dispatch cap: a code failure on Eric\'s PR is followed up 2 h, 4 h, then 8 h apart, with one work.ci_followup line and no escalation; it ends when the check is green', async () => {
  const e = setup(2754);
  await e.run(0);
  e.set([job('test', 'FAILURE', 52879040606, 9)]);
  const id = 'ci:rows-backend/2754:test';
  const woke = await sweep(e, chk(2754, 'test'), 5, 30 * 60, 5);
  assert.equal((e.db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE kind = ?').get(ESCALATION_KIND) as Json).n, 0, 'never escalated');
  assert.notEqual(getWork(e.db, id)!.state, 'escalated');
  const first = woke.slice(0, MAX_DISPATCHES);
  const follow = woke.slice(MAX_DISPATCHES);
  assert.equal(first.length, MAX_DISPATCHES);
  assert.ok(follow.length >= 3, 'followed up after the cap: ' + woke.join(','));
  const g = follow.map((m, i) => m - (i ? follow[i - 1] : first.at(-1)!));
  // Each follow-up waits its backoff from the latest wake (pass granularity 5 min).
  g.forEach((x, i) => assert.ok(x >= CI_FOLLOWUP_BACKOFF_MS[Math.min(i, CI_FOLLOWUP_BACKOFF_MS.length - 1)] / MIN && x <= CI_FOLLOWUP_BACKOFF_MS[Math.min(i, CI_FOLLOWUP_BACKOFF_MS.length - 1)] / MIN + 10, `follow-up ${i + 1} after ${x} min: ${woke.join(',')}`));
  const lines = e.db.prepare("SELECT text FROM activity_log WHERE kind = 'work.ci_followup'").all() as Json[];
  assert.equal(lines.length, 1, 'one statement per item and head');
  assert.match(lines[0].text, /^rows-backend#2754 failed check "test" at 6ec1b96 still fails after 3 wakes to Engineer and no fix path is recorded\. The board keeps waking Engineer on it/);
  const last = e.sent.filter((p) => keysOf(p).includes(chk(2754, 'test'))).at(-1)!;
  assert.match(String(last.text), /follow-up \d+ after 3 dispatches: still failing at 6ec1b96 with no fix path recorded/);
  // Green: resolved, no more wakes.
  e.set([job('test', 'SUCCESS', 52879040606, 10)]);
  await e.run(30 * 60 * MIN + 5 * MIN);
  assert.equal(getWork(e.db, id)!.state, 'resolved');
  const n = e.sent.length;
  await sweep(e, chk(2754, 'test'), 30 * 60 + 10, 40 * 60, 30);
  assert.equal(e.sent.length, n);
});

test('a follow-up ends when a fix path is recorded: Engineer raises its card as a question to Eric at this head (blocked on eric_card)', async () => {
  const e = setup(2755);
  await e.run(0);
  e.set([job('test', 'FAILURE', 1, 9)]);
  const id = 'ci:rows-backend/2755:test';
  await sweep(e, chk(2755, 'test'), 5, 6 * 60, 5);
  assert.ok(JSON.parse(getWork(e.db, id)!.detail!).followup, 'in follow-up');
  const card = writeCard(e.db, { id: 'engineer-pr-2755-seed-question', raised_by: 'Engineer', priority: 'high', tier: 'quick', title: 'test fails on dev data', group: '#2755', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2755', sha: SHA,
    context: 'The test fails because dev seeds a company the PR does not expect; fixing it needs a product decision on the seed.', question: 'Should the seed keep the exempt company?', what_happens_after: 'Engineer updates the test.', options: [{ id: 'a', label: 'Keep' }, { id: 'b', label: 'Drop' }] }, at(6 * 60 * MIN));
  assert.ok(card.ok, JSON.stringify(card));
  const n = e.sent.length;
  await sweep(e, chk(2755, 'test'), 6 * 60 + 5, 30 * 60, 15);
  assert.equal(e.sent.length, n, 'no wake while the question is with Eric');
  assert.equal(getWork(e.db, id)!.waiting_on, 'eric_card');
});

test('an item the old code left escalated at this head (dispatches exhausted, like #2754 and #2737 on Dec 31) goes back to the follow-up', async () => {
  const e = setup(2737);
  await e.run(0);
  e.set([job('test', 'FAILURE', 52778499101, 9)]);
  await sweep(e, chk(2737, 'test'), 5, 4 * 60, 5);
  const id = 'ci:rows-backend/2737:test';
  setWork(e.db, id, { state: 'escalated', card_id: 'grok-work-escalation-engineer-620ea76a6f', attempts: 3, dispatched_at: at(4 * 60 * MIN).toISOString() }, 'escalated:dispatches exhausted', at(4 * 60 * MIN).toISOString());
  const woke = await sweep(e, chk(2737, 'test'), 4 * 60 + 5, 12 * 60, 5);
  assert.notEqual(getWork(e.db, id)!.state, 'escalated');
  assert.equal(getWork(e.db, id)!.card_id, null);
  assert.ok(woke.length >= 1 && woke[0] >= 4 * 60 + 120, 'woken again after the 2 h backoff from its last dispatch: ' + woke.join(','));
  const reasons = (e.db.prepare('SELECT reason FROM work_transitions WHERE item_id = ?').all(id) as Json[]).map((r) => r.reason);
  assert.ok(reasons.includes('ci_followup_after_escalation'), reasons.join(','));
});

test('a stall on a failed check of Eric\'s own PR is not escalated to Grok Bot: the follow-up keeps it', async () => {
  process.env.AB_STALLED_BLOCKER_MS = String(60 * MIN);
  try {
    const e = setup(2756, { lastCall: () => at(0).toISOString() });
    await e.run(0);
    e.set([job('test', 'FAILURE', 1, 9)]);
    await sweep(e, chk(2756, 'test'), 5, 10 * 60, 5);
    assert.equal((e.db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE kind = ?').get(ESCALATION_KIND) as Json).n, 0);
    assert.notEqual(getWork(e.db, 'ci:rows-backend/2756:test')!.state, 'escalated');
  } finally { delete process.env.AB_STALLED_BLOCKER_MS; }
});
