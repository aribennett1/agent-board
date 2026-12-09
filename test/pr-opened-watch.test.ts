import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { runPrOpenedWatch, qaProofOf, type OpenedPayload } from '../src/pr-opened-watch.ts';

type Json = Record<string, any>;
const cfg = loadReviewPushConfig({});
const NOW = new Date('2026-11-26T10:00:00.000Z'); // Thursday, outside quiet hours

const pr = (number: number, sha: string, o: Json = {}): Json => ({ number, url: `https://github.com/ROWSHR/rows-backend/pull/${number}`, title: `PR ${number}`, headRefOid: sha, baseRefName: 'main', isDraft: false, author: { login: 'aribennett1' }, ...o });
const zach = (number: number, sha: string, o: Json = {}) => pr(number, sha, { author: { login: 'zachflower' }, ...o });

function setup(initial: Record<string, Json[]> = {}) {
  const db = open(':memory:');
  const sent: OpenedPayload[] = [];
  let ok = true;
  const byAuthor: Record<string, Json[] | Error> = { aribennett1: [], zachflower: [], ...initial };
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    const l = byAuthor[args[args.indexOf('--author') + 1]];
    if (l instanceof Error) throw l;
    return JSON.stringify(l ?? []);
  };
  const proof = new Set<number>();
  const send = async (p: OpenedPayload) => (sent.push(p), ok);
  return {
    db, sent, calls, proof,
    eric: (l: Json[] | Error) => void (byAuthor.aribennett1 = l),
    zach: (l: Json[] | Error) => void (byAuthor.zachflower = l),
    deliverOk: (v: boolean) => void (ok = v),
    run: () => runPrOpenedWatch(db, { gh, send, now: () => NOW, config: cfg, hasProof: (_r, n) => proof.has(n) }),
    ledger: () => db.prepare('SELECT pr, state, how FROM pr_opened_seen ORDER BY pr').all().map((r) => ({ ...r })) as Json[],
  };
}
/** A first run that records what is open without waking anyone, so the next PR is a real open. */
const seeded = async (e: ReturnType<typeof setup>) => { await e.run(); e.sent.length = 0; };

test('an opened draft PR wakes QA with its number, title, head SHA and base', async () => {
  const e = setup();
  await seeded(e);
  e.eric([pr(7, 'abc1234567', { isDraft: true, baseRefName: 'develop' })]);
  const r = await e.run();
  assert.equal(r.delivered, true);
  assert.equal(e.sent.length, 1);
  const p = e.sent[0] as Json;
  assert.equal(p.event, 'pr.opened');
  assert.equal(p.to_bot, 'QA');
  assert.equal(p.agent_id, cfg.agentId);
  assert.equal(p.wake, 'act');
  assert.deepEqual(p.prs, [{ number: 7, url: 'https://github.com/ROWSHR/rows-backend/pull/7', title: 'PR 7', head_sha: 'abc1234567', base: 'develop', draft: true, author: 'aribennett1', reason: 'opened' }]);
  assert.equal(p.items[0].key, 'mypr:rows-backend/7');
  assert.equal(p.items[0].proof, 'ab say --ref mypr:rows-backend/7');
  assert.match(p.text, /#7 PR 7/);
  assert.deepEqual(e.ledger(), [{ pr: 7, state: 'open', how: 'opened' }]);
  const target = e.db.prepare('SELECT state, wake_kind FROM wake_targets WHERE bot = ?').get('QA') as Json;
  assert.deepEqual({ ...target }, { state: 'waiting', wake_kind: 'act' });
});

test('a ready (non-draft) PR wakes QA too', async () => {
  const e = setup();
  await seeded(e);
  e.eric([pr(8, 'b1')]);
  await e.run();
  assert.equal(e.sent[0].prs[0].draft, false);
});

test("a PR by someone else is ignored: only Eric's authors are listed", async () => {
  const e = setup({ teammate: [pr(9, 't1', { author: { login: 'teammate' } })] });
  await seeded(e);
  const r = await e.run();
  assert.equal(r.woke.length, 0);
  assert.deepEqual(e.calls.map((c) => c[c.indexOf('--author') + 1]).sort(), ['aribennett1', 'aribennett1', 'zachflower', 'zachflower']);
  assert.equal(e.sent.length, 0);
});

test("a taken-over PR (Zach's) that is closed and listed again wakes QA as a reopen", async () => {
  const e = setup({ zachflower: [zach(1980, 'z1')] });
  await seeded(e);
  e.zach([]);
  await e.run();
  assert.deepEqual(e.ledger(), [{ pr: 1980, state: 'closed', how: 'catch_up' }]);
  assert.equal(e.sent.length, 0);
  e.zach([zach(1980, 'z2')]);
  const r = await e.run();
  assert.equal(r.delivered, true);
  assert.equal(e.sent[0].prs[0].reason, 'reopened');
  assert.equal(e.sent[0].prs[0].author, 'zachflower');
  assert.equal(e.sent[0].prs[0].head_sha, 'z2');
  assert.deepEqual(e.ledger(), [{ pr: 1980, state: 'open', how: 'reopened' }]);
});

test('a PR is woken once per open: later ticks and new commits do not wake again', async () => {
  const e = setup();
  await seeded(e);
  e.eric([pr(5, 'a1')]);
  await e.run();
  await e.run();
  e.eric([pr(5, 'a2')]);
  await e.run();
  assert.equal(e.sent.length, 1);
});

test('a failed delivery writes nothing and retries the same PR next tick', async () => {
  const e = setup();
  await seeded(e);
  e.eric([pr(5, 'a1')]);
  e.deliverOk(false);
  const r = await e.run();
  assert.equal(r.delivered, false);
  assert.deepEqual(e.ledger(), []);
  e.deliverOk(true);
  await e.run();
  assert.equal(e.sent.length, 2);
  assert.deepEqual(e.ledger(), [{ pr: 5, state: 'open', how: 'opened' }]);
  await e.run();
  assert.equal(e.sent.length, 2);
});

test('a gh error wakes nobody and changes nothing', async () => {
  const e = setup();
  await seeded(e);
  e.eric(new Error('boom'));
  const r = await e.run();
  assert.equal(r.failed, 1);
  assert.equal(e.sent.length, 0);
  assert.deepEqual(e.ledger(), []);
});

test('first run: every open PR, draft or ready, with no QA proof wakes QA, once', async () => {
  const e = setup({ aribennett1: [pr(1, 'a1', { isDraft: true }), pr(2, 'b1', { isDraft: true }), pr(3, 'c1'), pr(4, 'd1', { isDraft: true })], zachflower: [zach(1980, 'z1', { isDraft: true })] });
  e.proof.add(2);
  const r = await e.run();
  assert.equal(r.seeding, true);
  assert.deepEqual(e.sent[0].prs.map((p) => [p.number, p.reason]), [[1, 'catch_up'], [3, 'catch_up'], [4, 'catch_up'], [1980, 'catch_up']]);
  assert.deepEqual(e.ledger().map((l) => [l.pr, l.how]), [[1, 'catch_up'], [2, 'seeded'], [3, 'catch_up'], [4, 'catch_up'], [1980, 'catch_up']]);
  await e.run();
  assert.equal(e.sent.length, 1, 'a second pass (or a restart) wakes nobody');
});

test('first run with a failed delivery is still a first run: the catch-up retries', async () => {
  const e = setup({ aribennett1: [pr(1, 'a1', { isDraft: true })] });
  e.deliverOk(false);
  await e.run();
  assert.deepEqual(e.ledger(), []);
  e.deliverOk(true);
  const r = await e.run();
  assert.equal(r.seeding, true);
  assert.equal(r.delivered, true);
  await e.run();
  assert.equal(e.sent.length, 2);
});

test('a PR that is not listed any more is marked closed', async () => {
  const e = setup({ aribennett1: [pr(1, 'a1')] });
  await seeded(e);
  e.eric([]);
  const r = await e.run();
  assert.equal(r.closed, 1);
  assert.deepEqual(e.ledger(), [{ pr: 1, state: 'closed', how: 'catch_up' }]);
});

test('qaProofOf: a qa_reviews row covering the head, or a drafted review of the PR on the board, is proof', () => {
  const db = open(':memory:');
  const none = qaProofOf(db, () => []);
  assert.equal(none('ROWSHR/rows-backend', 10, 'abc1234567'), false);
  const rec = qaProofOf(db, () => [{ sha: 'abc1234' }]);
  assert.equal(rec('ROWSHR/rows-backend', 10, 'abc1234567'), true);
  assert.equal(rec('ROWSHR/rows-backend', 10, 'fff1234567'), false, 'a review of an older head is not proof for the new one');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ reviews: [{ repo: 'rows-backend', pr: 11, comments: [] }] }), NOW.toISOString());
  assert.equal(none('ROWSHR/rows-backend', 11, 'x1'), true);
  assert.equal(none('ROWSHR/rows-backend', 12, 'x1'), false);
});
