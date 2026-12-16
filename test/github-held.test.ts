import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { githubHeldTick, heldPostsOf, openRows, prOfArgs, recordHeldGh, resetGithubHeldState, waitsOnDescription, PUSH_AT_ONCE, type BranchInfo, type HeldDeps } from '../src/github-held.ts';
import { githubWritesView, readGithubWrites, syncNotReadyAccess, writesOpenFor } from '../src/github-writes.ts';
import { noteNotReady } from '../src/not-ready.ts';
import { readFileSync } from 'node:fs';
import { HELD_NEXT_AT, isDue, nextTryAt } from '../src/post-retry.ts';

const file = join(mkdtempSync(join(tmpdir(), 'ghh-')), 'github-writes.env');
process.env.AB_GITHUB_WRITES_FILE = file;
const setSwitch = (on: boolean) => writeFileSync(file, 'GITHUB_WRITES=' + (on ? 'on' : 'off') + '\nGITHUB_WRITES_ALLOW=2551\n');
const heldErr = () => Object.assign(new Error("gh-guard: held 'gh pr edit': GitHub writes are paused (x: GITHUB_WRITES=off)."), { status: null });

beforeEach(() => resetGithubHeldState());

function deps(o: Partial<HeldDeps> & { branches?: BranchInfo[]; counts?: Record<string, number> } = {}) {
  const calls: { gh: string[][]; woke: string[]; afterOn: number } = { gh: [], woke: [], afterOn: 0 };
  const d: HeldDeps = {
    listBranches: async () => o.branches ?? [],
    unpushed: (b) => o.counts?.[b] ?? null,
    gh: o.gh ?? (async (args) => { calls.gh.push(args); return ''; }),
    wakePush: async (b) => { calls.woke.push(b.branch); return true; },
    afterOn: async () => { calls.afterOn++; },
    heldPosts: o.heldPosts,
  };
  return { d, calls };
}

test('a held board write becomes one gh row (deduped); a Post is counted from its card; the replay itself is not recorded again', () => {
  setSwitch(false);
  const db = open(':memory:');
  const args = ['pr', 'edit', '12', '--repo', 'ROWSHR/rows-backend', '--add-label', 'Ready'];
  recordHeldGh(db, args, undefined, 'pr-ready-steps');
  recordHeldGh(db, args, undefined, 'pr-ready-steps');
  recordHeldGh(db, ['api', '-X', 'POST', 'repos/ROWSHR/rows-backend/pulls/12/comments/9/replies', '--input', '-'], '{"body":"x"}', 'review-auto-post');
  recordHeldGh(db, args, undefined, 'github-held');
  const rows = openRows(db);
  assert.deepEqual(rows.map((r) => [r.kind, r.pr, r.state]), [['gh', 'rows-backend#12', 'held']]);
  assert.equal(githubWritesView(db).held, 1);
  assert.equal(prOfArgs(['run', 'rerun', '5', '-R', 'ROWSHR/rows-backend']), null);
});

test('off: branches with unpushed commits are held pushes (never a Not Ready For Tests PR); nothing is sent', async () => {
  setSwitch(false);
  const db = open(':memory:');
  recordHeldGh(db, ['pr', 'ready', '3', '--repo', 'ROWSHR/rows-backend'], undefined, 'work-ledger');
  const { d, calls } = deps({ branches: [{ branch: 'a', pr: 'rows-backend#1', base: 'dev', notReady: false }, { branch: 'b', pr: 'rows-backend#2', base: 'a', notReady: true }, { branch: 'c', pr: 'rows-backend#3', base: 'dev', notReady: false }], counts: { a: 2, b: 5, c: 0 } });
  const r = await githubHeldTick(db, d);
  assert.equal(r.on, false);
  assert.deepEqual(calls.gh, []);
  assert.deepEqual(openRows(db, 'push').map((x) => x.key), ['push:a']);
  assert.equal(githubWritesView(db).held, 2);
});

test('on: every held write goes out on its own; a failure retries with backoff and does not block the others; posts hand over to their outbox', async () => {
  setSwitch(false);
  const db = open(':memory:');
  recordHeldGh(db, ['pr', 'ready', '3', '--repo', 'ROWSHR/rows-backend'], undefined, 'work-ledger');
  recordHeldGh(db, ['pr', 'edit', '4', '--repo', 'ROWSHR/rows-backend', '--add-label', 'x'], undefined, 'pr-ready-steps');
  const sent: string[] = [];
  const { d, calls } = deps({ gh: async (args) => { if (args[1] === 'ready') throw new Error('HTTP 502'); sent.push(args[1]); return ''; } });
  await githubHeldTick(db, d);
  setSwitch(true);
  const r = await githubHeldTick(db, d);
  assert.equal(r.sent, 1);
  assert.deepEqual(sent, ['edit']);
  assert.equal(calls.afterOn, 1, 'the post sweeps run right when writes turn on');
  const left = openRows(db);
  assert.deepEqual(left.map((x) => [x.kind, x.state, x.attempts]), [['gh', 'retry', 1]]);
  assert.ok(Date.parse(left[0].next_try_at!) > Date.now());
  // Not due yet: nothing is tried again this pass.
  await githubHeldTick(db, d);
  assert.deepEqual(sent, ['edit']);
});

test('on, then held again mid-pass: the row stays held for next time', async () => {
  setSwitch(true);
  const db = open(':memory:');
  recordHeldGh(db, ['pr', 'ready', '3', '--repo', 'ROWSHR/rows-backend'], undefined, 'work-ledger');
  const { d } = deps({ gh: async () => { throw heldErr(); } });
  await githubHeldTick(db, d);
  assert.deepEqual(openRows(db).map((x) => [x.state, x.attempts]), [['held', 0]]);
});

test('on: held pushes go out ' + PUSH_AT_ONCE + ' at a time, one wake per branch; a pushed branch frees a slot', async () => {
  setSwitch(false);
  const db = open(':memory:');
  const branches = ['p1', 'p2', 'p3', 'p4', 'p5'].map((b, i) => ({ branch: b, pr: 'rows-backend#' + (i + 1), base: 'dev', notReady: false }));
  const unpushed: Record<string, number> = { p1: 1, p2: 1, p3: 1, p4: 1, p5: 1 };
  const { d, calls } = deps({ branches, counts: unpushed });
  await githubHeldTick(db, d);
  setSwitch(true);
  await githubHeldTick(db, d);
  assert.deepEqual(calls.woke, ['p1', 'p2', 'p3']);
  await githubHeldTick(db, d);
  assert.deepEqual(calls.woke, ['p1', 'p2', 'p3'], 'no second wake for the same branch, no fourth while three are out');
  unpushed.p2 = 0;
  await githubHeldTick(db, d);
  assert.deepEqual(calls.woke, ['p1', 'p2', 'p3', 'p4']);
});

test('a reply that points at the PR description waits while that PR has a description edit held', () => {
  const db = open(':memory:');
  assert.equal(waitsOnDescription(db, 'rows-backend#7', 'Added it to the PR description.'), false);
  recordHeldGh(db, ['pr', 'edit', '7', '--repo', 'ROWSHR/rows-backend', '--body-file', '-'], 'new body', 'engineer');
  assert.equal(waitsOnDescription(db, 'rows-backend#7', 'Added it to the PR description.'), true);
  assert.equal(waitsOnDescription(db, 'rows-backend#7', 'Fixed in abc1234.'), false);
  assert.equal(waitsOnDescription(db, 'rows-backend#8', 'See the PR description.'), false);
});

test('a held Post waits for the switch, not a backoff', () => {
  assert.equal(nextTryAt(Date.now(), 3, heldErr()), HELD_NEXT_AT);
  setSwitch(false);
  assert.equal(isDue(Date.now(), { next_at: HELD_NEXT_AT }), false);
  setSwitch(true);
  assert.equal(isDue(Date.now(), { next_at: HELD_NEXT_AT }), true);
  assert.notEqual(nextTryAt(Date.now(), 1, new Error('HTTP 502')), HELD_NEXT_AT);
});

const setList = (allow: string, on = false) => writeFileSync(file, '# Eric\nGITHUB_WRITES=' + (on ? 'on' : 'off') + '\nGITHUB_WRITES_ALLOW=' + allow + '\n');

test('off: held items for an allowlisted PR go out now (writes, post sweep, push wake), the others stay held and the chip drops the released ones', async () => {
  setList('2551,ericb/ok,12');
  const db = open(':memory:');
  recordHeldGh(db, ['pr', 'edit', '12', '--repo', 'ROWSHR/rows-backend', '--add-label', 'x'], undefined, 'pr-ready-steps'); // allowed
  recordHeldGh(db, ['pr', 'edit', '13', '--repo', 'ROWSHR/rows-backend', '--add-label', 'x'], undefined, 'pr-ready-steps'); // not
  const branches: BranchInfo[] = [{ branch: 'ericb/ok', pr: 'rows-backend#20', base: 'dev', notReady: false }, { branch: 'ericb/other', pr: 'rows-backend#21', base: 'dev', notReady: false }];
  const posts = [{ id: 'c1', pr: 'rows-backend#12' }, { id: 'c2', pr: 'rows-backend#13' }];
  const { d, calls } = deps({ branches, counts: { 'ericb/ok': 1, 'ericb/other': 1 }, heldPosts: () => posts });
  const r = await githubHeldTick(db, d);
  assert.equal(r.on, false);
  assert.deepEqual(calls.gh.map((a) => a[2]), ['12']);
  assert.deepEqual(calls.woke, ['ericb/ok']);
  assert.equal(calls.afterOn, 1, 'a held Post of an allowed PR runs the post sweeps now');
  assert.equal(githubWritesView(db).held, 3, 'the gh write for 13, the push of ericb/other and the post on 13 are still held');
  assert.equal(writesOpenFor(db, 'rows-backend#12'), true);
  assert.equal(writesOpenFor(db, 'rows-backend#13'), false);
});

test('a labeled PR is never open, even when listed: the board leaves it out and removes the exception, keeping comments, with an activity line', async () => {
  setList('2551,ericb/ok,12,ericb/lab');
  const db = open(':memory:');
  noteNotReady(db, 'rows-backend#12', true, 'ericb/lab');
  assert.equal(writesOpenFor(db, 'rows-backend#12', 'ericb/lab'), false);
  assert.deepEqual(syncNotReadyAccess(db).sort(), ['12', 'ericb/lab']);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^# Eric$/m);
  assert.match(text, /^GITHUB_WRITES_ALLOW=2551,ericb\/ok$/m);
  assert.deepEqual(readGithubWrites().allow, ['2551', 'ericb/ok']);
  assert.match(readFileSync(join(file, '..', 'github-writes-deny'), 'utf8'), /^12$/m);
  const a = db.prepare("SELECT kind, text FROM activity_log WHERE kind = 'github_writes.allow_removed'").all() as { text: string }[];
  assert.equal(a.length, 1);
  assert.deepEqual(syncNotReadyAccess(db), [], 'idempotent');
  // Even if someone lists it again, the deny list keeps it closed until the label is gone.
  setList('2551,12');
  assert.deepEqual(readGithubWrites().allow, ['2551']);
  noteNotReady(db, 'rows-backend#12', false);
  syncNotReadyAccess(db);
  assert.deepEqual(readGithubWrites().allow, ['2551', '12']);
});

test('a held Post for an allowed PR is due, one for another PR waits; a labeled one waits even when listed', () => {
  setList('2551,12');
  assert.equal(isDue(Date.now(), { next_at: HELD_NEXT_AT }, true), true);
  assert.equal(isDue(Date.now(), { next_at: HELD_NEXT_AT }, false), false);
  const db = open(':memory:');
  assert.equal(writesOpenFor(db, 'rows-backend#12'), true);
  noteNotReady(db, 'rows-backend#12', true, 'b');
  assert.equal(writesOpenFor(db, 'rows-backend#12'), false);
});

test('heldPostsOf reads card holds and review-row holds from the board document', () => {
  const b = { decisions: [{ id: 'card-1', group: 'pr:rows-backend/12', post_hold: { next_at: HELD_NEXT_AT } }, { id: 'card-2', group: 'pr:rows-backend/13', post_hold: { next_at: '2026-01-01T00:00:00Z' } }],
    reviews: [{ repo: 'rows-backend', pr: 14, comments: [{ id: 'c9', auto_post: { state: 'posting', next_at: HELD_NEXT_AT } }, { id: 'c8', auto_post: { state: 'posted' } }] }] };
  assert.deepEqual(heldPostsOf(b), [{ id: 'card-1', pr: 'rows-backend#12' }, { id: 'rows-backend#14:c9', pr: 'rows-backend#14' }]);
});
