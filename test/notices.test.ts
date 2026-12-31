import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { clearNotices, postNotice, postNoticeOnce } from '../src/notices.ts';

const fresh = () => open(join(mkdtempSync(join(tmpdir(), 'ab-notices-')), 'board.db'));
const withAsks = (db: ReturnType<typeof open>, asks: unknown[]) =>
  db.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'T')").run(JSON.stringify({ decisions: [], asks }));
const ask = (id: string, over: Record<string, unknown> = {}) => ({ id, item_key: 'pr:rows-backend/9001', at: '2026-01-02T03:00:00.000Z', kind: 'custom', to_bot: 'Planner', text: 'Synthetic: is CI done?', ...over });

test('a notice with no question from Eric is never a notification: it goes to the activity log with the reason', () => {
  const db = fresh();
  try {
    const r = postNotice(db, { bot: 'Planner', text: 'Synthetic status note for ROWS-9001 testing.', link: 'https://example.test/1', at: '2026-01-02T03:04:05.000Z' });
    assert.equal(r.channel, 'activity');
    assert.equal(r.id, null);
    assert.equal(r.channel === 'activity' && r.reason, 'no_question');
    assert.equal((db.prepare('SELECT count(*) AS n FROM ui_notifications').get() as any).n, 0);
    const a = db.prepare('SELECT bot, text FROM activity_log').get() as any;
    assert.deepEqual({ ...a }, { bot: 'Planner', text: 'Synthetic status note for ROWS-9001 testing.' });
  } finally { db.close(); }
});

test('a notice that answers his question on the same item is a notification, linked once; a second answer to the same ask goes to activity', () => {
  const db = fresh();
  try {
    withAsks(db, [ask('ask-1')]);
    const r = postNotice(db, { bot: 'Planner', text: 'Synthetic: CI is green on ROWS-9001.', link: 'https://github.com/ROWSHR/rows-backend/pull/9001', title: 'Synthetic', next_update: '1:15 PM ET', at: '2026-01-02T03:04:05.000Z' });
    assert.equal(r.channel, 'notification');
    const row = db.prepare('SELECT * FROM ui_notifications WHERE id = ?').get(r.id) as any;
    assert.equal(row.title, 'Synthetic');
    assert.equal(row.next_update, '1:15 PM ET');
    assert.equal((db.prepare('SELECT ask_id FROM notification_origins WHERE notification_id = ?').get(r.id) as any).ask_id, 'ask-1');
    const ev = db.prepare("SELECT bot, kind FROM ticket_events WHERE source_key = ?").get(`notify:${r.id}|ROWS-9001`) as any;
    assert.deepEqual({ ...ev }, { bot: 'Planner', kind: 'bot.notify' });
    const again = postNotice(db, { bot: 'Planner', text: 'Synthetic: still green.', answers: 'ask-1', at: '2026-01-02T03:05:00.000Z' });
    assert.equal(again.channel === 'activity' && again.reason, 'ask_already_answered');
  } finally { db.close(); }
});

test('only his free-text asks to that bot qualify: a review or answer ask, another bot, an unknown id or an old ask do not', () => {
  const db = fresh();
  try {
    withAsks(db, [ask('a-review', { kind: 'review' }), ask('a-qa', { to_bot: 'QA' }), ask('a-old', { at: '2025-12-01T00:00:00.000Z' })]);
    const reason = (n: Record<string, unknown>) => { const r = postNotice(db, { bot: 'Planner', text: 'Synthetic.', at: '2026-01-02T03:04:05.000Z', ...n }); return r.channel === 'activity' ? r.reason : 'notification'; };
    assert.equal(reason({ answers: 'a-review' }), 'ask_not_a_question');
    assert.equal(reason({ answers: 'a-qa' }), 'ask_not_a_question');
    assert.equal(reason({ answers: 'nope' }), 'unknown_ask');
    assert.equal(reason({ itemKey: 'pr:rows-backend/9001' }), 'no_question');
  } finally { db.close(); }
});

test('postNoticeOnce dedupes against the activity log too', () => {
  const db = fresh();
  try {
    assert.ok(postNoticeOnce(db, { bot: 'Grok Bot', text: 'Synthetic once', at: '2026-01-02T03:00:00.000Z' }, { prefix: 'Synthetic once', withinMs: 3600_000 }));
    assert.equal(postNoticeOnce(db, { bot: 'Grok Bot', text: 'Synthetic once again', at: '2026-01-02T03:10:00.000Z' }, { prefix: 'Synthetic once', withinMs: 3600_000 }), null);
  } finally { db.close(); }
});

test('clearNotices clears all, a list, a single id, ignores null, and keeps the first cleared_at', () => {
  const db = fresh();
  try {
    withAsks(db, [1, 2, 3, 4].map((i) => ask(`ask-${i}`)));
    const mk = () => [1, 2, 3, 4].map((i) => { const r = postNotice(db, { bot: 'Planner', text: `Synthetic note ${i}`, answers: `ask-${i}`, at: '2026-01-02T04:00:00.000Z' }); assert.equal(r.channel, 'notification'); return r.id as number; });
    const cleared = () => (db.prepare('SELECT id, cleared_at FROM ui_notifications ORDER BY id').all() as any[]).map((r) => r.cleared_at);
    const [a, b, c, d] = mk();
    clearNotices(db, null, 'T0');
    assert.deepEqual(cleared(), [null, null, null, null]);
    clearNotices(db, a, 'T1');
    assert.deepEqual(cleared(), ['T1', null, null, null]);
    clearNotices(db, [b, b, 999], 'T2');
    assert.deepEqual(cleared(), ['T1', 'T2', null, null]);
    clearNotices(db, [a, c], 'T3');
    assert.deepEqual(cleared(), ['T1', 'T2', 'T3', null]);
    clearNotices(db, 'all', 'T4');
    assert.deepEqual(cleared(), ['T1', 'T2', 'T3', 'T4']);
    assert.ok(d > c);
  } finally { db.close(); }
});

// Eric, dr eggbot chat, Dec 12 2026 9:23 PM ET: "notification about a card". A line announcing a card, or naming another open card, is activity even on
// a --ref whose card has his open free-text question; a real answer there is still a notification.
test('a card announcement or another open card id on a --ref with his open question goes to activity; a real answer is still a notification', () => {
  const card = (id: string) => ({ id, raised_by: 'Engineer', title: id, context: 'ctx', question: 'Q?', options: [] });
  const A = 'engineer-pr-2328-cally-morning-start-migrate', B = 'engineer-pr-2328-ask-noah-morning-start';
  const setup = () => {
    const db = fresh();
    db.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'T')").run(JSON.stringify({
      decisions: [card(A), card(B)], details: {}, stamps: {}, heads: {},
      asks: [{ id: 'ask-free', item_key: 'decision:' + A, at: '2026-12-13T02:00:00.000Z', kind: 'custom', to_bot: 'Engineer', text: 'Should we migrate the morning start?' }],
    }));
    return db;
  };
  const say = (db: ReturnType<typeof open>, text: string) => postNotice(db, { bot: 'Engineer', text, link: 'decision:' + A, itemKey: 'decision:' + A, at: '2026-12-13T02:20:00.000Z' });
  const count = (db: ReturnType<typeof open>) => (db.prepare('SELECT count(*) AS n FROM ui_notifications').get() as any).n;
  for (const text of [
    'Raised Slack draft card ' + B + ' so you can send Noah the question.',
    'Opened a push card for the migration.',
    'About to raise a card for the backfill.',
  ]) {
    const db = setup();
    try {
      const r = say(db, text);
      assert.equal(r.channel, 'activity', text);
      assert.equal(r.channel === 'activity' && r.reason, 'card_announcement');
      assert.equal(count(db), 0);
    } finally { db.close(); }
  }
  const other = setup();
  try {
    const r = say(other, 'Waiting on Noah; see ' + B + ' for his reply.');
    assert.equal(r.channel === 'activity' && r.reason, 'card_announcement');
    assert.equal(count(other), 0);
  } finally { other.close(); }
  const answer = setup();
  try {
    const r = say(answer, 'Yes: the migration moves morning_start to seconds and backfills existing rows; ' + A + ' has the plan.');
    assert.equal(r.channel, 'notification');
    assert.equal(r.channel === 'notification' && r.ask_id, 'ask-free');
    assert.equal(count(answer), 1);
  } finally { answer.close(); }
});

test('ab say dedupe (card eggbot-bots-say-dedupe): a bot\'s repeat line on the same item and head within 5 minutes keeps only the first; another item, head, bot, a later time or a wake in between keep it', () => {
  const db = fresh();
  try {
    withAsks(db, []);
    const KEY = 'chk:rows-backend/2513:test';
    const feed = (sha: string) => db.prepare("INSERT OR REPLACE INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'T')").run(JSON.stringify({ mine: [{ repo_full: 'ROWSHR/rows-backend', number: 2513, head_sha: sha }] }));
    const say = (min: number, o: Record<string, unknown> = {}) => postNotice(db, { bot: 'Engineer', text: 'Fixed the failing tests on #2513 (c975d77).', link: KEY, itemKey: KEY, kind: 'bot.statement', dedupe: true, at: new Date(Date.parse('2026-12-16T14:18:00.000Z') + min * 60_000).toISOString(), ...o });
    const lines = () => (db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE kind = 'bot.statement'").get() as any).n;
    feed('c975d77' + '0'.repeat(33));
    const first = say(0);
    const again = say(0.5);
    assert.equal(again.channel === 'activity' && again.duplicate_of, first.channel === 'activity' ? first.activity_id : -1, 'the repeat points at the first line');
    assert.equal(again.channel === 'activity' && again.reason, 'duplicate');
    assert.equal(lines(), 1, 'only the first line is kept');
    say(1, { bot: 'QA' });
    // DE-72: the same line on another failed check of the same head is one statement; a line with other content on another item is its own.
    const otherCheck = say(1.5, { link: 'chk:rows-backend/2513:lint', itemKey: 'chk:rows-backend/2513:lint' });
    assert.equal(otherCheck.channel === 'activity' && otherCheck.reason, 'duplicate');
    say(1.5, { text: 'lint is red on #2513: an unused import in the new controller.', link: 'chk:rows-backend/2513:lint', itemKey: 'chk:rows-backend/2513:lint' });
    assert.equal(lines(), 3, 'another bot or another item with its own content is its own line');
    say(6);
    assert.equal(lines(), 4, 'after the window a line is kept');
    feed('d'.repeat(40));
    say(7);
    assert.equal(lines(), 5, 'a new head is its own line');
    db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, ask_ids, woken_at, retries, state, updated_at) VALUES ('pr:Engineer:' || ?, 'pr', 'Engineer', ?, 'rows-backend#2513', 'x', '[]', ?, 0, 'waiting', ?)").run(KEY, KEY, '2026-12-16T14:25:30.000Z', '2026-12-16T14:25:30.000Z');
    say(8);
    assert.equal(lines(), 6, 'a wake on the item since the first line: the new line is its proof and is kept');
    const plain = postNotice(db, { bot: 'Engineer', text: 'Fixed the failing tests on #2513 (c975d77).', link: KEY, itemKey: KEY, kind: 'bot.statement', at: '2026-12-16T14:26:10.000Z' });
    assert.equal(plain.channel === 'activity' && plain.duplicate_of, undefined, 'only ab say opts in');
  } finally { db.close(); }
});

// Engineer closes one dev-merge push twice, on the conflict blocker and on the Claude Code completion item (Dec 28-29 2026). Exact activity texts.
const BLK_2024 = 'blk:rows-backend/2024:conflict:05038cef0000000000000000000000000000000:conflict';
const BLK_2750 = 'blk:rows-backend/2750:conflict:0cf9128b00000000000000000000000000000000:conflict';
const BLK_2361 = 'blk:rows-backend/2361:conflict:8f00033000000000000000000000000000000000:conflict';
const TXT_4584 = "Pushed 6f1ef9438f to [#2024](https://github.com/ROWSHR/rows-backend/pull/2024): merged dev under the standing conflict OK. The only conflict was a test import line; kept dev's EmploymentType import. Pint, PHPStan and the affected tests passed.";
const TXT_4587 = "Pushed 886e78a46a0ff5d9c71455ca2f76e4d341173668 to [#2750](https://github.com/ROWSHR/rows-backend/pull/2750): merged dev under the standing conflict OK. AccrualBank.php took dev's version, which adds the same closesAt and companyTimezone helpers the PR had. Targeted tests, Pint and PHPStan passed.";
const TXT_4590 = '[#2750](https://github.com/ROWSHR/rows-backend/pull/2750) CI is green at 886e78a after the dev merge.';
const TXT_4428 = 'Merged origin/dev into [#2361](https://github.com/ROWSHR/rows-backend/pull/2361) (b63068f0), resolved the LunchbreakPolicy.php conflict under standing OK, local CI passed, pushed and watching CI.';
const TXT_4439 = 'CI is green on [#2361](https://github.com/ROWSHR/rows-backend/pull/2361) at b63068f after the dev merge.';
const TXT_4470 = 'Resolved [#2361](https://github.com/ROWSHR/rows-backend/pull/2361) dev merge conflict in LunchDeductionService.php, local CI passed, pushed 71fd66ebef, and started ci-wait.';
const sayAt = (db: ReturnType<typeof open>, ref: string, text: string, at: string) =>
  postNotice(db, { bot: 'Engineer', text, link: ref, itemKey: ref, kind: 'bot.statement', dedupe: true, at });
const statements = (db: ReturnType<typeof open>) => (db.prepare("SELECT item_key, text FROM activity_log WHERE kind = 'bot.statement' ORDER BY id").all() as any[]).map((r) => ({ ...r }));
const isDup = (r: ReturnType<typeof postNotice>, first: ReturnType<typeof postNotice>) => {
  assert.equal(r.channel === 'activity' && r.reason, 'duplicate');
  assert.equal(r.channel === 'activity' && r.duplicate_of, first.channel === 'activity' ? first.activity_id : -1);
};
const wakeAt = (db: ReturnType<typeof open>, key: string, pr: string, at: string) =>
  db.prepare("INSERT OR REPLACE INTO wake_targets (key, kind, bot, item_key, pr, label, ask_ids, woken_at, retries, state, updated_at) VALUES (?, 'pr', 'Engineer', ?, ?, 'x', '[]', ?, 0, 'waiting', ?)").run('w:' + key, key, pr, at, at);

test('ab say push dedupe: #2024 4584/4585 and #2750 4587/4588 keep only the first; the 4590 CI-green line is kept', () => {
  const db = fresh();
  try {
    withAsks(db, []);
    const a = sayAt(db, BLK_2024, TXT_4584, '2026-12-29T14:41:33.000Z');
    isDup(sayAt(db, 'claude:85d06e3e-0000-4000-8000-000000000000', TXT_4584, '2026-12-29T14:41:35.000Z'), a);
    const b = sayAt(db, BLK_2750, TXT_4587, '2026-12-29T14:44:10.000Z');
    isDup(sayAt(db, 'claude:1b2c3d4e-0000-4000-8000-000000000000', TXT_4587, '2026-12-29T14:44:13.000Z'), b);
    assert.deepEqual(statements(db).map((r) => r.item_key), [BLK_2024, BLK_2750], "another PR's push is its own line");
    sayAt(db, 'ci:rows-backend#2750', TXT_4590, '2026-12-29T14:46:00.000Z');
    assert.equal(statements(db).length, 3, 'the CI-green line is kept');
  } finally { db.close(); }
});

test('ab say push dedupe: both #2361 pairs (4428, 4470) keep only the first; the 4439 CI-green line, another sha and a later time are kept', () => {
  const db = fresh();
  try {
    withAsks(db, []);
    const a = sayAt(db, 'claude:e230d587-0000-4000-8000-000000000000', TXT_4428, '2026-12-28T15:10:00.000Z');
    isDup(sayAt(db, BLK_2361, TXT_4428, '2026-12-28T15:10:03.000Z'), a);
    assert.equal(statements(db).length, 1);
    sayAt(db, 'ci:rows-backend#2361', TXT_4439, '2026-12-28T15:12:00.000Z');
    assert.equal(statements(db).length, 2, 'the CI-green line is kept');
    sayAt(db, 'claude:c1-green-0000', 'CI is green on [#2361] at b63068f after the dev merge I pushed (b63068f0).', '2026-12-28T15:12:30.000Z');
    assert.equal(statements(db).length, 3, 'a CI-result line is kept even when it mentions the merge and the push');
    const b = sayAt(db, BLK_2361, TXT_4470, '2026-12-28T15:13:00.000Z');
    assert.equal(statements(db).length, 4, 'a push of another sha (71fd66ebef) is kept');
    isDup(sayAt(db, 'claude:f00dbabe-0000-4000-8000-000000000000', TXT_4470, '2026-12-28T15:13:02.000Z'), b);
    sayAt(db, 'claude:later-0000', TXT_4470, '2026-12-28T15:20:00.000Z');
    assert.equal(statements(db).length, 5, 'after the window it is kept');
    sayAt(db, 'claude:x-0000', 'Reviewed the LunchbreakPolicy.php change on #2361, nothing to add.', '2026-12-28T15:20:30.000Z');
    assert.equal(statements(db).length, 6, 'an unrelated line is kept');
  } finally { db.close(); }
});

test('ab say push dedupe: #2361 4470/4471 (3:58 PM ET Dec 28), where 4471 names the commit as "conflict at <sha>" without "pushed", keeps only the first', () => {
  const db = fresh();
  try {
    withAsks(db, []);
    const TXT_4471 = 'Resolved [#2361](https://github.com/ROWSHR/rows-backend/pull/2361) dev merge conflict at 71fd66ebef under standing OK.';
    const a = sayAt(db, 'claude:1457ff8e-0000-4000-8000-000000000000', TXT_4470, '2026-12-28T20:58:15.000Z');
    isDup(sayAt(db, 'blk:rows-backend/2361:conflict:5a059bb000000000000000000000000000000000:conflict', TXT_4471, '2026-12-28T20:58:18.000Z'), a);
    assert.equal(statements(db).length, 1);
    sayAt(db, 'claude:other-0000', 'Resolved [#2361](https://github.com/ROWSHR/rows-backend/pull/2361) dev merge conflict at 0a1b2c3d4e under standing OK.', '2026-12-28T20:58:30.000Z');
    assert.equal(statements(db).length, 2, 'a resolved conflict at another sha is kept');
    sayAt(db, 'claude:noted-0000', 'Resolved the [#2361](https://github.com/ROWSHR/rows-backend/pull/2361) conflict question with Eric; nothing merged yet.', '2026-12-28T20:58:40.000Z');
    sayAt(db, 'ci:rows-backend#2361', 'CI is green on [#2361](https://github.com/ROWSHR/rows-backend/pull/2361) at 71fd66e after the resolved dev merge conflict.', '2026-12-28T20:59:00.000Z');
    assert.equal(statements(db).length, 4, 'a conflict line naming no commit and a CI-result line are kept');
  } finally { db.close(); }
});

test('ab say push dedupe: a wake on the PR before the first line, or a re-wake between the two, does not keep the repeat', () => {
  const db = fresh();
  try {
    withAsks(db, []);
    wakeAt(db, BLK_2361, 'rows-backend#2361', '2026-12-28T15:08:00.000Z');
    wakeAt(db, 'claude:e230d587-0000-4000-8000-000000000000', 'rows-backend#2361', '2026-12-28T15:09:58.000Z');
    const a = sayAt(db, BLK_2361, TXT_4470, '2026-12-28T15:10:00.000Z');
    wakeAt(db, BLK_2361, 'rows-backend#2361', '2026-12-28T15:10:01.000Z');
    isDup(sayAt(db, 'claude:e230d587-0000-4000-8000-000000000000', TXT_4470, '2026-12-28T15:10:03.000Z'), a);
    assert.equal(statements(db).length, 1);
  } finally { db.close(); }
});

test('ab say push dedupe: with no sha in one text, the same PR and recorded head is the same push; another head is not', () => {
  const db = fresh();
  try {
    withAsks(db, []);
    const feed = (sha: string) => db.prepare("INSERT OR REPLACE INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'T')").run(JSON.stringify({ mine: [{ repo_full: 'ROWSHR/rows-backend', number: 2361, head_sha: sha }] }));
    feed('b63068f0' + '0'.repeat(32));
    sayAt(db, BLK_2361, TXT_4428, '2026-12-28T15:10:00.000Z');
    const dup = sayAt(db, 'claude:e230d587-0000', 'Merged dev into https://github.com/ROWSHR/rows-backend/pull/2361, pushed and watching CI.', '2026-12-28T15:10:10.000Z');
    assert.equal(dup.channel === 'activity' && dup.reason, 'duplicate');
    feed('d'.repeat(40));
    sayAt(db, 'claude:e230d587-0001', 'Merged dev into https://github.com/ROWSHR/rows-backend/pull/2361, pushed and watching CI.', '2026-12-28T15:11:00.000Z');
    assert.equal(statements(db).length, 2, 'a new head is a new push');
  } finally { db.close(); }
});

test('ab say: a push line deduped under another ref still records the completion for its own --ref', () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-notices-cli-')), 'board.db');
  const db = open(dbPath);
  try {
    const say = (ref: string) => {
      const r = spawnSync(process.execPath, ['bin/ab.mjs', 'say', '--bot', 'Engineer', '--ref', ref, '--text', TXT_4584], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      return JSON.parse(r.stdout);
    };
    say(BLK_2024);
    const out = say('claude:85d06e3e-0000-4000-8000-000000000000');
    assert.equal(out.deduped, true);
    const done = (db.prepare("SELECT item_key FROM completion_records WHERE outcome = 'done' ORDER BY id").all() as any[]).map((r) => r.item_key);
    assert.deepEqual(done, [BLK_2024, 'claude:85d06e3e-0000-4000-8000-000000000000']);
    assert.equal((db.prepare("SELECT count(*) AS n FROM activity_log WHERE kind = 'bot.statement'").get() as any).n, 1);
  } finally { db.close(); }
});
