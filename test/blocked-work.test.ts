// Blocked work on the board (t1298u): runs that ended with uncommitted work, refused launches (env preflight), ticket-only work included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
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

// EGG-DEC25: every Blocked row is rechecked against live state each build; the stored `uncommitted` count is never shown.
type Live = { dirty?: Record<string, number>; gone?: string[]; heads?: Record<string, string> };
function liveEnv(runsDir: string, l: Live): LiveWorkEnv {
  return { ...env(runsDir, l.dirty ?? {}), exists: (p) => !(l.gone ?? []).includes(p), head: (wt) => l.heads?.[wt] ?? null };
}
/** One finished run on /w/a (PR 2360, head_after aaa111) that ended blocked with a stored count of 7. */
function fixture() {
  clearLiveWorkCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocked-live-'));
  run(dir, 'r1', { bot: 'Engineer', ticket: 'EGG-1', pr: 2360, repo: 'rows-backend', worktree: '/w/a', branch: 'ba', started_at: '2026-12-13T04:00:00Z', ended_at: '2026-12-13T04:30:00Z' },
    { status: 'ok', head_after: 'aaa111', blocked: { reason: 'uncommitted_changes', uncommitted: 7 } });
  return dir;
}
/** A refused launch on `wt` (PR 2441) with a stored count of 9. */
function preflight(dir: string, wt: string) {
  fs.writeFileSync(path.join(dir, `blocked-${path.basename(wt)}.json`), JSON.stringify({ status: 'blocked', bot: 'Engineer', ticket: 'EGG-2', pr: 2441, worktree: wt, at: '2026-12-13T05:10:00Z', cause: 'passport_key_invalid', uncommitted: 9 }));
}
const keys = (items: { key: string }[]) => items.map((i) => i.key);

test('blocked live: a run whose worktree was deleted is dropped (no fallback to the stored count)', () => {
  const dir = fixture();
  assert.deepEqual(keys(blockedItems(liveEnv(dir, { gone: ['/w/a'] }), [])), []);
  clearLiveWorkCache();
  assert.deepEqual(keys(blockedItems(liveEnv(dir, { dirty: { '/w/a': 2 } }), [])), ['blocked:run:r1']);
});

test('blocked live: an env preflight row whose worktree was deleted is dropped', () => {
  clearLiveWorkCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocked-live-'));
  preflight(dir, '/w/p');
  assert.deepEqual(keys(blockedItems(liveEnv(dir, { gone: ['/w/p'] }), [])), []);
  clearLiveWorkCache();
  assert.deepEqual(keys(blockedItems(liveEnv(dir, { dirty: { '/w/p': 1 } }), [])), ['blocked:env:/w/p']);
});

test('blocked live: a clean worktree is dropped, for run and preflight rows', () => {
  const dir = fixture();
  preflight(dir, '/w/p');
  assert.deepEqual(keys(blockedItems(liveEnv(dir, { dirty: { '/w/a': 0, '/w/p': 0 } }), [])), []);
});

test('blocked live: HEAD moved past head_after drops the run row; same HEAD or no head_after keeps it', () => {
  const dir = fixture();
  assert.deepEqual(keys(blockedItems(liveEnv(dir, { dirty: { '/w/a': 2 }, heads: { '/w/a': 'bbb222' } }), [])), []);
  clearLiveWorkCache();
  assert.deepEqual(keys(blockedItems(liveEnv(dir, { dirty: { '/w/a': 2 }, heads: { '/w/a': 'aaa111' } }), [])), ['blocked:run:r1']);
  // no head_after on the run: the head check is skipped
  run(dir, 'r2', { bot: 'Engineer', ticket: 'EGG-3', pr: null, worktree: '/w/b', branch: 'bb', started_at: '2026-12-13T04:00:00Z' }, { status: 'ok', blocked: { reason: 'uncommitted_changes', uncommitted: 1 } });
  clearLiveWorkCache();
  assert.deepEqual(keys(blockedItems(liveEnv(dir, { dirty: { '/w/a': 2, '/w/b': 1 }, heads: { '/w/a': 'aaa111', '/w/b': 'zzz' } }), [])), ['blocked:run:r2', 'blocked:run:r1']);
  // preflight rows have no run head: a HEAD is never a reason to drop them
  preflight(dir, '/w/p');
  clearLiveWorkCache();
  assert.ok(keys(blockedItems(liveEnv(dir, { dirty: { '/w/a': 2, '/w/b': 1, '/w/p': 1 }, heads: { '/w/a': 'aaa111', '/w/p': 'ppp' } }), [])).includes('blocked:env:/w/p'));
});

test('blocked live: committed and pushed past head_after is dropped; a dirty worktree whose head_after is already on origin is kept', () => {
  const dir = fixture();
  // the work was committed (and pushed): HEAD is a new sha, whatever dirt is left is not the run's
  assert.deepEqual(keys(blockedItems({ ...liveEnv(dir, { dirty: { '/w/a': 1 }, heads: { '/w/a': 'ccc333' } }), unpushed: () => 0 }, [])), []);
  // HEAD still head_after, which origin/ba already has, with the run's edits on top: still blocked, measured count shown
  clearLiveWorkCache();
  const items = blockedItems({ ...liveEnv(dir, { dirty: { '/w/a': 4 }, heads: { '/w/a': 'aaa111' } }), unpushed: () => 0 }, []);
  assert.deepEqual(keys(items), ['blocked:run:r1']);
  assert.equal(items[0].uncommitted, 4);
});

test('blocked live: claude:<id> marked done (or fixed / not_needed) drops the row; waiting does not', () => {
  const dir = fixture();
  const db = open(':memory:');
  const rec = (outcome: string) => db.prepare("INSERT INTO completion_records (item_key, bot, outcome, source, created_at) VALUES ('claude:r1', 'Engineer', ?, 'test', '2026-12-13T05:00:00Z')").run(outcome);
  const e = liveEnv(dir, { dirty: { '/w/a': 2 } });
  for (const o of ['waiting', 'failed', 'escalated', 'replied']) rec(o);
  assert.deepEqual(keys(blockedItems(e, [], db)), ['blocked:run:r1']);
  for (const o of ['done', 'fixed', 'not_needed']) {
    db.exec('DELETE FROM completion_records');
    rec('waiting'); rec(o);
    clearLiveWorkCache();
    assert.deepEqual(keys(blockedItems(e, [], db)), [], o);
  }
  // no db: the check is skipped, nothing throws
  clearLiveWorkCache();
  assert.deepEqual(keys(blockedItems(e, [])), ['blocked:run:r1']);
});

test('blocked live: PR merged or closed drops the row (run and preflight); an open PR is kept', () => {
  const dir = fixture();
  preflight(dir, '/w/p');
  const e = liveEnv(dir, { dirty: { '/w/a': 2, '/w/p': 1 } });
  const db = open(':memory:');
  db.exec("INSERT INTO pr_opened_seen (repo, pr, state, how, updated_at) VALUES ('rows-backend', 2360, 'open', 'opened', 'x'), ('rows-backend', 2441, 'open', 'opened', 'x')");
  assert.deepEqual(keys(blockedItems(e, [], db)), ['blocked:run:r1', 'blocked:env:/w/p']);
  db.exec("INSERT INTO pr_merged_seen (repo, pr, branch, merged_at) VALUES ('rows-backend', 2360, 'ba', 'x')");
  clearLiveWorkCache();
  assert.deepEqual(keys(blockedItems(e, [], db)), ['blocked:env:/w/p']);
  db.exec("UPDATE pr_opened_seen SET state = 'closed' WHERE pr = 2441");
  clearLiveWorkCache();
  assert.deepEqual(keys(blockedItems(e, [], db)), []);
  // the same PR number merged in another repo does not drop a run that names its repo
  db.exec("DELETE FROM pr_merged_seen; UPDATE pr_opened_seen SET state = 'open'; INSERT INTO pr_merged_seen (repo, pr, branch, merged_at) VALUES ('acme/other', 2360, 'z', 'x')");
  clearLiveWorkCache();
  assert.deepEqual(keys(blockedItems(e, [], db)), ['blocked:run:r1', 'blocked:env:/w/p']);
  // a DB without the tables: checks skipped, nothing throws
  clearLiveWorkCache();
  assert.deepEqual(keys(blockedItems(e, [], new DatabaseSync(':memory:'))), ['blocked:run:r1', 'blocked:env:/w/p']);
});

test('blocked live: only the count measured now is shown; unmeasurable shows unknown, never the stored number', () => {
  const dir = fixture();
  preflight(dir, '/w/p');
  let items = blockedItems(liveEnv(dir, { dirty: { '/w/a': 2, '/w/p': 3 } }), []);
  assert.deepEqual(items.map((i) => [i.key, i.uncommitted, i.detail]), [['blocked:run:r1', 2, '2 uncommitted, not committed'], ['blocked:env:/w/p', 3, 'environment: passport_key_invalid']]);
  clearLiveWorkCache();
  items = blockedItems(liveEnv(dir, {}), []); // the worktrees exist but dirty cannot be measured
  assert.deepEqual(items.map((i) => [i.key, i.uncommitted, i.detail]), [['blocked:run:r1', null, 'uncommitted count unknown, not committed'], ['blocked:env:/w/p', null, 'environment: passport_key_invalid, uncommitted count unknown']]);
});
