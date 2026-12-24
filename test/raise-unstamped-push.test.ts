import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

// A push card for a commit that is not stamped is refused before anything is written (it used to land hidden as stale and still print POSTED). Synthetic ids only.
const run = (db: string, ...args: string[]) =>
  spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_NO_FORWARD: '1', AB_FILE: '' }, encoding: 'utf8' });
const card = (sha: string) => JSON.stringify({
  id: 'engineer-pr-9001-push-fix', title: 'Push the widget sizing fix',
  context: 'The demo widget is too large on small screens because it never shrinks below its default width.',
  question: 'Push commit ' + sha + ' to the widget branch?', what_happens_after: 'The engineer pushes the commit to the branch.',
  options: [{ id: 'push', label: 'Push ' + sha }, { id: 'squash', label: 'Squash the commits, then push' }, { id: 'hold', label: 'Hold' }], priority: 'medium', group: '#9001',
  card_ref: 'https://github.com/ROWSHR/rows-backend/pull/9001', sha,
});
const cardsOnBoard = (db: string) => JSON.parse(run(db, 'show', 'engineer-pr-9001-push-fix', '--json').stdout || '{}');
const fresh = () => { const db = join(mkdtempSync(join(tmpdir(), 'ab-unstamped-')), 'board.db'); open(db).close(); return db; };

test('a push card for an unstamped commit is refused with a structured error, exit 2, and nothing is written', () => {
  const db = fresh();
  const r = run(db, 'raise', '--bot', 'Engineer', card('aaaaaaa1'));
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /NOT POSTED: commit aaaaaaa1 isn't stamped; run the local checks first/);
  assert.doesNotMatch(r.stderr, /^POSTED/m);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.exit, 2);
  assert.equal(out.error.code, 'unstamped_commit');
  assert.equal(out.error.field, 'sha');
  const board = open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  assert.deepEqual(board ? JSON.parse(board.json).decisions ?? [] : [], []);
  // The refusal depends on the stamp, not the payload: after the stamp the very same payload posts (not an identical_resubmit).
  assert.equal(run(db, 'stamp', '#9001', 'aaaaaaa1').status, 0);
  const again = run(db, 'raise', '--bot', 'Engineer', card('aaaaaaa1'));
  assert.equal(again.status, 0, again.stderr);
});

test('a commit that is not the stamped one is refused too, --check agrees, and the stamped commit posts', () => {
  const db = fresh();
  assert.equal(run(db, 'stamp', '#9001', 'aaaaaaa1').status, 0);
  const r = run(db, 'raise', '--bot', 'Engineer', card('bbbbbbb2'));
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /commit bbbbbbb2 isn't stamped \(Stamped SHA moved to aaaaaaa1\)/);
  assert.equal(JSON.parse(r.stdout).error.code, 'unstamped_commit');
  const check = run(db, 'raise', '--check', '--bot', 'Engineer', card('bbbbbbb2'));
  assert.equal(check.status, 1);
  assert.equal(JSON.parse(check.stdout).errors[0].code, 'unstamped_commit');
  const ok = run(db, 'raise', '--bot', 'Engineer', card('aaaaaaa1'));
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /^POSTED card engineer-pr-9001-push-fix/m);
  assert.equal(cardsOnBoard(db).status, 'open');
});

test('ab build push is retired (push_card_retired); a card that is not a push card needs no stamp', () => {
  const db = fresh();
  const built = spawnSync(process.execPath, ['bin/ab.mjs', 'build', 'push', '--bot', 'Engineer', '--pr', '9001', '--sha', 'ccccccc3', '--raise'], {
    env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_NO_FORWARD: '1', AB_FILE: '' }, encoding: 'utf8',
    input: JSON.stringify({ title: 'Push the widget sizing fix', context: 'The demo widget is too large on small screens because it never shrinks below its default width.', question: 'Push commit ccccccc3 to the widget branch?' }),
  });
  assert.notEqual(built.status, 0);
  assert.match(built.stderr + built.stdout, /push_card_retired/);
  const plain = JSON.parse(card('aaaaaaa1'));
  Object.assign(plain, { id: 'engineer-pr-9001-sizing-question', title: 'Which widget width do you want', question: 'Which width should the demo widget use on small screens?', options: [{ id: 'a', label: 'Narrow' }, { id: 'b', label: 'Wide' }] });
  delete plain.sha;
  assert.equal(run(db, 'raise', '--bot', 'Engineer', JSON.stringify(plain)).status, 0);
});

// qa-pr-2562-drafts (QA, teammate PR #2562, unstamped dab7891fd) was refused as unstamped_commit on Dec 24 2026 1:06 PM ET because its wording read
// as a push card. A QA drafts / review card is about reviewing a PR, never a push, so no push rule applies; a real Engineer push card is still refused.
test('a QA drafts card that says "push" on an unstamped commit posts; an Engineer push card on the same sha is still refused', () => {
  const db = fresh();
  const drafts = JSON.stringify({
    id: 'qa-pr-9002-drafts', title: 'Drafted comments on #9002 after the latest push',
    context: 'The teammate pushed new commits to the widget branch, and the review comments drafted for the PR are ready to look over.',
    question: 'Look over the drafted review of PR #9002 at the pushed commit dddddd4?', what_happens_after: 'You read the drafts in the review page and decide.',
    options: [{ id: 'look', label: "I'll look them over" }, { id: 'not-yet', label: 'Not yet' }], priority: 'medium', group: '#9002',
    card_ref: 'https://github.com/ROWSHR/rows-backend/pull/9002', sha: 'dddddd4',
  });
  const r = run(db, 'raise', '--bot', 'QA', drafts);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.doesNotMatch(r.stderr + r.stdout, /unstamped_commit/);
  const eng = run(db, 'raise', '--bot', 'Engineer', card('dddddd4'));
  assert.equal(eng.status, 2, eng.stderr);
  assert.equal(JSON.parse(eng.stdout).error.code, 'unstamped_commit');
});
