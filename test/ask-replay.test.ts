// A page load re-sends the browser's delivered history to /__ab/ask. Dec 31 2026 11:12 AM ET, after a deploy restart:
// 62 such re-sends ran `ab ask` in parallel, each took the board lock, and 45 failed with exit 5 (plus other ab writes
// starved). A re-send the board already has must not take the lock, the server runs re-sends one at a time, and a
// real answer through /__ab/webhook is never queued behind them. Healing a card the board missed still writes (GB-340).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { env, abEnv } from './helpers.ts';

const AB = join(import.meta.dirname, '..', 'bin', 'ab.mjs');

function board(doc: object) {
  const dir = mkdtempSync(join(tmpdir(), 'ab-ask-replay-'));
  const dbPath = join(dir, 'board.db');
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, asks: [], ...doc }));
  db.close();
  const ask = (p: object) => {
    const t = Date.now();
    const r = spawnSync(process.execPath, [AB, 'ask', '-'], { env: abEnv({ AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1' }), input: JSON.stringify(p), encoding: 'utf8', timeout: 30000 });
    return { code: r.status, out: r.stdout ? JSON.parse(r.stdout.trim().split('\n').pop()!) : null, err: r.stderr, ms: Date.now() - t };
  };
  const read = () => { const d = open(dbPath); try { return JSON.parse((d.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json); } finally { d.close(); } };
  const lock = () => mkdirSync(dbPath + '.ab.lock');
  const unlock = () => rmSync(dbPath + '.ab.lock', { recursive: true, force: true });
  return { dbPath, ask, read, lock, unlock };
}

const msg = (id: string, at = '2026-12-01T10:00:00.000Z') => ({ event: 'item.message', message_id: id, item_id: 'd1', item_section: 'decision', item_title: 'T', text: 'hi', sent_at: at });
const card = { id: 'd1', title: 'D1', question: 'Q?', context: 'c', what_happens_after: 'then', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], created_at: '2026-11-20T00:00:00.000Z' };
const answer = { event: 'decision.answered', decision_id: 'd1', answer: 'a', answer_label: 'A', answered_by: 'app', answered_at: '2026-12-01T10:00:00.000Z' };

test('ab ask: a re-sent ask the board already has exits 0 without waiting for the board lock', () => {
  const b = board({ asks: [{ id: 'm1', at: '2026-12-01T10:00:00.000Z', item_key: 'decision:d1', label: 'T', kind: 'note', text: 'hi' }] });
  b.lock(); // another ab holds the lock: taking it would wait 10 s and exit 5
  try {
    const r = b.ask(msg('m1'));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.duplicate, true);
    assert.ok(r.ms < 8000, `took ${r.ms} ms: it waited for the lock`);
  } finally { b.unlock(); }
  assert.equal(b.read().asks.length, 1);
});

test('ab ask: an archived ask is not brought back, and no lock is taken for it', () => {
  const b = board({});
  const db = open(b.dbPath);
  db.prepare('INSERT INTO archive_asks (ask_id, item_key, at, json, archived_at) VALUES (?, ?, ?, ?, ?)').run('m-old', 'decision:d1', '2026-11-25T10:00:00.000Z', '{}', '2026-12-28T00:00:00.000Z');
  db.close();
  b.lock();
  try {
    const r = b.ask(msg('m-old', '2026-11-25T10:00:00.000Z'));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.archived, true);
  } finally { b.unlock(); }
  assert.deepEqual(b.read().asks, []);
});

test('ab ask: an ask from before ab wipe exits 0 without the lock and stays out', () => {
  const b = board({ reset_at: '2026-12-15T00:00:00.000Z' });
  b.lock();
  try {
    const r = b.ask(msg('m-pre-wipe'));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.before_reset, true);
  } finally { b.unlock(); }
  assert.deepEqual(b.read().asks, []);
});

test('ab ask: an ask older than all 1000 kept asks is not written back', () => {
  const asks = Array.from({ length: 1000 }, (_, i) => ({ id: `k${i}`, at: new Date(Date.parse('2026-12-10T00:00:00Z') + i * 1000).toISOString(), item_key: 'decision:d1', label: 'T', kind: 'note', text: 'x' }));
  const b = board({ asks });
  b.lock();
  try {
    const r = b.ask(msg('m-ancient'));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.dropped, true);
  } finally { b.unlock(); }
  assert.equal(b.read().asks.some((a: any) => a.id === 'm-ancient'), false);
});

test('ab ask: a re-sent answer still heals a card the board missed (stored ask, no answer on the card)', () => {
  const b = board({ decisions: [card], asks: [{ id: 'd1:answer', at: answer.answered_at, item_key: 'decision:d1', label: 'D1', kind: 'answer', text: 'A' }] });
  const r = b.ask(answer);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.settled, true);
  const after = b.read();
  assert.equal(after.decisions[0].answer.answer, 'a');
  assert.equal(after.asks.length, 1);
  // Now it is all stored: the next re-send is a lock-free no-op.
  b.lock();
  try { assert.equal(b.ask(answer).out.duplicate, true); } finally { b.unlock(); }
});

test('ab ask: a new message and a new answer are still stored', () => {
  const b = board({ decisions: [card] });
  assert.equal(b.ask(msg('m-new')).code, 0);
  const r = b.ask(answer);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.settled, true);
  const after = b.read();
  assert.deepEqual(after.asks.map((a: any) => a.id).sort(), ['d1:answer', 'm-new']);
  assert.equal(after.decisions[0].answer.answer, 'a');
});

function server() {
  const e = env();
  const dist = mkdtempSync(join(tmpdir(), 'ab-dist-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><html><head><title>Board</title></head><body></body></html>');
  let inFlight = 0;
  const s = { most: 0, calls: [] as string[], gates: [] as (() => void)[] };
  const app = createApp(e.db, e.clock, {
    ui: {
      webhook: null, distDir: dist, timeZone: 'UTC', abRetryDelaysMs: [],
      runAb: async (args, stdin) => {
        const p = JSON.parse(stdin ?? '{}');
        s.calls.push(`${args[0]} ${p.message_id ?? p.decision_id}`);
        if (p.event === 'item.message') {
          s.most = Math.max(s.most, ++inFlight);
          await new Promise<void>((r) => s.gates.push(r));
          inFlight--;
        }
        return { code: 0 };
      },
    },
  });
  const post = (path: string, b: unknown) => app.request(path, { method: 'POST', body: JSON.stringify(b), headers: { 'Content-Type': 'application/json', Host: 'board.test' } });
  return { s, post };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test('/__ab/ask runs re-sends one at a time, and an answer through /__ab/webhook is not queued behind them', async () => {
  const srv = server();
  // A tab still on the old UI fires its whole history at once.
  const replays = Array.from({ length: 5 }, (_, i) => srv.post('/__ab/ask', msg(`m${i}`)));
  await tick();
  assert.deepEqual(srv.s.calls, ['ask m0'], 'only the first re-send runs');
  // Eric answers a card meanwhile: its ab ask runs right away.
  const live = srv.post('/__ab/webhook', { event: 'decision.answered', decision_id: 'live-card', answer: 'a', answer_label: 'A', answered_at: '2026-12-31T16:12:30.000Z' });
  await tick();
  assert.ok(srv.s.calls.includes('ask live-card'), 'the live answer did not wait for the re-sends');
  await live;
  for (let i = 0; i < 5; i++) {
    while (!srv.s.gates.length) await tick();
    srv.s.gates.shift()!();
    await tick();
  }
  const codes = (await Promise.all(replays)).map((r) => r.status);
  assert.deepEqual(codes, [204, 204, 204, 204, 204]);
  assert.equal(srv.s.most, 1);
  assert.deepEqual(srv.s.calls.filter((c) => c.startsWith('ask m')), ['ask m0', 'ask m1', 'ask m2', 'ask m3', 'ask m4']);
});

test('/__ab/ask: one failed re-send does not stop the ones after it', async () => {
  const e = env();
  const dist = mkdtempSync(join(tmpdir(), 'ab-dist-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><html><head><title>Board</title></head><body></body></html>');
  const ran: string[] = [];
  const app = createApp(e.db, e.clock, { ui: { webhook: null, distDir: dist, timeZone: 'UTC', abRetryDelaysMs: [], runAb: async (_a, stdin) => { const id = JSON.parse(stdin!).message_id; ran.push(id); if (id === 'bad') throw new Error('spawn failed'); return { code: 0 }; } } });
  const post = (b: unknown) => app.request('/__ab/ask', { method: 'POST', body: JSON.stringify(b), headers: { 'Content-Type': 'application/json', Host: 'board.test' } });
  const [a, b, c] = await Promise.all([post(msg('ok1')), post(msg('bad')), post(msg('ok2'))]);
  assert.deepEqual([a.status, b.status, c.status], [204, 400, 204]);
  assert.deepEqual(ran, ['ok1', 'bad', 'ok2']);
});
