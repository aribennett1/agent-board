import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openTelemetryDb } from '../src/telemetry.ts';
import { parseSpikeVerdict, saveSpikeVerdict, spikeHistory } from '../src/spike-verdict.ts';

const AB = join(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'ab.mjs');
let dir = '';
let dbPath = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'spike-'));
  dbPath = join(dir, 'telemetry.db');
});

const ab = (args: string[], o: { input?: string; env?: Record<string, string> } = {}) => {
  const r = spawnSync(process.execPath, [AB, ...args], {
    encoding: 'utf8', input: o.input ?? '',
    env: { ...process.env, AGENT_BOARD_DB: join(dir, 'board.db'), AB_NO_SERVER: '1', NODE_OPTIONS: '--disable-warning=ExperimentalWarning', TELEMETRY_DB: dbPath, AGENT_BOT: '', ...o.env },
  });
  return { code: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout) : null, stderr: r.stderr };
};
const q = (sql: string) => {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all() as Record<string, any>[]; } finally { db.close(); }
};
const verdict = (extra: Record<string, unknown> = {}) => ({
  resource: 'cpu', alert_at: '2026-01-05T18:03:00.000Z', value: 95, verdict: 'temporary', cleared_after_s: 60,
  top_procs: [{ comm: 'node', args_class: 'job-a', pcpu: 79, pmem: 1.2 }], cause: 'job-a', action: 'none', note: 'cleared on its own', ...extra,
});

test('parse accepts a valid verdict and normalizes alert_at', () => {
  const r = parseSpikeVerdict(verdict({ alert_at: '2026-01-05T13:03:00-05:00', cleared_after_s: null }));
  assert.ok(r.ok);
  if (r.ok) { assert.equal(r.value.alert_at, '2026-01-05T18:03:00.000Z'); assert.equal(r.value.cleared_after_s, null); }
});

test('parse rejects bad input', () => {
  const bad: Record<string, unknown>[] = [
    { extra: 1 }, { resource: 'gpu' }, { alert_at: 'nope' }, { value: 101 }, { value: 9.5 }, { verdict: 'maybe' }, { cleared_after_s: -1 },
    { cleared_after_s: undefined }, { top_procs: Array(11).fill({ comm: 'a', args_class: 'b', pcpu: 1, pmem: 1 }) },
    { top_procs: [{ comm: 'node', args_class: 'x', pcpu: 1, pmem: 1, args: '--secret' }] },
    { top_procs: [{ comm: 'node', args_class: 'a\nb', pcpu: 1, pmem: 1 }] },
    { top_procs: [{ comm: 'node', args_class: 'x'.repeat(61), pcpu: 1, pmem: 1 }] },
    { top_procs: [{ comm: 'node', args_class: 'x', pcpu: '1', pmem: 1 }] },
    { cause: 'has space' }, { action: 'killed' }, { note: 'a\nb' }, { note: 'x'.repeat(201) },
  ];
  for (const b of bad) assert.equal(parseSpikeVerdict(verdict(b)).ok, false, JSON.stringify(b).slice(0, 60));
  assert.equal(parseSpikeVerdict([]).ok, false);
});

test('ab spike-verdict writes, is idempotent, and spikeHistory counts', () => {
  const run = (v: object) => ab(['spike-verdict', '--bot', 'Grok Bot', JSON.stringify(v)]);
  const a = run(verdict());
  assert.equal(a.code, 0);
  assert.equal(a.out.created, true);
  assert.equal(run(verdict({ note: 'updated' })).out.created, false);
  assert.equal(run(verdict({ alert_at: '2026-01-06T18:03:00Z', cleared_after_s: 120 })).code, 0);
  assert.equal(run(verdict({ alert_at: '2026-01-07T18:03:00Z', verdict: 'problem', cleared_after_s: null, action: 'recommended' })).code, 0);
  const rows = q('SELECT * FROM spike_verdicts ORDER BY alert_at');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].note, 'updated');
  assert.equal(rows[0].bot, 'Grok Bot');
  assert.deepEqual(JSON.parse(rows[0].top_procs_json), verdict().top_procs);
  const db = openTelemetryDb(dbPath);
  try {
    assert.deepEqual(spikeHistory(db, 'cpu', 'job-a'), { temporary: 2, problem: 1, median_cleared_after_s: 90 });
    assert.deepEqual(spikeHistory(db, 'mem', 'job-a'), { temporary: 0, problem: 0, median_cleared_after_s: null });
  } finally { db.close(); }
});

test('schema is applied to an existing telemetry.db without the table', () => {
  openTelemetryDb(dbPath).close();
  const old = new DatabaseSync(dbPath);
  old.exec('DROP TABLE spike_verdicts; DELETE FROM schema_migrations WHERE version >= 5; PRAGMA user_version = 4'); old.close();
  const db = openTelemetryDb(dbPath);
  try { assert.equal(saveSpikeVerdict(db, verdict() as never, null), true); } finally { db.close(); }
});

test('ab spike-verdict errors: bad input exit 2, missing bot exit 2, telemetry off exit 1', () => {
  assert.equal(ab(['spike-verdict', '--bot', 'Grok Bot', '{"resource":"gpu"}']).code, 2);
  assert.equal(ab(['spike-verdict', JSON.stringify(verdict())]).code, 2);
  assert.equal(ab(['spike-verdict', '--bot', 'Grok Bot', JSON.stringify(verdict())], { env: { AB_TELEMETRY_DISABLE: '1' } }).code, 1);
  assert.equal(ab(['spike-verdict', '--bot', 'Grok Bot'], { input: JSON.stringify(verdict()) }).code, 0);
});
