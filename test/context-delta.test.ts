import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { lineDelta, versionedRead } from '../src/context-reads.ts';

const T = '2026-12-17T15:00:00.000Z';
const lines = (n: number, tag = '') => Array.from({ length: n }, (_, i) => `line ${i}${tag}`).join('\n');

test('lineDelta: added and removed lines in order; a moved line is neither', () => {
  assert.deepEqual(lineDelta('a\nb\nc', 'b\na\nc\nd'), { added: ['d'], removed: [] });
  assert.deepEqual(lineDelta('a\nb\nb', 'a\nb\nx'), { added: ['x'], removed: ['b'] });
});

test('versionedRead: full with its version, unchanged line in the same session, only the changed lines with --since, full again with --fresh', () => {
  const db = open(':memory:');
  const base = { key: 'bot:Engineer|rows-backend#1', what: 'ab brief rows-backend#1 --bot Engineer', session: 's1', bot: 'Engineer', at: T };
  const v1text = lines(40);
  const r1 = versionedRead(db, { ...base, text: v1text });
  assert.equal(r1.mode, 'full');
  assert.ok(r1.out.startsWith(v1text) && r1.out.includes('--since ' + r1.version), r1.out.slice(-200));
  const r2 = versionedRead(db, { ...base, text: v1text });
  assert.equal(r2.mode, 'unchanged');
  assert.ok(r2.out.length < 200);
  assert.equal(versionedRead(db, { ...base, session: 's2', text: v1text }).mode, 'full', 'another session (a fresh subagent) gets the full text');
  assert.equal(versionedRead(db, { ...base, session: null, text: v1text }).mode, 'full', 'no session (Eric in a shell): always full');
  const v2text = v1text.replace('line 7', 'line 7 CHANGED') + '\nnew CI: test failed';
  const r3 = versionedRead(db, { ...base, session: 's3', text: v2text, since: r1.version });
  assert.equal(r3.mode, 'delta');
  assert.match(r3.out, /^- line 7$/m);
  assert.match(r3.out, /^\+ line 7 CHANGED$/m);
  assert.match(r3.out, /^\+ new CI: test failed$/m);
  assert.ok(!/line 20/.test(r3.out), 'unchanged lines are not repeated');
  assert.equal(versionedRead(db, { ...base, session: 's3', text: v2text, since: r3.version }).mode, 'unchanged');
  assert.equal(versionedRead(db, { ...base, session: 's4', text: v2text, since: 'hdeadbeef00' }).mode, 'full', 'an unknown version gets the full text');
  assert.equal(versionedRead(db, { ...base, session: 's4', text: lines(40, ' rewritten'), since: r1.version }).mode, 'full', 'a change to most of the text prints it whole');
  assert.equal(versionedRead(db, { ...base, text: v1text, fresh: true }).mode, 'full');
  assert.equal(versionedRead(db, { ...base, key: 'bot:QA|rows-backend#1', session: 's5', text: v2text, since: r1.version }).mode, 'full', 'versions are per bot and item');
});

test('versionedRead keeps at most 5 versions per read', () => {
  const db = open(':memory:');
  for (let i = 0; i < 8; i++) versionedRead(db, { key: 'k', what: 'w', text: 'v' + i, at: new Date(Date.parse(T) + i * 1000).toISOString() });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM context_snapshots').get() as { n: number }).n, 5);
});
