import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { NOTICE_TAIL, completeAckedWakes, sendWake, shabbosGate, wakeBot } from '../src/bot-wake.ts';

const base = (db: ReturnType<typeof open> | null, send: (p: unknown) => Promise<boolean>) =>
  ({ db, send, payload: {}, task: 't', bot: 'qa', at: '2026-11-26T10:00:00.000Z', refs: ['#1'], okLine: 'ok line', failLine: 'fail line' });

test('sendWake logs every attempt, returns ok, and never throws', async () => {
  const db = open(':memory:');
  const quiet = (fn: () => Promise<boolean>) => { const l = console.log, e = console.error; console.log = console.error = () => {}; return fn().finally(() => { console.log = l; console.error = e; }); };
  assert.equal(await quiet(() => sendWake(base(db, async () => true))), true);
  assert.equal(await quiet(() => sendWake(base(db, async () => false))), false);
  assert.equal(await quiet(() => sendWake(base(db, async () => { throw new Error('boom'); }))), false);
  assert.equal(await quiet(() => sendWake(base(null, async () => true))), true, 'no DB: still sends');
  assert.deepEqual((db.prepare('SELECT ok, refs FROM bot_wake_log ORDER BY id').all() as any[]).map((r) => [r.ok, r.refs]), [[1, '["#1"]'], [0, '["#1"]'], [0, '["#1"]']]);
});

test('the Shabbos gate and the notice tail', () => {
  assert.equal(shabbosGate(new Date('2026-11-28T15:00:00.000Z')), 'shabbos');
  assert.equal(shabbosGate(new Date('2026-11-26T10:00:00.000Z')), undefined);
  assert.ok(NOTICE_TAIL.startsWith('(This action'));
});

// wake_outbox: the wake is persisted before the webhook is called and completed in one transaction after it accepts.
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };
const item = { key: 'k1', kind: 'comment', ref: 'o/r#1 comment 9 by x', label: '#1 comment 9' };
const wake = (db: ReturnType<typeof open>, send: (p: unknown) => Promise<boolean>, extra: Record<string, unknown> = {}) =>
  quiet(() => wakeBot({ ...base(db, send), kind: 'act', items: [{ ...item, pr: 'o/r#1' }], payload: { to_bot: 'qa' }, ...extra } as any));
const outbox = (db: ReturnType<typeof open>) => db.prepare('SELECT * FROM wake_outbox ORDER BY id').all() as any[];
const targets = (db: ReturnType<typeof open>) => (db.prepare('SELECT count(*) n FROM wake_targets').get() as any).n;

test('the outbox row is written as sending before the webhook is called', async () => {
  const db = open(':memory:');
  let seen: any;
  assert.equal(await wake(db, async () => { seen = outbox(db); return true; }), true);
  assert.deepEqual(seen.map((r: any) => [r.state, r.attempts, r.completed_at]), [['sending', 1, null]]);
  assert.equal(outbox(db)[0].state, 'completed');
  assert.equal(targets(db), 1);
  assert.equal(outbox(db)[0].refs, '["#1"]');
});

test('a failed send leaves a failed row; the next identical wake reuses it', async () => {
  const db = open(':memory:');
  assert.equal(await wake(db, async () => { throw new Error('boom https://hook.example/secret'); }, { maxAttempts: 2 }), false);
  let [r] = outbox(db);
  assert.deepEqual([r.state, r.attempts, r.last_error], ['failed', 2, 'boom ']);
  assert.equal(targets(db), 0);
  assert.equal(await wake(db, async () => false), false);
  assert.equal(outbox(db)[0].last_error, 'webhook did not accept');
  assert.equal(await wake(db, async () => true), true);
  [r] = outbox(db);
  assert.equal(outbox(db).length, 1);
  assert.deepEqual([r.state, r.attempts], ['completed', 4]);
  assert.equal(targets(db), 1);
});

test('an acked wake is never resent: the next identical wake completes it and runs onDelivered', async () => {
  const db = open(':memory:');
  let sends = 0, delivered = 0, boom = true;
  const send = async () => { sends++; return true; };
  const onDelivered = () => { if (boom) { boom = false; throw new Error('disk'); } delivered++; };
  await assert.rejects(wake(db, send, { onDelivered }), /disk/);
  assert.deepEqual([outbox(db)[0].state, targets(db), (db.prepare('SELECT count(*) n FROM bot_wake_log').get() as any).n], ['acked', 0, 0]);
  assert.equal(await wake(db, send, { onDelivered }), true);
  assert.deepEqual([sends, delivered, outbox(db)[0].state, targets(db)], [1, 1, 'completed', 1]);
});

test('completeAckedWakes registers the stored targets and completes the row', async () => {
  const db = open(':memory:');
  let boom = true;
  await assert.rejects(wake(db, async () => true, { onDelivered: () => { if (boom) { boom = false; throw new Error('disk'); } } }));
  assert.equal(completeAckedWakes(db, '2026-11-26T10:05:00.000Z'), 1);
  assert.deepEqual([outbox(db)[0].state, targets(db)], ['completed', 1]);
  assert.equal(completeAckedWakes(db, '2026-11-26T10:06:00.000Z'), 0);
});

test('a DB failure before the send throws and the webhook is never called', async () => {
  const db = open(':memory:');
  db.exec("CREATE TRIGGER no_outbox BEFORE INSERT ON wake_outbox BEGIN SELECT RAISE(ABORT, 'db down'); END");
  let sends = 0;
  await assert.rejects(wake(db, async () => { sends++; return true; }), /db down/);
  assert.equal(sends, 0);
});
