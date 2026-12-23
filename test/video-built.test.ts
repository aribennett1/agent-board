import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { recordVideoBuilt, sweepVideoBuilds } from '../src/video-built.ts';

// Real routing: deliverToBot -> routeWebhook reads to_bot and the env file. Only the HTTP call is faked, so a payload without
// to_bot: 'Planner' reaches no webhook and the test fails.
function setup() {
  const db = open(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'vb-'));
  const replies = mkdtempSync(join(tmpdir(), 'vb-replies-'));
  const envFile = join(dir, '.env');
  writeFileSync(envFile, 'AB_WEBHOOK_URL_PLANNER=https://planner.example.test/hook\nAB_WEBHOOK_URL_QA=https://qa.example.test/hook\n');
  const posts: { url: string; body: any }[] = [];
  const fetchImpl = (async (url: string, init: { body: string }) => { posts.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; }) as any;
  const build = (ticket: string, name: string, bytes: string, at: Date) => {
    writeFileSync(join(dir, name), bytes);
    recordVideoBuilt(db, { ticket, video: join(dir, name), spec_sha: 'abc' }, at.toISOString());
    return join(dir, name);
  };
  const states = () => Object.fromEntries((db.prepare('SELECT path, state FROM video_builds').all() as any[]).map((r) => [r.path.split('/').pop(), r.state]));
  return { db, replies, envFile, posts, fetchImpl, build, states };
}

const T0 = new Date('2026-12-23T20:00:00Z');
const min = (m: number) => new Date(T0.getTime() + m * 60_000);

test("an attached video proves the build without a wake; an unattached one wakes Planner once, on Planner's own webhook, after 30 minutes", async () => {
  const { db, replies, envFile, posts, fetchImpl, build } = setup();
  const a = build('ROWS-1', 'a.mp4', 'video one', T0);
  build('ROWS-2', 'b.mp4', 'video two', T0);
  const sweep = (now: Date) => sweepVideoBuilds(db, { dir: replies, now, envFile, fetchImpl });
  assert.deepEqual(await sweep(min(5)), { proven: 0, superseded: 0, woke: 0 });
  copyFileSync(a, join(replies, 'card-1.mp4'));
  assert.deepEqual(await sweep(min(31)), { proven: 1, superseded: 0, woke: 1 });
  assert.deepEqual(await sweep(min(36)), { proven: 0, superseded: 0, woke: 0 });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, 'https://planner.example.test/hook');
  assert.equal(posts[0].body.ticket, 'ROWS-2');
  assert.equal(posts[0].body.to_bot, 'Planner');
});

test('older renders of a ticket are superseded once a later render is attached, and never wake Planner (ROWS-7420)', async () => {
  const { db, replies, envFile, posts, fetchImpl, build, states } = setup();
  for (const [i, m] of [0, 6, 7, 8].entries()) build('ROWS-7420', `r${i}.mp4`, `render ${i}`, min(m));
  const final = build('ROWS-7420', 'final.mp4', 'final render', min(10));
  build('ROWS-9', 'other.mp4', 'other ticket', min(0));
  copyFileSync(final, join(replies, 'card-7420.mp4'));
  assert.deepEqual(await sweepVideoBuilds(db, { dir: replies, now: min(15), envFile, fetchImpl }), { proven: 1, superseded: 4, woke: 0 });
  assert.deepEqual(states(), { 'r0.mp4': 'superseded', 'r1.mp4': 'superseded', 'r2.mp4': 'superseded', 'r3.mp4': 'superseded', 'final.mp4': 'proven', 'other.mp4': 'pending' });
  // Long after: only the other ticket's unattached build wakes; ROWS-7420's old renders stay quiet.
  assert.deepEqual(await sweepVideoBuilds(db, { dir: replies, now: min(120), envFile, fetchImpl }), { proven: 0, superseded: 0, woke: 1 });
  assert.deepEqual(posts.map((p) => p.body.ticket), ['ROWS-9']);
});

test('stale pending renders left behind by an already-proven build are cleaned up on the next sweep, with no wake', async () => {
  const { db, replies, envFile, posts, fetchImpl, build, states } = setup();
  build('ROWS-7420', 'old.mp4', 'old render', min(0));
  build('ROWS-7420', 'final.mp4', 'final render', min(10));
  db.prepare("UPDATE video_builds SET state = 'proven' WHERE path LIKE '%final.mp4'").run(); // proven by the pre-fix sweep
  assert.deepEqual(await sweepVideoBuilds(db, { dir: replies, now: min(90), envFile, fetchImpl }), { proven: 0, superseded: 1, woke: 0 });
  assert.equal(states()['old.mp4'], 'superseded');
  assert.equal(posts.length, 0);
});
