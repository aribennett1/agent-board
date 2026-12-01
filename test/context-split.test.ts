import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PARA_MAX, paragraphError, splitLongParagraphs } from '../src/raise-core.ts';

const long = 'The time off screen shows each accrual policy with its balance. '.repeat(5).trim();

test('an over-long context paragraph is split at sentence ends, not refused', () => {
  assert.ok(long.length > PARA_MAX);
  const out = splitLongParagraphs(long);
  assert.equal(paragraphError(out, 'context'), null);
  assert.equal(out.replace(/\n\n/g, ' '), long);
});

test('short paragraphs, bullets and one long sentence are left alone', () => {
  assert.equal(splitLongParagraphs('Short one. Another.'), 'Short one. Another.');
  const bullets = '- ' + long;
  assert.equal(splitLongParagraphs(bullets), bullets);
  const one = 'word '.repeat(80).trim();
  assert.equal(splitLongParagraphs(one), one);
});
