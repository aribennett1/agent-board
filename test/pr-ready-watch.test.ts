import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { withoutHandsOff } from './hands-off-off.ts';
import { checksGreen, runPrReadyWatch, type ReadyPayload } from '../src/pr-ready-watch.ts';

type Json = Record<string, any>;
const cfg = loadReviewPushConfig({});
const NOW = new Date('2026-12-10T15:00:00.000Z'); // Thursday, outside quiet hours

const run = (name: string, o: Json = {}): Json => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'SUCCESS', ...o });
const GREEN = [run('test'), run('Cursor Bugbot', { conclusion: 'NEUTRAL' }), run('Review Gate', { conclusion: 'SKIPPED' })];
const draft = (number: number, sha: string, o: Json = {}): Json => ({
  number, url: `https://github.com/ROWSHR/rows-backend/pull/${number}`, title: `PR ${number}`, headRefOid: sha, headRefName: `eric/pr-${number}`, baseRefName: 'dev', isDraft: true,
  author: { login: 'aribennett1' }, mergeable: 'MERGEABLE', statusCheckRollup: GREEN, ...o,
});

function setup() {
  const db = open(':memory:');
  const sent: ReadyPayload[] = [];
  let ok: boolean | ((p: ReadyPayload) => boolean) = true;
  const open_: Record<string, Json[]> = { aribennett1: [], zachflower: [] };
  const merged: Record<string, Json[]> = { aribennett1: [], zachflower: [] };
  const byHead: Record<string, Json[] | Error> = {};
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args.includes('--head')) { const l = byHead[args[args.indexOf('--head') + 1]]; if (l instanceof Error) throw l; return JSON.stringify(l ?? []); }
    const a = args[args.indexOf('--author') + 1];
    return JSON.stringify((args[args.indexOf('--state') + 1] === 'merged' ? merged : open_)[a] ?? []);
  };
  const send = async (p: ReadyPayload) => (sent.push(p), typeof ok === 'function' ? ok(p) : ok);
  return {
    db, sent, calls, open_, merged, byHead,
    deliverOk: (v: boolean | ((p: ReadyPayload) => boolean)) => void (ok = v),
    run: (real = false) => (real ? runPrReadyWatch(db, { gh, send, now: () => NOW, config: cfg }) : withoutHandsOff(() => runPrReadyWatch(db, { gh, send, now: () => NOW, config: cfg }))), // real: the board's own rule (a draft wakes nobody); the rest test the watch's own logic
    seen: () => db.prepare('SELECT pr, head_sha, reason, detail FROM pr_ready_seen ORDER BY pr, reason').all().map((r) => ({ ...r })) as Json[],
  };
}

test('checksGreen: every check passed and the required one ran; empty, pending, failed or missing test is not green', () => {
  assert.equal(checksGreen(GREEN), true);
  assert.equal(checksGreen([]), false);
  assert.equal(checksGreen(null), false);
  assert.equal(checksGreen([run('test', { status: 'QUEUED', conclusion: null }), ...GREEN.slice(1)]), false);
  assert.equal(checksGreen([run('test', { conclusion: 'FAILURE' })]), false);
  assert.equal(checksGreen([run('Cursor Bugbot')]), false, 'a push shows its fast checks first: no test yet is not green');
  assert.equal(checksGreen([run('lint')], ['lint']), true);
  assert.equal(checksGreen([run('test'), { __typename: 'StatusContext', context: 'ci/x', state: 'PENDING' }]), false);
  assert.equal(checksGreen([run('test'), { __typename: 'StatusContext', context: 'ci/x', state: 'SUCCESS' }]), true);
});

test('a draft whose checks are all green wakes QA once with its number, title, head SHA, base and the reason', async () => {
  const e = setup();
  e.open_.aribennett1 = [draft(7, 'abc1234567')];
  const r = await e.run();
  assert.equal(r.delivered, true);
  assert.equal(e.sent.length, 1);
  const p = e.sent[0] as Json;
  assert.equal(p.event, 'pr.ready_check');
  assert.equal(p.to_bot, 'QA');
  assert.equal(p.agent_id, cfg.agentId);
  assert.equal(p.wake, 'act');
  assert.deepEqual(p.prs, [{ number: 7, url: 'https://github.com/ROWSHR/rows-backend/pull/7', title: 'PR 7', head_sha: 'abc1234567', base: 'dev', author: 'aribennett1', mergeable: 'MERGEABLE', reason: 'checks_green', detail: null }]);
  assert.equal(p.items[0].key, 'mypr:rows-backend/7');
  assert.equal(p.items[0].proof, 'ab say --ref mypr:rows-backend/7');
  assert.match(p.instruction, /ab qa-record --pass/);
  assert.match(p.instruction, /Do not mark it ready yourself/);
  assert.match(p.text, /every check passed/);
  assert.deepEqual(e.seen(), [{ pr: 7, head_sha: 'abc1234567', reason: 'checks_green', detail: null }]);
  const target = e.db.prepare('SELECT state, wake_kind FROM wake_targets WHERE bot = ?').get('QA') as Json;
  assert.deepEqual({ ...target }, { state: 'waiting', wake_kind: 'act' });
});

test('dedupe per (PR, head sha, reason): a second pass is silent, a new head wakes again, and a failing check does not wake', async () => {
  const e = setup();
  e.open_.aribennett1 = [draft(7, 'aaa1111')];
  await e.run();
  e.sent.length = 0;
  await e.run();
  assert.equal(e.sent.length, 0);
  e.open_.aribennett1 = [draft(7, 'bbb2222', { statusCheckRollup: [run('test', { conclusion: 'FAILURE' }), ...GREEN.slice(1)] })];
  await e.run();
  assert.equal(e.sent.length, 0, 'red at the new head');
  e.open_.aribennett1 = [draft(7, 'bbb2222')];
  await e.run();
  assert.deepEqual(e.sent.map((p) => p.prs[0].head_sha), ['bbb2222']);
  assert.equal(e.seen().length, 2);
});

test('a ready (non-draft) PR, queued checks and a PR with no checks yet never wake', async () => {
  const e = setup();
  e.open_.aribennett1 = [draft(1, 'a1', { isDraft: false }), draft(2, 'a2', { statusCheckRollup: [run('test', { status: 'QUEUED', conclusion: null }), ...GREEN.slice(1)] }), draft(3, 'a3', { statusCheckRollup: [] })];
  const r = await e.run();
  assert.equal(r.seen, 2, 'only drafts are counted');
  assert.equal(e.sent.length, 0);
});

test('a taken-over PR (Zach\'s) is watched like Eric\'s own', async () => {
  const e = setup();
  e.open_.zachflower = [draft(1980, 'z1', { author: { login: 'zachflower' } })];
  await e.run();
  assert.deepEqual(e.sent.map((p) => [p.prs[0].number, p.prs[0].author]), [[1980, 'zachflower']]);
});

test('a stacked draft whose parent PR is still open does not wake on green; it wakes with base_merged once the parent merged (branch kept)', async () => {
  const e = setup();
  e.open_.aribennett1 = [draft(10, 'p1', { headRefName: 'eric/parent' }), draft(11, 'c1', { headRefName: 'eric/child', baseRefName: 'eric/parent' })];
  await e.run();
  assert.deepEqual(e.sent.map((p) => p.prs[0].number), [10], 'the parent is green and wakes; the child waits for it');
  e.sent.length = 0;
  // the parent merged: it left the open list and is in the merged list; the child still points at its branch
  e.open_.aribennett1 = [draft(11, 'c1', { headRefName: 'eric/child', baseRefName: 'eric/parent' })];
  e.merged.aribennett1 = [{ number: 10, headRefName: 'eric/parent', mergedAt: '2026-12-10T14:00:00Z' }];
  await e.run();
  assert.deepEqual(e.sent.map((p) => [p.prs[0].number, p.prs[0].reason, p.prs[0].detail]), [[11, 'base_merged', 'eric/parent'], [11, 'checks_green', null]]);
  assert.equal(e.db.prepare('SELECT branch FROM pr_merged_seen WHERE pr = 10').get()?.branch, 'eric/parent');
  e.sent.length = 0;
  await e.run();
  assert.equal(e.sent.length, 0, 'one wake per reason');
});

test('GitHub retargets the child to dev when its parent merges: the remembered old base shows the merge', async () => {
  const e = setup();
  const notGreen = [run('test', { status: 'IN_PROGRESS', conclusion: null }), ...GREEN.slice(1)];
  e.open_.aribennett1 = [draft(11, 'c1', { baseRefName: 'eric/parent', statusCheckRollup: notGreen })];
  await e.run();
  assert.equal(e.sent.length, 0);
  assert.equal(e.db.prepare('SELECT base FROM pr_draft_base WHERE pr = 11').get()?.base, 'eric/parent');
  e.byHead['eric/parent'] = [{ number: 10, state: 'MERGED', mergedAt: '2026-12-10T14:00:00Z' }];
  e.open_.aribennett1 = [draft(11, 'c2', { baseRefName: 'dev', statusCheckRollup: notGreen })];
  await e.run();
  assert.deepEqual(e.sent.map((p) => [p.prs[0].reason, p.prs[0].detail, p.prs[0].base]), [['base_merged', 'eric/parent', 'dev']]);
  assert.equal(e.db.prepare('SELECT base FROM pr_draft_base WHERE pr = 11').get()?.base, 'dev');
});

test('a teammate\'s parent PR is looked up by its branch: open means wait, merged means wake; retargeting off an unmerged base does not wake', async () => {
  const e = setup();
  e.open_.aribennett1 = [draft(2361, 's1', { baseRefName: 'alexg/salaried' })];
  e.byHead['alexg/salaried'] = [{ number: 1942, state: 'OPEN', mergedAt: null }];
  await e.run();
  assert.equal(e.sent.length, 0);
  assert.ok(e.calls.some((c) => c.includes('--head') && c.includes('alexg/salaried')));
  e.byHead['alexg/salaried'] = [{ number: 1942, state: 'MERGED', mergedAt: '2026-12-10T14:00:00Z' }];
  await e.run();
  assert.deepEqual(e.sent.map((p) => [p.prs[0].reason, p.prs[0].detail]), [['base_merged', 'alexg/salaried'], ['checks_green', null]]);
  const e2 = setup();
  e2.open_.aribennett1 = [draft(5, 'x1', { baseRefName: 'someone/old', statusCheckRollup: [] })];
  await e2.run();
  e2.byHead['someone/old'] = [{ number: 9, state: 'OPEN', mergedAt: null }];
  e2.open_.aribennett1 = [draft(5, 'x2', { baseRefName: 'dev', statusCheckRollup: [] })];
  await e2.run();
  assert.equal(e2.sent.length, 0, 'retargeted by hand while the old base is still open');
});

test('a failed lookup or listing wakes no one and leaves the ledger alone; a failed delivery retries next tick and is not recorded', async () => {
  const e = setup();
  e.open_.aribennett1 = [draft(1, 'a1'), draft(2, 'a2')];
  e.deliverOk(false);
  const r = await e.run();
  assert.equal(r.failed, 1);
  assert.equal(e.sent.length, 1, 'stops at the first failure');
  assert.deepEqual(e.seen(), []);
  e.deliverOk(true);
  e.sent.length = 0;
  await e.run();
  assert.deepEqual(e.sent.map((p) => p.prs[0].number), [1, 2]);
  const bad = setup();
  const r2 = await runPrReadyWatch(bad.db, { gh: async () => { throw new Error('gh down'); }, send: async () => true, now: () => NOW, config: cfg });
  assert.equal(r2.failed, 1);
});

test('a dry run reads and reports but writes nothing and sends nothing', async () => {
  const e = setup();
  e.open_.aribennett1 = [draft(7, 'abc1234')];
  const r = await withoutHandsOff(() => runPrReadyWatch(e.db, { gh: async (a) => JSON.stringify(a.includes('merged') || a.includes('zachflower') ? [] : [draft(7, 'abc1234')]), send: async () => { throw new Error('sent'); }, now: () => NOW, config: cfg, dryRun: true }));
  assert.equal(r.woke.length, 1);
  assert.deepEqual(e.seen(), []);
  assert.equal((e.db.prepare('SELECT COUNT(*) AS n FROM pr_draft_base').get() as Json).n, 0);
});

test('AB_PR_READY_REQUIRED-style override: other required checks are honoured', async () => {
  const e = setup();
  e.open_.aribennett1 = [draft(7, 'abc1234')];
  const r = await runPrReadyWatch(e.db, { gh: async (a) => JSON.stringify(a.includes('merged') ? [] : [draft(7, 'abc1234')]), send: async () => true, now: () => NOW, config: cfg, required: ['test', 'lint'], dryRun: true });
  assert.equal(r.woke.length, 0);
});

test('a draft, or a PR not based on dev, wakes QA nobody (Eric, Dec 17 2026 2:57 PM ET: hands-off whether or not it is labeled)', async () => {
  const e = setup();
  e.open_.aribennett1 = [draft(1, 'a1'), draft(2, 'b1', { baseRefName: 'ericb/parent' })];
  const r = await e.run(true);
  assert.equal(r.seen, 2);
  assert.deepEqual(r.woke, []);
  assert.equal(e.sent.length, 0);
});
