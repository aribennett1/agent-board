import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { githubHeldTick, openRows, resetGithubHeldState, type BranchInfo, type HeldDeps } from '../src/github-held.ts';

// While the switch is on, a local commit on an open PR is not a held push: it became a 'held' row and woke Engineer with push_released (12 wakes
// Dec 21-22 2026). A push held while writes were closed is still released when they open.
const file = join(mkdtempSync(join(tmpdir(), 'ghho-')), 'github-writes.env');
process.env.AB_GITHUB_WRITES_FILE = file;
const setSwitch = (on: boolean, allow = '') => writeFileSync(file, 'GITHUB_WRITES=' + (on ? 'on' : 'off') + '\nGITHUB_WRITES_ALLOW=' + allow + '\n');
beforeEach(() => resetGithubHeldState());

function deps(branches: BranchInfo[], counts: Record<string, number>) {
  const woke: string[] = [];
  const d: HeldDeps = { listBranches: async () => branches, unpushed: (b) => counts[b] ?? null, gh: async () => '', wakePush: async (b) => { woke.push(b.branch); return true; } };
  return { d, woke };
}
const pr = (branch: string, n: number): BranchInfo => ({ branch, pr: 'rows-backend#' + n, base: 'dev', notReady: false });
const pushStates = (db: ReturnType<typeof open>) => (db.prepare("SELECT key, state FROM github_held WHERE kind = 'push' ORDER BY key").all() as { key: string; state: string }[]).map((r) => [r.key, r.state]);

test('on: a fresh local commit on an open PR is not a held push and wakes nobody, even after a push and a new commit', async () => {
  setSwitch(true);
  const db = open(':memory:');
  const counts: Record<string, number> = { a: 1 };
  const { d, woke } = deps([pr('a', 2649)], counts);
  await githubHeldTick(db, d);
  await githubHeldTick(db, d);
  assert.deepEqual(woke, []);
  assert.deepEqual(pushStates(db), []);
  counts.a = 0; // Engineer pushed
  await githubHeldTick(db, d);
  counts.a = 1; // Claude committed locally again
  await githubHeldTick(db, d);
  assert.deepEqual(woke, []);
  assert.deepEqual(openRows(db, 'push'), []);
});

test('off, then on: a push held while writes were closed is still released once, and a later local commit does not wake again', async () => {
  setSwitch(false);
  const db = open(':memory:');
  const counts: Record<string, number> = { a: 2 };
  const { d, woke } = deps([pr('a', 1)], counts);
  await githubHeldTick(db, d);
  assert.deepEqual(pushStates(db), [['push:a', 'held']]);
  setSwitch(true);
  await githubHeldTick(db, d);
  assert.deepEqual(woke, ['a']);
  await githubHeldTick(db, d);
  assert.deepEqual(woke, ['a'], 'one wake per release');
  counts.a = 0;
  await githubHeldTick(db, d);
  counts.a = 1;
  await githubHeldTick(db, d);
  assert.deepEqual(woke, ['a'], 'a new local commit while writes are on is not a release');
});

test('off: an allowlisted PR still gets its push wake, and the others stay held', async () => {
  setSwitch(false, 'ericb/ok');
  const db = open(':memory:');
  const { d, woke } = deps([pr('ericb/ok', 20), pr('ericb/other', 21)], { 'ericb/ok': 1, 'ericb/other': 1 });
  await githubHeldTick(db, d);
  assert.deepEqual(woke, ['ericb/ok']);
  assert.deepEqual(pushStates(db), [['push:ericb/ok', 'woken'], ['push:ericb/other', 'held']]);
});
