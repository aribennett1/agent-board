import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideWork, workStateHash, MAX_DISPATCHES, type ExecFacts } from '../src/work-ledger.ts';
import { phpCheckActiveBranches } from '../src/php-check-queue.ts';

// Redispatch guard (Eric t1304u: 32 redispatch_unhandled events across 8 items in 36 minutes): unchanged work is not woken again and again.
const now = Date.parse('2026-12-13T17:00:00Z');
const base: ExecFacts = { now, activeTarget: false, dispatchedAt: now - 3 * 3600e3, leaseUntil: now - 2 * 3600e3, lastCall: new Date(now - 2.5 * 3600e3).toISOString(), lastItemCall: null,
  claudeRunning: false, waitingOn: null, cardOpen: false, attempts: 2, nextTryAt: now - 1000 };

test('redispatch: after a redispatch the owner ran on, an unchanged item escalates instead of a third identical wake', () => {
  assert.deepEqual(decideWork({ ...base, unchangedSinceDispatch: true }).action, 'escalate');
  assert.equal(decideWork({ ...base, unchangedSinceDispatch: true }).reason, 'unchanged_after_redispatch');
  const fresh = decideWork({ ...base, unchangedSinceDispatch: false });
  assert.deepEqual([fresh.action, fresh.reason], ['dispatch', 'redispatch_unhandled'], 'new information: a legitimate retry');
  assert.equal(decideWork({ ...base, attempts: 1, unchangedSinceDispatch: true }).action, 'dispatch', 'the first redispatch still goes out');
  assert.equal(decideWork({ ...base, attempts: MAX_DISPATCHES }).action, 'escalate');
});

test('workStateHash: timestamps and ledger bookkeeping do not count as a change; a new run or head does', () => {
  const w = { kind: 'failed_check' as const, sha: 'abc', detail: JSON.stringify({ check: 'test', run: 'r1', seen_at: 'x' }) };
  const h = workStateHash(w);
  assert.equal(workStateHash({ ...w, detail: JSON.stringify({ check: 'test', run: 'r1', seen_at: 'y', dispatch_state: h, outcome_for: 'z' }) }), h);
  assert.notEqual(workStateHash({ ...w, detail: JSON.stringify({ check: 'test', run: 'r2' }) }), h);
  assert.notEqual(workStateHash({ ...w, sha: 'def' }), h);
});

test('pending continuation: branches with a queued or running php-check job', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pcq-'));
  try {
    const db = new DatabaseSync(join(dir, 'queue.db'));
    db.exec("CREATE TABLE jobs (id INTEGER PRIMARY KEY, branch TEXT, status TEXT)");
    db.exec("INSERT INTO jobs (branch, status) VALUES ('a', 'running'), ('b', 'queued'), ('c', 'passed')");
    db.close();
    assert.deepEqual([...phpCheckActiveBranches(join(dir, 'queue.db'))].sort(), ['a', 'b']);
    assert.deepEqual([...phpCheckActiveBranches(join(dir, 'missing.db'))], []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
