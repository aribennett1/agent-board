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

// The unit cases stand in for cardStillOpen with the plain answer check; the ab cases below use the real one.
const stillOpen = (c: Record<string, unknown>) => !c.answer;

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
  assert.equal(duplicateQuestion([base()], base({ id: 'engineer-pr-9002-dup-b' }), 'Engineer', stillOpen)?.state, 'open');
});

test('duplicate_question: different group, repeat_of, statement, or superseded cards are ignored', () => {
  assert.equal(duplicateQuestion([base()], base({ id: 'x', group: '#9003' }), 'Engineer', stillOpen), null);
  assert.equal(duplicateQuestion([base()], base({ id: 'x', repeat_of: 'engineer-pr-9002-dup-a' }), 'Engineer', stillOpen), null);
  assert.equal(duplicateQuestion([base({ kind: 'statement' })], base({ id: 'x' }), 'Engineer', stillOpen), null);
  assert.equal(duplicateQuestion([base({ superseded_by: 'y' })], base({ id: 'x' }), 'Engineer', stillOpen), null);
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
  assert.equal(duplicateQuestion([old], undo({ id: 'engineer-pr-9002-undo-pass-2', sha: 'b9b5cefd89c5b476b157a4b69f4603a5f27bb27d' }), 'Engineer', stillOpen), null, 'another commit');
  assert.equal(duplicateQuestion([old], undo({ id: 'engineer-pr-9002-undo-pass-2', undo_pass: { pr: 9002, hunks: [hunk, { ...hunk, lines: '-9,1 +9,1' }] } }), 'Engineer', stillOpen), null, 'another flagged line');
  assert.equal(duplicateQuestion([undo()], undo({ id: 'engineer-pr-9002-undo-pass-2', sha: '2e23b8a24f00d' }), 'Engineer', stillOpen)?.state, 'open', 'same commit, same hunks, still open');
  assert.equal(duplicateQuestion([old], undo({ id: 'engineer-pr-9002-undo-pass-2', sha: '2e23b8a24f00d' }), 'Engineer', stillOpen), null, 'an answered card does not block a new one');
  assert.equal(duplicateQuestion([old], base({ id: 'x', question: old.question }), 'Engineer', stillOpen), null, 'a plain card never repeats an undo pass');
});

// Engineer's ab reply --question handed Eric a GitHub reply with made-up "Post the reply only" buttons (#2360, Dec 14 2026 2:42 PM ET).
test('ab reply --question --post-text refuses an option that starts with Post, and accepts options that are not about posting', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'reply-post-')), 'board.db');
  open(db).close();
  const env = { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '', AGENT_BOT: 'Engineer' };
  const raise = spawnSync(process.execPath, ['bin/ab.mjs', 'raise', '--bot', 'Engineer', JSON.stringify({
    id: 'engineer-pr-9002-reply-q', title: 'Vendor sync retries', group: '#9002', link: 'https://github.com/ROWSHR/rows-backend/pull/9002', priority: 'medium',
    context: 'The nightly vendor sync stops after one failed page.', question: 'Should the nightly vendor sync retry failed pages three times or five times before skipping?',
    what_happens_after: 'Engineer sets the retry count and pushes.', options: [{ id: 'three', label: 'Three times' }, { id: 'five', label: 'Five times' }], tier: 'decision', estimate: '1 min',
    glance: { asking: 'Pick retries', outcomes: [{ id: 'three', happens: 'Three retries' }, { id: 'five', happens: 'Five retries' }] },
  })], { env, encoding: 'utf8' });
  assert.equal(raise.status, 0, raise.stderr);
  const ac = JSON.stringify({ author: 'zedatrix', pr: 9002, url: 'https://github.com/ROWSHR/rows-backend/pull/9002#discussion_r1', body: 'Why?' });
  const reply = (...opts: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', 'reply', 'engineer-pr-9002-reply-q', 'Rewrote the reply.', '--bot', 'Engineer', '--status', 'waiting:eric',
    '--question', 'Post the rewritten reply on #9002?', '--context', 'The reply explains the choice.', '--answers-comment', ac, '--post-text', 'This is intended.', ...opts.flatMap((o) => ['--option', o])], { env, encoding: 'utf8' });
  const bad = reply('Post the reply only', 'Hold for now');
  assert.equal(bad.status, 2, bad.stdout + bad.stderr);
  assert.match(bad.stdout + bad.stderr, /post-text plus --answers-comment only/);
  const ok = reply('Hold for now', 'Change the reply');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
});

// Engineer's -v3 rebuild of engineer-prc-2360-4918644217 was refused as duplicate_question while Home treated the old card as answered (Dec 14 2026).
test('duplicate_question: an answered card (every review finding answered, as Home sees it) does not block a new card; an open one still does', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'dup-answered-')), 'board.db');
  open(db).close();
  const env = { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '', AGENT_BOT: 'Engineer' };
  const card = (id: string) => JSON.stringify({
    id, title: 'Vendor sync retries', group: '#9002', link: 'https://github.com/ROWSHR/rows-backend/pull/9002', priority: 'medium',
    context: 'The nightly vendor sync stops after one failed page.', question: 'Should the nightly vendor sync retry failed pages three times or five times before skipping?',
    what_happens_after: 'Engineer sets the retry count and pushes.', options: [{ id: 'three', label: 'Three times' }, { id: 'five', label: 'Five times' }], tier: 'decision', estimate: '1 min',
    glance: { asking: 'Pick retries', outcomes: [{ id: 'three', happens: 'Three retries' }, { id: 'five', happens: 'Five retries' }] },
  });
  const ab = (...a: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...a], { env, encoding: 'utf8' });
  assert.equal(ab('raise', '--bot', 'Engineer', card('engineer-pr-9002-first')).status, 0);
  const dupOpen = ab('raise', '--bot', 'Engineer', card('engineer-pr-9002-second'));
  assert.equal(dupOpen.status, 4, dupOpen.stdout + dupOpen.stderr);
  // Eric answers it.
  const conn = open(db);
  const row = conn.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string };
  const b = JSON.parse(row.json);
  b.decisions.find((d: Record<string, unknown>) => d.id === 'engineer-pr-9002-first').answer = { answer: 'three', answer_label: 'Three times', answered_by: 'app', answered_at: new Date().toISOString() };
  conn.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b));
  conn.close();
  const again = ab('raise', '--bot', 'Engineer', card('engineer-pr-9002-v3'));
  assert.equal(again.status, 0, again.stdout + again.stderr);
});

test('duplicate_question: a review card whose every finding Eric answered (settled on Home, no card answer) does not block a rebuilt card', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'dup-settled-')), 'board.db');
  const conn = open(db);
  const review = {
    id: 'engineer-prc-9360-4918644217', title: 'Reply to Cally on one geofence issue per line', raised_by: 'Engineer', group: '#9360', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/9360',
    question: 'Post the reply to Cally on the geofence issue thread in #9360?', what_happens_after: 'Post sends the comments.', options: [], priority: 'medium',
    context: 'Cally says the ticket wants one issue per punch.\n\n> the ticket still says each outside punch gets its own issue\n\nToday: one issue per line.\n\nProposed: keep one issue per line and reply.',
    post_comments: [{ n: 1, label: '#1 Reply to Cally', path: 'app/X.php', line: 473, in_reply_to: 4918644217, body: 'This is a backend detail.', context: 'The PR adds per-punch flags; dev keys one issue per shift line.', answered: { at: '2026-12-14T19:55:39.808Z', action: 'post' } }],
    created_at: '2026-12-14T19:09:18.027Z',
  };
  conn.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [review] }));
  conn.close();
  const env = { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '', AGENT_BOT: 'Engineer' };
  const r = spawnSync(process.execPath, ['bin/ab.mjs', 'raise', '--bot', 'Engineer', JSON.stringify({ ...review, id: 'engineer-prc-9360-4918644217-v3', post_comments: [{ ...review.post_comments[0], answered: undefined }] })], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
