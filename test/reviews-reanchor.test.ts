import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

// `ab reviews` re-send and `ab review-status --line` on a row whose GitHub post failed. Synthetic board, temp DB.
const AT = '2026-11-26T10:00:00.000Z';
const CTX = 'The widget list screen loads slowly because of this code path today.';
const failedRow = () => ({
  id: 'c1', severity: 'low', path: 'src/a.php', line: 14, context: CTX, body: 'Why not reuse the helper?', status: 'pending',
  answered: { at: AT, action: 'post' }, auto_post: { state: 'failed', at: AT, for: AT, reason: 'line_not_in_diff' },
});

function rig() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-reanchor-')), 'board.db');
  const db0 = open(dbPath);
  const board = { updated_at: 'x', asks: [], decisions: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, reviews: [{ repo: 'widgets', pr: 7, verdict: '1', comments: [failedRow()] }] };
  db0.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board));
  db0.close();
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const run = (...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8' });
  const row = () => {
    const db = open(dbPath);
    const j = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
    db.close();
    return j.reviews[0].comments[0];
  };
  const resend = (line: number) => {
    const { answered, auto_post, ...fresh } = failedRow();
    return run('reviews', JSON.stringify([{ repo: 'widgets', pr: 7, verdict: '1', comments: [{ ...fresh, line }] }]), '--no-gh');
  };
  return { run, row, resend };
}

// Eric's Post is kept through a re-anchor: the moved comment goes back in the outbox (Eric, Dec 10 2026 12:08 PM ET), never back on his turn.
test('reviews: a failed row re-sent with a new line keeps his answer and is queued to post again', () => {
  const { row, resend } = rig();
  const r = resend(20);
  assert.equal(r.status, 0, r.stderr);
  const c = row();
  assert.equal(c.line, 20);
  assert.equal(c.status, 'pending');
  assert.deepEqual(c.answered, { at: AT, action: 'post' });
  assert.equal(c.auto_post.state, 'posting');
  assert.equal(c.auto_post.attempt, 0);
});

test('reviews: the same line keeps the failed state', () => {
  const { row, resend } = rig();
  assert.equal(resend(14).status, 0);
  const c = row();
  assert.deepEqual(c.answered, { at: AT, action: 'post' });
  assert.equal(c.auto_post.state, 'failed');
});

test('review-status --line on a failed post re-queues it with his answer kept; on the same line it stays failed', () => {
  const a = rig();
  assert.equal(a.run('review-status', 'widgets#7', 'c1', '--line', '14').status, 0);
  assert.ok(a.row().answered && a.row().auto_post);
  const b = rig();
  const r = b.run('review-status', 'widgets#7', 'c1', '--line', '22');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(b.row().line, 22);
  assert.deepEqual(b.row().answered, { at: AT, action: 'post' });
  assert.equal(b.row().auto_post.state, 'posting');
});
