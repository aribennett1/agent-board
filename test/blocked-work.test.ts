// Blocked work on the board (t1298u): runs that ended with uncommitted work, refused launches (env preflight), ticket-only work included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { blockedItems, clearLiveWorkCache, type LiveWorkEnv } from '../src/live-work.ts';

function env(runsDir: string, dirty: Record<string, number>): LiveWorkEnv {
  return { runsDir, now: new Date('2026-12-13T06:00:00Z'), runsCacheMs: 0, alive: () => false, groupAlive: () => false, unpushed: () => null, worktrees: () => new Map(), dirty: (wt) => dirty[wt] ?? null };
}
function run(dir: string, id: string, meta: object, result: object | null) {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'meta.json'), JSON.stringify({ launch_id: id, status: result ? 'ok' : 'running', ...meta }));
  if (result) fs.writeFileSync(path.join(dir, id, 'result.json'), JSON.stringify(result));
}

test('blockedItems: ticket-only run with uncommitted work (ROWS-6810), refused launch, and the ones that are no longer blocked', () => {
  clearLiveWorkCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocked-'));
  run(dir, 'r6810', { bot: 'Engineer', ticket: 'ROWS-6810', pr: null, worktree: '/w/6810', branch: 'ericb/ROWS-6810-x', started_at: '2026-12-13T04:00:00Z', ended_at: '2026-12-13T04:30:00Z' }, { status: 'ok', blocked: { reason: 'infra_failure', uncommitted: 3 } });
  run(dir, 'rclean', { bot: 'Engineer', ticket: 'ROWS-1', pr: 2328, worktree: '/w/clean', branch: 'b', started_at: '2026-12-13T04:00:00Z' }, { status: 'ok', blocked: { reason: 'uncommitted_changes', uncommitted: 1 } });
  run(dir, 'rold', { bot: 'Engineer', ticket: 'ROWS-2', pr: 2095, worktree: '/w/2095', branch: 'c', started_at: '2026-12-13T03:00:00Z' }, { status: 'ok', blocked: { reason: 'uncommitted_changes', uncommitted: 1 } });
  run(dir, 'rnew', { bot: 'Engineer', ticket: 'ROWS-2', pr: 2095, worktree: '/w/2095', branch: 'c', started_at: '2026-12-13T05:00:00Z' }, { status: 'ok' });
  fs.writeFileSync(path.join(dir, 'blocked-abc.json'), JSON.stringify({ status: 'blocked', bot: 'Engineer', ticket: 'ROWS-6680', pr: 2441, worktree: '/w/2441', at: '2026-12-13T05:10:00Z', cause: 'passport_key_invalid', uncommitted: 2 }));
  const items = blockedItems(env(dir, { '/w/6810': 3, '/w/clean': 0, '/w/2095': 1, '/w/2441': 2 }), []);
  assert.deepEqual(items.map((i) => [i.ticket, i.pr, i.reason]), [['ROWS-6810', null, 'infra_failure'], ['ROWS-6680', 2441, 'env_preflight']]);
  // live run on the worktree: not blocked
  clearLiveWorkCache();
  assert.equal(blockedItems(env(dir, { '/w/6810': 3, '/w/clean': 0, '/w/2441': 2 }), [{ launch_id: 'x', bot: 'Engineer', pr: null, ticket: 'ROWS-6810', branch: null, worktree: '/w/6810', started_at: '2026-12-13T05:59:00Z', agent: 'Claude Code' }]).length, 1);
});

