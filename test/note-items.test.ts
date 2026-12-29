import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemKey, itemState, noteItemId, noteSpans, replaceNoteItem, splitNoteBody, type NotePart } from '../ui/src/noteItems.ts';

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

// Per-bullet ids and per-bullet editing (GB-335 follow-up, Eric Dec 29 2026).

const join = (body: string) => noteSpans(body).map((s) => s.src + s.sep).join('');

test('noteSpans is lossless: joining every span gives the body back byte for byte', () => {
  const bodies = [
    PODS,
    `${PODS}\n\nTrailing.\n`,
    'Intro\r\n\r\n- a\r\n  - b\r\n\r\n\r\n- c\r\nAfter\n\n# H\n',
    '- One\n  ```\n- not an item\n  ```\n- Two\n\nTrailing paragraph.\n\n## Heading',
    '\n\n- leading blanks\n   \n\t\n- trailing spaces   \n',
    'Just text, no list.',
    '',
  ];
  for (const body of bodies) assert.equal(join(body), body, JSON.stringify(body));
});

test('an item span holds the marker line and nested lines only; blank lines after it are its separator', () => {
  const spans = noteSpans(PODS);
  assert.deepEqual(spans.map((s) => s.kind), ['text', 'item', 'item']);
  assert.equal(spans[1].src, PODS.split('\n').slice(2, 6).join('\n'));
  assert.equal(spans[1].sep, '\n');
  const gap = noteSpans('- a\n  x\n\n\n- b');
  assert.deepEqual([gap[0].src, gap[0].sep], ['- a\n  x', '\n\n\n']);
  // splitNoteBody's item source is the same text, and its keys are the spans' keys.
  assert.deepEqual(items(splitNoteBody(PODS)).map((i) => [i.key, i.source]), spans.filter((s) => s.kind === 'item').map((s) => [s.key, s.src]));
});

test('replacing one bullet leaves every other byte of the body as it was', () => {
  const body = `${PODS}\n\nClosing paragraph.\n\n- **Third**\n  - Links: ROWS-1`;
  for (const it of items(splitNoteBody(body))) {
    assert.equal(replaceNoteItem(body, it.key, it.source)!.body, body, 'the same text back is the same body');
    const r = replaceNoteItem(body, it.key, '- **Replaced**\n  - new line')!;
    const at = body.indexOf(it.source);
    assert.equal(r.body, body.slice(0, at) + '- **Replaced**\n  - new line' + body.slice(at + it.source.length));
    assert.equal(join(r.body), r.body);
  }
});

test('replaceNoteItem: trims the edit, restores a lost marker, refuses blank text or an unknown key, reports the new key', () => {
  const body = '1. **A**\n   - Links: ROWS-1\n2. **B**';
  assert.equal(replaceNoteItem(body, 'ROWS-1', '\n\n**A2**\n   - Links: ROWS-1  \n\n')!.body, '1. **A2**\n   - Links: ROWS-1\n2. **B**');
  assert.equal(replaceNoteItem(body, 'ROWS-1', '   - A3')!.body, '1. - A3\n2. **B**', 'an indented line is not top level: the marker goes back');
  assert.equal(replaceNoteItem(body, 'ROWS-1', ' \n\t'), null);
  assert.equal(replaceNoteItem(body, 'nope', '- x'), null);
  assert.equal(replaceNoteItem(body, 'ROWS-1', '1. **A**\n   - Links: ROWS-7')!.key, 'ROWS-7');
  const hashKey = items(splitNoteBody(body))[1].key;
  assert.equal(replaceNoteItem(body, hashKey, '2. **B**\n   more')!.key, hashKey, 'same header, same hash key');
});

test('noteItemId: note id and item key, unique within a note, stable across re-posts', () => {
  const ids = items(splitNoteBody(PODS)).map((i) => noteItemId('grok-pods-2026-12-29-employees', i.key));
  assert.deepEqual(ids, ['grok-pods-2026-12-29-employees ROWS-9810', 'grok-pods-2026-12-29-employees ROWS-9229']);
  const dupes = items(splitNoteBody('- **A**\n- **A**\n- **A**')).map((i) => noteItemId('n', i.key));
  assert.equal(new Set(dupes).size, 3);
  assert.deepEqual(items(splitNoteBody(PODS.replace('one paying company', 'a single paying company'))).map((i) => noteItemId('n', i.key)), items(splitNoteBody(PODS)).map((i) => noteItemId('n', i.key)));
});

test('itemState defaults to expanded, not flagged', () => {
  assert.deepEqual(itemState({}, 'n', 'k'), { flagged: false, collapsed: false });
});
