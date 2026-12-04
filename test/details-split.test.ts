import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PARA_MAX, splitLongDetails, textBlockProblems } from '../src/raise-core.ts';

const long = 'The bank number check runs on the company only. '.repeat(8).trim();

test('over-long details list item splits into several items at sentence ends', () => {
  const out = splitLongDetails([{ label: 'Why', items: [long, 'short'] }]);
  const items = out[0].items;
  assert.ok(items.length > 2);
  assert.ok(items.every((i: string) => i.length <= PARA_MAX));
  assert.equal(items[items.length - 1], 'short');
  assert.deepEqual(textBlockProblems({ details: out }), []);
});

test('over-long details string entry splits into several entries', () => {
  const out = splitLongDetails([long]);
  assert.ok(out.length > 1);
  assert.ok(out.every((i: string) => i.length <= PARA_MAX));
});

test('short entries stay as they are', () => {
  assert.deepEqual(splitLongDetails(['a b c', { label: 'x', items: ['y'] }]), ['a b c', { label: 'x', items: ['y'] }]);
});

test('multi-line details string splits its over-long paragraph instead of being refused', () => {
  const out = splitLongDetails(['Intro line\n' + long]);
  assert.equal(out.length, 1);
  assert.deepEqual(textBlockProblems({ details: out }), []);
});
