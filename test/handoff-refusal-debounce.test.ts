// EGG-DEC24-2 bug A: an ab handoff refused for a note over HANDOFF_MAX woke Grok Bot at once (wake_outbox #3028, #3061, #3090, #3093),
// though QA saved a shorter note 5-15 s later. The refusal is now parked for HANDOFF_REFUSAL_DEBOUNCE_MS under handoff:<bot>:<item>
// and dropped when the same bot's handoff on the same item succeeds; the server flushes it as usual otherwise. Synthetic fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { HANDOFF_MAX } from '../src/item-brief.ts';
import * as rd from '../src/refusal-debounce.ts';
import { abEnv } from './helpers.ts';

const AB = join(import.meta.dirname, '..', 'bin', 'ab.mjs');
const KEY = 'handoff:QA:rows-backend#1963';
const HANDOFF_MS = (rd as any).HANDOFF_REFUSAL_DEBOUNCE_MS ?? 45_000;

function tmpBoard(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'ab-handoff-refusal-')), 'board.db');
  const db = open(path);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ decisions: [], asks: [] }), '2026-12-24T12:00:00.000Z');
  db.close();
  return path;
}
const run = (db: string, args: string[], input?: string) => spawnSync('node', [AB, ...args], { env: abEnv({ AGENT_BOARD_DB: db, AB_NO_SERVER: '1', ROWS_BACKEND_DIR: '/nonexistent/repo', AGENT_BOT: 'QA' }), encoding: 'utf8', input });
const parked = (path: string) => { const d = open(path); try { rd.migrateRefusalDebounce(d); return d.prepare('SELECT card_id, failure, due_at, created_at FROM refusal_debounce').all() as any[]; } finally { d.close(); } };

test('a too-long ab handoff parks its wake under handoff:<bot>:<item>, due about 45 s later, instead of sending', () => {
  const db = tmpBoard();
  const r = run(db, ['handoff', 'rows-backend#1963', '--bot', 'QA'], 'x'.repeat(HANDOFF_MAX + 1));
  assert.equal(r.status, 2, r.stderr);
  const rows = parked(db);
  assert.deepEqual(rows.map((x) => x.card_id), [KEY]);
  const wait = Date.parse(rows[0].due_at) - Date.parse(rows[0].created_at);
  assert.equal(wait, 45_000);
  const f = JSON.parse(rows[0].failure);
  assert.equal(f.kind, 'refusal');
  assert.equal(f.ref, 'QA:handoff');
  assert.match(f.error, /rule handoff_note: handoff: the note is/);
});

test('a later successful handoff by the same bot on the same item drops the parked wake; another bot or item does not', () => {
  const db = tmpBoard();
  assert.equal(run(db, ['handoff', 'rows-backend#1963', '--bot', 'QA'], 'x'.repeat(HANDOFF_MAX + 1)).status, 2);
  assert.equal(run(db, ['handoff', 'rows-backend#2000', '--bot', 'QA'], 'x'.repeat(HANDOFF_MAX + 1)).status, 2);
  assert.deepEqual(parked(db).map((x) => x.card_id).sort(), [KEY, 'handoff:QA:rows-backend#2000']);
  const other = spawnSync('node', [AB, 'handoff', 'rows-backend#1963', '--bot', 'Engineer'], { env: abEnv({ AGENT_BOARD_DB: db, AB_NO_SERVER: '1', ROWS_BACKEND_DIR: '/nonexistent/repo', AGENT_BOT: 'Engineer' }), encoding: 'utf8', input: 'Engineer note.' });
  assert.equal(other.status, 0, other.stderr);
  assert.equal(parked(db).length, 2, "another bot's handoff on the item leaves QA's refusal parked");
  const ok = run(db, ['handoff', 'rows-backend#1963', '--bot', 'QA'], 'Reviewed at abc123; two threads left on app/Widget.php.');
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(parked(db).map((x) => x.card_id), ['handoff:QA:rows-backend#2000']);
});

test('flushRefusalWakes sends a parked handoff refusal once 45 s have passed, not before', async () => {
  const db = open(':memory:');
  const t0 = new Date('2026-12-24T15:00:00Z');
  rd.deferRefusalWake(db, KEY, { kind: 'refusal', ref: 'QA:handoff', error: 'rule handoff_note: x' }, t0, HANDOFF_MS);
  assert.deepEqual(await rd.flushRefusalWakes(db, new Date(t0.getTime() + 30_000)), []);
  assert.deepEqual(await rd.flushRefusalWakes(db, new Date(t0.getTime() + 45_000)), [KEY]);
  assert.equal((db.prepare('SELECT count(*) c FROM refusal_debounce').get() as any).c, 0);
});

test('card refusals keep the 2-minute window', () => {
  const db = open(':memory:');
  const t0 = new Date('2026-12-24T15:00:00Z');
  assert.equal(rd.REFUSAL_DEBOUNCE_MS, 120_000);
  rd.deferRefusalWake(db, 'engineer-pr-1-a', { kind: 'refusal', ref: 'Engineer:build', error: 'rule x: y' }, t0);
  const row = db.prepare('SELECT due_at FROM refusal_debounce').get() as any;
  assert.equal(Date.parse(row.due_at) - t0.getTime(), 120_000);
  assert.equal(HANDOFF_MS, 45_000);
  assert.equal((rd as any).HANDOFF_REFUSAL_DEBOUNCE_MS, 45_000, 'handoff window is its own constant');
});
