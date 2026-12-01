import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { anchorOf } from '../src/review-auto-post.ts';
import { abEnv } from './helpers.ts';

const CTX = 'The widget list screen loads slowly because of this code path today.';
const board = () => ({
  updated_at: 'x', asks: [], decisions: [], glance: { waiting: [], tickets: [], others: [], mine: [] },
  reviews: [{ repo: 'widgets', pr: 7, verdict: '3', comments: [
    { id: 'c1', severity: 'low', path: 'src/a.php', line: 14, context: CTX, body: 'Why not reuse the helper?', status: 'pending', note: 'keep it short' },
    { id: 'c2', severity: 'low', path: 'src/a.php', line: 30, start_line: 25, context: CTX, body: 'Second.', status: 'pending' },
    { id: 'c3', severity: 'low', path: 'src/a.php', line: 40, context: CTX, body: 'Third.', status: 'posted', url: 'https://github.com/ROWSHR/widgets/pull/7#r1' },
  ] }],
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'ab-anchor-'));
  const dbPath = join(dir, 'board.db');
  const db0 = open(dbPath);
  db0.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board()));
  db0.close();
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const ab = (...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', 'review-status', 'widgets#7', ...args], { env, encoding: 'utf8' });
  const read = () => { const db = open(dbPath); const j = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json); db.close(); return j; };
  const row = (id: string) => read().reviews[0].comments.find((c: any) => c.id === id);
  return { ab, read, row };
}

test('--start-line alone sets the range and leaves status, body, note and answered alone', () => {
  const { ab, row } = rig();
  const before = row('c1');
  const r = ab('c1', '--start-line', '11');
  assert.equal(r.status, 0, r.stderr);
  const c = row('c1');
  assert.deepEqual(c, { ...before, start_line: 11 });
  const out = JSON.parse(r.stdout).comments.find((x: any) => x.id === 'c1');
  assert.deepEqual([out.line, out.start_line, out.status], [14, 11, 'pending']);
});

test('--line and --start-line together, with a status', () => {
  const { ab, row } = rig();
  assert.equal(ab('c1', '--start-line', '11', '--line', '20').status, 0);
  assert.deepEqual([row('c1').start_line, row('c1').line, row('c1').status], [11, 20, 'pending']);
  assert.equal(ab('c1', 'skipped', '--line', '16').status, 0);
  assert.deepEqual([row('c1').start_line, row('c1').line, row('c1').status], [11, 16, 'skipped']);
});

test('start_line above line is refused (exit 2) and the board is untouched', () => {
  const { ab, read } = rig();
  const before = read();
  for (const args of [['c1', '--start-line', '15'], ['c1', '--start-line', '9', '--line', '8'], ['c2', '--line', '20']]) {
    const r = ab(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /no greater than line/);
  }
  assert.deepEqual(read(), before);
});

test('non-integer values are refused and the board is untouched', () => {
  const { ab, read } = rig();
  const before = read();
  for (const args of [['--start-line', 'abc'], ['--start-line', '1.5'], ['--start-line', '-3'], ['--line', '0'], ['--line', 'x']]) {
    assert.equal(ab('c1', ...args).status, 2, args.join(' '));
  }
  assert.deepEqual(read(), before);
});

test('--start-line none or 0 clears the range', () => {
  const { ab, row } = rig();
  assert.equal(ab('c2', '--start-line', 'none').status, 0);
  assert.equal('start_line' in row('c2'), false);
  assert.equal(row('c2').line, 30);
  assert.equal(ab('c1', '--start-line', '5').status, 0);
  assert.equal(ab('c1', '--start-line', '0').status, 0);
  assert.equal('start_line' in row('c1'), false);
});

test('a posted row is refused', () => {
  const { ab, read } = rig();
  const before = read();
  const r = ab('c3', '--start-line', '35');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /already posted/);
  assert.deepEqual(read(), before);
});

test('an unknown row is still exit 5', () => {
  assert.equal(rig().ab('c9', '--start-line', '3').status, 5);
});

test('auto-post anchors on the start_line the flag set, even with an older note', () => {
  const { ab, row } = rig();
  assert.equal(ab('c1', 'pending', '--note', 'post with start_line=3, line=9').status, 0);
  assert.equal(anchorOf(row('c1')), null, 'the old note names another line');
  assert.equal(ab('c1', '--start-line', '11', '--line', '14').status, 0);
  assert.deepEqual(anchorOf(row('c1')), { path: 'src/a.php', line: 14, start_line: 11 });
});
