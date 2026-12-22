// No redundant inference (Eric, Dec 22 2026): a wake whose condition is gone is not sent, a queued one is re-checked before it leaves, related failed
// wakes leave as one, and a reminder about externally blocked work waits without using its try. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open as openDb } from '../src/db.ts';
import { ensureWorkLedger } from '../src/work-ledger.ts';
import { flushHeldWakes, retryFailedWakes, wakeBot, type WakeEntry } from '../src/bot-wake.ts';
import { externalWait, handledReason } from '../src/wake-actionable.ts';

const T0 = '2023-05-01T12:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const PR = 'rows-backend#7';
const CHK = 'chk:rows-backend/7:test';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ab-redundant-'));
  process.env.CLAUDE_RUNS_DIR = join(dir, 'runs');
  const db = openDb(join(dir, 'b.db'));
  ensureWorkLedger(db);
  const sent: any[] = [];
  const send = async (p: any) => { sent.push(p); return true; };
  const work = (key: string, state: string, waiting: string | null, resolved: string | null = null) => db.prepare(
    'INSERT OR REPLACE INTO work_items (id, kind, pr, sha, owner, state, waiting_on, attempts, wake_key, first_seen_at, updated_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)')
    .run(key, 'failed_check', PR, 'a'.repeat(40), 'Engineer', state, waiting, key, T0, T0, resolved);
  const wake = (items: WakeEntry[], task = 'pr-watch', when = at(10), payload: Record<string, unknown> = {}) =>
    wakeBot({ db, kind: 'act', bot: 'engineer', send, task, at: when, refs: items.map((i) => i.key), items, payload: { to_bot: 'Engineer', ...payload }, okLine: 'ok', failLine: 'no' });
  return { db, dir, sent, send, work, wake };
}
const item = (key: string, extra: Partial<WakeEntry> = {}): WakeEntry => ({ key, kind: 'failed_check', ref: key, link: null, pr: PR, ...extra });

test('handledReason: a finished Claude run whose work was handed off needs no wake; a failed run always does', () => {
  const { db, dir } = setup();
  mkdirSync(join(dir, 'runs', 'r1'), { recursive: true });
  writeFileSync(join(dir, 'runs', 'r1', 'meta.json'), JSON.stringify({ ended_at: at(0), pr: 7 }));
  const i = { key: 'claude:r1', pr: PR, state: 'finished' };
  assert.equal(handledReason(db, 'engineer', i, at(1)), null, 'nothing pushed or handed off yet');
  db.prepare('INSERT INTO handoff_notes (item, bot, note, at) VALUES (?, ?, ?, ?)').run(PR, 'Engineer', 'pushed', at(2));
  assert.equal(handledReason(db, 'engineer', i, at(3)), 'claude_run_handoff');
  assert.equal(handledReason(db, 'engineer', { ...i, state: 'claude_failed' }, at(3)), null);
});

test('wakeBot: an item whose check already passed or whose PR merged is not woken for; open items still are', async () => {
  const e = setup();
  e.work(CHK, 'resolved', null, at(20));
  assert.equal(await e.wake([item(CHK)]), true, 'counts as dealt with, so the watcher stops asking');
  assert.equal(e.sent.length, 0);
  e.work(CHK, 'assigned', null);
  await e.wake([item(CHK)], 'work-ledger', at(30));
  assert.equal(e.sent.length, 1);
});

test('a held wake is re-checked before it leaves: handled items are cut, and a wake with none left is dropped', async (t) => {
  process.env.AB_WAKE_COALESCE_MS = '180000';
  t.after(() => { delete process.env.AB_WAKE_COALESCE_MS; });
  const e = setup();
  await e.wake([item('chk:rows-backend/7:lint')], 'pr-watch', at(0));
  await e.wake([item(CHK), item('chk:rows-backend/7:pint')], 'ci-wait', at(1));
  assert.equal(e.sent.length, 1, 'the second is held in the burst window');
  e.work(CHK, 'resolved', null, at(2));
  await flushHeldWakes(e.db, at(10), { send: e.send });
  assert.deepEqual(e.sent[1].items.map((i: any) => i.key), ['chk:rows-backend/7:pint']);
  await e.wake([item('chk:rows-backend/7:e2e')], 'ci-wait', at(11));
  e.work('chk:rows-backend/7:e2e', 'resolved', null, at(12));
  await flushHeldWakes(e.db, at(30), { send: e.send });
  assert.equal(e.sent.length, 2);
  assert.match(String(e.db.prepare('SELECT last_error FROM wake_outbox ORDER BY id DESC LIMIT 1').get()?.last_error), /already handled \(work_resolved\)/);
});

test('failed wakes about one PR leave as one wake when the webhook is back', async (t) => {
  process.env.AB_WAKE_COALESCE_MS = '180000';
  t.after(() => { delete process.env.AB_WAKE_COALESCE_MS; });
  const e = setup();
  const down = async () => false;
  const fail = (key: string, task: string, when: string) => wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: down, task, at: when, refs: [key], items: [item(key)], payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'no' });
  await fail('chk:rows-backend/7:lint', 'pr-watch', at(0));
  await fail('chk:rows-backend/7:pint', 'ci-wait', at(10));
  await retryFailedWakes(e.db, at(30), { send: e.send, hasLink: () => true });
  assert.equal(e.sent.length, 0, 'held, not sent one by one');
  await flushHeldWakes(e.db, at(31), { send: e.send });
  assert.equal(e.sent.length, 1);
  assert.equal(e.sent[0].items.length, 2);
});

test('externalWait: only a recorded external wait holds a reminder; open local work never does', () => {
  const e = setup();
  const t = { item_key: CHK };
  assert.equal(externalWait(e.db, t), null, 'nothing recorded: actionable');
  e.work(CHK, 'assigned', null);
  assert.equal(externalWait(e.db, t), null, 'unchanged board state is not a reason');
  e.work(CHK, 'waiting', 'ci_running');
  assert.equal(externalWait(e.db, t), 'work_waiting:ci_running');
  e.work(CHK, 'waiting', 'owner_cooldown');
  assert.equal(externalWait(e.db, t), null);
  const miss = { item_key: 'blk:rows-backend/7:missing_approvals:' + 'a'.repeat(40) };
  e.db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ mine: [{ repo: 'rows-backend', number: 7, requested: ['reviewer'] }] }), T0);
  assert.equal(externalWait(e.db, miss), 'waiting_on_reviewers');
});
