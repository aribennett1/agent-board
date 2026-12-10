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

test('short paragraphs and one long sentence are left alone', () => {
  assert.equal(splitLongParagraphs('Short one. Another.'), 'Short one. Another.');
  assert.equal(splitLongParagraphs('Intro:\n- a\n- b'), 'Intro:\n- a\n- b');
  const one = 'word '.repeat(80).trim();
  assert.equal(splitLongParagraphs(one), one);
});

test('an over-long bullet becomes several bullets at sentence ends', () => {
  const out = splitLongParagraphs('- ' + long);
  assert.equal(paragraphError(out, 'text'), null);
  assert.ok(out.split('\n').every((l) => l.startsWith('- ')));
});

test('a lead-in line glued to bullets is split from them so neither is one long paragraph', () => {
  const block = 'Pushed the fix for the accrual cap and reran the checks on the branch. ' + 'Here is what changed:\n' + Array.from({ length: 4 }, (_, i) => '- Item ' + i + ' changed the balance math for carryover rows').join('\n');
  assert.ok(block.length > PARA_MAX);
  assert.ok(paragraphError(block, 'text'));
  const out = splitLongParagraphs(block);
  assert.equal(paragraphError(out, 'text'), null);
  assert.match(out, /changed:\n\n- Item 0/);
});

test('an indented continuation line is joined to its bullet', () => {
  const out = splitLongParagraphs('Lead in line here.\n- ' + long.slice(0, 200) + '\n  ' + long.slice(200));
  assert.equal(paragraphError(out, 'text'), null);
});

test('a sentence that ends inside a closing quote or bracket still splits (Engineer say refused, Dec 2 2026)', () => {
  const q = 'The new 422 test on the time off request endpoint now also checks the exact error message the user sees, which is "You cannot request time off for a past date." ' + 'It is committed locally as 77cdbb6d0, and it goes out with the next push of that PR along with the other test cleanups from this morning.';
  assert.ok(q.length > PARA_MAX);
  const out = splitLongParagraphs(q);
  assert.equal(paragraphError(out, 'text'), null);
  assert.equal(out.replace(/\n\n/g, ' '), q);
  const p = 'Balances now round down for hourly policies (see the accrual cap notes.) '.repeat(4).trim();
  assert.equal(paragraphError(splitLongParagraphs(p), 'text'), null);
});

test("a sentence that starts lowercase still splits an over-long paragraph (QA say, Dec 2 2026 11:11 AM ET)", () => {
  const t = "[#1988](https://github.com/ROWSHR/rows-backend/pull/1988) at 224c7f5f (rechecked by QA this afternoon after the dev merge landed): the only new commit is a merge from dev, with no conflict hunks in the PR's files. c1 and c2 were already fixed (one migration adding the pickup method, and a precise type on list()), and those threads were already resolved. No new findings and no open threads.";
  const out = splitLongParagraphs(t);
  assert.equal(paragraphError(out, "text"), null);
  assert.ok(out.includes("files.\n\nc1 and c2"));
});

test('one over-long sentence is split at its clause breaks, not refused (Engineer build refusal on engineer-prc-2103-4877739889, Dec 10 2026)', () => {
  const s = 'The reviewer asked whether the accrual job should skip archived policies; it already does, because the query filters on the active flag before any balance math runs — so the only change here is a test that pins that behavior: a policy archived mid-period keeps its old balance and gets no new hours after the archive date, matching what payroll expects';
  assert.ok(s.length > PARA_MAX);
  assert.ok(paragraphError(s, 'context'));
  const out = splitLongParagraphs(s);
  assert.equal(paragraphError(out, 'context'), null);
  assert.equal(out.replace(/\n\n/g, ' '), s);
});

test('clause breaks inside code, links and brackets are not used', () => {
  const s = 'Ran `a; b: c` and read [the doc: part one](https://x.dev/a:b) (see note: here; there) ' + 'and more words here '.repeat(14).trim();
  assert.ok(s.length > PARA_MAX);
  assert.equal(splitLongParagraphs(s), s);
});
