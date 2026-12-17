import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { getWork, openWork } from '../src/work-ledger.ts';
import { wakeBot } from '../src/bot-wake.ts';
import { isNotReady, notReadyLabelOf } from '../src/not-ready.ts';
import { _resetCiPatterns } from '../src/ci-checks.ts';

// Eric, Dec 16 2026 11:18 AM ET: a PR labeled "Not Ready For Tests" (a draft, or not based on dev) gets no push, merge, rerun, Pint fix or wake from the board.
type Json = Record<string, any>;
const T0 = Date.parse('2026-12-16T16:30:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const LABEL = 'Not Ready For Tests 🚧';
const run = (name: string, conclusion: string | null, id = 111) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, detailsUrl: 'https://github.com/ROWSHR/rows-backend/actions/runs/' + id + '/job/9' });

const dir = mkdtempSync(join(tmpdir(), 'not-ready-'));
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
  const deps = {
    listPrs: async () => Object.keys(data).map((n) => ({ repo: 'rows-backend', number: Number(n) })), prData: (_r: string, n: number) => data[n] ?? null,
    work: {
      failureLog: async () => state.log, rerun: async (a: Json) => (reruns.push(a.pr), true), rerunRun: async (_r: string, id: string) => (reruns.push('run ' + id), true),
      jobs: { start: (kind: string, pr: string) => (jobs.push(kind + ' ' + pr), null), result: () => 'running' }, lastCall: () => null, grokSend: async (p: Json) => (grok.push(p), true),
      unlabel: async (_r: string, n: number, l: string) => (unlabeled.push(n + ' ' + l), data[n].labels.nodes = data[n].labels.nodes.filter((x: Json) => x.name !== l), true), ...work,
    },
  };
  return { db, state, sent, grok, reruns, jobs, unlabeled, run: (ms: number) => runPrWatch(db, at(ms), async (p: PrWatchPayload) => (sent.push(p), true), deps as any) };
}
const active = (db: ReturnType<typeof open>, pr: string) => db.prepare("SELECT count(*) AS n FROM wake_targets WHERE state = 'waiting' AND pr = ?").get(pr) as Json;

test('notReadyLabelOf matches the label by its words, in GraphQL or list shape', () => {
  assert.equal(notReadyLabelOf(prData(1, { labels: ['Ready For Review! 🥳', LABEL] })), LABEL);
  assert.equal(notReadyLabelOf({ labels: [{ name: 'not ready for tests' }] }), 'not ready for tests');
  assert.equal(notReadyLabelOf(prData(1, { labels: ['Ready For Review! 🥳'] })), null);
  assert.equal(notReadyLabelOf({}), null);
});

test('a labeled PR: no wake, no rerun, no merge or Pint job, no dispatch; its waiting wake target is closed; unlabeling sends what waited', async () => {
  const data: Record<number, Json> = { 10: prData(10), 11: prData(11) };
  const e = setup(data);
  await e.run(0);
  // #10 gets a real failure and wakes Engineer; then Eric labels it.
  data[10] = prData(10, { checks: [run('test', 'FAILURE')] });
  data[11] = prData(11, { labels: [LABEL], draft: true, base: 'ericb/parent' });
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1);
  assert.equal(active(e.db, 'rows-backend#10').n > 0, true);
  data[10] = prData(10, { labels: [LABEL], draft: true, base: 'ericb/parent', checks: [run('test', 'FAILURE')] });
  await e.run(10 * MIN);
  assert.equal(isNotReady(e.db, 'rows-backend#10'), true);
  assert.equal(active(e.db, 'rows-backend#10').n, 0, 'waiting wake target closed');
  // New trouble on both labeled PRs: an infra failure, a conflict, a Pint failure.
  e.state.log = 'Error: The runner has received a shutdown signal.';
  const sentBefore = e.sent.length;
  data[10] = prData(10, { labels: [LABEL], draft: true, base: 'ericb/parent', sha: 'bbbbbbb2', mergeable: 'CONFLICTING', checks: [run('test', 'FAILURE', 2), run('pint', 'FAILURE', 3)] });
  data[11] = prData(11, { labels: [LABEL], draft: true, base: 'ericb/parent', behind: 4, checks: [run('test', 'FAILURE', 4)] });
  for (let i = 1; i <= 8; i++) await e.run((10 + i * 20) * MIN);
  assert.equal(e.sent.length, sentBefore, 'Engineer is not woken for labeled PRs');
  assert.deepEqual(e.reruns, [], 'no rerun');
  assert.deepEqual(e.jobs, [], 'no merge or Pint job');
  assert.equal(e.grok.length, 0);
  assert.deepEqual(openWork(e.db, { pr: 'rows-backend#11' }).filter((w) => w.dispatched_at), [], 'nothing dispatched');
  assert.equal((e.db.prepare("SELECT count(*) AS n FROM pr_watch_seen WHERE pr = 'rows-backend#11' AND sent_at IS NULL").get() as Json).n > 0, true, 'its events wait unsent');
  // The label comes off because the PR is ready and based on dev (a draft or a stacked PR keeps it, and gets it back: test/hands-off-prs.test.ts): what waited is sent.
  data[11] = prData(11, { behind: 4, checks: [run('test', 'FAILURE', 4)] });
  await e.run(400 * MIN);
  assert.equal(isNotReady(e.db, 'rows-backend#11'), false);
  assert.ok(e.sent.length > sentBefore || e.reruns.length > 0 || e.jobs.length > 0, 'back to normal once the label is gone');
});

test('Eric, Dec 17 2026 3:24 PM ET: a labeled PR based on dev, draft or not, is worked and loses the label, with an activity line; a stacked PR keeps it', async () => {
  const data: Record<number, Json> = {
    20: prData(20, { labels: [LABEL], draft: false, base: 'dev' }),
    21: prData(21, { labels: [LABEL], draft: true, base: 'dev' }),
    22: prData(22, { labels: [LABEL], draft: false, base: 'ericb/parent' }),
    23: prData(23, { labels: ['Ready For Review! 🥳'], draft: false, base: 'dev' }),
  };
  const e = setup(data);
  await e.run(0);
  await e.run(5 * MIN);
  assert.deepEqual(e.unlabeled.sort(), ['20 ' + LABEL, '21 ' + LABEL], 'both PRs based on dev, the draft too');
  assert.equal(isNotReady(e.db, 'rows-backend#20'), false);
  assert.equal(isNotReady(e.db, 'rows-backend#21'), false, 'a draft on dev is worked, label or not');
  assert.equal(isNotReady(e.db, 'rows-backend#22'), true, 'a PR stacked on another branch keeps it');
  const lines = e.db.prepare("SELECT text, pr FROM activity_log WHERE kind = 'work.label_removed' ORDER BY pr").all() as Json[];
  assert.deepEqual(lines.map((l) => l.pr), ['rows-backend#20', 'rows-backend#21']);
  assert.match(lines[0].text, /its base is dev\. It is handled like any PR now/);
  assert.match(lines[1].text, /its base is dev \(still a draft\)/);
  // #20 is a normal PR now: a real failure wakes Engineer.
  data[20] = prData(20, { draft: false, base: 'dev', checks: [run('test', 'FAILURE', 9)], failure: true });
  const before = e.sent.length;
  e.run(10 * MIN);
  await e.run(15 * MIN);
  assert.ok(e.sent.length > before || openWork(e.db, { pr: 'rows-backend#20' }).length > 0, 'handled like any PR');
});

test('a labeled PR based on dev is worked at once even while the unlabel fails; the unlabel is tried again no sooner than 30 minutes', async () => {
  const data: Record<number, Json> = { 30: prData(30, { labels: [LABEL], draft: false, base: 'dev' }) };
  let ok = false, tries = 0;
  const e = setup(data, { unlabel: async () => (tries++, data[30].labels.nodes = ok ? [] : data[30].labels.nodes, ok) });
  await e.run(0);
  await e.run(5 * MIN);
  assert.equal(isNotReady(e.db, 'rows-backend#30'), false, 'the label is ignored on a PR based on dev');
  await e.run(10 * MIN);
  assert.equal(tries, 1);
  ok = true;
  await e.run(40 * MIN);
  assert.equal(tries, 2);
  assert.equal(data[30].labels.nodes.length, 0);
});

test('wakeBot drops items on a labeled PR for every task except Eric\'s nudge', async () => {
  const e = setup({ 40: prData(40, { labels: [LABEL], draft: true, base: 'ericb/parent' }) });
  await e.run(0);
  const sent: Json[] = [];
  const send = async (p: Json) => (sent.push(p), true);
  const entry = (pr: string, key: string) => ({ key, kind: 'check', ref: pr + ' check', pr, label: pr });
  const wake = (task: string, items: Json[]) => wakeBot({ db: e.db, kind: 'act', bot: 'engineer', items: items as any, send, payload: { event: 'x', to_bot: 'Engineer' }, task, at: at(1).toISOString(), refs: [] } as any);
  assert.equal(await wake('rewake', [entry('rows-backend#40', 'chk:rows-backend/40:test')]), false);
  assert.equal(sent.length, 0);
  assert.equal(await wake('pr-watch', [entry('rows-backend#40', 'chk:rows-backend/40:test'), entry('rows-backend#41', 'chk:rows-backend/41:test')]), true, 'the other PR still goes');
  assert.equal(sent.length, 1);
  assert.deepEqual(((sent[0].items ?? sent[0].wake?.items) as Json[]).map((i) => i.key), ['chk:rows-backend/41:test']);
  assert.equal(await wake('board-nudge', [entry('rows-backend#40', 'pr:rows-backend/40')]), true, 'Eric\'s nudge always goes');
  assert.equal(sent.length, 2);
});
