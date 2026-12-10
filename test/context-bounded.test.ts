// ab context is bounded and incremental: pages of at most PAGE_BYTES that drop nothing, a rev that only moves when the view
// says something new, --since that is opt-in (a fresh session without a rev always gets the data), --card detail on demand,
// and --full only with a reason. Synthetic board only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { buildContext, contextRev, paginate, PAGE_BYTES } from '../src/context.ts';
import { abEnv } from './helpers.ts';

const NOW = new Date('2026-11-26T20:00:00.000Z');
const card = (id: string, extra: object = {}) => ({ id, title: `Card ${id}`, context: 'ctx '.repeat(50), question: 'What now?', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }], priority: 'medium', raised_by: 'Engineer', created_at: '2026-11-26T17:00:00.000Z', ...extra });
const big = () => ({
  decisions: Array.from({ length: 60 }, (_, i) => card(`engineer-c${i}`, i % 2 ? { answer: { answer: 'a', answer_label: 'Yes', answered_at: '2026-11-26T18:00:00.000Z' } } : {})),
  details: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`decision:engineer-c${i}`, { thread: Array.from({ length: 6 }, (_, j) => ({ at: `2026-11-26T18:${String(j).padStart(2, '0')}:00.000Z`, from: 'bot', text: `c${i} m${j} ` + 'w'.repeat(900) })) }])),
  asks: [{ id: 'k1', at: '2026-11-26T19:00:00.000Z', item_key: 'decision:engineer-c0', kind: 'note', text: 'Eric note on c0' }],
});
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

test('paginate: every page is under the cap, nothing is lost, and a huge line is cut on code points', () => {
  const text = buildContext(big(), { bot: 'Engineer', now: NOW, full: true, isOpen: (d) => !d.answer }).text;
  const pages = paginate(text, 5000);
  assert.ok(pages.length > 10);
  for (const p of pages) assert.ok(bytes(p) <= 5000, `page of ${bytes(p)} bytes`);
  assert.equal(pages.join('\n'), text);
  const wide = 'é'.repeat(9000) + '\nend';
  const wp = paginate(wide, 4000);
  for (const p of wp) assert.ok(bytes(p) <= 4000);
  assert.equal(wp.join('').replace(/\n/g, ''), wide.replace(/\n/g, ''));
  assert.doesNotMatch(wp.join(''), /\uFFFD/);
});

test('contextRev ignores the time stamp line and NEW marks, and moves when the content changes', () => {
  const b = big();
  const o = { bot: 'Engineer' as const, now: NOW, isOpen: (d: any) => !d.answer };
  const a = buildContext(b, { ...o, isRead: () => false }).text;
  const later = buildContext(b, { ...o, now: new Date(NOW.getTime() + 3_600_000), isRead: () => true }).text;
  assert.notEqual(a, later);
  assert.equal(contextRev(a), contextRev(later));
  b.asks.push({ id: 'k2', at: '2026-11-26T19:30:00.000Z', item_key: 'decision:engineer-c2', kind: 'note', text: 'a new note' });
  assert.notEqual(contextRev(buildContext(b, o).text), contextRev(a));
});

const ab = (dbPath: string, ...args: string[]) =>
  execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_FORWARD: '1', AB_FILE: '', AGENT_BOARD_TIMEZONE: 'America/New_York' }, encoding: 'utf8', maxBuffer: 1 << 26 });
const seeded = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-ctxb-')), 'board.db');
  const db = open(dbPath);
  db.prepare('INSERT INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run('board', JSON.stringify(big()), 'now');
  return { dbPath, db };
};

test('ab context: --full needs --reason and comes one bounded page at a time, every page reachable', () => {
  const { dbPath } = seeded();
  assert.throws(() => ab(dbPath, 'context', '--bot', 'Engineer', '--full', '--no-mark'), /--full needs --reason[\s\S]*ab decisions/);
  const p1 = ab(dbPath, 'context', '--bot', 'Engineer', '--full', '--reason', 'synthetic', '--no-mark');
  assert.ok(bytes(p1) <= PAGE_BYTES, `${bytes(p1)} bytes`);
  const m = /\(page 1 of (\d+); next: (.+) --page 2\)/.exec(p1);
  assert.ok(m, 'names the next page');
  const n = Number(m[1]);
  let all = p1;
  for (let i = 2; i <= n; i++) { const p = ab(dbPath, 'context', '--bot', 'Engineer', '--full', '--reason', 'synthetic', '--page', String(i), '--no-mark'); assert.ok(bytes(p) <= PAGE_BYTES); all += p; }
  for (let i = 0; i < 60; i++) assert.match(all, new RegExp(`• engineer-c${i} \\[`));
  assert.match(all, /c59 m5 w{900}/);
  assert.throws(() => ab(dbPath, 'context', '--bot', 'Engineer', '--full', '--reason', 'x', '--page', String(n + 1)), /past the last page/);
});

test('ab context: --since is opt-in; a fresh call without a rev always prints the view; a changed board prints again', () => {
  const { dbPath, db } = seeded();
  const first = ab(dbPath, 'context', '--bot', 'Engineer', '--no-mark');
  const rev = /\nrev (r[0-9a-f]{10}) /.exec(first)![1];
  assert.match(ab(dbPath, 'context', '--bot', 'Engineer', '--no-mark', '--since', rev), /^ab context: unchanged since rev r[0-9a-f]{10}\. .*Drop --since/);
  // A new session or a reset context has no rev: it gets the whole compact view, same as the first call.
  const fresh = ab(dbPath, 'context', '--bot', 'Engineer', '--no-mark');
  assert.equal(fresh.replace(/^.*\n/, ''), first.replace(/^.*\n/, ''));
  assert.match(fresh, /OPEN CARDS \(30\)/);
  // A stale or unknown rev also gets the data.
  assert.match(ab(dbPath, 'context', '--bot', 'Engineer', '--no-mark', '--since', 'r0000000000'), /OPEN CARDS/);
  const b = big();
  b.asks.push({ id: 'k9', at: '2026-11-26T19:40:00.000Z', item_key: 'decision:engineer-c4', kind: 'note', text: 'brand new note' });
  db.prepare('UPDATE ui_doc SET json = ? WHERE key = ?').run(JSON.stringify(b), 'board');
  assert.match(ab(dbPath, 'context', '--bot', 'Engineer', '--no-mark', '--since', rev), /brand new note/);
});

test('ab context --card: one card in full, any bot, archived too, and a clear refusal for an unknown id', () => {
  const { dbPath, db } = seeded();
  const t = ab(dbPath, 'context', '--bot', 'QA', '--card', 'engineer-c3', '--no-mark');
  assert.match(t, /raised by Engineer/);
  assert.match(t, /Context: ctx ctx/);
  assert.match(t, /c3 m0 w{900}/);
  db.prepare('INSERT INTO archive_cards (card_id, json, details_json, answered_at, archived_at) VALUES (?, ?, ?, ?, ?)').run('engineer-old', JSON.stringify(card('engineer-old', { answer: { answer: 'b', answer_label: 'No', answered_at: '2026-11-01T18:00:00.000Z' } })), JSON.stringify({ thread: [{ at: '2026-11-01T17:00:00.000Z', from: 'bot', text: 'old thread line' }] }), '2026-11-01T18:00:00.000Z', '2026-11-20T00:00:00.000Z');
  const old = ab(dbPath, 'context', '--bot', 'Engineer', '--card', 'engineer-old', '--no-mark');
  assert.match(old, /Answer: No/);
  assert.match(old, /old thread line/);
  assert.throws(() => ab(dbPath, 'context', '--bot', 'Engineer', '--card', 'nope'), /no card nope/);
});

test('the compact view and the wake read_more never point a bot at --full', () => {
  const t = buildContext(big(), { bot: 'Engineer', now: NOW, isOpen: (d) => !d.answer }).text;
  assert.doesNotMatch(t, /--full/);
  assert.match(t, /see ab context --bot Engineer --card engineer-c0\)/);
});
