import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemKey, itemState, splitNoteBody, type NotePart } from '../ui/src/noteItems.ts';

// Splitting a Notes-tab note into sub-cards (GB-335) and the stable item key its flag/collapse state is saved under.
// Fixtures are synthetic, shaped like the weekly pods prep notes: no real ticket, person or PR data.

const items = (parts: NotePart[]) => parts.flatMap((p) => (p.kind === 'item' ? [p.item] : []));

const PODS = [
  'Updated Dec 29. 2 tickets, newest activity first.',
  '',
  '- **Hourly pay under one company**',
  '  - **What it is:** one paying company per hourly employee.',
  '  - On Dec 25 Noah linked a follow-up ([ROWS-9506](https://x/9506)). The screen side is [ROWS-9811](https://x/9811).',
  '  - Links: [ROWS-9810](https://x/9810) · [PR #1](https://x/pr/1)',
  '- **Withholding end dates**',
  '  - Related to [ROWS-9506](https://x/9506) as well.',
  '',
  '  - Second paragraph of the item.',
  '  - Links: [ROWS-9229](https://x/9229) · [ROWS-9266](https://x/9266)',
].join('\n');

test('a pods note: intro above, one item per top-level bullet, nested lines (and blank lines) inside, keyed by the Links-line ticket', () => {
  const parts = splitNoteBody(PODS);
  assert.deepEqual(parts.map((p) => p.kind), ['text', 'item', 'item']);
  assert.deepEqual(parts[0], { kind: 'text', text: 'Updated Dec 29. 2 tickets, newest activity first.' });
  const [a, b] = items(parts);
  assert.deepEqual([a.key, b.key], ['ROWS-9810', 'ROWS-9229'], 'not the first-mentioned (related) ROWS-9506');
  assert.equal(a.header, '**Hourly pay under one company**');
  assert.equal(a.body.split('\n')[0], '- **What it is:** one paying company per hourly employee.', 'the nested list is dedented to top level');
  assert.match(a.body, /- Links: \[ROWS-9810\]/);
  assert.match(b.body, /Second paragraph/);
  assert.doesNotMatch(a.body, /Withholding/);
});

test('a note with no top-level list is one text part, byte for byte', () => {
  for (const body of ['# Plan\n\nJust a paragraph.', 'Para\n  - indented, not top level', '```\n- in a fence\n* also\n```']) {
    assert.deepEqual(splitNoteBody(body), [{ kind: 'text', text: body }]);
  }
});

test('fenced code is never split; text after the list (after a blank line) renders below the cards', () => {
  const parts = splitNoteBody('- One\n  ```\n- not an item\n  ```\n- Two\n\nTrailing paragraph.\n\n## Heading');
  assert.deepEqual(parts.map((p) => p.kind), ['item', 'item', 'text']);
  assert.match(items(parts)[0].body, /- not an item/);
  assert.equal(parts[2].kind === 'text' && parts[2].text, 'Trailing paragraph.\n\n## Heading');
});

test('ordered items and `* ` bullets split too; a heading at column 0 ends the item', () => {
  const parts = splitNoteBody('1. First\n   detail\n2. Second\n# After\n* Star');
  assert.deepEqual(parts.map((p) => p.kind), ['item', 'item', 'text', 'item']);
  assert.equal(items(parts)[0].body, 'detail');
});

test('key rule: Links-line ticket, else a ticket in the header, else a header hash; duplicates are told apart deterministically', () => {
  assert.equal(itemKey(['- ROWS-12 login', '  - Links: none here']), 'ROWS-12');
  assert.match(itemKey(['- **Plain**', '  - mentions ROWS-5 in the body only']), /^h[0-9a-z]+$/);
  const body = '- **A**\n  - Links: ROWS-1\n- **B**\n  - Links: ROWS-1\n- **A**\n  - Links: ROWS-1\n- **C**\n- **C**';
  const keys = items(splitNoteBody(body)).map((i) => i.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys[0], 'ROWS-1');
  assert.deepEqual(items(splitNoteBody(body)).map((i) => i.key), keys, 'same body, same keys');
  // A header hash ignores case and spacing, so a cosmetic re-post keeps the state.
  assert.equal(items(splitNoteBody('- **Plain  title**'))[0].key, items(splitNoteBody('- **plain title**'))[0].key);
});

test('header: the bold title when the first line starts with one (the rest goes to the body), else the whole first line', () => {
  const [a, b] = items(splitNoteBody('- **Title:** rest of line\n  - sub\n- plain `code` line'));
  assert.deepEqual([a.header, a.body], ['**Title:**', 'rest of line\n- sub']);
  assert.deepEqual([b.header, b.body], ['plain `code` line', '']);
});

test('itemState defaults to expanded, not flagged', () => {
  assert.deepEqual(itemState({}, 'n', 'k'), { flagged: false, collapsed: false });
});
