import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const dir = mkdtempSync(join(tmpdir(), 'flow-'));
process.env.TELEMETRY_DB = join(dir, 't.db');
const { _resetTelemetryForTests, emit } = await import('../src/telemetry.ts');
_resetTelemetryForTests();
const f = await import('../src/telemetry-flow.ts');
const { ensureWorkLedger, observeWork, setWork, resolveWork, decideWork } = await import('../src/work-ledger.ts');
const rows = (where = "source = 'flow'") => new DatabaseSync(process.env.TELEMETRY_DB!).prepare(`SELECT * FROM events WHERE ${where} ORDER BY id`).all() as any[];

test('phaseOf maps ledger state to canonical wait reasons', () => {
  assert.equal(f.phaseOf('waiting', 'ci_running').reason, 'waiting_ci');
  assert.equal(f.phaseOf('blocked', 'eric_card').reason, 'waiting_user_input');
  assert.equal(f.phaseOf('finished_unhandled', 'retry_backoff').reason, 'retry_backoff');
  assert.equal(f.phaseOf('unassigned', 'owner_cooldown').reason, 'waiting_engineer_availability');
  assert.equal(f.phaseOf('waiting', 'prereq:stacked_base_open,qa_pass_at_head').reason, 'waiting_upstream_pr');
  assert.equal(f.phaseOf('waiting', 'merge_queued').reason, 'waiting_script_slot');
  assert.equal(f.phaseOf('assigned', null).reason, 'waiting_engineer_availability');
  assert.deepEqual(f.phaseOf('working', 'claude_run'), { phase: 'active', reason: null, detail: 'claude_run' });
  assert.equal(f.phaseOf('unassigned', null).reason, 'actionable_idle_unexplained');
  assert.equal(f.phaseOf('resolved', null).phase, 'resolved');
});

test('ledger transitions append lifecycle rows, repeated episodes never overwrite, and waits open and close', () => {
  const db = new DatabaseSync(':memory:');
  ensureWorkLedger(db);
  const id = 'conflict:rows-backend/2365';
  observeWork(db, { id, kind: 'conflict', pr: 'rows-backend#2365', sha: 'a'.repeat(40), owner: 'Engineer' }, '2026-12-13T00:00:00.000Z');
  setWork(db, id, { state: 'assigned', dispatched_at: '2026-12-13T00:01:00.000Z' }, 'dispatched:never_dispatched', '2026-12-13T00:01:00.000Z');
  setWork(db, id, { state: 'waiting', waiting_on: 'ci_running' }, 'check_running', '2026-12-13T00:05:00.000Z');
  resolveWork(db, id, 'github: mergeable', '2026-12-13T00:09:00.000Z');
  observeWork(db, { id, kind: 'conflict', pr: 'rows-backend#2365', sha: 'b'.repeat(40), owner: 'Engineer' }, '2026-12-13T01:00:00.000Z');
  const ev = rows(`source = 'flow' AND correlation_id = '${id}'`);
  const kinds = ev.map((e) => e.kind);
  assert.equal(kinds.filter((k) => k === 'lifecycle.work_item_created').length, 2, 'two episodes, two rows');
  assert.equal(kinds.filter((k) => k === 'lifecycle.work_item_actionable').length, 2);
  assert.ok(kinds.includes('lifecycle.work_item_resolved'));
  assert.ok(kinds.includes('rework.repeated_merge_conflict'));
  assert.ok(kinds.includes('rework.parent_branch_change'));
  const ends = ev.filter((e) => e.kind === 'wait.end').map((e) => [JSON.parse(e.meta).reason, e.duration_ms]);
  assert.deepEqual(ends.slice(0, 3), [['actionable_idle_unexplained', 60_000], ['waiting_engineer_availability', 240_000], ['waiting_ci', 240_000]]);
  assert.equal(ev.every((e) => e.pr === '2365' && e.repo === 'rows-backend'), true);
});

test('decisions are unchanged by telemetry (pure decideWork)', () => {
  const r = decideWork({ now: 1e12, activeTarget: false, dispatchedAt: null, leaseUntil: null, lastCall: null, claudeRunning: false, waitingOn: null, cardOpen: false, attempts: 0, nextTryAt: null });
  assert.deepEqual(r, { state: 'unassigned', action: 'dispatch', waiting_on: null, reason: 'never_dispatched' });
});

test('heartbeat classifies suspension vs stall', () => {
  assert.deepEqual(f.classifyTick(70_000, 10_000, 10_000), { kind: 'vm_suspension', ms: 60_000 });
  assert.deepEqual(f.classifyTick(40_000, 40_000, 10_000), { kind: 'process_stall', ms: 30_000 });
  assert.equal(f.classifyTick(10_050, 10_040, 10_000), null);
});

test('ci check edges are recorded once per check and sha with provider times', () => {
  const ctx = [{ __typename: 'CheckRun', name: 'php-tests', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-13T02:00:00Z', completedAt: '2026-12-13T02:07:00Z' }];
  f.ciChecks('rows-backend#9', 'c'.repeat(40), ctx); f.ciChecks('rows-backend#9', 'c'.repeat(40), ctx);
  const ev = rows("kind IN ('lifecycle.ci_begins','lifecycle.ci_completes') AND pr = '9'");
  assert.equal(ev.length, 2);
  assert.equal(ev[1].duration_ms, 420_000);
  assert.equal(ev[1].outcome, 'failure');
});

test('wake delivered, begins and summary: latency, classification and overlap', () => {
  const board = new DatabaseSync(':memory:');
  ensureWorkLedger(board);
  board.exec("CREATE TABLE wake_targets (key TEXT, item_key TEXT, state TEXT, woken_at TEXT)");
  observeWork(board, { id: 'ci:rows-backend/7:php', kind: 'failed_check', pr: 'rows-backend#7', sha: 'd'.repeat(40), owner: 'Engineer', wake_key: 'chk:rows-backend/7:php' }, '2026-12-13T03:00:00.000Z');
  board.prepare("INSERT INTO wake_targets VALUES ('k', 'chk:rows-backend/7:php', 'waiting', '2026-12-13T02:59:00.000Z')").run();
  f.wakeSent(board, { row: 41, task: 'work-ledger', bot: 'engineer', refs: ['ci:rows-backend/7:php'], targetKeys: ['chk:rows-backend/7:php'], at: '2026-12-13T03:00:00.000Z', startedMs: Date.parse('2026-12-13T03:00:00.000Z'), ok: true });
  f.wakesBegin({ bot: 'Engineer', invocation: 'inv-1', at: '2026-12-13T03:04:00.000Z', wakes: [{ id: 41, task: 'work-ledger', completed_at: '2026-12-13T03:00:01.000Z' }] });
  const t = new DatabaseSync(process.env.TELEMETRY_DB!);
  t.prepare("INSERT INTO bot_turns (bot, invocation_id, started_at, last_seen_at, calls, start_hash, end_hash, start_cards_hash, start_heads_hash, start_ci_hash, end_cards_hash, end_heads_hash, end_ci_hash) VALUES ('Engineer', 'inv-1', '2026-12-13T03:04:00.000Z', '2026-12-13T03:30:00.000Z', 3, 'x', 'y', 'a', 'a', 'a', 'a', 'a', 'a')").run();
  emit({ source: 'ab_cli', kind: 'ab.context', invocation_id: 'inv-1', duration_ms: 120, occurred_at: '2026-12-13T03:04:00.000Z' });
  emit({ source: 'flow', kind: 'lifecycle.claude_dispatch_requested', occurred_at: '2026-12-13T03:06:00.000Z', meta: { invocation_id: 'inv-1', launch_id: 'run-1' } });
  assert.equal(f.deriveWakeSummaries(new Date('2026-12-13T03:40:00.000Z')), 0, 'turn not quiet for 20 min yet');
  assert.equal(f.deriveWakeSummaries(new Date('2026-12-13T04:00:00.000Z')), 1);
  assert.equal(f.deriveWakeSummaries(new Date('2026-12-13T04:05:00.000Z')), 0, 'idempotent');
  const s = rows("kind = 'wake.summary'")[0];
  const m = JSON.parse(s.metrics), meta = JSON.parse(s.meta);
  assert.equal(s.outcome, 'substantive', JSON.stringify(s));
  assert.equal(m.queue_latency_ms, 239_000);
  assert.deepEqual(meta.launch_ids, ['run-1']);
  assert.equal(meta.concurrent_wake_overlap, false);
  assert.equal(rows("kind = 'lifecycle.wake_requested'")[0].correlation_id, 'ci:rows-backend/7:php');
  assert.equal(rows("kind = 'rework.duplicate_dispatch'").length, 1, 'an earlier wake target was still waiting');
  assert.equal(f.classifyWake([]), 'no_op');
  assert.equal(f.classifyWake([{ source: 'ab_cli', kind: 'ab.context' }]), 'administrative');
});

test('flow writers never throw, even with no telemetry store', () => {
  f.lifecycle('changes_pushed', { pr: 'x' }); f.rework('concurrent_remote_push', {}); f.setWait('i', null, {}, 'bad-date');
  f.wakeSent(null, { row: 1, task: 't', bot: '', refs: [], targetKeys: [], at: 'x', startedMs: 0, ok: false });
});
