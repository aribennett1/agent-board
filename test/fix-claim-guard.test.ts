import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { claimsFix, fixReplyError } from '../src/fix-claim.ts';
import { abEnv } from './helpers.ts';

// "Fixed" never posts before the push: every path that sets GitHub reply text runs the one fix-claim rule (src/fix-claim.ts).
// Raise, build and the board's own Post are covered in fix-reply-sha.test.ts; this adds the phrases it missed, ab reply --post-text and ab build's fix_sha.
// Synthetic ids only; nothing reaches GitHub.
const SHA = 'abc1234def5678';
const run = (db: string, input: string | null, ...args: string[]) =>
  spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_NO_FORWARD: '1', AB_FILE: '' }, encoding: 'utf8', input: input ?? undefined });
const fresh = () => { const db = join(mkdtempSync(join(tmpdir(), 'ab-fixclaim-')), 'board.db'); open(db).close(); return db; };

test('claimsFix: "covered in / handled by / landed in" count only when they point at a commit; plain uses of the words do not', () => {
  for (const t of ['Covered in abc1234.', 'This is covered in the latest commit.', 'Handled by the next push.', 'Landed in {commit}', 'covered by commit', 'Included in <commit>']) assert.equal(claimsFix(t), true, t);
  for (const t of ['This is covered in the docs.', 'Covered in the existing tests above.', 'Handled by the queue worker.', 'It is not covered in this commit.', 'Will be handled in the next push once approved?', 'Included in the default scope']) assert.equal(claimsFix(t), false, t);
  assert.equal(claimsFix('Done in abc1234.'), true);
  assert.equal(claimsFix('Pushed in abc1234.'), true);
  assert.equal(claimsFix('Addressed.'), true);
});

test('fixReplyError: "covered in the latest commit" with no sha is refused, with fix_sha it is fine, and the message says to push first', () => {
  const e = fixReplyError({ post_text: 'Covered in the latest commit.' });
  assert.match(e!, /^fix_sha needs a commit.*Push the fix first/);
  assert.equal(fixReplyError({ post_text: 'Covered in the latest commit.', fix_sha: SHA }), null);
  assert.equal(fixReplyError({ post_text: 'This is covered in the docs.' }), null);
});

const thread = (postText: string, ...more: string[]) => [
  'reply', 'decision:engineer-prc-9001-5551', 'Asking whether to post the reply.', '--bot', 'Engineer', '--question', 'Post this reply to the widget reviewer?', '--context', 'The reviewer asked for a test and it is added.',
  '--option', 'Post it', '--option', 'Leave it', '--answers-comment', JSON.stringify({ author: 'zed', pr: 9001, url: 'https://github.com/ROWSHR/rows-backend/pull/9001#discussion_r5551', body: 'Please add a test.' }), '--post-text', postText, ...more];
const board = (db: string) => JSON.stringify(JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined)?.json ?? '{}').details ?? {});

test('ab reply --post-text that claims a fix with no commit is refused (fix_reply_no_sha, field fix_sha, nothing written); a sha, {commit} or a non-claim goes through', () => {
  const db = fresh();
  const r = run(db, null, ...thread('Fixed. Added the narrow screen test.'));
  assert.equal(r.status, 2, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.error.code, 'fix_reply_no_sha');
  assert.equal(out.error.field, 'fix_sha');
  assert.match(out.error.hint, /Push the fix first/);
  assert.doesNotMatch(board(db), /narrow screen/);
  for (const ok of [`Fixed in ${SHA}: added the test.`, 'Fixed in {commit}: added the test.', 'The width is capped upstream, so no change here.']) {
    const g = run(db, null, ...thread(ok));
    assert.equal(g.status, 0, `${ok}: ${g.stderr}`);
  }
  assert.match(board(db), /capped upstream/);
});

test('ab build decision with post_text that claims a fix: refused without fix_sha, built with fix_sha (the prose key), and the card keeps it for the board to hold', () => {
  const prose = (extra: Record<string, unknown> = {}) => JSON.stringify({
    title: 'Reply to the widget reviewer', feature_summary: 'The nightly vendor sync retries a failed page before it gives up.', context: 'The reviewer asked for a test of the narrow screen case. The test is added and passes.',
    question: 'Post this reply to the reviewer on the widget pull request?', what_happens_after: 'The board posts the reply in their thread once the commit is on the PR branch.',
    options: [{ label: 'Post', happens: 'The board posts the reply', post_text: undefined }, { label: "Don't post", happens: 'Nothing is posted' }],
    answers_comment: { author: 'zed', pr: 9001, url: 'https://github.com/ROWSHR/rows-backend/pull/9001#discussion_r5551', body: 'Please add a test.' },
    post_text: 'Done. Added the test.', ...extra,
  });
  const db = fresh();
  const bad = run(db, prose(), 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--topic', 'widget-reply');
  assert.equal(bad.status, 2, bad.stderr);
  assert.equal(JSON.parse(bad.stdout.trim().split('\n').pop() ?? '{}').error?.code ?? JSON.parse(bad.stdout).errors?.[0]?.code, 'fix_reply_no_sha');
  const good = run(db, prose({ fix_sha: SHA }), 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--topic', 'widget-reply');
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).card.fix_sha, SHA);
});
