import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { NOTICE_TAIL, OUTBOX_BACKOFF_MS, completeAckedWakes, retryFailedWakes, sendWake, shabbosGate, wakeBot } from '../src/bot-wake.ts';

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


const t0 = '2026-11-26T10:00:00.000Z';
const later = (ms: number): string => new Date(Date.parse(t0) + ms).toISOString();
const payload = { event: 'board.failure', to_bot: 'qa', instruction: 'triage this' };
const seedFailed = (db: ReturnType<typeof open>, extra: Record<string, unknown> = {}) => {
  const row = {
    idem_key: 'k-retry', task: 't', bot: 'qa', kind: 'act', refs: '["#1"]', targets: null as string | null,
    payload: JSON.stringify(payload), attempts: 1, last_error: 'webhook did not accept',
    created_at: t0, updated_at: t0, ...extra,
  };
  db.prepare(`INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, targets, payload, state, attempts, last_error, created_at, updated_at)
    VALUES (@idem_key, @task, @bot, @kind, @refs, @targets, @payload, 'failed', @attempts, @last_error, @created_at, @updated_at)`).run(row);
  return db.prepare('SELECT id FROM wake_outbox WHERE idem_key = ?').get(row.idem_key) as { id: number };
};
const retry = (db: ReturnType<typeof open>, at: string, send: (p: unknown) => Promise<boolean>, extra: Parameters<typeof retryFailedWakes>[2] = {}) =>
  quiet(() => retryFailedWakes(db, at, { send, hasLink: () => true, ...extra }));

test('a failed send stores the payload; a successful send clears it', async () => {
  const db = open(':memory:');
  assert.equal(await wake(db, async () => false), false);
  const [failed] = outbox(db);
  assert.equal(failed.state, 'failed');
  assert.ok(JSON.parse(failed.payload).items);
  assert.equal(await wake(db, async () => true), true);
  const [done] = outbox(db);
  assert.equal(done.state, 'completed');
  assert.equal(done.payload, null);
  assert.equal(outbox(db).length, 1);
});

test('a failed outbox row is retried after the 1 minute backoff, on the same row', async () => {
  const db = open(':memory:');
  seedFailed(db);
  let sends = 0;
  assert.deepEqual(await retry(db, later(30_000), async () => { sends++; return true; }), { retried: 0, expired: 0, givenUp: 0 });
  assert.equal(sends, 0);
  assert.equal(await retry(db, later(OUTBOX_BACKOFF_MS[0]), async () => { sends++; return true; }).then((r) => r.retried), 1);
  assert.equal(sends, 1);
  const rows = outbox(db);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].state, rows[0].attempts, rows[0].payload, rows[0].idem_key], ['completed', 2, null, 'k-retry']);
});

test('a retry that still fails stays one failed row and waits for the next backoff', async () => {
  const db = open(':memory:');
  seedFailed(db);
  let sends = 0;
  assert.equal((await retry(db, later(OUTBOX_BACKOFF_MS[0]), async () => { sends++; return false; })).retried, 1);
  assert.equal(outbox(db)[0].state, 'failed');
  assert.equal(outbox(db)[0].attempts, 2);
  assert.equal((await retry(db, later(OUTBOX_BACKOFF_MS[0] + 60_000), async () => { sends++; return false; })).retried, 0);
  assert.equal((await retry(db, later(OUTBOX_BACKOFF_MS[0] + OUTBOX_BACKOFF_MS[1]), async () => { sends++; return true; })).retried, 1);
  assert.equal(sends, 2);
  assert.equal(outbox(db).length, 1);
  assert.equal(outbox(db)[0].state, 'completed');
});

test('when a bot\'s wake keys go from missing to present, its failed rows are retried immediately', async () => {
  const db = open(':memory:');
  seedFailed(db, { idem_key: 'k1' });
  seedFailed(db, { idem_key: 'k2', refs: '["#2"]' });
  const missing = new Set<string>();
  const links = { on: false };
  const send = async () => true;
  const opts = { send, hasLink: () => links.on, missing };
  assert.deepEqual(await quiet(() => retryFailedWakes(db, later(1_000), opts)), { retried: 0, expired: 0, givenUp: 0 });
  assert.ok(missing.has('qa'));
  assert.equal(outbox(db).filter((r: any) => r.state === 'failed').length, 2);
  links.on = true;
  assert.deepEqual(await quiet(() => retryFailedWakes(db, later(2_000), opts)), { retried: 2, expired: 0, givenUp: 0 });
  assert.equal(missing.has('qa'), false);
  assert.equal(outbox(db).every((r: any) => r.state === 'completed'), true);
  assert.equal(outbox(db).length, 2);
});

test('after four retries still fail, the row is expired and a notice is posted', async () => {
  const db = open(':memory:');
  seedFailed(db, { attempts: 5, updated_at: later(OUTBOX_BACKOFF_MS.reduce((a, b) => a + b)) });
  let sends = 0;
  const r = await retry(db, later(24 * 60 * 60_000 - 1), async () => { sends++; return false; });
  assert.deepEqual(r, { retried: 0, expired: 1, givenUp: 1 });
  assert.equal(sends, 0);
  assert.deepEqual([outbox(db)[0].state, outbox(db)[0].payload, outbox(db)[0].completed_at != null], ['expired', null, true]);
  const notices = db.prepare('SELECT text FROM ui_notifications').all() as { text: string }[];
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /retried 4 times and still failed/);
});

test('rows older than 24 hours, or with no payload, are expired and never resent', async () => {
  const db = open(':memory:');
  seedFailed(db, { idem_key: 'old', created_at: later(-25 * 60 * 60_000), updated_at: later(-25 * 60 * 60_000) });
  seedFailed(db, { idem_key: 'empty', payload: null });
  let sends = 0;
  const r = await retry(db, t0, async () => { sends++; return true; });
  assert.deepEqual(r, { retried: 0, expired: 2, givenUp: 0 });
  assert.equal(sends, 0);
  assert.deepEqual(outbox(db).map((x: any) => [x.idem_key, x.state, x.payload, !!x.completed_at]), [
    ['old', 'expired', null, true],
    ['empty', 'expired', null, true],
  ]);
});

test('a row whose targets are already acted, or that already has a later completed wake, is expired', async () => {
  const db = open(':memory:');
  const targets = JSON.stringify([{ kind: 'ask', bot: 'qa', item_key: 'k1', label: 'k1' }]);
  seedFailed(db, { idem_key: 'acted', targets, refs: '["acted"]' });
  db.prepare(`INSERT INTO wake_targets (key, kind, bot, item_key, label, ask_ids, woken_at, retries, state, updated_at, wake_kind)
    VALUES ('ask:qa:k1', 'ask', 'qa', 'k1', 'k1', '[]', ?, 0, 'acted', ?, 'act')`).run(t0, t0);
  seedFailed(db, { idem_key: 'dup', refs: '["same"]' });
  db.prepare(`INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, state, attempts, created_at, updated_at, completed_at)
    VALUES ('later', 't', 'qa', 'act', '["same"]', 'completed', 1, ?, ?, ?)`).run(later(1_000), later(1_000), later(1_000));
  let sends = 0;
  const r = await retry(db, later(2_000), async () => { sends++; return true; });
  assert.deepEqual(r, { retried: 0, expired: 2, givenUp: 0 });
  assert.equal(sends, 0);
  assert.deepEqual(outbox(db).filter((x: any) => x.state === 'expired').map((x: any) => x.idem_key).sort(), ['acted', 'dup']);
});
