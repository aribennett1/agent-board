import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstSentence, noticeTitle, bodyAfterTitle, isCompleteTitle, MAX_VISIBLE } from '../src/first-sentence.ts';

const SARA = "Sara Golub answered the ATS hire question on [#2122](https://github.com/ROWSHR/rows-backend/pull/2122): yes, someone who already holds that position can't be marked hired.";

test('the first sentence is returned in full when it fits, links kept', () => {
  const t = 'Merged [#7](https://github.com/o/r/pull/7) today. More detail follows.';
  assert.equal(firstSentence(t), 'Merged [#7](https://github.com/o/r/pull/7) today.');
  assert.equal(noticeTitle(t), 'Merged [#7](https://github.com/o/r/pull/7) today.');
  assert.equal(noticeTitle('First line\nsecond line'), 'First line');
});

test('a first sentence over the cap gives no title, never an ellipsis cut', () => {
  assert.ok(firstSentence(SARA).length > MAX_VISIBLE);
  assert.equal(noticeTitle(SARA), '');
  assert.equal(noticeTitle('word '.repeat(40).trim() + '.'), '');
});

test('an explicit title wins; an unusable one is not used', () => {
  assert.equal(noticeTitle(SARA, 'Short complete line'), 'Short complete line');
  assert.equal(noticeTitle(SARA, 'x '.repeat(80)), '');
});

test('bodyAfterTitle: remainder, empty for one sentence, full text for legacy or unrelated titles', () => {
  assert.equal(bodyAfterTitle('All done. Next step is review.', 'All done.'), 'Next step is review.');
  assert.equal(bodyAfterTitle('All done.', 'All done.'), '');
  const cut = 'Sara Golub answered the ATS hire question on [#2122](https://github.com/ROWSHR/rows-backend/pull/2122): yes, someone who already holds that position…';
  assert.equal(bodyAfterTitle(SARA, cut), SARA);
  assert.equal(bodyAfterTitle(SARA, null), SARA);
  assert.equal(bodyAfterTitle('Something else entirely.', 'Short line'), 'Something else entirely.');
  assert.ok(!bodyAfterTitle(SARA, cut).startsWith('…'));
  assert.equal(isCompleteTitle(cut), false);
  assert.equal(isCompleteTitle('All done.'), true);
});

test('firstSentence and bodyAfterTitle do not throw on missing text', () => {
  assert.equal(firstSentence(undefined), '');
  assert.equal(firstSentence(null), '');
  assert.equal(bodyAfterTitle(undefined, 'All done.'), '');
  assert.equal(bodyAfterTitle(null, null), '');
});
