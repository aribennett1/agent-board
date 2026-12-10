import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { ciFingerprint, wakeForWaitResult } from '../src/wait-result.ts';

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const l = console.log, e = console.error;
  console.log = console.error = () => {};
  try { return await fn(); } finally { console.log = l; console.error = e; }
};

test('ciFingerprint: pending while checks run; stable fingerprint when the same checks fail', () => {
  const node = (n: unknown[]) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: n } } } }] } });
  const pending = ciFingerprint(node([
    { __typename: 'CheckRun', name: 'tests', status: 'COMPLETED', conclusion: 'FAILURE' },
    { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS' },
  ]));
  assert.match(pending.summary, /still running/);
  const fail = ciFingerprint(node([
    { __typename: 'CheckRun', name: 'tests', status: 'COMPLETED', conclusion: 'FAILURE' },
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
  ]));
  assert.equal(fail.ok, false);
  const fail2 = ciFingerprint(node([
    { __typename: 'CheckRun', name: 'tests', status: 'COMPLETED', conclusion: 'FAILURE' },
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
  ]));
  assert.equal(fail.fingerprint, fail2.fingerprint);
});

test('repeated failure: second wake with the same fingerprint raises one card instead of re-waking', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'wait-')), 'board.db');
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: unknown[] = [];
  const send = async (p: unknown) => (sent.push(p), true);
  const base = { db, bot: 'Engineer' as const, task: 'test-wait', subject: 'rows-backend#9', sha: 'a'.repeat(40), ok: false as const, fingerprint: 'fp-test-1', summary: 'Tests failed (exit 1)' };
  const w1 = await quiet(() => wakeForWaitResult({ ...base, send }));
  assert.equal(w1.woke, true);
  assert.equal(sent.length, 1);
  const w2 = await quiet(() => wakeForWaitResult({ ...base, send }));
  assert.equal(w2.woke, false);
  assert.ok(w2.repeat_card?.startsWith('grok-repeat-fail-'));
  assert.equal(sent.length, 1, 'no second wake');
});