// Synthetic only (Eric, Dec 10 2026): the same bot must not ask the same PR/ticket question under a new card id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { duplicateQuestion, similarity, SAME_QUESTION } from '../src/duplicate-question.ts';
import { abEnv } from './helpers.ts';

const base = (extra: Record<string, unknown> = {}) => ({
  id: 'engineer-pr-9002-dup-a',
  raised_by: 'Engineer',
  group: '#9002',
  question: 'Should the nightly vendor sync retry failed pages three times or five times before skipping?',
  what_happens_after: 'Engineer sets the retry count and pushes.',
  ...extra,
});

test('similarity ignores stop words; same question scores at or above SAME_QUESTION', () => {
  const a = 'Should the nightly vendor sync retry failed pages three times or five times before skipping?';
  const b = 'Should the nightly vendor sync retry failed pages three times or five times before skipping the page?';
  assert.ok(similarity(a, b) >= SAME_QUESTION);
  assert.equal(duplicateQuestion([base()], base({ id: 'engineer-pr-9002-dup-b' }), 'Engineer')?.state, 'open');
});

test('duplicate_question: different group, repeat_of, statement, or superseded cards are ignored', () => {
  assert.equal(duplicateQuestion([base()], base({ id: 'x', group: '#9003' }), 'Engineer'), null);
  assert.equal(duplicateQuestion([base()], base({ id: 'x', repeat_of: 'engineer-pr-9002-dup-a' }), 'Engineer'), null);
  assert.equal(duplicateQuestion([base({ kind: 'statement' })], base({ id: 'x' }), 'Engineer'), null);
  assert.equal(duplicateQuestion([base({ superseded_by: 'y' })], base({ id: 'x' }), 'Engineer'), null);
});

test('ab raise refuses a duplicate question with exit 4 and structured duplicate_question', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'dup-q-')), 'board.db');
  open(db).close();
  const env = { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '', AGENT_BOT: 'Engineer' };
  const card = (id: string) => JSON.stringify({
    id,
    title: 'Vendor sync retries',
    group: '#9002',
    link: 'https://github.com/ROWSHR/rows-backend/pull/9002',
    priority: 'medium',
    context: 'The nightly vendor sync stops after one failed page.',
    question: 'Should the nightly vendor sync retry failed pages three times or five times before skipping?',
    what_happens_after: 'Engineer sets the retry count and pushes.',
    options: [{ id: 'three', label: 'Three times' }, { id: 'five', label: 'Five times' }],
    tier: 'decision',
    estimate: '1 min',
    glance: { asking: 'Pick retries', outcomes: [{ id: 'three', happens: 'Three retries' }, { id: 'five', happens: 'Five retries' }] },
  });
  const first = spawnSync(process.execPath, ['bin/ab.mjs', 'raise', '--bot', 'Engineer', card('engineer-pr-9002-open')], { env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  const dup = spawnSync(process.execPath, ['bin/ab.mjs', 'raise', '--bot', 'Engineer', card('engineer-pr-9002-new-id')], { env, encoding: 'utf8' });
  assert.equal(dup.status, 4, dup.stderr);
  const j = JSON.parse(dup.stdout.trim().split('\n').pop()!);
  assert.equal(j.error.code, 'duplicate_question');
  assert.equal(j.error.class, 'terminal');
});
// Engineer's undo-pass for a new commit on #2025 was refused against Eric's earlier pass on the old commit (Dec 10 2026).
test('duplicate_question: an undo-pass card is its own question for another commit or another flagged line, and a repeat only for the same commit and hunks', () => {
  const hunk = { path: 'tests/Unit/LockOrderTest.php', lines: '-3,1 +3,2', sample_lines: ['- use Illuminate\\Support\\Facades\\DB;'] };
  const undo = (extra: Record<string, unknown> = {}) => base({
    id: 'engineer-pr-9002-undo-pass', kind: 'undo_pass', question: 'Pass the flagged undo lines once and push this commit?', sha: '2e23b8a24', undo_pass: { pr: 9002, hunks: [hunk] }, ...extra,
  });
  const old = undo({ answer: { answer: 'pass-once-and-push' } });
  assert.equal(duplicateQuestion([old], undo({ id: 'engineer-pr-9002-undo-pass-2', sha: 'b9b5cefd89c5b476b157a4b69f4603a5f27bb27d' }), 'Engineer'), null, 'another commit');
  assert.equal(duplicateQuestion([old], undo({ id: 'engineer-pr-9002-undo-pass-2', undo_pass: { pr: 9002, hunks: [hunk, { ...hunk, lines: '-9,1 +9,1' }] } }), 'Engineer'), null, 'another flagged line');
  assert.equal(duplicateQuestion([old], undo({ id: 'engineer-pr-9002-undo-pass-2', sha: '2e23b8a24f00d' }), 'Engineer')?.state, 'answered', 'same commit, same hunks');
  assert.equal(duplicateQuestion([old], base({ id: 'x', question: old.question }), 'Engineer'), null, 'a plain card never repeats an undo pass');
});
