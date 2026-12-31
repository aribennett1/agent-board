import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { getWork, openWork } from '../src/work-ledger.ts';
import { wakeBot } from '../src/bot-wake.ts';
import { handsOffReason, isNotReady } from '../src/not-ready.ts';
import { readGithubWrites, writesOpenFor } from '../src/github-writes.ts';
import { openPrs } from '../src/dev-merge.ts';
import { readFileSync } from 'node:fs';
import { _resetCiPatterns } from '../src/ci-checks.ts';

// Eric, Dec 17 2026 2:57 PM ET, then 3:24 PM ET ("ignore the label ... focus on only PRs ... that are not on a stack"): a PR not based on dev is hands-off and labeled; one based on dev, draft or not, is worked and unlabeled. Before: a PR labeled "Not Ready For Tests" (a draft, or not based on dev) gets no push, merge, rerun, Pint fix or wake from the board.
type Json = Record<string, any>;
const T0 = Date.parse('2026-12-16T16:30:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const LABEL = 'Not Ready For Tests 🚧';
const run = (name: string, conclusion: string | null, id = 111) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, detailsUrl: 'https://github.com/ROWSHR/rows-backend/actions/runs/' + id + '/job/9' });

const dir = mkdtempSync(join(tmpdir(), 'hands-off-'));
const writesFile = join(dir, 'github-writes.env');
process.env.AB_GITHUB_WRITES_FILE = writesFile; // never the live switch file
const setWrites = (on: boolean, allow = '') => writeFileSync(writesFile, 'GITHUB_WRITES=' + (on ? 'on' : 'off') + '\nGITHUB_WRITES_ALLOW=' + allow + '\n');
const patterns = join(dir, 'ci-patterns.json');
writeFileSync(patterns, JSON.stringify({ platform: ['The runner (was lost|has received|lost communication)'], real: ['Failed asserting'], categories: { pint: ['Pint\\s+failed'] } }));
process.env.AB_CI_PATTERNS = patterns;
_resetCiPatterns();

function prData(n: number, o: Json = {}): Json {
  return {
    url: 'https://github.com/ROWSHR/rows-backend/pull/' + n, number: n, headRefOid: o.sha ?? 'aaaaaaa1', isDraft: !!o.draft, title: 'PR ' + n, author: { login: 'aribennett1' },
    labels: { nodes: (o.labels ?? []).map((name: string) => ({ name })) },
    mergeable: o.mergeable ?? 'MERGEABLE', baseRefName: o.base ?? 'dev', headRefName: 'ericb/pr-' + n, updatedAt: new Date(T0).toISOString(),
    baseRef: { compare: o.mergeable === 'CONFLICTING' ? null : { behindBy: o.behind ?? 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [] } } } }] },
  };
}

function setup(data: Record<number, Json>, work: Json = {}) {
  const state = { log: 'Failed asserting that false is true.' };
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const grok: Json[] = [];
  const reruns: string[] = [];
  const jobs: string[] = [];
  const unlabeled: string[] = [];
  const labeled: number[] = [];
  const deps = {
    listPrs: async () => Object.keys(data).map((n) => ({ repo: 'rows-backend', number: Number(n) })), prData: (_r: string, n: number) => data[n] ?? null,
    work: {
      failureLog: async () => state.log, rerun: async (a: Json) => (reruns.push(a.pr), true), rerunRun: async (_r: string, id: string) => (reruns.push('run ' + id), true),
      jobs: { start: (kind: string, pr: string) => (jobs.push(kind + ' ' + pr), null), result: () => 'running' }, lastCall: () => null, grokSend: async (p: Json) => (grok.push(p), true),
      unlabel: async (_r: string, n: number, l: string) => (unlabeled.push(n + ' ' + l), data[n].labels.nodes = data[n].labels.nodes.filter((x: Json) => x.name !== l), true), addLabel: async (_r: string, n: number) => (labeled.push(n), data[n].labels.nodes.push({ name: LABEL }), true), ...work,
    },
  };
  return { db, state, sent, grok, reruns, jobs, unlabeled, labeled, run: (ms: number) => runPrWatch(db, at(ms), async (p: PrWatchPayload) => (sent.push(p), true), deps as any) };
}
const active = (db: ReturnType<typeof open>, pr: string) => db.prepare("SELECT count(*) AS n FROM wake_targets WHERE state = 'waiting' AND pr = ?").get(pr) as Json;

const lines = (db: ReturnType<typeof open>, kind: string) => db.prepare('SELECT pr, text FROM activity_log WHERE kind = ?').all(kind) as Json[];
const deny = () => readFileSync(join(dir, 'github-writes-deny'), 'utf8');

test('handsOffReason: the base decides when it is known (draft or not, label or not); only no base falls back to the label', () => {
  assert.equal(handsOffReason(prData(1, { draft: true })), null);
  assert.equal(handsOffReason(prData(1, { draft: true, labels: [LABEL] })), null);
  assert.equal(handsOffReason(prData(1, { base: 'ericb/parent' })), 'not_dev');
  assert.equal(handsOffReason(prData(1, { base: 'ericb/parent', draft: true })), 'not_dev');
  assert.equal(handsOffReason(prData(1)), null);
  assert.equal(handsOffReason(prData(1, { base: 'main' })), null);
  assert.equal(handsOffReason({ isDraft: false }), null);
  assert.equal(handsOffReason({ labels: [{ name: LABEL }] }), 'labeled');
});

for (const [name, opts] of [['a PR not based on dev', { base: 'ericb/parent' }], ['a draft not based on dev', { base: 'ericb/parent', draft: true }]] as [string, Json][]) {
  test(name + ' with no label, writes ON: marked, label added once, nothing woken or worked, blocked for every write', async () => {
    setWrites(true);
    const data: Record<number, Json> = { 50: prData(50), 51: prData(51) };
    const e = setup(data);
    await e.run(0);
    data[50] = prData(50, { ...opts, checks: [run('test', 'FAILURE')] }); // a real failure that would wake Engineer on a normal PR
    data[51] = prData(51, { checks: [run('test', 'FAILURE', 5)] }); // a normal PR next to it
    for (let i = 1; i <= 4; i++) await e.run(i * 5 * MIN);
    assert.equal(isNotReady(e.db, 'rows-backend#50'), true);
    assert.deepEqual(e.labeled, [50], 'the label is added once, not on every poll');
    const added = lines(e.db, 'work.label_added');
    assert.equal(added.length, 1);
    assert.match(added[0].text, /Added "Not Ready For Tests 🚧" to rows-backend#50: its base is ericb\/parent, not dev/);
    assert.equal(e.sent.filter((p) => JSON.stringify(p).includes('rows-backend#50') || JSON.stringify(p).includes('/pull/50')).length, 0, 'no wake for the hands-off PR');
    assert.equal(e.sent.some((p) => JSON.stringify(p).includes('/pull/51')), true, 'the normal PR next to it is still woken');
    assert.deepEqual(e.reruns, []);
    assert.equal(active(e.db, 'rows-backend#50').n, 0);
    assert.match(deny(), /^50$/m);
    assert.match(deny(), /ericb\/pr-50/);
    assert.equal(readGithubWrites().on, true);
    assert.equal(writesOpenFor(e.db, 'rows-backend#50'), false, 'blocked even though the switch is on');
    assert.equal(writesOpenFor(e.db, 'rows-backend#50', 'ericb/pr-50'), false);
    assert.equal(writesOpenFor(e.db, 'rows-backend#51'), true);
    // The label now shows on GitHub: it stays, and nothing is added again.
    data[50] = prData(50, { ...opts, labels: [LABEL] });
    await e.run(90 * MIN);
    assert.deepEqual(e.labeled, [50]);
    // Its parent merges and GitHub retargets it to dev: worked at once, the label comes off (a draft too).
    data[50] = prData(50, { draft: !!opts.draft, labels: [LABEL] });
    await e.run(95 * MIN);
    assert.equal(isNotReady(e.db, 'rows-backend#50'), false);
    assert.deepEqual(e.unlabeled, ['50 ' + LABEL]);
    assert.doesNotMatch(deny(), /^50$/m);
    assert.equal(writesOpenFor(e.db, 'rows-backend#50'), true);
  });
}

test('writes OFF: a stacked PR is still marked and denied here at once, no label call is tried (held); it goes on once writes are on', async () => {
  setWrites(false, '52');
  const data: Record<number, Json> = { 52: prData(52, { draft: true, base: 'ericb/parent' }), 57: prData(57, { draft: true, labels: [LABEL] }) };
  const e = setup(data);
  await e.run(0);
  await e.run(10 * MIN);
  assert.equal(isNotReady(e.db, 'rows-backend#52'), true);
  assert.equal(isNotReady(e.db, 'rows-backend#57'), false, 'a labeled draft on dev is worked while writes are off too');
  assert.deepEqual(e.labeled, []);
  assert.deepEqual(e.unlabeled, [], 'the unlabel waits for writes too');
  assert.equal(lines(e.db, 'work.label_added').length, 0);
  assert.equal(writesOpenFor(e.db, 'rows-backend#52'), false, 'a listed exception is not one while hands-off');
  assert.equal(readGithubWrites().allow.includes('52'), false, 'taken out of the exceptions');
  setWrites(true);
  await e.run(20 * MIN);
  assert.deepEqual(e.labeled, [52]);
  assert.deepEqual(e.unlabeled, ['57 ' + LABEL]);
});

test('a failed label add is tried again no sooner than 30 minutes, with no activity line for it', async () => {
  setWrites(true);
  let n = 0;
  const data: Record<number, Json> = { 53: prData(53, { base: 'ericb/parent' }) };
  const e = setup(data, { addLabel: async () => (n++, false) });
  for (let i = 0; i < 6; i++) await e.run(i * 5 * MIN);
  assert.equal(n, 1);
  await e.run(40 * MIN);
  assert.equal(n, 2);
  assert.equal(lines(e.db, 'work.label_added').length, 0);
});

test('GB-353: a label that landed and is missing again (taken off, or retargeted away and back) is restored at the next pass after 5 minutes, not 30', async () => {
  setWrites(true);
  const data: Record<number, Json> = { 54: prData(54, { base: 'ericb/parent' }) };
  const e = setup(data);
  await e.run(0);
  assert.deepEqual(e.labeled, [54]);
  data[54] = prData(54, { base: 'ericb/parent' }); // someone takes the label off
  await e.run(2 * MIN);
  assert.deepEqual(e.labeled, [54], 'not within 5 minutes of the edit that landed');
  await e.run(6 * MIN);
  assert.deepEqual(e.labeled, [54, 54], 'restored at the next pass after that');
  // Retargeted to dev (label lifted), then back onto a stack 2 minutes later: labeled again at once (the add landed 6+ minutes ago).
  data[54] = prData(54, { labels: [LABEL] });
  await e.run(13 * MIN);
  assert.deepEqual(e.unlabeled, ['54 ' + LABEL]);
  data[54] = prData(54, { base: 'ericb/parent' });
  await e.run(15 * MIN);
  assert.deepEqual(e.labeled, [54, 54, 54]);
  assert.equal(lines(e.db, 'work.label_added').length, 3);
});

test('a draft based on dev, with or without the label, goes through the draft steps: marked ready once checks are green and QA passed the head', async () => {
  setWrites(true);
  const readied: number[] = [];
  const green = [run('test', 'SUCCESS')];
  const data: Record<number, Json> = { 56: prData(56, { draft: true, checks: green }), 58: prData(58, { draft: true, labels: [LABEL], checks: green }) };
  const e = setup(data, {
    qaRecords: () => [{ sha: 'aaaaaaa1', verdict: 'approve' }], markReady: async (_r: string, n: number) => (readied.push(n), true),
    afterReady: async () => ({ autoMerge: true, label: true }),
  });
  await e.run(0);
  await e.run(5 * MIN);
  assert.equal(isNotReady(e.db, 'rows-backend#56'), false);
  assert.equal(isNotReady(e.db, 'rows-backend#58'), false);
  assert.deepEqual(e.labeled, [], 'no label on a draft based on dev');
  assert.deepEqual(e.unlabeled, ['58 ' + LABEL]);
  assert.deepEqual(readied.sort(), [56, 58]);
});

test('a non-draft PR based on dev with no label is handled normally and writes are open for it', async () => {
  setWrites(true);
  const data: Record<number, Json> = { 55: prData(55) };
  const e = setup(data);
  await e.run(0);
  data[55] = prData(55, { checks: [run('test', 'FAILURE', 8)] });
  await e.run(15 * MIN);
  await e.run(25 * MIN);
  assert.equal(isNotReady(e.db, 'rows-backend#55'), false);
  assert.equal(e.sent.some((p) => JSON.stringify(p).includes('/pull/55')), true);
  assert.equal(writesOpenFor(e.db, 'rows-backend#55'), true);
  setWrites(false, '55');
  assert.equal(writesOpenFor(e.db, 'rows-backend#55'), true, 'off: an exception still goes out');
});

test('openPrs (dev-merge): a PR not based on dev is notReady; one based on dev is not, draft or labeled', async () => {
  const gh = async () => JSON.stringify([
    { number: 1, headRefName: 'a', baseRefName: 'dev', isDraft: true, labels: [] },
    { number: 2, headRefName: 'b', baseRefName: 'a', isDraft: false, labels: [] },
    { number: 3, headRefName: 'c', baseRefName: 'dev', isDraft: false, labels: [] },
    { number: 4, headRefName: 'd', baseRefName: 'dev', isDraft: true, labels: [{ name: LABEL }] },
  ]);
  const prs = await openPrs('ROWSHR/rows-backend', ['aribennett1'], gh as any);
  assert.deepEqual(prs.map((p) => [p.headRefName, p.notReady]), [['a', false], ['b', true], ['c', false], ['d', false]]);
});
