import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { clearNotices, postNotice } from '../src/notices.ts';

test('postNotice writes the ui_notifications row and a bot.notify ticket event', () => {
  const db = open(join(mkdtempSync(join(tmpdir(), 'ab-notices-')), 'board.db'));
  try {
    const r = postNotice(db, { bot: 'Planner', text: 'Synthetic status note for ROWS-9001 testing.', link: 'https://example.test/1', title: 'Synthetic', next_update: '1:15 PM ET', at: '2026-01-02T03:04:05.000Z' });
    assert.equal(r.created_at, '2026-01-02T03:04:05.000Z');
    const row = db.prepare('SELECT * FROM ui_notifications WHERE id = ?').get(r.id) as any;
    assert.equal(row.bot, 'Planner');
    assert.equal(row.text, 'Synthetic status note for ROWS-9001 testing.');
    assert.equal(row.link, 'https://example.test/1');
    assert.equal(row.title, 'Synthetic');
    assert.equal(row.next_update, '1:15 PM ET');
    const ev = db.prepare("SELECT bot, kind FROM ticket_events WHERE source_key = ?").get(`notify:${r.id}|ROWS-9001`) as any;
    assert.deepEqual({ ...ev }, { bot: 'Planner', kind: 'bot.notify' });
  } finally { db.close(); }
});

test('clearNotices clears all, a list, a single id, ignores null, and keeps the first cleared_at', () => {
  const db = open(join(mkdtempSync(join(tmpdir(), 'ab-notices-')), 'board.db'));
  try {
    const mk = () => [1, 2, 3, 4].map((i) => postNotice(db, { bot: 'Planner', text: `Synthetic note ${i}`, at: '2026-01-01T00:00:00.000Z' }).id);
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
