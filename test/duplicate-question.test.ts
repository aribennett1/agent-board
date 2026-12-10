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