import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relocateAnchor } from '../src/anchor-relocate.ts';

const A = 'const total = price * qty;', B = 'return applyTax(total);';
const file = (...l: string[]) => l.join('\n');
const r = (oldText: string, newText: string, start: number, end = start) => relocateAnchor({ oldText, newText, start, end });

test('same range, ignoring trailing whitespace only', () => {
  assert.deepEqual(r(file('x', A, B), file('x', A + '  ', B), 2, 3), { kind: 'same' });
  assert.equal(r(file('x', A), file('x', ' ' + A), 2).kind, 'changed'); // leading whitespace is exact
});
test('moved: one occurrence', () => {
  assert.deepEqual(r(file('x', A, B), file('a', 'b', 'c', A, B), 2, 3), { kind: 'moved', start: 4, end: 5 });
});
test('several occurrences: strictly nearest wins, a tie is changed', () => {
  const n = file('a', A, 'b', 'c', 'd', A, 'e');
  assert.deepEqual(r(file('x', 'y', 'z', 'w', A), n, 5), { kind: 'moved', start: 6, end: 6 });
  assert.deepEqual(r(file('x', 'y', A), file('a', A, 'b', 'c', 'd', A), 3), { kind: 'moved', start: 2, end: 2 }); // 1 away vs 3 away
});
test('equal distance is changed', () => {
  assert.equal(r(file('x', 'y', 'z', A), file(A, 'q', 'r', 's', 't', 'u', A), 4).kind, 'changed'); // hits 1 and 7: 3 and 3
});
test('not found, too weak, blank and out of bounds are changed', () => {
  assert.equal(r(file(A), file('other'), 1).kind, 'changed');
  assert.equal(r(file('}', '}'), file('}', '}', '}'), 1, 2).kind, 'changed');
  assert.equal(r(file('', '  ', 'x'), file('', '  '), 1, 2).kind, 'changed');
  assert.equal(r(file(A), file(A), 5).kind, 'changed');
  assert.equal(r(file(A), file(A), 0).kind, 'changed');
});
