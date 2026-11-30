import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { NOTICE_TAIL, sendWake, shabbosGate } from '../src/bot-wake.ts';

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
