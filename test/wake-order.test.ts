import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACT_HEADER, wakeOrder, withWake, type WakeItem } from '../src/wake-kind.ts';

// An act wake lists Eric's answers and merge conflicts first, then the rest, then CI. Synthetic items only.

const item = (key: string, kind: string): WakeItem => ({ key, kind, ref: `${key} – ${kind}`, link: null });
const ci = item('ci:rows-backend#9001', 'ci_result');
const check = item('chk:rows-backend/9002:Tests', 'check');
const conflict = item('blk:rows-backend/9003:conflict:abc', 'conflict');
const answer = item('decision:c1', 'answer');
const note = item('pr:rows-backend/9004', 'note');
const comment = item('prc:rows-backend/9005:31', 'comment');

test('answers and notes first, then conflicts, then other items, then CI, each group in the order it arrived', () => {
  const second = item('decision:c2', 'answer');
  const order = wakeOrder([ci, check, comment, conflict, second, note, answer]).map((i) => i.key);
  assert.deepEqual(order, [second.key, note.key, answer.key, conflict.key, comment.key, ci.key, check.key]);
});

test('the header lines and the structured items follow the same order, and wake text applied twice changes nothing', () => {
  const w = withWake({ event: 'board.nudge', instruction: 'Go.' }, 'act', [ci, conflict, answer]);
  const lines = w.instruction.split('\n').filter((l) => l.startsWith('- '));
  assert.deepEqual(lines, [`- ${answer.ref}`, `- ${conflict.ref}`, `- ${ci.ref}`]);
  assert.deepEqual((w as any).items.map((i: WakeItem) => i.key), [answer.key, conflict.key, ci.key]);
  assert.ok(w.instruction.startsWith(`${ACT_HEADER}\n- ${answer.ref}`));
  assert.deepEqual(withWake(w, 'act', [ci, conflict, answer]), w);
});

test('an fyi wake and a single item keep their shape', () => {
  assert.deepEqual(wakeOrder([]), []);
  assert.deepEqual(wakeOrder([ci]), [ci]);
  assert.ok(withWake({ event: 'slack.sent', instruction: 'Done.' }, 'fyi', [ci, answer]).instruction.includes(`- ${answer.ref}\n- ${ci.ref}`));
});
