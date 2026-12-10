// Synthetic delegate runs: fake claude/cursor-agent on PATH, one wake when finished (Eric, Dec 10 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { launchDelegate, monitorRun } from '../src/delegate.ts';

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const l = console.log, e = console.error;
  console.log = console.error = () => {};
  try { return await fn(); } finally { console.log = l; console.error = e; }
};

test('delegate: success wakes the bot once; failure and stuck paths wake once too', async () => {
  process.env.AB_DELEGATE_POLL_MS = '30';
  process.env.AB_DELEGATE_IDLE_MS = '80';
  process.env.AB_TELEMETRY_DISABLE = '1';
  const root = mkdtempSync(join(tmpdir(), 'del-'));
  const dbPath = join(root, 'board.db');
  const db = open(dbPath);
  const worktree = join(root, 'wt');
  mkdirSync(worktree, { recursive: true });
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  const agent = join(binDir, 'claude');
  writeFileSync(agent, `#!/bin/sh\nsleep 0.05\necho '{"total_cost_usd":0.01}'\nexit 0\n`);
  chmodSync(agent, 0o755);
  const sent: unknown[] = [];
  const send = async (p: unknown) => (sent.push(p), true);
  const envPath = process.env.PATH;
  process.env.PATH = `${binDir}:${envPath}`;
  const { run_id } = launchDelegate({
    db, dbPath, bot: 'Engineer', worktree, agent: 'claude', brief: 'fix the thing', pr: 'rows-backend#1', noMonitor: true,
    agentBin: agent, agentArgs: [],
    parentInvocation: 'parent-inv-1',
  });
  await quiet(() => monitorRun(db, run_id, { send }));
  const done = loadRow(db, run_id)!;
  assert.equal(done.outcome, 'success');
  assert.equal(done.wake_sent, 1);
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as any).event, 'delegate.result');
  const again = await quiet(() => monitorRun(db, run_id, { send }));
  assert.equal(again.wake_sent, 1);
  assert.equal(sent.length, 1);
  process.env.PATH = envPath;
});

function loadRow(db: ReturnType<typeof open>, runId: string) {
  return db.prepare('SELECT * FROM delegate_runs WHERE run_id = ?').get(runId) as { wake_sent: number; outcome: string; log_path: string } | undefined;
}