import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') };
  }
};

const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-video-')), 'board.db');
  open(dbPath).close();
  return dbPath;
};

const valid = (extra: Record<string, unknown> = {}) => ({
  id: 'planner-video-ok',
  title: 'Checkout image compression',
  context: 'The checkout page is slow because it loads every product image at full size before the page can be used.',
  question: 'Should we compress the images?',
  what_happens_after: 'The assistant starts compressing them.',
  options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'Hold' }],
  priority: 'medium',
  group: 'ROWS-5207',
  card_ref: 'https://linear.app/rows/issue/ROWS-5207/checkout-images',
  ...extra,
});

const board = (dbPath: string) => {
  const row = open(dbPath).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json?: string } | undefined;
  return row?.json ? JSON.parse(row.json) : { decisions: [], details: {} };
};

const tinyMp4 = (dir: string, name = 'clip.mp4') => {
  const path = join(dir, name);
  writeFileSync(path, Buffer.from('fake-mp4-bytes'));
  return path;
};

test('ab raise --video copies the mp4 into replies and stores only the URL on the card', () => {
  const db = fresh();
  const src = tinyMp4(dirname(db));
  const r = ab(db, 'raise', '--bot', 'Planner', '--video', src, JSON.stringify(valid()));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.out.card.video, /^\/replies\/planner-video-ok-\d+\.mp4$/);
  const d = board(db).decisions[0];
  assert.equal(d.video, r.out.card.video);
  const file = join(dirname(db), 'replies', d.video.slice('/replies/'.length));
  assert.equal(existsSync(file), true);
  assert.equal(readFileSync(file, 'utf8'), 'fake-mp4-bytes');
  assert.equal(JSON.stringify(d).includes('fake-mp4-bytes'), false);
});

test('a re-raise without --video keeps the stored video; a new --video replaces it', () => {
  const db = fresh();
  const dir = dirname(db);
  const first = ab(db, 'raise', '--bot', 'Planner', '--video', tinyMp4(dir, 'one.mp4'), JSON.stringify(valid()));
  assert.equal(first.code, 0, first.stderr);
  const kept = first.out.card.video;
  const again = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ question: 'Should we compress the images now?' })));
  assert.equal(again.code, 0, again.stderr);
  assert.equal(board(db).decisions[0].video, kept);
  const replaced = ab(db, 'raise', '--bot', 'Planner', '--video', tinyMp4(dir, 'two.mp4'), JSON.stringify(valid({ question: 'Should we compress the images today?' })));
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.match(replaced.out.card.video, /^\/replies\/planner-video-ok-\d+\.mp4$/);
  assert.notEqual(replaced.out.card.video, kept);
  assert.equal(board(db).decisions[0].video, replaced.out.card.video);
});

test('ab raise --video rejects a missing file, a non-mp4, a file over 200 MB, and a video field in the JSON', () => {
  const db = fresh();
  const dir = dirname(db);
  const missing = ab(db, 'raise', '--bot', 'Planner', '--video', join(dir, 'nope.mp4'), JSON.stringify(valid()));
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /video not found/);

  const txt = join(dir, 'clip.txt');
  writeFileSync(txt, 'x');
  const typo = ab(db, 'raise', '--bot', 'Planner', '--video', txt, JSON.stringify(valid()));
  assert.equal(typo.code, 2);
  assert.match(typo.stderr, /must be an \.mp4 file/);

  const big = join(dir, 'huge.mp4');
  const fd = openSync(big, 'w');
  ftruncateSync(fd, 200 * 1024 * 1024 + 1);
  closeSync(fd);
  const over = ab(db, 'raise', '--bot', 'Planner', '--video', big, JSON.stringify(valid()));
  assert.equal(over.code, 2);
  assert.match(over.stderr, /too large \(200 MB or smaller\)/);

  const inJson = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ video: '/replies/sneak.mp4' })));
  assert.equal(inJson.code, 2);
  assert.match(inJson.stderr, /don't put it in the JSON/);
  assert.equal(board(db).decisions.length, 0);
});

test('ab reply --video copies the mp4 and stores the URL on the thread entry', () => {
  const db = fresh();
  const raised = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-video-reply' })));
  assert.equal(raised.code, 0, raised.stderr);
  const src = tinyMp4(dirname(db), 'reply.mp4');
  const r = ab(db, 'reply', 'decision:planner-video-reply', 'Here is the walkthrough.', '--video', src);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.out.video, /^\/replies\/decision-planner-video-reply-\d+\.mp4$/);
  const thread = board(db).details['decision:planner-video-reply'].thread;
  assert.equal(thread[0].video, r.out.video);
  const file = join(dirname(db), 'replies', thread[0].video.slice('/replies/'.length));
  assert.equal(readFileSync(file, 'utf8'), 'fake-mp4-bytes');
});

test('ab reply rejects --video with --image and a non-mp4', () => {
  const db = fresh();
  assert.equal(ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-video-mutex' }))).code, 0);
  const dir = dirname(db);
  const img = join(dir, 'pic.png');
  writeFileSync(img, 'png');
  const both = ab(db, 'reply', 'decision:planner-video-mutex', 'x', '--image', img, '--video', tinyMp4(dir));
  assert.equal(both.code, 2);
  assert.match(both.stderr, /use --video or --image/);
  const typo = ab(db, 'reply', 'decision:planner-video-mutex', 'x', '--video', img);
  assert.equal(typo.code, 2);
  assert.match(typo.stderr, /must be an \.mp4 file/);
});
