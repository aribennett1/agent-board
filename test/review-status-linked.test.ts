import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { hydrateRows } from '../src/review-rows.ts';
import { abEnv } from './helpers.ts';

// Synthetic: a card finding and its Reviews row are one record, whichever one review-status names.
const URL = 'https://github.com/ROWSHR/widgets/pull/9#discussion_r4242';
const CTX = 'The widget list screen loads slowly because of this code path today.';
const rowOf = (id: string, extra = {}) => ({ id, severity: 'low', path: 'src/a.php', line: 10, context: CTX, body: 'Body ' + id, status: 'pending', ...extra });
const board = () => ({
  updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] },
  decisions: [{ id: 'qa-9-drafts', title: 'Which comments on #9?', group: '#9', card_ref: 'https://github.com/ROWSHR/widgets/pull/9', question: 'Which comments should be posted inline on #9?', options: [], post_comments: [
    { n: 1, severity: 'low', path: 'src/a.php', line: 10, body: 'Body c1', status: 'pending', review: 'c1' },
    { n: 2, severity: 'low', path: 'src/a.php', line: 20, body: 'Body c2', status: 'pending', review: 'c2' },
    { n: 3, severity: 'low', path: 'src/b.php', line: 5, body: 'Unlinked', status: 'pending' },
  ] }],
  reviews: [{ repo: 'widgets', pr: 9, verdict: '2', comments: [rowOf('c1'), rowOf('c2', { line: 20 })] }],
});

function rig() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-linked-')), 'board.db');
  const db0 = open(dbPath);
  db0.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board()));
  db0.close();
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const ab = (...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', 'review-status', 'widgets#9', ...args], { env, encoding: 'utf8' });
  const read = () => { const db = open(dbPath); const j = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json); db.close(); return j; };
  const row = (id: string) => read().reviews[0].comments.find((c: any) => c.id === id);
  const finding = (n: number) => { const b = hydrateRows(read()); const d = b.decisions.find((x: any) => x.id === 'qa-9-drafts'); return d.post_comments.find((f: any) => f.n === n); };
  return { ab, row, finding };
}

test('posting a card finding marks its linked row posted with the url and comment id', () => {
  const { ab, row, finding } = rig();
  const r = ab('2', 'posted', '--url', URL);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([row('c2').status, row('c2').url, row('c2').posted_comment_id], ['posted', URL, '4242']);
  assert.equal(finding(2).status, 'posted');
  assert.equal(finding(2).posted_url, URL);
  assert.equal(row('c1').status, 'pending');
});

test('posting a row by id marks the card finding that links to it', () => {
  const { ab, row, finding } = rig();
  const r = ab('c1', 'posted', '--url', URL, '--comment-id', '77');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([row('c1').status, row('c1').url, row('c1').posted_comment_id], ['posted', URL, '77']);
  assert.deepEqual([finding(1).status, finding(1).posted_url], ['posted', URL]);
  assert.equal(finding(2).status, 'pending');
});

test('an unlinked finding still works, and posted still needs --url', () => {
  const { ab, row, finding } = rig();
  assert.equal(ab('3', 'posted').status, 2);
  assert.equal(ab('3', 'posted', '--url', URL).status, 0);
  assert.equal(finding(3).status, 'posted');
  assert.deepEqual([row('c1').status, row('c2').status], ['pending', 'pending']);
});
