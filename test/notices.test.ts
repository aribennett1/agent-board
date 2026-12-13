import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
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
