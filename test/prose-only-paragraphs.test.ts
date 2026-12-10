import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitLongDetails, textBlockProblems, paragraphError } from '../src/raise-core.ts';

const fence = '```php\n' + Array.from({ length: 10 }, (_, i) => `$query->whereHas('relation${i}', $callbackNumber${i});`).join('\n') + '\n```';
const row = (i: number) => `| Row ${i}: employee with unread SMS only. | shown before the change. | hidden after this PR. |`;
const table = ['| Case | Before | This PR |', '|---|---|---|', ...Array.from({ length: 7 }, (_, i) => row(i))].join('\n');

test('a long code fence is not a long paragraph, alone or glued to its lead-in by one newline', () => {
  assert.ok(fence.length > 400);
  assert.deepEqual(textBlockProblems({ details: splitLongDetails([fence]) }), []);
  assert.deepEqual(textBlockProblems({ details: splitLongDetails(['OR fix, put the branch back:\n' + fence + '\nPlus the tests.']) }), []);
});

test('a long markdown table is not a long paragraph and its rows are never joined', () => {
  assert.ok(table.length > 600);
  const out = splitLongDetails(['Both switches on:\n' + table]);
  assert.deepEqual(textBlockProblems({ details: out }), []);
  assert.ok(out.join('\n').includes(table), 'table rows kept as written');
});

test('long prose next to a fence or table is still refused or split', () => {
  const long = Array.from({ length: 16 }, (_, i) => `word${i} and more words`).join(', ');
  assert.ok(paragraphError(long + '\n' + fence, 'd'));
  assert.ok(paragraphError(table + '\n\n' + long, 'd'));
});
