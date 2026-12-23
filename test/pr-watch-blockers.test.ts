import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-07T15:00:00.000Z'); // Monday 10 AM ET
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const url = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;

const GATE = (lines: string[]) => `<!-- review-gate -->\n### Review gate: Tier 2 — 2 human approvals\n\n**Waiting on:**\n${lines.join('\n')}\n\n**Why this tier**\n`;

function prData(n: number, o: Json = {}): Json {
  return {
    url: url(n), number: n, headRefOid: o.sha ?? 'aaaaaaa1', isDraft: !!o.draft, title: `PR ${n}`,
    mergeable: o.mergeable ?? 'MERGEABLE', baseRefName: o.base ?? 'dev', headRefName: `ericb/pr-${n}`,
    updatedAt: o.updatedAt ?? new Date(T0).toISOString(),
    baseRef: { compare: o.mergeable === 'CONFLICTING' && o.behind === undefined ? null : { behindBy: o.behind ?? 0 } }, // a CONFLICTING head with no compare: GitHub's word stands (src/pr-blockers.ts isConflicting)
    comments: { nodes: o.gate ? [{ author: { login: 'github-actions' }, body: GATE(o.gate) }] : [] },
    reviews: { nodes: [] },
    author: { login: 'aribennett1' },
    ...(o.requested || o.approved ? { reviewRequests: { nodes: (o.requested ?? []).map((l: string) => ({ requestedReviewer: { login: l } })) }, latestReviews: { nodes: (o.approved ?? []).map((l: string) => ({ state: 'APPROVED', author: { login: l } })) } } : {}),
    reviewThreads: { nodes: o.threads ?? [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [] } } } }] },
  };
}

function setup(prs: { number: number; takeover?: boolean }[], data: Record<number, Json>) {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  const deps = { listPrs: async () => prs.map((p) => ({ repo: 'rows-backend', ...p })), prData: (_r: string, n: number) => data[n] ?? null };
  return { db, sent, data, run: (ms: number) => runPrWatch(db, at(ms), send, deps) };
}
const kindsOf = (p: PrWatchPayload | undefined) => (p?.prs ?? []).flatMap((g) => g.events.map((e) => `${g.pr} ${e.kind}`)).sort();
const board = (db: ReturnType<typeof open>): Json[] => { const r = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json | undefined; return r ? JSON.parse(r.json).decisions ?? [] : []; };

test('merge blockers on a later pass wake Engineer as act items with a placeholder card each; base behind is FYI only', async () => {
  const data = { 10: prData(10) };
  const e = setup([{ number: 10 }], data);
  await e.run(0); // seeding pass
  data[10] = prData(10, { mergeable: 'CONFLICTING', behind: 5, gate: ['- ⏳ 0/2 human approvals on the current commit'] });
  const r = await e.run(5 * MIN);
  assert.equal(r.woke, true);
  assert.deepEqual(kindsOf(e.sent[0]), ['rows-backend#10 conflict', 'rows-backend#10 missing_approvals']);
  assert.deepEqual((e.sent[0].fyi ?? []).flatMap((g) => g.events.map((x) => x.kind)), ['base_behind']);
  assert.ok(e.sent[0].text.includes('FYI (no action required):'));
  assert.ok(e.sent[0].text.includes('dev-merge-loop.sh'));
  const ids = board(e.db).map((d) => d.id).sort();
  assert.deepEqual(ids, ['engineer-prc-10-blk-conflict-aaaaaaa', 'engineer-prc-10-blk-missing-approvals-aaaaaaa']);
  assert.ok(board(e.db).every((d) => d.kind === 'statement'));
  const items = (e.sent[0] as Json).items as Json[];
  assert.ok(items.some((i) => String(i.ref).includes('card engineer-prc-10-blk-conflict-aaaaaaa (re-raise this id)')), JSON.stringify(items));
});

test('base behind alone never wakes Engineer', async () => {
  const data = { 10: prData(10) };
  const e = setup([{ number: 10 }], data);
  await e.run(0);
  data[10] = prData(10, { behind: 3 });
  const r = await e.run(5 * MIN);
  assert.equal(r.woke, false);
  assert.equal(e.sent.length, 0);
});

test('one wake per blocker per head SHA: the same state is not woken again; a new head with the same blocker is', async () => {
  const data = { 10: prData(10) };
  const e = setup([{ number: 10 }], data);
  await e.run(0);
  data[10] = prData(10, { mergeable: 'CONFLICTING' });
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1);
  await e.run(60 * MIN);
  assert.equal(e.sent.length, 1, 'same head, same blocker: no repeat');
  data[10] = prData(10, { mergeable: 'CONFLICTING', sha: 'bbbbbbb2' });
  await e.run(120 * MIN);
  assert.equal(e.sent.length, 2, 'new head, still conflicting: one new wake');
});

test('a blocker that is gone is cleared: pending row cancelled, wake target closed, untouched placeholder closed', async () => {
  const data = { 10: prData(10) };
  const e = setup([{ number: 10 }], data);
  await e.run(0);
  data[10] = prData(10, { mergeable: 'CONFLICTING' });
  await e.run(5 * MIN);
  assert.equal((e.db.prepare("SELECT state FROM wake_targets WHERE item_key LIKE 'blk:%'").get() as Json).state, 'waiting');
  data[10] = prData(10);
  await e.run(10 * MIN);
  assert.equal((e.db.prepare("SELECT state FROM wake_targets WHERE item_key LIKE 'blk:%'").get() as Json).state, 'closed');
  const card = board(e.db).find((d) => d.id === 'engineer-prc-10-blk-conflict-aaaaaaa');
  assert.equal(card?.answer?.answer, 'script');
});

test('a blocker pending but not yet sent is cancelled when it is gone before dispatch', async () => {
  const data = { 10: prData(10) };
  const e = setup([{ number: 10 }], data);
  await e.run(0);
  data[10] = prData(10, { mergeable: 'CONFLICTING', gate: ['- ⏳ 0/2 human approvals on the current commit'] });
  await e.run(5 * MIN); // sent
  data[10] = prData(10, { mergeable: 'CONFLICTING', sha: 'bbbbbbb2', gate: ['- ⏳ 0/2 human approvals on the current commit'] });
  // The new-head blockers are new events (not absorbed by the first wake); Engineer's webhook refuses this one, so they stay pending.
  const refused = await runPrWatch(e.db, at(10 * MIN), async () => false, { listPrs: async () => [{ repo: 'rows-backend', number: 10 }], prData: () => data[10] });
  assert.equal(refused.woke, false);
  data[10] = prData(10, { sha: 'bbbbbbb2' });
  await e.run(11 * MIN);
  const rows = e.db.prepare("SELECT kind, ext_id, delivery FROM pr_watch_seen WHERE kind IN ('conflict','missing_approvals') ORDER BY ext_id").all() as Json[];
  assert.ok(rows.filter((x) => x.ext_id.startsWith('bbbbbbb2')).every((x) => x.delivery === 'cancelled'), JSON.stringify(rows));
});

test('a failed check gets a placeholder card like a comment does', async () => {
  const data = { 10: prData(10) };
  const e = setup([{ number: 10 }], data);
  await e.run(0);
  data[10] = prData(10, { checks: [{ __typename: 'CheckRun', name: 'test', conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: 'https://ci.example/run' }] });
  await e.run(5 * MIN);
  assert.deepEqual(board(e.db).map((d) => d.id), ['engineer-prc-10-blk-failed-check-test-aaaaaaa']);
});

test('a taken-over PR (Zach) read for the first time seeds its old comments but sends its current failed check and blockers', async () => {
  const data = {
    10: prData(10),
    1897: prData(1897, {
      mergeable: 'CONFLICTING',
      checks: [{ __typename: 'CheckRun', name: 'test', conclusion: 'TIMED_OUT', status: 'COMPLETED', detailsUrl: 'https://ci.example/z' }],
      threads: [{ isResolved: false, comments: { nodes: [{ author: { login: 'zedatrix' }, body: 'old comment', url: `${url(1897)}#discussion_r5`, createdAt: '2026-11-20T00:00:00Z' }] } }],
    }),
  };
  const e = setup([{ number: 10 }], data);
  await e.run(0); // global seed
  const e2deps = [{ number: 10 }, { number: 1897, takeover: true }];
  const sent: PrWatchPayload[] = [];
  const r = await runPrWatch(e.db, at(5 * MIN), async (p) => (sent.push(p), true), { listPrs: async () => e2deps.map((p) => ({ repo: 'rows-backend', ...p })), prData: (_x: string, n: number) => (data as Record<number, Json>)[n] ?? null });
  assert.equal(r.woke, true);
  assert.deepEqual(kindsOf(sent[0]), ['rows-backend#1897 conflict', 'rows-backend#1897 failed_check']);
  const old = e.db.prepare("SELECT delivery FROM pr_watch_seen WHERE pr = 'rows-backend#1897' AND kind = 'review_comment'").get() as Json;
  assert.equal(old.delivery, 'seeded');
});

test('stuck draft: a draft idle for a day wakes Engineer; a stacked draft or one Eric keeps a draft does not', async () => {
  const old = new Date(T0 - 2 * 24 * 3_600_000).toISOString();
  const data: Record<number, Json> = { 10: prData(10), 20: prData(20), 30: prData(30) };
  const e = setup([{ number: 10 }, { number: 20 }, { number: 30 }], data);
  await e.run(0);
  data[10] = prData(10, { draft: true, updatedAt: old });
  data[20] = prData(20, { draft: true, updatedAt: old, base: 'ericb/parent' });
  data[30] = prData(30, { draft: true, updatedAt: old });
  e.db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [
    { id: 'engineer-pr-30-draft', raised_by: 'Engineer', title: 'Keep #30 a draft?', question: 'Mark ready?', group: 'rows-backend#30', answer: { answer: 'keep-draft', answer_label: 'Keep as draft', answered_at: '2026-12-06T00:00:00Z' } },
  ] }));
  await e.run(5 * MIN);
  const kinds = e.sent.flatMap((p) => kindsOf(p));
  assert.deepEqual(kinds, ['rows-backend#10 stuck_draft']);
});

const GATE_2 = ['- ⏳ 0/2 human approvals on the current commit'];
const targetStates = (e: ReturnType<typeof setup>) => (e.db.prepare("SELECT state FROM wake_targets WHERE item_kind = 'missing_approvals' ORDER BY rowid").all() as Json[]).map((r) => r.state);

test('missing approvals with any human reviewer on the PR (asked or approved) waits on reviewers: no wake, no card; none at all wakes Engineer', async () => {
  const data: Record<number, Json> = { 10: prData(10), 11: prData(11), 12: prData(12), 13: prData(13) };
  const e = setup([{ number: 10 }, { number: 11 }, { number: 12 }, { number: 13 }], data);
  await e.run(0);
  data[10] = prData(10, { gate: GATE_2, requested: ['vladutdb', 'abucurows'] });
  data[11] = prData(11, { gate: GATE_2, requested: ['vladutdb'], approved: ['alexmglover'] });
  // Dec 23 2026: one reviewer on a PR that needs two is still waiting on reviewers (#2441, #2104, #2024); only a PR with nobody on it wakes Engineer.
  data[12] = prData(12, { gate: GATE_2, requested: ['vladutdb'] });
  data[13] = prData(13, { gate: GATE_2, requested: [], approved: [] });
  await e.run(5 * MIN);
  assert.deepEqual(e.sent.flatMap(kindsOf), ['rows-backend#13 missing_approvals']);
  assert.deepEqual(board(e.db).map((d) => d.id), ['engineer-prc-13-blk-missing-approvals-aaaaaaa']);
});

test('a required approver nobody assigned still wakes Engineer even when the head count is met', async () => {
  const data = { 10: prData(10) };
  const e = setup([{ number: 10 }], data);
  await e.run(0);
  data[10] = prData(10, { gate: ['- ⏳ 2/2 human approvals on the current commit', '- ⏳ Approval from `zedatrix`'], requested: ['vladutdb', 'abucurows'] });
  await e.run(5 * MIN);
  assert.deepEqual(kindsOf(e.sent[0]), ['rows-backend#10 missing_approvals']);
});

test('a parked PR whose reviewers all drop off wakes Engineer again; an item already open is closed once a reviewer is on it', async () => {
  const data = { 10: prData(10) };
  const e = setup([{ number: 10 }], data);
  await e.run(0);
  data[10] = prData(10, { gate: GATE_2, requested: [], approved: [] });
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1);
  assert.deepEqual(targetStates(e), ['waiting']);
  data[10] = prData(10, { gate: GATE_2, requested: ['vladutdb', 'abucurows'] });
  await e.run(10 * MIN);
  assert.deepEqual(targetStates(e), ['closed'], 'parked: its wake target is closed, so no reminder or recovery re-wake can pick it up');
  await e.run(70 * MIN);
  assert.equal(e.sent.length, 1, 'parked: no more wakes');
  data[10] = prData(10, { gate: GATE_2, requested: [], approved: [] });
  await e.run(80 * MIN);
  assert.equal(e.sent.length, 2, 'every reviewer dropped: Engineer is woken again for the same head');
  assert.deepEqual(kindsOf(e.sent[1]), ['rows-backend#10 missing_approvals']);
  assert.deepEqual(targetStates(e), ['waiting'], 'the same target is open again');
});
