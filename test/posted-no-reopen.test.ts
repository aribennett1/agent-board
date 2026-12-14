import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { reopenForEric, reraise, sentOut } from '../src/card-lifecycle.ts';
import { ericsTurn } from '../src/board-view.ts';
import { abEnv, PRC_SHOWS } from './helpers.ts';

// A card whose text the board already sent (posted to GitHub, sent to Slack) has nothing left for Eric: it is never his
// turn, and neither a waiting:eric reply nor a re-raise brings it back (engineer-prc-2095-4861008319-ptr, Dec 10 2026).

type Json = Record<string, any>;
const ID = 'engineer-prc-95-1-ptr';
const URL = 'https://github.com/ROWSHR/rows-backend/pull/95#discussion_r1';
const CARD = {
  id: ID, title: 'Reply to sam on the same-day cancel case', priority: 'medium', group: '#95', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/95',
  context: 'sam asked what happens when a cancel lands the same day. The commit on the branch handles it, with tests.' + PRC_SHOWS,
  question: 'Post this reply to sam on [#95](https://github.com/ROWSHR/rows-backend/pull/95)?',
  what_happens_after: "Post puts this reply in sam's thread. Don't post leaves the thread without a reply.",
  answers_comment: { author: 'sam', pr: 95, repo: 'ROWSHR/rows-backend', path: 'app/A.php', url: URL, body: 'What about the same day?' },
  post_text: 'Covered in the latest commit, with a test.', fix_sha: 'abc1234', options: [],
};

function setup() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-posted-')), 'board.db');
  const db = open(dbPath);
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const cli = (...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8' });
  const board = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json) as Json;
  const card = () => (board().decisions as Json[]).find((d) => d.id === ID)!;
  return { cli, board, card };
}

function posted() {
  const e = setup();
  { const r = e.cli('raise', '--bot', 'Engineer', JSON.stringify(CARD)); assert.equal(r.status, 0, r.stderr); }
  assert.equal(ericsTurn(e.card(), e.board()).open, true, 'the fresh card is his turn');
  { const r = e.cli('posted', ID, '--url', `${URL}-reply`, '--board', '--bot', 'Engineer'); assert.equal(r.status, 0, r.stderr); }
  return e;
}

test('a posted card is not his turn even with no answer on it', () => {
  const e = posted();
  assert.equal(e.card().answer, undefined);
  assert.deepEqual(ericsTurn(e.card(), e.board()), { open: false, held: false, why: 'cleared' });
});

test('a waiting:eric reply on a posted card is refused terminally (already_sent) and the card stays closed', () => {
  const e = posted();
  const before = JSON.stringify(e.card());
  const r = e.cli('reply', `decision:${ID}`, 'zedatrix asked again in another thread.', '--status', 'waiting:eric', '--bot', 'Engineer');
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /already posted to GitHub.*--question.*Terminal \(exit 4\)/s);
  assert.equal(JSON.stringify(e.card()), before, 'nothing written');
  // a --question is a real new ask and still goes through; so does a plain status reply
  assert.equal(e.cli('reply', `decision:${ID}`, 'Noted.', '--status', 'done', '--bot', 'Engineer').status, 0);
});

test('a re-raise of a posted card is refused terminally (already_sent), even an identical one', () => {
  const e = posted();
  const r = e.cli('raise', '--bot', 'Engineer', JSON.stringify(CARD));
  assert.equal(r.status, 4, r.stderr);
  const err = JSON.parse(r.stdout).error;
  assert.deepEqual([err.code, err.class, err.retry], ['already_sent', 'terminal', 'none']);
  assert.equal(e.card().posted.url, `${URL}-reply`);
});

test('reopenForEric and reraise never reopen a sent card (GitHub or Slack)', () => {
  for (const sent of [{ posted: { url: URL } }, { slack_posted: { channel: 'C01234567', ts: '1.2' } }]) {
    const d: Json = { id: 'x', options: [], answer: { answer: 'send', answered_at: '2026-12-10T17:19:37.393Z' }, ...sent };
    assert.equal(sentOut(d), true);
    assert.equal(reopenForEric({ asks: [] }, d, 'waiting:eric', '2026-12-10T17:24:02.264Z'), false);
    assert.ok(d.answer && !d.reopened, 'answer kept');
    const again = reraise({ ...d, answer: undefined }, { id: 'x' });
    assert.equal(again.ok, false);
    assert.equal(!again.ok && again.rule, 'already_sent');
  }
});
