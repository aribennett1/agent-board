import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { boxqDbPath, readBoxqQueue } from '../src/boxq-queue.ts';
import { isItemKey, parseSayRef } from '../src/item-keys.ts';

// The boxq queue reader (eric-skills ops/boxq) and its place in the board payload. Synthetic data only; never the box's real queue.

const NOW = new Date('2026-12-21T20:00:00.000Z');
const T = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
type Job = { status: string; priority?: number; weight?: number; label?: string | null; cmd?: string[]; created?: string; started?: string | null; wait?: string | null; bot?: string };

function queueDb(jobs: Job[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'bxq-'));
  const path = join(dir, 'boxq.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT, label TEXT, cmd TEXT NOT NULL, cwd TEXT NOT NULL, env TEXT, priority INTEGER NOT NULL DEFAULT 50,
    weight INTEGER NOT NULL DEFAULT 2, timeout_s INTEGER NOT NULL DEFAULT 600, mem TEXT NOT NULL DEFAULT '3G', status TEXT NOT NULL DEFAULT 'queued', exit_code INTEGER, pid INTEGER,
    runner_pid INTEGER, attempts INTEGER NOT NULL DEFAULT 0, cancel_requested INTEGER NOT NULL DEFAULT 0, log_path TEXT, tail TEXT, delivery TEXT, wait_reason TEXT,
    created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, duration_s REAL)`);
  const ins = db.prepare('INSERT INTO jobs (bot, label, cmd, cwd, priority, weight, status, created_at, started_at, wait_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const j of jobs) ins.run(j.bot ?? 'Engineer', j.label ?? null, JSON.stringify(j.cmd ?? ['npm', 'test']), '/w', j.priority ?? 50, j.weight ?? 2, j.status, j.created ?? T(10), j.started ?? null, j.wait ?? null);
  db.close();
  return path;
}
function fakeProc(): string {
  const p = mkdtempSync(join(tmpdir(), 'bxq-proc-'));
  mkdirSync(join(p, 'pressure'));
  writeFileSync(join(p, 'pressure', 'cpu'), 'some avg10=76.42 avg60=70.00 avg300=60.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
  writeFileSync(join(p, 'meminfo'), 'MemTotal: 16000000 kB\nMemAvailable: 6291456 kB\n');
  return p;
}
const BASE: Job[] = [
  { status: 'queued', priority: 10, label: 'low', created: T(9) },
  { status: 'running', priority: 50, weight: 4, label: 'agent-board npm test', started: T(2), bot: 'QA' },
  { status: 'queued', priority: 90, cmd: ['npx', 'vitest', 'run'], created: T(1), wait: 'weight: 4+2 > 4' },
  { status: 'done', label: 'old' }, { status: 'failed', label: 'old2' }, { status: 'cancelled' },
];

test('running first, then queued by priority DESC then id; positions, weight in use, pressure, label falls back to the command', () => {
  const q = readBoxqQueue(queueDb(BASE), fakeProc());
  assert.deepEqual(q.jobs.map((j) => [j.label, j.status, j.position]), [['agent-board npm test', 'running', null], ['npx vitest run', 'queued', 1], ['low', 'queued', 2]]);
  assert.equal(q.jobs[0].since, T(2)); assert.equal(q.jobs[1].since, T(1)); assert.equal(q.jobs[0].bot, 'QA');
  assert.equal(q.jobs[1].wait_reason, 'weight: 4+2 > 4'); assert.equal(q.jobs[0].wait_reason, null);
  assert.equal(q.weight_used, 4); assert.equal(q.weight_max, 4);
  assert.equal(q.cpu_some_avg10, 76.42); assert.equal(q.mem_available_mib, 6144);
});

test('no file, an unreadable file, or only finished jobs: empty and idle, never a throw', () => {
  for (const p of ['/nonexistent/boxq.db', queueDb([BASE[3], BASE[4]])]) {
    const q = readBoxqQueue(p, fakeProc());
    assert.deepEqual(q.jobs, []); assert.equal(q.weight_used, 0);
  }
  const bad = join(mkdtempSync(join(tmpdir(), 'bxq-')), 'boxq.db'); writeFileSync(bad, 'not sqlite');
  assert.deepEqual(readBoxqQueue(bad).jobs, []);
});

test('BOXQ_DB wins, else boxq.db beside the board database', () => {
  assert.equal(boxqDbPath({ BOXQ_DB: '/x/q.db' }), '/x/q.db');
  assert.equal(boxqDbPath({ AGENT_BOARD_DB: '/data/board.db' }), '/data/boxq.db');
  assert.equal(boxqDbPath({}), '/workspace/agent-board-data/boxq.db');
});

function boardWith(jobsDb: string) {
  const prev = process.env.BOXQ_DB;
  process.env.BOXQ_DB = jobsDb;
  try {
    const db = open(':memory:');
    db.prepare("INSERT OR REPLACE INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ github: { ok: true }, mine: [], others: [], tickets: [] }), NOW.toISOString());
    return boardFeed(db, undefined, NOW);
  } finally { if (prev === undefined) delete process.env.BOXQ_DB; else process.env.BOXQ_DB = prev; }
}

test('the board payload carries boxq_queue while jobs run or wait, and leaves it out when idle', () => {
  assert.deepEqual(boardWith(queueDb(BASE)).boxq_queue.jobs.map((j: { label: string }) => j.label), ['agent-board npm test', 'npx vitest run', 'low']);
  assert.equal('boxq_queue' in boardWith(queueDb([BASE[3]])), false);
  assert.equal('boxq_queue' in boardWith('/nonexistent/boxq.db'), false);
});

test('boxq:<id> is a first-class wake item key that ab say --ref accepts', () => {
  assert.equal(isItemKey('boxq:12'), true);
  assert.deepEqual(parseSayRef('boxq:12'), { kind: 'item', key: 'boxq:12' });
  assert.equal(isItemKey('boxq: 12'), false);
});
