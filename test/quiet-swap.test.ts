import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { applyQuietSwap, quietSwapBody, quietSwapText } from '../src/quiet-swap.ts';
import { slimPayload } from '../src/context.ts';
import { lintRaise } from '../src/raise-core.ts';
import { abEnv, PRC_SHOWS } from './helpers.ts';

const LONG = [
  '`EmployeePosition` has an observer, so this `update()` runs its side effects, and the other `$secondaryPosition` changes in this file use `updateQuietly()` (lines 261, 1233, 1246). What do you think about `updateQuietly()` here too?',
  '',
  '```suggestion',
  "        $secondaryPosition->updateQuietly(['company_position_id' => CompanyPosition::factory()->createQuietly([",
  '```',
].join('\n');
const TRIMMED = ['`updateQuietly()`', '', '```suggestion', "        $secondaryPosition->updateQuietly(['company_position_id' => CompanyPosition::factory()->createQuietly([", '```'].join('\n');

test('a long quiet-swap body is cut to the method name and the suggestion block', () => {
  assert.equal(quietSwapBody(LONG), TRIMMED);
  assert.equal(quietSwapBody(TRIMMED), TRIMMED);
});

test('the method comes from the swapped call, not the first Quietly in the suggestion', () => {
  const body = 'This `save()` fires the observer; `saveQuietly()` skips it.\n\n```suggestion\n$a->createQuietly([]);\n$b->saveQuietly();\n```';
  assert.match(quietSwapBody(body)!, /^`saveQuietly\(\)`\n\n```suggestion/);
});

test('a short body with no suggestion block becomes just the method', () => {
  assert.equal(quietSwapBody('Use `deleteQuietly()` here, the observer would send an email.'), '`deleteQuietly()`');
});

test('applyQuietSwap also shortens the title', () => {
  const c = { title: 'A test uses `update()` on `EmployeePosition`, which has an observer', body: LONG };
  assert.equal(applyQuietSwap(c), true);
  assert.equal(c.title, 'Use `updateQuietly()`');
  assert.equal(c.body, TRIMMED);
});

test('comments that are not quiet swaps stay unchanged', () => {
  const plain = 'This guard misses the pending case. What do you think about checking it once in the service?\n\n```suggestion\n$x->update([]);\n```';
  const existing = 'The code here calls `saveQuietly()` already; what about the lock?\n\n```suggestion\n$row->lockForUpdate()->first();\n```';
  const manyBlocks = 'Use `saveQuietly()`.\n\n```suggestion\n$a->saveQuietly();\n```\n\nand\n\n```suggestion\n$b->saveQuietly();\n```';
  const longNoBlock = `Use \`saveQuietly()\` ${'x'.repeat(800)}`;
  for (const body of [plain, existing, manyBlocks, longNoBlock]) {
    assert.equal(quietSwapBody(body), null);
    assert.equal(quietSwapText(body), body);
    const c = { title: 'Keep me', body };
    assert.equal(applyQuietSwap(c), false);
    assert.deepEqual(c, { title: 'Keep me', body });
  }
});

test('the review.answer payload sent to the bot carries the trimmed body', () => {
  const sent = slimPayload({ event: 'review.answer', decision_id: 'd1', body: LONG, path: 'a.php', ignored: 1 }, 'QA');
  assert.equal(sent.body, TRIMMED);
  const other = slimPayload({ event: 'review.answer', decision_id: 'd1', body: 'Keep this.' }, 'QA');
  assert.equal(other.body, 'Keep this.');
});

const abRun = (dbPath: string, input: string, ...args: string[]) =>
  execFileSync(process.execPath, ['bin/ab.mjs', ...args], { input, env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' });

test('ab reviews stores a quiet-swap comment trimmed and leaves the others alone', () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-quiet-')), 'board.db');
  open(dbPath).close();
  const review = {
    repo: 'app', pr: 7, verdict: '1 low', comments: [
      { id: 'c1', severity: 'low', title: 'A test uses `update()` on `EmployeePosition`', path: 'tests/a.php', line: 833, context: 'Story for Eric.', body: LONG, status: 'pending' },
      { id: 'c2', severity: 'low', title: 'Keep the title', path: 'app/b.php', line: 4, context: 'Story for Eric.', body: 'This misses a null check. What do you think about guarding it?', status: 'pending' },
    ],
  };
  abRun(dbPath, JSON.stringify([review]), 'reviews', '-');
  const row = open(dbPath).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string };
  const [c1, c2] = JSON.parse(row.json).reviews[0].comments;
  assert.equal(c1.body, TRIMMED);
  assert.equal(c1.title, 'Use `updateQuietly()`');
  assert.equal(c2.body, review.comments[1].body);
  assert.equal(c2.title, 'Keep the title');
});


// Eric t1315u (Dec 13 2026 4:01 PM ET): the trim cut Engineer's #2446 Bugbot reply to "`updateOrCreateQuietly()`". QA only.
const REPLY = 'Good catch. Switched it to `updateOrCreateQuietly()` in {commit}, so the setup no longer fires the `PayClassification` observers.';
const replyCard = (raised_by: string, id: string) => ({
  id, raised_by, title: 'Bugbot: test setup should write quietly', group: '#2446', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2446',
  priority: 'medium', context: 'Bugbot says one test helper line fires observers. Every other row in that helper is made quietly.' + PRC_SHOWS,
  question: 'Switch the test helper to updateOrCreateQuietly?',
  what_happens_after: 'If you pick "Fix it, push, then reply": I make the change, push, and reply. If you pick "Leave it, reply only": I reply only.',
  options: [{ id: 'fix', label: 'Fix it, push, then reply' }, { id: 'leave', label: 'Leave it, reply only' }],
  answers_comment: { author: 'cursor[bot]', pr: 2446, repo: 'ROWSHR/rows-backend', path: 'tests/Unit/EmployeePositionRateTest.php', line: 665,
    url: 'https://github.com/ROWSHR/rows-backend/pull/2446#discussion_r4904996634', body: 'Test setup should use updateOrCreateQuietly.' },
  post_text: REPLY,
});

test("a raise leaves Engineer's (or any non-QA bot's) reply text alone", () => {
  for (const [bot, id] of [['Engineer', 'engineer-prc-2446-4904996634'], ['Grok Bot', 'grok-x-2446'], ['Planner', 'planner-x-2446']]) {
    const d: Record<string, unknown> = replyCard(bot, id);
    assert.equal(lintRaise(d, 'raise'), null);
    assert.equal(d.post_text, REPLY, bot);
  }
});

test("a raise with no raised_by takes the author from the id, so an engineer- card is not trimmed", () => {
  const d: Record<string, unknown> = replyCard('Engineer', 'engineer-prc-2446-4904996634');
  delete d.raised_by;
  assert.equal(lintRaise(d, 'raise'), null);
  assert.equal(d.post_text, REPLY);
});

test("a QA raise still gets the quiet-swap trim", () => {
  const d: Record<string, unknown> = replyCard('QA', 'qa-prc-2446-4904996634');
  assert.equal(lintRaise(d, 'raise'), null);
  assert.equal(d.post_text, '`updateOrCreateQuietly()`');
});

test("the review.answer payload to a non-QA bot keeps the drafted body", () => {
  assert.equal(slimPayload({ event: 'review.answer', decision_id: 'd1', body: LONG }, 'Engineer').body, LONG);
});

