import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botStatus } from '../src/bot-status.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { open } from '../src/db.ts';

// In-flight line per bot, from wake_targets, bot_wake_log, botPosts and thread statuses. Synthetic data, in-memory DB.

const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `Title ${id}`, question: 'Q?', options: [], created_at: '2026-11-26T10:00:00.000Z', ...extra });
const mk = (decisions: unknown[] = [], details: Record<string, unknown> = {}) => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x')").run(JSON.stringify({ decisions, details }));
  return db;
};
let n = 0;
const target = (db: ReturnType<typeof open>, bot: string, at: string, o: Record<string, unknown> = {}) =>
  db.prepare('INSERT INTO wake_targets (key, kind, bot, item_key, label, link, woken_at, state, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(`k${++n}`, String(o.kind ?? 'ask'), bot, String(o.item_key ?? `decision:x${n}`), String(o.label ?? `Label ${n}`), String(o.link ?? `#decision/x${n}`), at, String(o.state ?? 'woken'), at);
const by = (db: ReturnType<typeof open>) => Object.fromEntries(botStatus(db).map((s) => [s.bot, s]));
const thread = (...t: Record<string, unknown>[]) => ({ thread: t.map((e) => ({ from: 'bot', text: 'x', ...e })) });

test('all five bots, in board order; a never-seen bot is idle with nothing', () => {
  const s = botStatus(mk());
  assert.deepEqual(s.map((b) => b.bot), ['Planner', 'QA', 'Engineer', 'dr eggbot', 'Grok Bot']);
  for (const b of s) assert.deepEqual([b.state, b.current, b.last_wake, b.last_write], ['idle', null, null, null]);
});

test('an open wake_target means working, with its label, link and woken_at as since', () => {
  const db = mk();
  target(db, 'QA', '2026-11-26T10:00:00.000Z', { kind: 'pr', label: 'PR 5', link: 'https://github.com/o/r/pull/5' });
  const q = by(db).QA;
  assert.equal(q.state, 'working');
  assert.deepEqual(q.current, { title: 'PR 5', link: 'https://github.com/o/r/pull/5', kind: 'pr', since: '2026-11-26T10:00:00.000Z' });
  assert.equal(q.last_wake, '2026-11-26T10:00:00.000Z');
});

test('many open targets: only the most recently woken one is current', () => {
  const db = mk();
  for (const [i, at] of ['09', '12', '11'].entries()) target(db, 'Engineer', `2026-11-26T${at}:00:00.000Z`, { label: `L${i}` });
  assert.equal(by(db).Engineer.current?.title, 'L1');
});

test('acted, closed and gave-up targets are not working but still supply last_wake', () => {
  const db = mk();
  target(db, 'Planner', '2026-11-26T09:00:00.000Z', { state: 'acted' });
  target(db, 'Planner', '2026-11-26T10:00:00.000Z', { state: 'gave-up' });
  target(db, 'Planner', '2026-11-26T08:00:00.000Z', { state: 'closed' });
  const p = by(db).Planner;
  assert.deepEqual([p.state, p.current, p.last_wake], ['idle', null, '2026-11-26T10:00:00.000Z']);
});

test('last_wake is the newest of wake_targets and bot_wake_log', () => {
  const db = mk();
  target(db, 'QA', '2026-11-26T09:00:00.000Z', { state: 'acted' });
  db.prepare('INSERT INTO bot_wake_log (task, bot, at, ok, refs) VALUES (?, ?, ?, 1, ?)').run('t', 'QA', '2026-11-26T11:00:00.000Z', '[]');
  assert.equal(by(db).QA.last_wake, '2026-11-26T11:00:00.000Z');
});

test('a latest attributed working reply means working with no wake_target; done, passed and waiting end it', () => {
  const working = { at: '2026-11-26T10:00:00.000Z', status: 'working' };
  const db = mk([card('qa-1', { raised_by: 'QA' })], { 'decision:qa-1': thread(working) });
  assert.deepEqual(by(db).QA.current, { title: 'Title qa-1', link: '#decision/qa-1', kind: 'card', since: working.at });
  for (const status of ['done', 'passed:ops', 'waiting:Eric']) {
    const d = mk([card('qa-1', { raised_by: 'QA' })], { 'decision:qa-1': thread(working, { at: '2026-11-26T11:00:00.000Z', status }) });
    assert.equal(by(d).QA.state, 'idle', status);
  }
});

test('a thread is attributed by id prefix when the card is gone, and unattributable threads are skipped', () => {
  const db = mk([], { 'decision:engineer-9': thread({ at: '2026-11-26T10:00:00.000Z', status: 'working' }), 'pr:o/r/3': thread({ at: '2026-11-26T10:00:00.000Z', status: 'working' }), 'decision:zzz': thread({ at: '2026-11-26T10:00:00.000Z', status: 'working' }) });
  const s = by(db);
  assert.equal(s.Engineer.state, 'working');
  for (const b of ['Planner', 'QA', 'dr eggbot', 'Grok Bot']) assert.equal(s[b].state, 'idle');
});

test('since is the earlier start when a re-wake moved woken_at on the same item', () => {
  const db = mk([card('qa-1', { raised_by: 'QA' })], { 'decision:qa-1': thread({ at: '2026-11-26T09:00:00.000Z', status: 'working' }) });
  target(db, 'QA', '2026-11-26T12:00:00.000Z', { item_key: 'decision:qa-1', label: 'Re-woken', link: '#decision/qa-1' });
  assert.deepEqual([by(db).QA.current?.title, by(db).QA.current?.since], ['Re-woken', '2026-11-26T09:00:00.000Z']);
});

test('last_write is the latest card or notice, and a newer attributed reply wins', () => {
  const db = mk([card('qa-1', { raised_by: 'QA', created_at: '2026-11-26T10:00:00.000Z' })], { 'decision:qa-1': thread({ at: '2026-11-26T09:00:00.000Z' }) });
  assert.deepEqual(by(db).QA.last_write, { kind: 'card', id: 'qa-1', title: 'Title qa-1', at: '2026-11-26T10:00:00.000Z', link: '#decision/qa-1' });
  db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify({ decisions: [card('qa-1', { raised_by: 'QA', created_at: '2026-11-26T10:00:00.000Z' })], details: { 'decision:qa-1': thread({ at: '2026-11-26T13:00:00.000Z' }) } }));
  assert.deepEqual(by(db).QA.last_write, { kind: 'reply', id: 'decision:qa-1', title: 'Title qa-1', at: '2026-11-26T13:00:00.000Z', link: '#decision/qa-1' });
});

test('a later non-working status on the same item signs off a still-open wake', () => {
  const db = mk([card('qa-1', { raised_by: 'QA' })], { 'decision:qa-1': thread({ at: '2026-11-26T11:00:00.000Z', status: 'done' }) });
  target(db, 'QA', '2026-11-26T10:00:00.000Z', { item_key: 'decision:qa-1', label: 'Still open' });
  assert.deepEqual([by(db).QA.state, by(db).QA.current], ['idle', null]);
});

test('boardFeed carries bot_status', () => {
  const db = mk();
  target(db, 'QA', '2026-11-26T10:00:00.000Z');
  const f = boardFeed(db);
  assert.equal(f.bot_status.length, 5);
  assert.equal(f.bot_status.find((b: { bot: string }) => b.bot === 'QA').state, 'working');
});
