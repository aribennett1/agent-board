import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { NOTICE_TAIL, runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z'); // Thursday 5 AM ET
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const base = 'https://github.com/ROWSHR/rows-backend/pull/';
const run = (n: string) => `https://github.com/ROWSHR/rows-backend/actions/runs/${n}`;
const fail = (name: string) => ({ __typename: 'CheckRun', name, conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: run(name) });
const pr = (num: number, o: { checks?: Json[]; comments?: Json[]; sha?: string } = {}): Json => ({
  url: `${base}${num}`, headRefOid: o.sha ?? 'aaa',
  reviewThreads: { nodes: [{ comments: { nodes: o.comments ?? [] } }] },
  reviews: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [] } } } }] },
});

function setup(initial: Record<number, Json> = { 2114: pr(2114) }, sendOk = true) {
  const db = open(':memory:');
  let data = initial;
  let ok = sendOk;
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), ok);
  const deps = { listPrs: async () => Object.keys(data).map((n) => ({ repo: 'rows-backend', number: Number(n) })), prData: (_r: string, n: number) => data[n] ?? null };
  return {
    db, sent, set: (d: Record<number, Json>) => void (data = d), setOk: (v: boolean) => void (ok = v),
    run: (ms: number, extra: Json = {}) => runPrWatch(db, at(ms), send, { ...deps, ...extra }),
    notes: () => db.prepare("SELECT id, bot, text, json_extract(data, '$.link') AS link, at AS created_at FROM activity_log WHERE kind = 'ci.failed' ORDER BY id").all() as Json[],
  };
}
const seeded = async (e: ReturnType<typeof setup>) => { await e.run(0); }; // first pass: backlog is quiet

test('a new failed check posts one Grok Bot notice in the same run, even when the wake send fails (and then does not claim Engineer is on it)', async () => {
  const e = setup();
  await seeded(e);
  e.setOk(false);
  e.set({ 2114: pr(2114, { checks: [fail('contract-tests')] }) });
  const r = await e.run(10 * MIN);
  assert.equal(r.woke, false);
  const n = e.notes();
  assert.equal(n.length, 1);
  assert.equal(n[0].bot, 'Grok Bot');
  assert.equal(n[0].link, `${base}2114`);
  assert.ok(n[0].text.startsWith(`[#2114](${base}2114) [contract-tests](${run('contract-tests')}) failed at 5:10 AM ET.\n\n`));
  assert.ok(!n[0].text.includes('Engineer is on it'));
  assert.ok(n[0].text.endsWith(NOTICE_TAIL));
  assert.ok(n[0].text.length <= 800);
});

test('several checks on one PR make one notice; two PRs make two', async () => {
  const e = setup({ 2114: pr(2114), 2115: pr(2115) });
  await seeded(e);
  e.set({ 2114: pr(2114, { checks: [fail('a'), fail('b')] }), 2115: pr(2115, { checks: [fail('c')] }) });
  await e.run(10 * MIN);
  const n = e.notes();
  assert.equal(n.length, 2);
  assert.ok(n[0].text.includes(`[a](${run('a')}), [b](${run('b')}) failed at`));
  assert.ok(n[1].text.startsWith(`[#2115](${base}2115) [c]`));
});

test('a long list of failures is clipped under 800 characters', async () => {
  const e = setup();
  await seeded(e);
  e.set({ 2114: pr(2114, { checks: Array.from({ length: 30 }, (_, i) => fail(`check-number-${i}`)) }) });
  await e.run(10 * MIN);
  const [n] = e.notes();
  assert.ok(n.text.includes('and 25 more failed at'));
  assert.ok(n.text.length <= 800);
});

test('the same failure on later polls is not announced again; a new sha with the same check is', async () => {
  const e = setup();
  await seeded(e);
  e.set({ 2114: pr(2114, { checks: [fail('t')] }) });
  await e.run(10 * MIN);
  await e.run(20 * MIN);
  await e.run(40 * MIN);
  assert.equal(e.notes().length, 1);
  e.set({ 2114: pr(2114, { checks: [fail('t')], sha: 'bbb' }) });
  await e.run(60 * MIN);
  assert.equal(e.notes().length, 2);
});

test('the first-run backlog is quiet', async () => {
  const e = setup({ 2114: pr(2114, { checks: [fail('t')] }) });
  await e.run(0);
  assert.equal(e.notes().length, 0);
});

test('a new review comment alone posts no notice', async () => {
  const e = setup();
  await seeded(e);
  e.set({ 2114: pr(2114, { comments: [{ author: { login: 'cursor' }, body: 'Bug', url: `${base}2114#discussion_r1` }] }) });
  const r = await e.run(10 * MIN);
  assert.equal(r.found, 1);
  assert.equal(e.notes().length, 0);
});

test('dryRun posts no notice', async () => {
  const e = setup();
  await seeded(e);
  e.set({ 2114: pr(2114, { checks: [fail('t')] }) });
  await e.run(10 * MIN, { dryRun: true });
  assert.equal(e.notes().length, 0);
});

test('a second failed check while an open wake carried the first gets its own wake and its own notice', async () => {
  const e = setup();
  await seeded(e);
  e.set({ 2114: pr(2114, { checks: [fail('one')] }) });
  assert.equal((await e.run(10 * MIN)).woke, true);
  e.set({ 2114: pr(2114, { checks: [fail('one'), fail('two')] }) });
  const r = await e.run(15 * MIN);
  assert.equal(r.woke, true, 'not absorbed by the first wake');
  assert.equal(e.sent.length, 2);
  const n = e.notes();
  assert.equal(n.length, 2);
  assert.ok(n[1].text.includes(`[two](${run('two')}) failed at`) && !n[1].text.includes('[one]'));
});
