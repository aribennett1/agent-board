import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { CONFLICT_LABEL, labelConflicts } from '../src/conflict-label.ts';
import { openRows, recordHeldGh } from '../src/github-held.ts';
import { AUTHOR, TAKEN_OVER_AUTHORS } from '../src/pr-authors.ts';

const REPO = 'ROWSHR/rows-backend';
const pr = (number: number, over = {}) => ({ number, sha: 's' + number, author: 'teammate', mergeable: 'CONFLICTING', labels: [] as string[], ...over });
const writers = () => {
  const calls: string[] = [];
  return { calls, w: { add: async (_r: string, n: number, l: string) => { calls.push('add ' + n + ' ' + l); }, remove: async (_r: string, n: number, l: string) => { calls.push('remove ' + n + ' ' + l); } } };
};

test('the label goes on only at the 2nd CONFLICTING poll in a row; UNKNOWN or MERGEABLE resets the streak', async () => {
  const db = open(':memory:');
  const { calls, w } = writers();
  assert.deepEqual((await labelConflicts(db, REPO, [pr(1)], w)).labeled, []);
  assert.deepEqual(calls, [], 'one CONFLICTING poll is not enough');
  assert.deepEqual((await labelConflicts(db, REPO, [pr(1, { mergeable: 'UNKNOWN' })], w)).labeled, []);
  assert.deepEqual((await labelConflicts(db, REPO, [pr(1)], w)).labeled, [], 'UNKNOWN reset the streak');
  assert.deepEqual((await labelConflicts(db, REPO, [pr(1)], w)).labeled, [1]);
  assert.deepEqual(calls, ['add 1 ' + CONFLICT_LABEL]);
  // Already labeled on this head: nothing more, even after a person took it off while it still conflicts.
  await labelConflicts(db, REPO, [pr(1, { labels: [CONFLICT_LABEL] })], w);
  await labelConflicts(db, REPO, [pr(1)], w);
  assert.equal(calls.length, 1);
  // MERGEABLE resets too.
  await labelConflicts(db, REPO, [pr(2)], w);
  await labelConflicts(db, REPO, [pr(2, { mergeable: 'MERGEABLE' })], w);
  await labelConflicts(db, REPO, [pr(2)], w);
  assert.equal(calls.length, 1);
});

test('MERGEABLE with the label present removes it; UNKNOWN changes nothing; Eric\'s own and taken-over PRs are never touched', async () => {
  const db = open(':memory:');
  const { calls, w } = writers();
  const L = [CONFLICT_LABEL];
  const r = await labelConflicts(db, REPO, [pr(1963, { mergeable: 'MERGEABLE', labels: L }), pr(2, { mergeable: 'MERGEABLE' }), pr(3, { mergeable: 'UNKNOWN', labels: L }),
    pr(4, { mergeable: 'MERGEABLE', labels: L, author: AUTHOR })], w);
  assert.deepEqual(r, { labeled: [], unlabeled: [1963] });
  assert.deepEqual(calls, ['remove 1963 ' + CONFLICT_LABEL]);
  // Eric's own and taken-over conflicted PRs are never labeled, however many polls.
  const mine = [AUTHOR, ...TAKEN_OVER_AUTHORS].map((author, i) => pr(50 + i, { author }));
  for (let i = 0; i < 3; i++) await labelConflicts(db, REPO, [...mine, pr(3, { mergeable: 'UNKNOWN', labels: L })], w);
  await labelConflicts(db, REPO, mine.map((p) => ({ ...p, mergeable: 'MERGEABLE', labels: L })), w);
  assert.equal(calls.length, 1);
  // A PR that conflicts again after it was cleared is labeled again (2 polls).
  await labelConflicts(db, REPO, [pr(1963)], w);
  await labelConflicts(db, REPO, [pr(1963)], w);
  assert.deepEqual(calls.slice(1), ['add 1963 ' + CONFLICT_LABEL]);
});

test('the streak is kept in the board DB: a fresh module on a reopened DB labels at the 2nd poll', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'conflict-label-')), 'board.db');
  const { calls, w } = writers();
  const db1 = open(file);
  await labelConflicts(db1, REPO, [pr(7)], w);
  db1.close();
  const fresh = await import('../src/conflict-label.ts?fresh=' + Date.now()) as typeof import('../src/conflict-label.ts');
  const db2 = open(file);
  assert.deepEqual((await fresh.labelConflicts(db2, REPO, [pr(7)], w)).labeled, [7]);
  // ...and the label put on that head is remembered too: a restart does not put it back after a person removed it.
  const db3 = open(file);
  const again = await import('../src/conflict-label.ts?again=' + Date.now()) as typeof import('../src/conflict-label.ts');
  await again.labelConflicts(db3, REPO, [pr(7)], w);
  assert.deepEqual(calls, ['add 7 ' + CONFLICT_LABEL]);
});

test('a held add is not repeated; a held removal is counted and tried again next tick while the label is still there; a failed write retries', async () => {
  const db = open(':memory:');
  const calls: string[] = [];
  const held = () => { throw new Error('GitHub writes are paused'); };
  const w = { add: async (_r: string, n: number) => { calls.push('add ' + n); held(); }, remove: async (_r: string, n: number) => { calls.push('remove ' + n); held(); } };
  await labelConflicts(db, REPO, [pr(1)], w);
  assert.deepEqual((await labelConflicts(db, REPO, [pr(1)], w)).labeled, [1]);
  await labelConflicts(db, REPO, [pr(1)], w);
  assert.deepEqual(calls, ['add 1']);
  const m = pr(2, { mergeable: 'MERGEABLE', labels: [CONFLICT_LABEL] });
  assert.deepEqual((await labelConflicts(db, REPO, [m], w)).unlabeled, [2]);
  assert.deepEqual((await labelConflicts(db, REPO, [m], w)).unlabeled, [2]);
  assert.deepEqual(calls.slice(1), ['remove 2', 'remove 2']);
  // A plain failure is not recorded as done: the add is tried on the next poll.
  let fail = true;
  const f = { add: async (_r: string, n: number) => { calls.push('try ' + n); if (fail) throw new Error('HTTP 502'); }, remove: w.remove };
  await labelConflicts(db, REPO, [pr(3)], f);
  await labelConflicts(db, REPO, [pr(3)], f);
  fail = false;
  assert.deepEqual((await labelConflicts(db, REPO, [pr(3)], f)).labeled, [3]);
  assert.deepEqual(calls.slice(3), ['try 3', 'try 3']);
});

test('a held removal is recorded in the held queue with its exact gh args, so github-held replays it', () => {
  const db = open(':memory:');
  const args = ['pr', 'edit', '1963', '--repo', REPO, '--remove-label', CONFLICT_LABEL];
  recordHeldGh(db, args, undefined, 'conflict-label');
  const rows = openRows(db, 'gh');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pr, 'rows-backend#1963');
  assert.deepEqual(JSON.parse(rows[0].args!), args);
});
