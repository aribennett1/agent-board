import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { postNotice } from '../src/notices.ts';
import { runPrOpenedWatch, qaProofOf, headAtOf, isStartNotice, type OpenedPayload } from '../src/pr-opened-watch.ts';

type Json = Record<string, any>;
const cfg = loadReviewPushConfig({});
const NOW = new Date('2026-11-26T10:00:00.000Z'); // Thursday, outside quiet hours

const pr = (number: number, sha: string, o: Json = {}): Json => ({ number, url: `https://github.com/ROWSHR/rows-backend/pull/${number}`, title: `PR ${number}`, headRefOid: sha, baseRefName: 'main', isDraft: false, author: { login: 'aribennett1' }, ...o });
const zach = (number: number, sha: string, o: Json = {}) => pr(number, sha, { author: { login: 'zachflower' }, ...o });

function setup(initial: Record<string, Json[]> = {}) {
  const db = open(':memory:');
  const sent: OpenedPayload[] = [];
  let ok: boolean | ((p: OpenedPayload) => boolean) = true;
  const byAuthor: Record<string, Json[] | Error> = { aribennett1: [], zachflower: [], ...initial };
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    const l = byAuthor[args[args.indexOf('--author') + 1]];
    if (l instanceof Error) throw l;
    return JSON.stringify(l ?? []);
  };
  const proof = new Set<number>();
  const send = async (p: OpenedPayload) => (sent.push(p), typeof ok === 'function' ? ok(p) : ok);
  return {
    db, sent, calls, proof,
    eric: (l: Json[] | Error) => void (byAuthor.aribennett1 = l),
    zach: (l: Json[] | Error) => void (byAuthor.zachflower = l),
    deliverOk: (v: boolean | ((p: OpenedPayload) => boolean)) => void (ok = v),
    run: () => runPrOpenedWatch(db, { gh, send, now: () => NOW, config: cfg, hasProof: async (_r, n) => proof.has(n) }),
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

test('a PR not based on dev wakes QA nobody and stays unseen; once it is based on dev it wakes as opened; a draft on dev wakes (Eric, Dec 17 2026 2:57 / 3:23 PM ET)', async () => {
  const e = setup();
  await seeded(e);
  e.eric([pr(8, 'd8', { isDraft: true, baseRefName: 'dev' }), pr(9, 'd9', { baseRefName: 'ericb/parent' }), pr(11, 'd11', { isDraft: true, baseRefName: 'ericb/parent' })]);
  await e.run();
  assert.deepEqual(e.sent.map((s) => s.prs[0].number), [8]);
  assert.deepEqual(e.ledger().map((l) => [l.pr, l.how]), [[8, 'opened'], [9, 'stacked'], [11, 'stacked']], 'stacked PRs wake nobody and are recorded as stacked');
  e.sent.length = 0;
  e.eric([pr(8, 'd8', { isDraft: true, baseRefName: 'dev' }), pr(9, 'd9', { baseRefName: 'dev' }), pr(11, 'd11', { isDraft: true, baseRefName: 'ericb/parent' })]);
  await e.run();
  assert.deepEqual(e.sent.map((s) => [s.prs[0].number, s.prs[0].reason]), [[9, 'opened']]);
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

test('first run: every open PR, draft or ready, with no QA proof wakes QA once, one wake per PR', async () => {
  const e = setup({ aribennett1: [pr(1, 'a1', { isDraft: true }), pr(2, 'b1', { isDraft: true }), pr(3, 'c1'), pr(4, 'd1', { isDraft: true })], zachflower: [zach(1980, 'z1', { isDraft: true })] });
  e.proof.add(2);
  const r = await e.run();
  assert.equal(r.seeding, true);
  assert.equal(r.delivered, true);
  assert.deepEqual(e.sent.map((s) => s.prs.map((p) => [p.number, p.reason])), [[[1, 'catch_up']], [[3, 'catch_up']], [[4, 'catch_up']], [[1980, 'catch_up']]]);
  assert.deepEqual(e.ledger().map((l) => [l.pr, l.how]), [[1, 'catch_up'], [2, 'seeded'], [3, 'catch_up'], [4, 'catch_up'], [1980, 'catch_up']]);
  await e.run();
  assert.equal(e.sent.length, 4, 'a second pass (or a restart) wakes nobody');
});

test('a 24-PR catch-up sends 24 wakes, each with its own full title, draft flag, base and wake item', async () => {
  const many = Array.from({ length: 24 }, (_, i) => pr(2300 + i, `sha${i}`.padEnd(10, '0'), { title: `A long PR title number ${i} `.repeat(4).trim(), isDraft: i % 2 === 0, baseRefName: ['dev', 'main', 'master', 'develop'][i % 4] }));
  const e = setup({ aribennett1: many });
  await e.run();
  assert.equal(e.sent.length, 24);
  for (const [i, s] of e.sent.entries()) {
    const p = s as Json;
    assert.equal(p.prs.length, 1);
    assert.deepEqual({ n: p.prs[0].number, t: p.prs[0].title, d: p.prs[0].draft, b: p.prs[0].base }, { n: 2300 + i, t: many[i].title, d: i % 2 === 0, b: ['dev', 'main', 'master', 'develop'][i % 4] });
    assert.deepEqual(p.items.map((x: Json) => x.key), [`mypr:rows-backend/${2300 + i}`]);
    assert.match(p.text, new RegExp(`#${2300 + i} ${many[i].title}.*base ${['dev', 'main', 'master', 'develop'][i % 4]}\\)$`));
  }
  const targets = e.db.prepare("SELECT COUNT(*) c FROM wake_targets WHERE bot = 'QA' AND state = 'waiting'").get() as Json;
  assert.equal(targets.c, 24);
});

test('opens in one tick get one wake each', async () => {
  const e = setup();
  await seeded(e);
  e.eric([pr(7, 'a1'), pr(8, 'b1')]);
  await e.run();
  assert.deepEqual(e.sent.map((s) => s.prs.map((p) => p.number)), [[7], [8]]);
});

test('a failed wake mid-way keeps what was delivered: only the failed PR and the ones after it retry, and the first run ends once they land', async () => {
  const e = setup({ aribennett1: [pr(1, 'a1'), pr(2, 'b1'), pr(3, 'c1'), pr(4, 'd1')] });
  e.proof.add(4);
  e.deliverOk((p) => p.prs[0].number !== 2);
  const r = await e.run();
  assert.equal(r.failed, 1);
  assert.equal(r.delivered, false);
  assert.deepEqual(e.sent.map((s) => s.prs[0].number), [1, 2], 'the pass stops at the first failed send');
  assert.deepEqual(e.ledger().map((l) => [l.pr, l.how]), [[1, 'catch_up'], [4, 'seeded']]);
  e.deliverOk(true);
  const r2 = await e.run();
  assert.equal(r2.seeding, true);
  assert.deepEqual(e.sent.slice(2).map((s) => s.prs[0].number), [2, 3]);
  await e.run();
  assert.equal(e.sent.length, 4, 'the marker landed: the catch-up is over');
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

const noHead = async () => null;

test('qaProofOf: a qa_reviews row covering the head, or a drafted review of the PR on the board, is proof', async () => {
  const db = open(':memory:');
  const none = qaProofOf(db, noHead, () => []);
  assert.equal(await none('ROWSHR/rows-backend', 10, 'abc1234567'), false);
  const rec = qaProofOf(db, noHead, () => [{ sha: 'abc1234' }]);
  assert.equal(await rec('ROWSHR/rows-backend', 10, 'abc1234567'), true);
  assert.equal(await rec('ROWSHR/rows-backend', 10, 'fff1234567'), false, 'a review of an older head is not proof for the new one');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ reviews: [{ repo: 'rows-backend', pr: 11, comments: [] }] }), NOW.toISOString());
  const drafted = qaProofOf(db, noHead, () => []);
  assert.equal(await drafted('ROWSHR/rows-backend', 11, 'x1'), true);
  assert.equal(await drafted('ROWSHR/rows-backend', 12, 'x1'), false);
});

test('qaProofOf: a QA say on pr:/mypr:<repo>/<n> at or after the head commit time is proof; an older one, another bot or another PR is not', async () => {
  const db = open(':memory:');
  const HEAD_AT = '2026-12-09T20:00:00Z';
  const heads: string[] = [];
  const headAt = async (_r: string, h: string) => (heads.push(h), HEAD_AT);
  const say = (bot: string, link: string, at: string) => postNotice(db, { bot, text: 'Reviewed the head and recorded the findings on the board.', link, at });
  say('QA', 'pr:rows-backend/20', '2026-12-09T20:00:00.000Z'); // exactly at the head time
  say('QA', 'mypr:rows-backend/21', '2026-12-09T20:30:00.000Z');
  say('QA', 'pr:rows-backend/22', '2026-12-09T19:59:59.000Z'); // before the head: an older head's review
  say('Engineer', 'pr:rows-backend/23', '2026-12-09T21:00:00.000Z');
  say('QA', 'pr:other-repo/24', '2026-12-09T21:00:00.000Z');
  const has = qaProofOf(db, headAt, () => []);
  assert.equal(await has('ROWSHR/rows-backend', 20, 'h20'), true);
  assert.equal(await has('ROWSHR/rows-backend', 21, 'h21'), true, 'mypr: counts like pr:');
  assert.equal(await has('ROWSHR/rows-backend', 22, 'h22'), false);
  assert.equal(await has('ROWSHR/rows-backend', 23, 'h23'), false, 'only QA says count');
  assert.equal(await has('ROWSHR/rows-backend', 24, 'h24'), false, 'a say on another repo is not this PR');
  assert.equal(await has('ROWSHR/rows-backend', 25, 'h25'), false);
  assert.deepEqual(heads, ['h20', 'h21', 'h22'], 'GitHub is asked for the head time only when QA said something on the PR');
  const unknown = qaProofOf(db, noHead, () => []);
  assert.equal(await unknown('ROWSHR/rows-backend', 20, 'h20'), false, 'with no head time, a say is not proof (QA is woken rather than skipped)');
});

test('headAtOf reads the head commit committer time with gh api, and is null when gh fails', async () => {
  const calls: string[][] = [];
  const ok = headAtOf(async (a) => (calls.push(a), '2026-12-09T20:00:00Z\n'));
  assert.equal(await ok('ROWSHR/rows-backend', 'abc123'), '2026-12-09T20:00:00Z');
  assert.deepEqual(calls[0], ['api', 'repos/ROWSHR/rows-backend/commits/abc123', '--jq', '.commit.committer.date']);
  assert.equal(await headAtOf(async () => { throw new Error('boom'); })('ROWSHR/rows-backend', 'abc123'), null);
});

test('first run with the real proof check: a PR QA proved with ab say after its head is seeded, not woken', async () => {
  const e = setup({ aribennett1: [pr(30, 'h30'), pr(31, 'h31')] });
  postNotice(e.db, { bot: 'QA', text: 'Reviewed the head and recorded the findings on the board.', link: 'pr:rows-backend/30', at: '2026-12-09T20:10:00.000Z' });
  const gh = async (a: string[]) => a[0] === 'api' ? '2026-12-09T20:00:00Z' : JSON.stringify(a.includes('aribennett1') ? [pr(30, 'h30'), pr(31, 'h31')] : []);
  await runPrOpenedWatch(e.db, { gh, send: async (p) => (e.sent.push(p), true), now: () => NOW, config: cfg });
  assert.deepEqual(e.sent.map((s) => s.prs[0].number), [31]);
  assert.deepEqual(e.ledger().map((l) => [l.pr, l.how]), [[30, 'seeded'], [31, 'catch_up']]);
});

// Real QA say texts from the board (ui_notifications / archive_ui_notifications, Dec 2026).
const STARTS = [
  'Started QA review of [#2328](https://github.com/ROWSHR/rows-backend/pull/2328) ([ROWS-6384](https://linear.app/rows/issue/ROWS-6384) pay period start time) at 7f77df3. CI still running.',
  'Started QA re-review of #2312 (ROWS-6085 policy assignment activity) from b51c02e to the new head.',
  'Starting a full review of the durations-in-seconds change.',
  'Starting re-review of #1679 new commits 2dca0ab..f1252ed.',
  'Starting first review of #2180 at 779e344.',
  'Started looking at the new commits on #1782; I\'ll post the result here shortly.',
  'Started the API contract check on #2361 (durations in seconds) at 4b3523b against #1942\'s head.',
  'Re-reviewing #1821 at d034c35 (changes since 950d109) and checking the three answered threads.',
  'Re-reviewing new commits afe90da to 6aeaef5.',
  'Re-reviewing 669d06c..ef89d35',
  'reviewing new commits: first look at 2356524',
  'Reviewing #2354 at bd729b8.',
  'Re-checking #2153 at 10c6535 (new commits only).',
  'Looking at #2163 now (first look at 545b1eb).',
  'Being reviewed now',
  'QA is checking this head against its last reviewed version now',
  'QA started on #2287 (1:09 PM wake): checking author, range, threads and CI.',
  'QA review of #2262 started at head f4a1db4: whole diff against its base, clean-context pass first.',
  'Re-review of the new commits on #1976 (883b1c8 to 81ad31b) has started.',
  '#2112 at ec4b6be: Cally\'s debug toolbar history lock. Review started.',
  'New push on #2084 (23de200 to 6304f2c). Re-reviewing just the new commits now.',
  'New commits on #2077 (ffcf820 to a6d4a13). I\'m re-reviewing just those now.',
  'Still reviewing the geofence per-punch flags change. One likely problem found so far, checking it now.',
  'Also started: reviewing Planner\'s reset plan for ROWS-5264, edits to deduction pay codes. Next update by 1:30 PM ET.',
  'Can\'t re-review #1980 at 054a566 yet. Grok Bot usage ran out, so my helpers got stopped. I\'ll pick it up once usage is back.',
];
const RESULTS = [
  'QA reviewed head 4b3523b. Notes: /workspace/plans/ROWS-6543/qa-pr-review-4b3523b.md',
  '[#2328](https://github.com/ROWSHR/rows-backend/pull/2328) at 7f77df3: no code findings. Not ready: CI still running.',
  'Re-reviewed #1897 at dae10ca. Both Bugbot Mediums are fixed and tested.',
  'Re-review of #2083 at 5e14f1f: one test now expects four-decimal storage, matching the PR. No findings.',
  'Rechecked #1980 at 054a566. The only change is the Home query-budget test going from 77 to 80 for the attendance lookups on started shifts.',
  'Finished reviewing the geofence per-punch flags change. It matches the plan; one missing test and one small cleanup sent to Engineer.',
  'QA checked the open review threads at head c6b2b8d and closed them. Notes: /workspace/plans/pr-2122/notes.md',
  'The auto-post of c1 on #2084 failed because the draft started at line 252, which is not in the PR hunk.',
  'Live recheck at a26f518: still out of draft, 0 open threads, zedatrix already approved this head, but test is in progress. No approval yet.',
  '#2141 at d11e032 (Cally, ROWS-6023): no findings, and I approved with an empty body.',
];

test('isStartNotice: start, in-progress and not-yet says are start notices; result says are not', () => {
  for (const t of STARTS) assert.equal(isStartNotice(t), true, t);
  for (const t of RESULTS) assert.equal(isStartNotice(t), false, t);
});

test('qaProofOf: a start notice after the head is not proof; a result say after it is', async () => {
  const db = open(':memory:');
  const headAt = async () => '2026-12-09T20:00:00Z';
  const say = (n: number, text: string, at: string) => postNotice(db, { bot: 'QA', text, link: `pr:rows-backend/${n}`, at });
  say(40, 'Started QA review of #2328 at 7f77df3. CI still running.', '2026-12-09T20:05:00.000Z');
  say(40, 'Being reviewed now', '2026-12-09T20:06:00.000Z');
  say(41, 'Started QA review of #41 at h41.', '2026-12-09T20:05:00.000Z');
  say(41, '#41 at h41: no code findings.', '2026-12-09T20:07:00.000Z');
  say(42, 'QA reviewed head h42. No findings.', '2026-12-09T19:00:00.000Z'); // result, but for an older head
  say(42, 'Re-reviewing #42 at h42.', '2026-12-09T20:30:00.000Z');
  const has = qaProofOf(db, headAt, () => []);
  assert.equal(await has('ROWSHR/rows-backend', 40, 'h40'), false, 'only start notices: not reviewed');
  assert.equal(await has('ROWSHR/rows-backend', 41, 'h41'), true);
  assert.equal(await has('ROWSHR/rows-backend', 42, 'h42'), false, 'a newer start notice does not carry an older result forward');
});
