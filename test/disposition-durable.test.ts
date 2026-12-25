// Durable processing of shadow wake dispositions (PRD A4; src/disposition-queue.ts, src/disposition-log.ts): idempotency keys, atomic claims
// across DB handles and processes, retry with backoff, restart reconciliation, stale / out-of-order / duplicate callbacks, rollback to legacy
// routing with pending rows, and the watchdog. Synthetic data in a temp dir; never the live board.db. Nothing here may send a wake or notice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open as openDb } from '../src/db.ts';
import { ensureWorkLedger } from '../src/work-ledger.ts';
import { wakeBot } from '../src/bot-wake.ts';
import { loadDispositionModes } from '../src/config.ts';
import { dispositionSeams, ensureDispositionLog, shadowBegin, shadowFinish } from '../src/disposition-log.ts';
import { claimRow, completeClaim, dispositionStatus, MAX_PROCESS_ATTEMPTS, processDispositions, queueSeams, runWatchdog } from '../src/disposition-queue.ts';
import { OUTBOX_BACKOFF_MS } from '../src/bot-wake.ts';
import type { DispositionState } from '../src/disposition.ts';
import { _resetTelemetryForTests, closeTelemetry } from '../src/telemetry.ts';

type Json = Record<string, any>;
const T0 = '2026-12-25T12:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const SEAMS = { ...dispositionSeams };
const QSEAMS = { ...queueSeams };
const restore = () => { Object.assign(dispositionSeams, SEAMS); Object.assign(queueSeams, QSEAMS); };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ab-durable-'));
  const path = join(dir, 'board.db');
  const db = openDb(path);
  ensureWorkLedger(db);
  ensureDispositionLog(db);
  const effects: number[] = [];
  queueSeams.effect = (row) => { effects.push(row.id); };
  let head = A;
  /** The board's CURRENT CI state the adapter "reads" (a seam: the real adapter is covered by test/disposition-shadow.test.ts). */
  const ciState = (x: Partial<NonNullable<DispositionState['ci']>> = {}): DispositionState => ({ unknown: [], ci: { headSha: head, resolved: false, requiredPending: false, approvalsMissing: false, attempts: 0, failureClass: 'code', ...x } });
  let extra: Partial<NonNullable<DispositionState['ci']>> = {};
  dispositionSeams.gather = () => ciState(extra);
  /** One ci-wait callback through the shadow choke point (what wakeBot does around the legacy send). */
  const callback = (o: { sha: string; at: string; status?: string; woke?: boolean | null; item?: string }) => {
    const p = shadowBegin({ db, task: 'ci-wait', bot: 'engineer', at: o.at, event: 'ci.result', status: o.status ?? 'pending',
      items: [{ key: o.item ?? 'ci:rows-backend#7', kind: 'ci_result', pr: 'rows-backend#7', sha: o.sha, state: o.status ?? 'pending' }] });
    shadowFinish(p, { outcome: o.woke === null ? 'held' : 'sent', items: new Map() }, o.woke === undefined ? true : o.woke);
  };
  const rows = () => db.prepare('SELECT * FROM wake_dispositions ORDER BY id').all().map((r) => ({ ...r })) as Json[];
  const notices = () => (db.prepare('SELECT count(*) AS n FROM ui_notifications').get() as { n: number }).n;
  return { dir, path, db, effects, rows, notices, callback, setHead: (h: string) => { head = h; }, setExtra: (x: typeof extra) => { extra = x; } };
}

test('a DEFER is a pending row with a durable deadline; at the deadline it settles once and its side effect runs once', () => {
  const e = setup();
  try {
    e.callback({ sha: A, at: at(0) });
    const [r] = e.rows();
    assert.deepEqual([r.disposition, r.reason, r.proc_state, r.deadline, r.next_try_at], ['DEFER', 'ci_pending', 'pending', at(10), at(10)]);
    assert.match(r.idem_key, /^[0-9a-f]{16}$/);
    assert.equal(r.generation, A);
    assert.equal(processDispositions(e.db, at(5)).claimed, 0, 'not due yet');
    const p = processDispositions(e.db, at(10));
    assert.equal(p.effects, 1);
    assert.deepEqual([e.rows()[0].proc_state, e.rows()[0].resolution], ['done', 'would_wake:deadline']);
    assert.equal(processDispositions(e.db, at(30)).claimed, 0);
    assert.deepEqual(e.effects, [r.id], 'exactly one side effect');
  } finally { restore(); }
});

test('duplicate callbacks: the same event again is one pending item and one side effect (same state: seen+1; new state: a duplicate row)', () => {
  const e = setup();
  try {
    e.callback({ sha: A, at: at(0) });
    e.callback({ sha: A, at: at(1) });
    assert.equal(e.rows().length, 1);
    assert.equal(e.rows()[0].seen, 2);
    e.setExtra({ attempts: 1 }); // a different state version, same event, same generation
    e.callback({ sha: A, at: at(2) });
    const rs = e.rows();
    assert.equal(rs.length, 2);
    assert.equal(rs[0].idem_key, rs[1].idem_key, 'stable idempotency key per event / item / generation');
    assert.deepEqual([rs[1].proc_state, rs[1].resolution], ['duplicate', 'duplicate_of:' + rs[0].id]);
    processDispositions(e.db, at(10));
    processDispositions(e.db, at(11));
    assert.equal(e.effects.length, 1);
  } finally { restore(); }
});

test('out-of-order / stale callback: an event for an older head after the board moved on is stale and touches no newer row', () => {
  const e = setup();
  try {
    e.setHead(B);
    e.callback({ sha: B, at: at(0) });
    const before = e.rows()[0];
    e.callback({ sha: A, at: at(1) }); // late callback about the old head
    const [newer, late] = e.rows();
    assert.deepEqual([late.proc_state, late.resolution], ['stale', 'stale_generation']);
    assert.deepEqual([newer.proc_state, newer.state_seq, newer.next_try_at], [before.proc_state, before.state_seq, before.next_try_at], 'the newer row is unchanged');
    processDispositions(e.db, at(10));
    assert.deepEqual(e.effects, [newer.id]);
  } finally { restore(); }
});

test('changed head: a pending row is superseded (no side effect) when the head moves, at admission of the newer event or when processed', () => {
  const e = setup();
  try {
    e.callback({ sha: A, at: at(0) });
    e.setHead(B);
    e.callback({ sha: B, at: at(1) });
    const [old, cur] = e.rows();
    assert.deepEqual([old.proc_state, old.resolution], ['superseded', 'superseded_by:' + cur.id]);
    assert.equal(cur.proc_state, 'pending');
    // Processing alone sees the change too (no newer event arrived).
    const f = setup();
    f.callback({ sha: A, at: at(0) });
    f.setHead(B);
    assert.equal(processDispositions(f.db, at(10)).superseded, 1);
    assert.deepEqual([f.rows()[0].proc_state, f.rows()[0].resolution], ['superseded', 'stale_generation']);
    assert.deepEqual(f.effects, []);
  } finally { restore(); }
});

test('concurrent claims, two DB handles: each row is claimed by exactly one; a lost claim can never complete', () => {
  const e = setup();
  try {
    for (let i = 0; i < 10; i++) e.callback({ sha: A, at: at(0), item: `ci:rows-backend#${100 + i}` });
    const other = new DatabaseSync(e.path, { timeout: 5000 });
    const ids = e.rows().map((r) => r.id as number);
    const won = { a: [] as number[], b: [] as number[] };
    for (const id of ids) {
      const first = id % 2 ? e.db : other;
      const second = first === e.db ? other : e.db;
      const c1 = claimRow(first, id, at(1));
      const c2 = claimRow(second, id, at(1));
      assert.ok(c1 && !c2, 'one winner per row');
      (first === e.db ? won.a : won.b).push(id);
      // A stale holder (the loser trying with a forged claim, or the winner after a takeover) cannot complete.
      assert.equal(completeClaim(second, { id, token: 'not-mine', seq: c1!.seq }, { proc_state: 'done', resolution: 'x' }, at(1)), false);
    }
    assert.equal(won.a.length + won.b.length, ids.length);
    other.close();
  } finally { restore(); }
});

test('concurrent claims, four processes racing for the same rows: every row claimed exactly once', async () => {
  const e = setup();
  try {
    for (let i = 0; i < 24; i++) e.callback({ sha: A, at: at(0), item: `ci:rows-backend#${200 + i}` });
    const ids = e.rows().map((r) => r.id as number);
    const q = new URL('../src/disposition-queue.ts', import.meta.url).pathname;
    const code = `import { DatabaseSync } from 'node:sqlite'; const { claimRow } = await import(process.env.Q_PATH);
      const db = new DatabaseSync(process.env.Q_DB, { timeout: 10000 }); const won = [];
      for (const id of JSON.parse(process.env.Q_IDS)) if (claimRow(db, id, process.env.Q_NOW)) won.push(id);
      process.stdout.write(JSON.stringify(won));`;
    const run = () => new Promise<number[]>((res, rej) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, Q_PATH: q, Q_DB: e.path, Q_IDS: JSON.stringify(ids), Q_NOW: at(1) }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', (c) => (c === 0 ? res(JSON.parse(out)) : rej(new Error(`child exit ${c}: ${err.slice(-500)}`))));
    });
    const results = await Promise.all([run(), run(), run(), run()]);
    const all = results.flat().sort((x, y) => x - y);
    assert.deepEqual(all, [...ids].sort((x, y) => x - y), 'no row claimed twice, none missed');
  } finally { restore(); }
});

test('restart between claim and completion: the claim expires, the row is reconciled and settled once; the old claim cannot complete', () => {
  const e = setup();
  try {
    e.callback({ sha: A, at: at(0) });
    const id = e.rows()[0].id as number;
    const crashed = claimRow(e.db, id, at(10)); // process 1 claims, then dies
    assert.ok(crashed);
    // A fresh process (new handle) while the claim is still live: it leaves the row alone.
    const db2 = new DatabaseSync(e.path, { timeout: 5000 });
    assert.equal(processDispositions(db2, at(11)).claimed, 0);
    assert.equal(e.effects.length, 0);
    const p = processDispositions(db2, at(20)); // past claim_until (5 min)
    assert.equal(p.reconciled, 1);
    assert.equal(p.effects, 1);
    const r = db2.prepare('SELECT proc_state, attempts, resolution FROM wake_dispositions WHERE id = ?').get(id) as Json;
    assert.deepEqual({ ...r }, { proc_state: 'done', attempts: 1, resolution: 'would_wake:deadline' });
    assert.equal(completeClaim(e.db, crashed!, { proc_state: 'done', resolution: 'late' }, at(21)), false, 'the dead process\'s late completion is refused');
    assert.equal(e.effects.length, 1);
    db2.close();
  } finally { restore(); }
});

test('retry exhaustion: failures re-pend with the outbox backoff, then the row is failed and the watchdog reports it; no notice, no wake', () => {
  const e = setup();
  try {
    e.callback({ sha: A, at: at(0) });
    dispositionSeams.gather = () => { throw new Error('board DB locked'); };
    let now = at(10);
    const nexts: string[] = [];
    for (let i = 1; i <= MAX_PROCESS_ATTEMPTS; i++) {
      processDispositions(e.db, now);
      const r = e.rows()[0];
      assert.equal(r.attempts, i);
      if (i < MAX_PROCESS_ATTEMPTS) {
        assert.equal(r.proc_state, 'pending');
        assert.equal(r.next_try_at, new Date(Date.parse(now) + OUTBOX_BACKOFF_MS[i - 1]).toISOString());
        nexts.push(r.next_try_at);
        assert.equal(processDispositions(e.db, now).claimed, 0, 'not retried before its backoff');
        now = r.next_try_at;
      } else {
        assert.deepEqual([r.proc_state, r.resolution, r.last_error], ['failed', 'retries_exhausted', 'board DB locked']);
      }
    }
    assert.equal(nexts.length, OUTBOX_BACKOFF_MS.length);
    const w = runWatchdog(e.db, now, { modes: loadDispositionModes({ AB_DISPOSITION_CI: 'enforce' }) });
    assert.deepEqual(w.findings.map((f) => f.kind), ['retries_exhausted']);
    assert.equal(w.alerted, 0, 'enforce is requested but no enforcement hook exists: no alert');
    assert.equal(e.notices(), 0);
    assert.deepEqual(e.effects, []);
  } finally { restore(); }
});

test('rollback with pending rows: the family kill file hands every open row to legacy (none lost); new events log nothing and still wake as before', async () => {
  const e = setup();
  const prevDb = process.env.AGENT_BOARD_DB;
  process.env.AGENT_BOARD_DB = e.path;
  const kill = join(e.dir, 'disposition.ci.off');
  try {
    e.callback({ sha: A, at: at(0), item: 'ci:rows-backend#1' }); // legacy delivered
    e.callback({ sha: A, at: at(0), item: 'ci:rows-backend#2', woke: null }); // held in wake_outbox by the legacy burst hold
    e.callback({ sha: A, at: at(0), item: 'ci:rows-backend#3' });
    const claimed = claimRow(e.db, e.rows()[2].id, at(1)); // a worker is mid-flight on it
    // An enforced row the legacy path never delivered cannot be produced today (ENFORCEMENT_HOOKS is empty); injected to cover the path.
    e.db.prepare("UPDATE wake_dispositions SET mode = 'enforced', woke = 0 WHERE id = ?").run(e.rows()[0].id);
    // A pending row of another family is not touched.
    e.db.prepare(`INSERT INTO wake_dispositions (event_id, family, disposition, reason, policy_version, state_version, mode, requested_mode, legacy, avoids_wake, bot, task, at, proc_state, deadline, next_try_at)
      VALUES ('r1', 'reminder', 'DEFER', 'reminder_dependency_unchanged', 'p', 's', 'shadow', 'shadow', 'sent', 1, 'engineer', 'rewake', ?, 'pending', ?, ?)`).run(at(0), at(60), at(60));
    writeFileSync(kill, '');
    const p = processDispositions(e.db, at(2));
    assert.deepEqual(p.rolledBack.find((r) => r.family === 'ci'), { family: 'ci', legacy: 2, redeliver: 1 });
    const rs = e.rows();
    assert.deepEqual(rs.map((r) => [r.family, r.proc_state, r.resolution]), [
      ['ci', 'legacy_redeliver', 'rolled_back:needs_legacy_delivery'],
      ['ci', 'legacy', 'rolled_back:legacy_owned:held'],
      ['ci', 'legacy', 'rolled_back:legacy_delivered'],
      ['reminder', 'pending', null],
    ]);
    assert.equal(completeClaim(e.db, claimed!, { proc_state: 'done', resolution: 'x' }, at(3)), false, 'the in-flight claim lost its compare-and-set');
    assert.deepEqual(runWatchdog(e.db, at(3)).findings.map((f) => f.kind), ['legacy_redeliver'], 'the row awaiting legacy delivery is surfaced, not dropped');
    assert.deepEqual(e.effects, []);
    // While rolled back: a CI wake goes out exactly as legacy, and no disposition row is written.
    const sent: Json[] = [];
    const ok = await wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: async (x: Json) => { sent.push(x); return true; }, task: 'ci-wait', at: at(4), refs: ['ci:rows-backend#9'],
      items: [{ key: 'ci:rows-backend#9', kind: 'ci_result', ref: 'ci', link: null, pr: 'rows-backend#9', sha: B, state: 'failed' }] as any, payload: { event: 'ci.result', result: 'failed', to_bot: 'Engineer' }, okLine: 'ok', failLine: 'no' });
    assert.equal(ok, true);
    assert.equal(sent.length, 1);
    assert.equal(e.rows().length, 4);
    // Restore: remove the file; the family logs again (shadow), its rolled-back rows stay settled.
    rmSync(kill);
    assert.equal(loadDispositionModes().families.ci, 'shadow');
    e.callback({ sha: A, at: at(5), item: 'ci:rows-backend#10' });
    assert.equal(e.rows().length, 5);
  } finally {
    try { rmSync(kill, { force: true }); } catch { /* gone */ }
    if (prevDb === undefined) delete process.env.AGENT_BOARD_DB; else process.env.AGENT_BOARD_DB = prevDb;
    restore();
  }
});

test('global kill switch rolls back every family\'s open rows to legacy', () => {
  const e = setup();
  try {
    e.callback({ sha: A, at: at(0) });
    const p = processDispositions(e.db, at(1), { modes: loadDispositionModes({ AB_DISPOSITION: 'off' }) });
    assert.equal(p.claimed, 0);
    assert.deepEqual([e.rows()[0].proc_state, e.rows()[0].resolution], ['legacy', 'rolled_back:legacy_delivered']);
  } finally { restore(); }
});

test('watchdog: overdue deferred rows, wake claims and outbox rows never completed, runs and queue entries past deadline; recorded and exposed, no wake or notice in shadow', () => {
  const e = setup();
  try {
    e.callback({ sha: A, at: at(0) }); // DEFER, deadline at(10), never processed
    e.db.prepare("INSERT INTO wake_state_keys (state_key, bot, subject, sha, trigger, state_version, state, first_at, updated_at) VALUES ('k1', 'engineer', 's', NULL, 'pr-watch', 'v', 'claimed', ?, ?)").run(at(0), at(0));
    e.db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, state, attempts, created_at, updated_at) VALUES ('o1', 'pr-watch', 'engineer', 'act', '[]', 'acked', 1, ?, ?)").run(at(0), at(0));
    const runs = join(e.dir, 'runs');
    mkdirSync(join(runs, 'launch-1'), { recursive: true });
    writeFileSync(join(runs, 'launch-1', 'meta.json'), JSON.stringify({ status: 'running', started_at: at(-240) }));
    mkdirSync(join(runs, 'queue-abc'), { recursive: true });
    writeFileSync(join(runs, 'queue-abc', 'x.json'), '{}');
    const old = (Date.parse(at(0)) - 3 * 3_600_000) / 1000;
    utimesSync(join(runs, 'queue-abc', 'x.json'), old, old);
    const now = at(20);
    // Real "now" is past these synthetic times; the run dirs are recent by mtime, so they are scanned.
    const w = runWatchdog(e.db, now, { runsDir: runs, jobsDir: join(e.dir, 'jobs'), modes: loadDispositionModes({ AB_DISPOSITION_CI: 'enforce' }) });
    assert.deepEqual(w.findings.map((f) => f.kind).sort(), ['deferred_overdue', 'outbox_unfinished', 'queue_past_deadline', 'run_past_deadline', 'wake_claim_stale']);
    assert.equal(w.alerted, 0);
    assert.equal(e.notices(), 0, 'shadow: no notice');
    assert.deepEqual(e.effects, []);
    const again = runWatchdog(e.db, at(21), { runsDir: runs, jobsDir: join(e.dir, 'jobs') });
    assert.equal(again.findings.length, 5);
    const rec = e.db.prepare('SELECT kind, first_seen, last_seen FROM disposition_watchdog ORDER BY kind').all() as Json[];
    assert.equal(rec.length, 5);
    assert.ok(rec.every((r) => r.first_seen === now && r.last_seen === at(21)), 'recorded once, last seen updated');
    const s = dispositionStatus(e.db, at(21), { modes: loadDispositionModes({ AB_DISPOSITION_CI: 'enforce' }) }) as Json;
    assert.deepEqual(s.enforcement_active, []);
    assert.equal(s.families.ci, 'enforce');
    assert.equal(s.overdue.length, 5);
    assert.ok(s.counts.some((c: Json) => c.family === 'ci' && c.proc_state === 'pending' && c.n === 1));
  } finally { restore(); }
});

test('an open SUPPRESS (reminder in progress) and a DEFER keep their first deadline: a later defer never moves it out', () => {
  const e = setup();
  try {
    e.callback({ sha: A, at: at(0) }); // deadline at(10)
    e.db.prepare('UPDATE wake_dispositions SET next_try_at = ? WHERE id = 1').run(at(5));
    // At 5 min the rule defers again (ci_pending: now + 10 = 15), but the row keeps its first deadline.
    processDispositions(e.db, at(5));
    assert.deepEqual([e.rows()[0].proc_state, e.rows()[0].next_try_at, e.rows()[0].deadline], ['pending', at(10), at(10)]);
    processDispositions(e.db, at(10));
    assert.equal(e.rows()[0].resolution, 'would_wake:deadline');
  } finally { restore(); }
});

test('a resolved obligation settles with no side effect', () => {
  const e = setup();
  try {
    e.callback({ sha: A, at: at(0), status: 'failed', item: 'chk:rows-backend/7:test' }); // ci_failure_known: done at admission
    assert.equal(e.rows()[0].proc_state, 'done');
    e.setExtra({ requiredPending: true });
    e.callback({ sha: A, at: at(1), status: 'green', item: 'ci:rows-backend#8' }); // DEFER ci_required_checks_pending
    e.setExtra({ resolved: true });
    e.db.prepare("UPDATE wake_dispositions SET reason = 'x', ev_status = 'failed', item_kind = 'failed_check' WHERE id = 2").run();
    processDispositions(e.db, at(11));
    assert.deepEqual([e.rows()[1].proc_state, e.rows()[1].resolution], ['done', 'resolved:ci_already_resolved']);
    assert.deepEqual(e.effects, []);
  } finally { restore(); }
});

test('migration: an A1-era table gains the durable columns; its rows stay log-only and are never processed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-durable-mig-'));
  const db = openDb(join(dir, 'board.db'));
  db.exec(`CREATE TABLE wake_dispositions (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, work_item_id TEXT, family TEXT NOT NULL, disposition TEXT NOT NULL, reason TEXT NOT NULL,
    policy_version TEXT NOT NULL, state_version TEXT NOT NULL, dep_version TEXT, mode TEXT NOT NULL CHECK (mode IN ('shadow', 'enforced')), requested_mode TEXT NOT NULL,
    woke INTEGER, legacy TEXT NOT NULL, avoids_wake INTEGER NOT NULL, would_avoid INTEGER, defer_until TEXT, action TEXT, unknown TEXT,
    bot TEXT NOT NULL, task TEXT NOT NULL, event TEXT, pr TEXT, at TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 1, UNIQUE (event_id, state_version, task));
    INSERT INTO wake_dispositions (event_id, family, disposition, reason, policy_version, state_version, mode, requested_mode, legacy, avoids_wake, bot, task, at, defer_until)
    VALUES ('old', 'ci', 'DEFER', 'ci_pending', 'a2-2026-12-25.1', 's', 'shadow', 'shadow', 'sent', 1, 'engineer', 'ci-wait', '${T0}', '${at(10)}');`);
  ensureDispositionLog(db);
  ensureDispositionLog(db);
  const r = db.prepare('SELECT proc_state, attempts, state_seq FROM wake_dispositions').get() as Json;
  assert.deepEqual({ ...r }, { proc_state: null, attempts: 0, state_seq: 0 });
  const p = processDispositions(db, at(60), { modes: loadDispositionModes({ AGENT_BOARD_DB: join(dir, 'board.db') }) });
  assert.equal(p.claimed, 0);
  assert.equal(runWatchdog(db, at(60), { runsDir: join(dir, 'none'), jobsDir: join(dir, 'none') }).findings.length, 0);
});

test('telemetry: each new disposition row is one event in the telemetry DB (ids, codes, versions; no payload text)', () => {
  const e = setup();
  const prev = process.env.TELEMETRY_DB;
  process.env.TELEMETRY_DB = join(e.dir, 'telemetry.db');
  _resetTelemetryForTests();
  try {
    e.callback({ sha: A, at: at(0) });
    e.callback({ sha: A, at: at(1) }); // same event, same state: no second event
    closeTelemetry();
    const t = new DatabaseSync(join(e.dir, 'telemetry.db'));
    const ev = t.prepare("SELECT kind, outcome, bot, trigger, value_kind, meta, metrics FROM events WHERE source = 'disposition' AND kind = 'wake.disposition'").all() as Json[];
    t.close();
    assert.equal(ev.length, 1);
    const meta = JSON.parse(ev[0].meta);
    assert.deepEqual([ev[0].kind, ev[0].outcome, ev[0].trigger, ev[0].value_kind], ['wake.disposition', 'DEFER', 'ci-wait', 'estimated']);
    assert.deepEqual([meta.family, meta.reason, meta.mode, meta.proc_state, meta.generation], ['ci', 'ci_pending', 'shadow', 'pending', A]);
    assert.match(meta.policy_version, /^a2-/);
    assert.deepEqual(JSON.parse(ev[0].metrics), { avoids_wake: 1, woke: 1, would_avoid: 1, counted: 1 });
  } finally {
    closeTelemetry();
    if (prev === undefined) delete process.env.TELEMETRY_DB; else process.env.TELEMETRY_DB = prev;
    _resetTelemetryForTests();
    restore();
  }
});

test('a crash inside the queue or watchdog never throws into the poller', () => {
  const e = setup();
  try {
    e.db.close();
    assert.doesNotThrow(() => processDispositions(e.db, at(1)));
    assert.doesNotThrow(() => runWatchdog(e.db, at(1)));
    assert.ok('error' in dispositionStatus(e.db, at(1)));
  } finally { restore(); }
});
