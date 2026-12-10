import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { retryFailedWakes, wakeBot } from '../src/bot-wake.ts';
import { ACT_RETRY_MS, runRewakes } from '../src/rewake.ts';
import { pausedBot } from '../src/routing.ts';

// Eric, Dec 10 2026 10:34 AM ET: "pause engineer until we revamp him". paused/engineer holds every wake to Engineer.
type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const dir = mkdtempSync(join(tmpdir(), 'ab-paused-'));
process.env.AB_PAUSED_DIR = dir;
const pause = () => writeFileSync(join(dir, 'engineer'), 'paused for test\n');
const unpause = () => rmSync(join(dir, 'engineer'), { force: true });
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };
const outbox = (db: ReturnType<typeof open>) => db.prepare('SELECT * FROM wake_outbox ORDER BY id').all() as Json[];
const count = (db: ReturnType<typeof open>, sql: string) => (db.prepare(sql).get() as { n: number }).n;
const wake = (db: ReturnType<typeof open>, bot: string, send: (p: unknown) => Promise<boolean>) => quiet(() => wakeBot({
  db, send, kind: 'act', task: 'pr-watch', bot: bot.toLowerCase(), at: iso(T0), refs: ['#1'], okLine: 'ok', failLine: 'fail',
  items: [{ key: 'k1', kind: 'comment', ref: 'o/r#1 comment 9', label: '#1 comment 9', pr: 'o/r#1' }], payload: { to_bot: bot },
} as any));

test('a paused bot is held by name; other bots are not', () => {
  const db = open(':memory:');
  pause();
  assert.equal(pausedBot(db, 'Engineer'), true);
  assert.equal(pausedBot(db, 'engineer'), true);
  assert.equal(pausedBot(db, 'QA'), false);
  unpause();
  assert.equal(pausedBot(db, 'Engineer'), false);
});

test('a wake to a paused bot is held as paused: nothing sent, no failure log, no target, no card, and unpausing delivers the same row', async () => {
  const db = open(':memory:');
  pause();
  let sends = 0;
  assert.equal(await wake(db, 'Engineer', async () => (sends++, true)), false);
  assert.equal(await wake(db, 'Engineer', async () => (sends++, true)), false, 'a re-driven wake reuses the held row');
  assert.equal(sends, 0);
  assert.deepEqual(outbox(db).map((r) => [r.state, r.attempts, r.completed_at, r.last_error]), [['paused', 0, null, 'held: bot paused']]);
  assert.equal(count(db, 'SELECT count(*) n FROM bot_wake_log'), 0, 'not logged as a miss');
  assert.equal(count(db, 'SELECT count(*) n FROM wake_targets'), 0);
  assert.equal(count(db, 'SELECT count(*) n FROM cards'), 0);
  assert.equal(count(db, 'SELECT count(*) n FROM ui_notifications'), 0);
  // QA is not paused.
  assert.equal(await wake(db, 'QA', async () => (sends++, true)), true);
  assert.equal(sends, 1);
  // The failed-wake retry leaves a paused bot's failed row alone.
  db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, payload, state, attempts, created_at, updated_at) VALUES ('x', 'pr-watch', 'engineer', 'act', '[]', '{\"to_bot\":\"Engineer\"}', 'failed', 1, ?, ?)").run(iso(T0 - 10 * 60_000), iso(T0 - 10 * 60_000));
  const r = await quiet(() => retryFailedWakes(db, iso(T0), { send: async () => (sends++, true), hasLink: () => true }));
  assert.deepEqual(r, { retried: 0, expired: 0, givenUp: 0 });
  assert.equal(sends, 1);
  unpause();
  assert.equal(await wake(db, 'Engineer', async () => (sends++, true)), true);
  assert.equal(outbox(db)[0].state, 'completed', 'the held row is the one delivered');
});

test('re-wakes skip a paused bot: no reminder, no retry used, no stuck or unresponsive card', async () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(iso(T0 - 3600_000));
  const board = { decisions: [{ id: 'c1', title: 'c1', question: 'Push it?', options: [] }], asks: [{ id: 'c1:answer', at: iso(T0), item_key: 'decision:c1', label: 'Push', kind: 'answer', text: 'Push it', to_bot: 'Engineer' }] };
  db.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board));
  pause();
  let sends = 0;
  const send = async () => (sends++, true);
  for (let i = 1; i <= 6; i++) await quiet(() => runRewakes(db, new Date(T0 + i * (ACT_RETRY_MS + 60_000)), send));
  assert.equal(sends, 0);
  assert.equal(count(db, 'SELECT count(*) n FROM ask_rewakes'), 0, 'his answer waits for the unpause');
  assert.equal(count(db, 'SELECT count(*) n FROM ui_notifications'), 0);
  assert.equal(count(db, "SELECT count(*) n FROM cards"), 0);
  unpause();
  await quiet(() => runRewakes(db, new Date(T0 + 7 * (ACT_RETRY_MS + 60_000)), send));
  assert.equal(sends, 1, 'unpaused: the held answer is re-woken');
});

test('after the unpause, held rows go out or close on their own: a one-shot result is sent, a list a later wake already covered is closed as delivered', async () => {
  const db = open(':memory:');
  const row = (key: string, task: string, state: string, refs: string[], at: number, done = false) => db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, payload, state, attempts, last_error, created_at, updated_at, completed_at) VALUES (?, ?, 'engineer', 'act', ?, ?, ?, 0, ?, ?, ?, ?)")
    .run(key, task, JSON.stringify(refs), done ? null : JSON.stringify({ to_bot: 'Engineer', event: task }), state, state === 'paused' ? 'held: bot paused' : null, iso(at), iso(at), done ? iso(at) : null);
  row('old', 'pr-watch', 'paused', ['#1:a', '#1:b'], T0 - 60 * 60_000);
  row('own', 'pr-watch', 'paused', ['#9:z'], T0 - 50 * 60_000);
  row('run', 'claude-launch', 'paused', ['claude:1'], T0 - 40 * 60_000);
  row('later', 'pr-watch', 'completed', ['#1:a', '#1:b', '#2:c'], T0 - 30 * 60_000, true);
  pause();
  const sent: Json[] = [];
  const send = async (p: Json) => (sent.push(p), true);
  assert.deepEqual(await quiet(() => retryFailedWakes(db, iso(T0), { send, hasLink: () => true })), { retried: 0, expired: 0, givenUp: 0 }, 'still paused: left alone');
  unpause();
  assert.deepEqual(await quiet(() => retryFailedWakes(db, iso(T0), { send, hasLink: () => true })), { retried: 2, expired: 1, givenUp: 0 });
  assert.deepEqual(sent.map((p) => p.event).sort(), ['claude-launch', 'pr-watch']);
  const by = Object.fromEntries(outbox(db).map((r) => [r.idem_key, r]));
  assert.deepEqual([by.old.state, by.old.last_error], ['expired', 'expired: already delivered']);
  assert.equal(by.own.state, 'completed');
  assert.equal(by.run.state, 'completed');
  assert.equal(count(db, "SELECT count(*) n FROM wake_outbox WHERE state = 'paused'"), 0);
});
