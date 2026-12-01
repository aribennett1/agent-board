import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, migrateWake } from '../src/db.ts';
import { DatabaseSync } from 'node:sqlite';
import { ACT_HEADER, FYI_HEADER, NOTICE_TAIL, WAKE_OF, recordWakeTarget, wakeBot, withWake } from '../src/bot-wake.ts';
import { slimPayload } from '../src/context.ts';
import { runPrWatch, settleProof, type PrWatchPayload } from '../src/pr-watch.ts';
import { ACT_RETRY_MS, REWAKE_AFTER_MS, makeRewakeSend, noWakeLinkCardId, runRewakes, stuckCardId, type BotRewakePayload } from '../src/rewake.ts';
import { cardEverExisted, writeCard } from '../src/card-write.ts';
import { attentionItems, attentionPayload } from '../src/attention.ts';
import { abEnv } from './helpers.ts';

// Must-act wakes: act vs fyi tagging and header, per-item targets and proof, 10 minute retries (30 for fyi), the third-miss card to Eric, and the
// placeholder card for a new PR comment. Synthetic fixtures only; every DB is a temp or in-memory one.

type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z'); // Thursday 5 AM ET
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const iso = (ms: number) => at(ms).toISOString();
const URL = 'https://github.com/ROWSHR/rows-backend/pull/2014';
const CARD = (id: string) => `engineer-prc-2014-${id}`;

const c = (id: number | string, login: string, ms: number, body = 'Please check the null case here') => ({ author: { login }, body, url: `${URL}#discussion_r${id}`, createdAt: iso(ms) });
const thread = (comments: Json[], o: Json = {}) => ({ isResolved: false, isOutdated: false, path: 'app/Thing.php', line: 12, comments: { nodes: comments }, ...o });
const check = (name: string) => ({ __typename: 'CheckRun', name, conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${name}` });
const data = (threads: Json[] = [], o: Json = {}): Json => ({
  url: URL, title: 'Fix totals', isDraft: !!o.draft, headRefOid: o.sha ?? 'sha1',
  reviewThreads: { nodes: threads }, reviews: { nodes: o.reviews ?? [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [] } } } }] },
});

function setup(initial: Json = data(), dbPath = ':memory:', ignore: string[] = []) {
  const db = open(dbPath);
  let d: Json = initial;
  const sent: PrWatchPayload[] = [];
  const rewoken: BotRewakePayload[] = [];
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 2014 }], prData: () => d, ignore };
  return {
    db, sent, rewoken, set: (x: Json) => void (d = x),
    watch: (ms: number) => runPrWatch(db, at(ms), async (p) => (sent.push(p), true), deps),
    rewake: (ms: number) => runRewakes(db, at(ms), async (p) => (rewoken.push(p as BotRewakePayload), true)),
    targets: () => db.prepare('SELECT * FROM wake_targets ORDER BY rowid').all() as Json[],
    cards: () => (JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any)?.json ?? '{"decisions":[]}').decisions ?? []) as Json[],
    putBoard: (b: Json) => db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now') ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify(b)),
    log: (e: Json) => db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify(e)),
  };
}

/** The seed pass (empty PR), then a pass at 5 minutes that sees `after` and wakes Engineer. */
async function woken(after: Json, e = setup()) {
  await e.watch(0);
  e.set(after);
  const r = await e.watch(5 * MIN);
  assert.equal(r.woke, true);
  return e;
}

// ---------- fix 1: act vs fyi ----------

test('every event carries wake from the table, and slimPayload keeps it for every event', () => {
  for (const [event, kind] of Object.entries(WAKE_OF)) assert.equal(slimPayload({ event }, null).wake, kind, event);
  assert.equal(slimPayload({ event: 'something.new' }, null).wake, 'act', 'an event not in the table is act');
  const answer = slimPayload({ event: 'decision.answered', decision_id: 'd1', answer: 'a', answer_label: 'A', answered_at: 't', wake: 'act', items: [{ key: 'decision:d1', kind: 'answer', ref: 'r', link: null }], instruction: `${ACT_HEADER}\n- r` }, 'QA');
  assert.deepEqual([answer.wake, answer.items.length, answer.instruction], ['act', 1, `${ACT_HEADER}\n- r`]);
  for (const k of ['act', 'fyi'] as const) assert.equal(withWake({ event: 'x' }, k).wake, k);
  assert.deepEqual(['decision.not_relevant', 'slack.sent'].map((e) => WAKE_OF[e]), ['fyi', 'fyi']);
  for (const e of ['decision.answered', 'item.message', 'review.answer', 'decision.clarify', 'ask.rewake', 'pr.watch', 'pr.attention', 'slack.reply']) assert.equal(WAKE_OF[e], 'act', e);
});

test('an act wake starts with the ACTION REQUIRED header and one line per item; an fyi wake starts with the FYI header; applying it twice changes nothing', () => {
  const items = [{ key: 'decision:a', kind: 'answer', ref: 'decision:a – answer', link: 'https://example.test/a' }, { key: 'decision:b', kind: 'answer', ref: 'decision:b – answer', link: null }];
  const act = withWake({ event: 'ask.rewake', instruction: 'Do it.' }, 'act', items);
  assert.equal(act.instruction, 'ACTION REQUIRED: handle each item below\n- decision:a – answer https://example.test/a\n- decision:b – answer\n\nDo it.');
  assert.deepEqual((act as any).items, items);
  assert.deepEqual(withWake(act, 'act', items), act);
  const fyi = withWake({ event: 'slack.sent', instruction: 'Already posted.' }, 'fyi');
  assert.equal(fyi.wake, 'fyi');
  assert.ok(fyi.instruction.startsWith(`${FYI_HEADER}\n`));
});

test('pr.watch is an act wake: header, one line and one structured item per comment with its id and the placeholder card id to re-raise', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'cursor', 6 * MIN, 'Unhandled null')])], { checks: [check('Tests')] }));
  const p = e.sent[0] as any;
  assert.equal(p.wake, 'act');
  assert.ok(p.instruction.startsWith('ACTION REQUIRED: handle each item below\n- rows-backend#2014 comment 31 by teammate-a -> card engineer-prc-2014-31 (re-raise this id) '), p.instruction);
  assert.ok(p.text.startsWith('ACTION REQUIRED: handle each item below\n'));
  assert.deepEqual(p.items.map((i: Json) => [i.key, i.kind, i.link]), [
    ['prc:rows-backend/2014:31', 'comment', `${URL}#discussion_r31`],
    ['prc:rows-backend/2014:32', 'comment', `${URL}#discussion_r32`],
    ['chk:rows-backend/2014:Tests', 'check', 'https://github.com/ROWSHR/rows-backend/actions/runs/Tests'],
  ]);
  assert.match(p.items[1].ref, /^rows-backend#2014 comment 32 by cursor -> card engineer-prc-2014-32 \(re-raise this id\)$/);
  const log = e.db.prepare('SELECT task, kind FROM bot_wake_log').all() as Json[];
  assert.deepEqual(log.map((r) => ({ ...r })), [{ task: 'pr-watch', kind: 'act' }]);
});

test('attention items name each open thread comment, changes requested and failing checks, with the same keys pr-watch uses', () => {
  const pr = { number: 2014, repo_full: 'ROWSHR/rows-backend', head_sha: 'sha1', title: 'Fix totals', state: 'changes requested', ci: 'failing', checks: { failing: ['Tests'] }, changes_requested_by: ['teammate-a'], link: URL, unresolved: [{ id: 't1', author: 'teammate-a', path: 'a.php', url: `${URL}#discussion_r41`, body: 'x' }] };
  const payload = attentionPayload(pr, ['changes requested'], 'agent');
  assert.deepEqual(attentionItems(pr, payload).map((i) => [i.key, i.kind, i.sha]), [['prc:rows-backend/2014:41', 'comment', 'sha1'], ['rev:rows-backend/2014', 'changes_requested', 'sha1'], ['chk:rows-backend/2014:ci', 'check', 'sha1']]);
});

test('wakeBot logs the kind, registers one target per item (act or fyi), and registers nothing for an untracked wake', async () => {
  const e = setup();
  const send = async () => true;
  const item = (key: string) => ({ key, kind: 'answer', ref: `${key} – x`, link: null });
  await wakeBot({ db: e.db, kind: 'act', bot: 'planner', items: [item('decision:a'), item('decision:b')], send, payload: { event: 'board.nudge', to_bot: 'Planner' }, task: 't', at: iso(0), refs: [], okLine: 'ok', failLine: 'fail' });
  await wakeBot({ db: e.db, kind: 'fyi', bot: 'planner', items: [item('decision:c')], send, payload: { event: 'slack.sent', to_bot: 'Planner' }, task: 't', at: iso(0), refs: [], okLine: 'ok', failLine: 'fail' });
  await wakeBot({ db: e.db, kind: 'act', bot: 'planner', items: [item('decision:d')], send, track: false, payload: { event: 'resource.alert', to_bot: 'Planner' }, task: 't', at: iso(0), refs: [], okLine: 'ok', failLine: 'fail' });
  assert.deepEqual(e.targets().map((t) => [t.item_key, t.wake_kind]), [['decision:a', 'act'], ['decision:b', 'act'], ['decision:c', 'fyi']]);
  assert.deepEqual((e.db.prepare('SELECT kind FROM bot_wake_log ORDER BY id').all() as Json[]).map((r) => r.kind), ['act', 'fyi', 'act']);
});

// ---------- fix 2: per-item proof ----------

test('every comment and failed check is its own wake target with its wake kind, comment id and the head SHA at the wake', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'cursor', 6 * MIN)])], { checks: [check('Tests')], sha: 'sha1' }));
  assert.deepEqual(e.targets().map((t) => [t.item_key, t.kind, t.wake_kind, t.comment_id, t.branch_sha_at_wake, t.pr, t.state, t.woken_at]), [
    ['prc:rows-backend/2014:31', 'pr', 'act', '31', 'sha1', 'rows-backend#2014', 'waiting', iso(5 * MIN)],
    ['prc:rows-backend/2014:32', 'pr', 'act', '32', 'sha1', 'rows-backend#2014', 'waiting', iso(5 * MIN)],
    ['chk:rows-backend/2014:Tests', 'pr', 'act', null, 'sha1', 'rows-backend#2014', 'waiting', iso(5 * MIN)],
  ]);
});

test('a reply by Eric\'s account in one comment\'s thread proves only that comment; a teammate reply, or one before the wake, proves nothing', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'teammate-a', 6 * MIN)])]));
  const state = () => Object.fromEntries(e.targets().map((t) => [t.comment_id, t.state]));
  e.set(data([thread([c(31, 'teammate-a', 6 * MIN), c(33, 'teammate-b', 8 * MIN)]), thread([c(32, 'teammate-a', 6 * MIN), c(34, 'aribennett1', 2 * MIN)])]));
  await e.watch(10 * MIN);
  assert.deepEqual(state(), { 31: 'waiting', 32: 'waiting' }, 'a teammate reply and an Eric reply from before the wake do not count');
  e.set(data([thread([c(31, 'teammate-a', 6 * MIN), c(35, 'aribennett1', 9 * MIN)]), thread([c(32, 'teammate-a', 6 * MIN)])]));
  await e.watch(15 * MIN);
  assert.deepEqual(state(), { 31: 'acted', 32: 'waiting' });
  await e.rewake(40 * MIN);
  assert.deepEqual(e.rewoken.map((p: any) => p.items.map((i: Json) => i.key)), [['prc:rows-backend/2014:32']], 'only the unproved comment is re-woken');
});

test('a new commit on the PR branch is not proof for comment items; the same SHA is not either', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'cursor', 6 * MIN)])], { sha: 'sha1' }));
  await e.watch(10 * MIN);
  assert.deepEqual(e.targets().map((t) => t.state), ['waiting', 'waiting']);
  e.set(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'cursor', 6 * MIN)])], { sha: 'sha2' }));
  await e.watch(15 * MIN);
  assert.deepEqual(e.targets().map((t) => t.state), ['waiting', 'waiting'], 'a new commit only triggers verification, never completion');
});

test('settleProof only reads the data it is given and only touches that PR\'s act items', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)])], { sha: 'sha1' }));
  assert.deepEqual(settleProof(e.db, 'rows-backend#9999', data([], { sha: 'zzz' }), iso(20 * MIN)), []);
  assert.deepEqual(settleProof(e.db, 'rows-backend#2014', data([], { sha: 'sha1' }), iso(20 * MIN)), []);
  assert.deepEqual(settleProof(e.db, 'rows-backend#2014', data([], { sha: 'sha9' }), iso(20 * MIN)), [], 'a SHA change is not proof');
});

test('a passing check proves only that check; a still-failing check on a new SHA does not', async () => {
  const passing = (name: string) => ({ ...check(name), conclusion: 'SUCCESS' });
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)])], { checks: [check('Tests')], sha: 'sha1' }));
  e.set(data([thread([c(31, 'teammate-a', 6 * MIN)])], { checks: [check('Tests')], sha: 'sha2' }));
  await e.watch(15 * MIN);
  assert.deepEqual(e.targets().map((t) => [t.item_key, t.state]), [
    ['prc:rows-backend/2014:31', 'waiting'],
    ['chk:rows-backend/2014:Tests', 'waiting'],
  ]);
  e.set(data([thread([c(31, 'teammate-a', 6 * MIN)])], { checks: [passing('Tests')], sha: 'sha2' }));
  await e.watch(20 * MIN);
  assert.deepEqual(e.targets().map((t) => [t.item_key, t.state]), [
    ['prc:rows-backend/2014:31', 'waiting'],
    ['chk:rows-backend/2014:Tests', 'acted'],
  ]);
});

test('an ab say --ref of the placeholder id after the comment existed proves that comment, and a later wake does not reopen it', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)])]));
  assert.equal(e.sent.length, 1);
  e.log({ at: iso(7 * MIN), op: 'say', bot: 'Engineer', ref: CARD('31'), text: 'Handled this comment', id: CARD('31') });
  e.db.prepare('INSERT INTO ui_notifications (bot, text, link, created_at) VALUES (?, ?, ?, ?)').run('Engineer', 'Handled this comment', CARD('31'), iso(7 * MIN));
  await e.watch(15 * MIN);
  assert.equal(e.targets()[0].state, 'acted');
  assert.equal(e.sent.length, 1, 'a proved comment is not sent again');
  const wokenAt = e.targets()[0].woken_at;
  recordWakeTarget(e.db, { kind: 'pr', bot: 'Engineer', item_key: 'prc:rows-backend/2014:31', pr: 'rows-backend#2014', label: '#2014 comment 31', link: `${URL}#discussion_r31`, wake_kind: 'act', item_kind: 'comment', comment_id: '31', sha: 'sha9' }, iso(20 * MIN));
  assert.equal(e.targets()[0].state, 'acted');
  assert.equal(e.targets()[0].woken_at, wokenAt, 'an acted target is not reset');
});

test('recordWakeTarget leaves an acted target waiting clock and state alone', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)])]));
  e.db.prepare("UPDATE wake_targets SET state = 'acted', updated_at = ? WHERE item_key = ?").run(iso(8 * MIN), 'prc:rows-backend/2014:31');
  const before = e.targets()[0];
  recordWakeTarget(e.db, { kind: 'pr', bot: 'Engineer', item_key: 'prc:rows-backend/2014:31', pr: 'rows-backend#2014', label: 'reset me', link: `${URL}#discussion_r31`, wake_kind: 'act', item_kind: 'comment', comment_id: '31', sha: 'other' }, iso(20 * MIN));
  const after = e.targets()[0];
  assert.equal(after.state, 'acted');
  assert.equal(after.woken_at, before.woken_at);
  assert.equal(after.label, before.label);
  assert.equal(after.branch_sha_at_wake, before.branch_sha_at_wake);
});

test('a card tied to one comment proves only that comment: a card on the PR, another comment\'s card or a sibling placeholder do not', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'teammate-a', 6 * MIN)])]));
  const state = () => Object.fromEntries(e.targets().map((t) => [t.comment_id, t.state]));
  // An unrelated card on the whole PR, raised by Engineer after the wake.
  e.putBoard({ decisions: [...e.cards(), { id: 'engineer-pr-2014-misc', title: 'Totals', question: 'Q?', card_ref: URL, options: [] }] });
  e.log({ at: iso(7 * MIN), op: 'raise', id: 'engineer-pr-2014-misc', bot: 'Engineer' });
  await e.rewake(8 * MIN);
  assert.deepEqual(state(), { 31: 'waiting', 32: 'waiting' });
  // A card whose link is comment 31, raised by Engineer: proves 31 only.
  e.putBoard({ decisions: [...e.cards(), { id: 'engineer-fix-31', title: 'Fix 31', question: 'Q?', card_ref: `${URL}#discussion_r31`, options: [] }] });
  e.log({ at: iso(9 * MIN), op: 'raise', id: 'engineer-fix-31', bot: 'Engineer' });
  await e.rewake(9 * MIN + 30_000);
  assert.deepEqual(state(), { 31: 'acted', 32: 'waiting' });
  // An ab say notice linking comment 32 (not a script notice) proves 32 only.
  e.db.prepare('INSERT INTO ui_notifications (bot, text, link, created_at) VALUES (?, ?, ?, ?)').run('Engineer', 'Replied to the second comment', `${URL}#discussion_r32`, iso(10 * MIN));
  await e.rewake(11 * MIN);
  assert.deepEqual(state(), { 31: 'acted', 32: 'acted' });
});

test('a script notice (ending in the notice tail) and another bot\'s write never count as proof', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)])]));
  e.db.prepare('INSERT INTO ui_notifications (bot, text, link, created_at) VALUES (?, ?, ?, ?)').run('Engineer', `Woke it again. ${NOTICE_TAIL}`, `${URL}#discussion_r31`, iso(7 * MIN));
  e.db.prepare('INSERT INTO ui_notifications (bot, text, link, created_at) VALUES (?, ?, ?, ?)').run('QA', 'Replied', `${URL}#discussion_r31`, iso(7 * MIN));
  e.putBoard({ decisions: [{ id: 'qa-x', title: 'x', question: 'Q?', card_ref: `${URL}#discussion_r31`, options: [] }] });
  e.log({ at: iso(8 * MIN), op: 'raise', id: 'qa-x', bot: 'QA' });
  await e.rewake(9 * MIN);
  assert.equal(e.targets()[0].state, 'waiting');
});

// ---------- fix 3: 10 minute retries, escalation ----------

test('an act item with no proof is re-woken after 10 minutes with a wake listing only that item; an fyi item waits 30', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'teammate-a', 6 * MIN)])]));
  await e.rewake(5 * MIN + ACT_RETRY_MS - MIN);
  assert.equal(e.rewoken.length, 0);
  // Item 31 is proved by a reply; only 32 is re-woken.
  e.set(data([thread([c(31, 'teammate-a', 6 * MIN), c(36, 'aribennett1', 9 * MIN)]), thread([c(32, 'teammate-a', 6 * MIN)])]));
  await e.watch(5 * MIN + ACT_RETRY_MS - 30_000);
  await e.rewake(5 * MIN + ACT_RETRY_MS + MIN);
  assert.equal(e.rewoken.length, 1);
  const p = e.rewoken[0] as any;
  assert.equal(p.event, 'bot.rewake');
  assert.equal(p.wake, 'act');
  assert.deepEqual(p.items.map((i: Json) => i.key), ['prc:rows-backend/2014:32']);
  assert.ok(p.instruction.startsWith('ACTION REQUIRED: handle each item below\n- rows-backend#2014 comment 32 by teammate-a -> card engineer-prc-2014-32 (re-raise this id)'));

  // The same silence on an fyi item: nothing at 11 minutes, one re-wake after 30.
  const f = setup();
  await wakeBot({ db: f.db, kind: 'fyi', bot: 'qa', items: [{ key: 'ticket:ROWS-7', kind: 'note', ref: 'ticket:ROWS-7 – x', link: null }], send: async () => true, payload: { event: 'slack.sent', to_bot: 'QA' }, task: 't', at: iso(0), refs: [], okLine: 'ok', failLine: 'fail' });
  await f.rewake(ACT_RETRY_MS + MIN);
  assert.equal(f.rewoken.length, 0, 'fyi does not use the 10 minute retry');
  await f.rewake(REWAKE_AFTER_MS + MIN);
  assert.equal(f.rewoken.length, 1);
  assert.equal((f.rewoken[0] as any).wake, 'fyi');
  assert.ok((f.rewoken[0] as any).instruction.startsWith(`${FYI_HEADER}\n`));
});

test('after the third miss one Grok Bot card is raised to Eric, high priority, ending in the notice tail, and never again', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'teammate-a', 6 * MIN)])]));
  const step = ACT_RETRY_MS + MIN;
  for (let n = 1; n <= 3; n++) await e.rewake(5 * MIN + n * step);
  assert.equal(e.rewoken.length, 3, 'three grouped retries, one webhook per cycle for both items');
  assert.equal(e.cards().filter((d) => d.id.startsWith('grok-stuck-')).length, 0, 'no card before the third miss has run out');
  await e.rewake(5 * MIN + 4 * step);
  const stuck = e.cards().filter((d) => d.id.startsWith('grok-stuck-'));
  assert.deepEqual(stuck.map((d) => d.id).sort(), [stuckCardId('Engineer', 'prc:rows-backend/2014:31'), stuckCardId('Engineer', 'prc:rows-backend/2014:32')].sort());
  for (const d of stuck) {
    assert.deepEqual([d.raised_by, d.priority], ['Grok Bot', 'high']);
    assert.ok(d.context.endsWith(NOTICE_TAIL));
    assert.match(d.title, /^Engineer has not acted: #2014 comment 3[12]$/);
    assert.match(d.context, /Engineer was woken 4 times/);
    assert.ok(d.context.includes(`${URL}#discussion_r`));
    assert.deepEqual(d.options.map((o: Json) => o.label), ['Re-wake it now', "I'll handle it"]);
  }
  for (let n = 5; n < 12; n++) await e.rewake(5 * MIN + n * step);
  assert.equal(e.cards().filter((d) => d.id.startsWith('grok-stuck-')).length, 2, 'no duplicates');
  assert.equal(e.rewoken.length, 3);
  assert.deepEqual(e.targets().map((t) => t.state), ['gave-up', 'gave-up']);
  // Re-waking the same item later reuses the card id: still no duplicate.
  assert.equal(writeCard(e.db, { id: stuckCardId('Engineer', 'prc:rows-backend/2014:31'), raised_by: 'Grok Bot', priority: 'high', title: 'Engineer has not acted: again', context: 'Engineer was woken again about this one comment and nothing covers it.', question: 'How should it be handled now?', what_happens_after: 'Grok Bot wakes it again if you pick re-wake.', options: [{ id: 'a', label: 'One' }, { id: 'b', label: 'Two' }] }, at(0)).ok, false);
});

test('due items for the same bot go out as one rewake and one webhook, listing every pending item', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'teammate-a', 6 * MIN)])]));
  await e.rewake(5 * MIN + ACT_RETRY_MS + MIN);
  assert.equal(e.rewoken.length, 1);
  const p = e.rewoken[0] as any;
  assert.equal(p.event, 'bot.rewake');
  assert.deepEqual(p.items.map((i: Json) => i.key).sort(), ['prc:rows-backend/2014:31', 'prc:rows-backend/2014:32']);
  const logs = e.db.prepare("SELECT refs FROM bot_wake_log WHERE task = 'rewake'").all() as { refs: string }[];
  assert.equal(logs.length, 1);
  const refs = JSON.parse(logs[0].refs) as string[];
  assert.ok(refs.includes('rows-backend#2014'));
  assert.ok(refs.includes('reminder 1'));
});

test('a bot with no wake link is told once, is not retried silently, and never gets a stuck card', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'teammate-a', 6 * MIN)])]));
  const envFile = join(mkdtempSync(join(tmpdir(), 'ab-nowake-')), '.env');
  writeFileSync(envFile, '');
  const send = makeRewakeSend(e.db, { envFile });
  const step = ACT_RETRY_MS + MIN;
  for (let n = 1; n <= 3; n++) await runRewakes(e.db, at(5 * MIN + n * step), send);
  const cards = e.cards();
  assert.deepEqual(cards.filter((d) => d.id.startsWith('grok-no-wake-link-')).map((d) => d.id), [noWakeLinkCardId('Engineer')]);
  assert.equal(cards.filter((d) => d.id.startsWith('grok-stuck-')).length, 0);
  assert.deepEqual(e.targets().map((t) => [t.state, t.retries]), [['waiting', 0], ['waiting', 0]]);
  assert.equal((e.db.prepare("SELECT COUNT(*) AS n FROM bot_wake_log WHERE task = 'rewake'").get() as { n: number }).n, 0);
  await runRewakes(e.db, at(5 * MIN + 6 * step), send);
  assert.equal(e.cards().filter((d) => d.id.startsWith('grok-no-wake-link-')).length, 1, 'the card is raised only once');
  assert.deepEqual(e.targets().filter((t) => t.item_key.startsWith('prc:') || t.item_key.startsWith('chk:')).map((t) => t.state), e.targets().filter((t) => t.kind === 'pr').map(() => 'waiting'));
});

test('Shabbos holds the retries and the escalation', async () => {
  const fri = Date.parse('2026-11-27T17:50:00Z'); // Fri 12:50 PM ET
  const e = setup();
  await wakeBot({ db: e.db, kind: 'act', bot: 'engineer', items: [{ key: 'prc:rows-backend/2014:31', kind: 'comment', ref: 'r', link: `${URL}#discussion_r31`, pr: 'rows-backend#2014', comment_id: '31' }], send: async () => true, payload: { event: 'pr.watch', to_bot: 'Engineer' }, task: 't', at: new Date(fri).toISOString(), refs: [], okLine: 'ok', failLine: 'fail' });
  await runRewakes(e.db, new Date(Date.parse('2026-11-28T15:00:00Z')), async () => (e.rewoken.push({} as any), true));
  assert.equal(e.rewoken.length, 0);
  await runRewakes(e.db, new Date(Date.parse('2026-11-29T02:01:00Z')), async () => (e.rewoken.push({} as any), true));
  assert.equal(e.rewoken.length, 1);
});

// ---------- fix 4: the placeholder card ----------

const review = (id: number, login: string, state: string, body: string) => ({ author: { login }, state, body, url: `${URL}#pullrequestreview-${id}` });

test('a new comment gets one placeholder card owned by Engineer: id, title, context with snippet, link and file:line, ending in the notice tail', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN, 'Please check the null case here')])]));
  const cards = e.cards();
  assert.equal(cards.length, 1);
  const d = cards[0];
  assert.deepEqual([d.id, d.raised_by, d.kind, d.priority, d.title, d.card_ref, d.group], [CARD('31'), 'Engineer', 'statement', 'medium', 'New comment from teammate-a on #2014', URL, 'rows-backend#2014']);
  assert.ok(d.context.includes('Please check the null case here'));
  assert.ok(d.context.includes('app/Thing.php:12'));
  assert.ok(d.context.includes(`${URL}#discussion_r31`));
  assert.match(d.context, /Engineer is on it/);
  assert.ok(d.context.endsWith(NOTICE_TAIL));
  assert.ok(d.created_at && d.updated_at);
  // Later passes, even with the same comment re-sent, never duplicate it.
  await e.watch(20 * MIN);
  await e.watch(40 * MIN);
  assert.equal(e.cards().length, 1);
});

test('a placeholder is still written when the quoted comment mentions a ticket or a timeline word', async () => {
  const e = await woken(data([thread([c(51, 'vladutdb', 6 * MIN, 'The same-day overlap on ROWS-6037 still lets a new row start after midnight.')])]));
  assert.equal(e.cards().length, 1);
  assert.equal(e.cards()[0].id, CARD('51'));
  assert.ok(e.cards()[0].context.includes('ROWS-6037'));
});

test('no placeholder for the seeded backlog, Eric\'s own comments, ignored logins, approvals without text or failed checks; drafts and reviews with text get one', async () => {
  const backlog = data([thread([c(1, 'teammate-a', -MIN)])]);
  const e = setup(backlog, ':memory:', ['qa-bot-login']);
  await e.watch(0);
  assert.deepEqual(e.cards(), [], 'seeded on the first pass');
  e.set(data([thread([c(1, 'teammate-a', -MIN)]), thread([c(2, 'aribennett1', 6 * MIN)]), thread([c(3, 'qa-bot-login', 6 * MIN)]), thread([c(4, 'teammate-b', 6 * MIN)])],
    { draft: true, checks: [check('Tests')], reviews: [review(9, 'teammate-b', 'COMMENTED', 'Overall this looks risky'), review(10, 'teammate-c', 'APPROVED', '')] }));
  await e.watch(5 * MIN);
  assert.deepEqual(e.cards().map((d) => d.id).sort(), [CARD('1'), CARD('4'), CARD('r9')].sort());
  assert.equal(e.cards().find((d) => d.id === CARD('r9'))!.title, 'New review from teammate-b on #2014');
  const act = e.sent.filter((p) => (p as any).wake === 'act');
  const fyi = e.sent.filter((p) => (p as any).wake === 'fyi');
  assert.equal(act.length, 1, 'the act wake lists the comment, the written review and the check');
  assert.equal((act[0] as any).items.length, 4);
  assert.equal(fyi.length, 1, 'the empty approval is FYI only');
  assert.equal(e.cards().some((d) => d.id === CARD('r10')), false);
});

test('no placeholder when a card for that comment already exists: same id, a tombstone, an archive row, or an open card naming its URL or id', async () => {
  const cases: [string, (e: ReturnType<typeof setup>) => void][] = [
    ['same id', (e) => e.putBoard({ decisions: [{ id: CARD('31'), title: 'Mine', question: 'Q?', options: [] }] })],
    ['tombstone', (e) => e.db.prepare('INSERT INTO ui_tombstones (card_id, json) VALUES (?, ?)').run(CARD('31'), JSON.stringify({ id: CARD('31') }))],
    ['archive', (e) => e.db.prepare('INSERT INTO archive_cards (card_id, json, archived_at) VALUES (?, ?, ?)').run(CARD('31'), '{}', iso(0))],
    ['open card naming the URL', (e) => e.putBoard({ decisions: [{ id: 'engineer-other', title: 'Totals', question: 'Q?', context: `see ${URL}#discussion_r31`, options: [] }] })],
    ['open card with the link as its ref', (e) => e.putBoard({ decisions: [{ id: 'engineer-other', title: 'Totals', question: 'Q?', card_ref: `${URL}#discussion_r31`, options: [] }] })],
  ];
  for (const [name, prepare] of cases) {
    const e = setup();
    await e.watch(0);
    prepare(e);
    const before = e.cards().length;
    e.set(data([thread([c(31, 'teammate-a', 6 * MIN)])]));
    await e.watch(5 * MIN);
    assert.equal(e.cards().length, before, name);
    assert.equal(e.cards().filter((d) => d.id === CARD('31')).length, name === 'same id' ? 1 : 0, name);
    assert.equal(e.sent.length, 1, `${name}: the wake still goes out`);
  }
  const answered = setup();
  await answered.watch(0);
  answered.putBoard({ decisions: [{ id: 'engineer-old', title: 'Old', question: 'Q?', card_ref: `${URL}#discussion_r31`, options: [], answer: { answer: 'a' } }] });
  answered.set(data([thread([c(31, 'teammate-a', 6 * MIN)])]));
  await answered.watch(5 * MIN);
  assert.equal(answered.cards().filter((d) => d.id === CARD('31')).length, 1, 'an answered card does not cover a new comment');
});

test('the placeholder is not on Eric\'s turn, and writeCard refuses what a raise refuses', async () => {
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)])]));
  const { isYourTurn } = await import('../src/card-lifecycle.ts');
  assert.equal(isYourTurn(e.cards()[0]), false);
  const base = { raised_by: 'Engineer' as const, priority: 'medium' as const, context: 'A comment arrived and Engineer is looking into it now.', question: 'Is anything needed?', what_happens_after: 'Engineer replaces this card soon.', options: [{ id: 'a', label: 'One' }, { id: 'b', label: 'Two' }] };
  const bad = (o: Json) => writeCard(e.db, { ...base, id: 'engineer-lint-1', title: 'A fine title here', ...o } as any, at(0));
  assert.equal(bad({ id: 'planner-lint-1' }).ok, false, 'id prefix must match the author');
  assert.equal(bad({ title: 'x'.repeat(61) }).ok, false);
  assert.equal(bad({ title: 'ROWS-123' }).ok, false);
  assert.equal(bad({ options: [{ id: 'a', label: 'One' }] }).ok, false);
  assert.equal(bad({ context: 'Too short.' }).ok, false);
  assert.equal(bad({ priority: 'urgent' }).ok, false);
  assert.equal(bad({}).ok, true);
  assert.equal(cardEverExisted(e.db, 'engineer-lint-1'), true);
});

test('Engineer re-raising the same id with ab raise replaces the placeholder, passes ab lint, and proves that comment only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-mustact-'));
  const dbPath = join(dir, 'board.db');
  const e = await woken(data([thread([c(31, 'teammate-a', 6 * MIN)]), thread([c(32, 'teammate-a', 6 * MIN)])]), setup(data(), dbPath));
  e.db.close();
  const card = { id: CARD('31'), title: 'Null case on teammate-a comment', context: 'teammate-a asked about the null case in the totals code. I drafted a guard and a test for it.', question: 'Which way should the null case be handled?', what_happens_after: 'Engineer applies the choice and answers the thread.', options: [{ id: 'guard', label: 'Add the guard' }, { id: 'hold', label: 'Leave as it is' }], priority: 'medium', card_ref: URL };
  const env = abEnv({ AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '', AGENT_BOT: 'Engineer' });
  const out = JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', 'raise', '--bot', 'Engineer', JSON.stringify(card)], { env, encoding: 'utf8' }));
  assert.equal(out.ok, true);
  execFileSync(process.execPath, ['bin/ab.mjs', 'lint'], { env, encoding: 'utf8' }); // exits non-zero on a problem
  const db = new DatabaseSync(dbPath);
  migrateWake(db);
  const board = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json);
  const same = board.decisions.filter((d: Json) => d.id === CARD('31'));
  assert.equal(same.length, 1, 'replaced, not duplicated');
  assert.deepEqual([same[0].kind, same[0].question, same[0].raised_by], [undefined, card.question, 'Engineer']);
  assert.ok(board.decisions.some((d: Json) => d.id === CARD('32') && d.kind === 'statement'), 'the other comment\'s placeholder is untouched');
  db.close();
  // The re-raise is the proof for comment 31 and nothing else.
  const again = setup(data(), dbPath);
  await again.rewake(Date.now() + 60 * MIN);
  const states = Object.fromEntries(again.targets().map((t) => [t.comment_id, t.state]));
  assert.equal(states['31'], 'acted');
  assert.equal(states['32'] === 'acted', false);
});

// ---------- migration ----------

test('the wake columns migrate in place, are idempotent, and old rows stay fyi', () => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE wake_targets (key TEXT PRIMARY KEY, kind TEXT NOT NULL, bot TEXT NOT NULL, item_key TEXT NOT NULL, pr TEXT, label TEXT NOT NULL, link TEXT, ask_ids TEXT NOT NULL DEFAULT '[]', woken_at TEXT NOT NULL, retries INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'waiting', notification_id INTEGER, updated_at TEXT NOT NULL); CREATE TABLE bot_wake_log (id INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, bot TEXT NOT NULL, at TEXT NOT NULL, ok INTEGER NOT NULL, refs TEXT NOT NULL)");
  db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, label, woken_at, updated_at) VALUES ('ask:QA:x', 'ask', 'QA', 'x', 'x', 't', 't')").run();
  migrateWake(db);
  migrateWake(db);
  const row = db.prepare('SELECT wake_kind, item_kind, comment_id, branch_sha_at_wake FROM wake_targets').get() as Json;
  assert.deepEqual({ ...row }, { wake_kind: 'fyi', item_kind: null, comment_id: null, branch_sha_at_wake: null });
  assert.ok((db.prepare('PRAGMA table_info(bot_wake_log)').all() as Json[]).some((c) => c.name === 'kind'));
});
