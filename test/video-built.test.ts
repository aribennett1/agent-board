import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { recordVideoBuilt, sweepVideoBuilds } from '../src/video-built.ts';

test('an attached video proves the build without a wake; an unattached one wakes Planner once after 30 minutes', async () => {
  const db = open(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'vb-'));
  const replies = mkdtempSync(join(tmpdir(), 'vb-replies-'));
  writeFileSync(join(dir, 'a.mp4'), 'video one');
  writeFileSync(join(dir, 'b.mp4'), 'video two');
  const t0 = new Date('2026-12-23T20:00:00Z');
  for (const [n, f] of [['ROWS-1', 'a.mp4'], ['ROWS-2', 'b.mp4']]) recordVideoBuilt(db, { ticket: n, video: join(dir, f), spec_sha: 'abc' }, t0.toISOString());
  const sent: any[] = [];
  const send = (async (p: any) => { sent.push(p); return true; }) as any;
  assert.deepEqual(await sweepVideoBuilds(db, { dir: replies, now: new Date(t0.getTime() + 5 * 60_000), send }), { proven: 0, woke: 0 });
  copyFileSync(join(dir, 'a.mp4'), join(replies, 'card-1.mp4'));
  const later = new Date(t0.getTime() + 31 * 60_000);
  assert.deepEqual(await sweepVideoBuilds(db, { dir: replies, now: later, send }), { proven: 1, woke: 1 });
  assert.deepEqual(await sweepVideoBuilds(db, { dir: replies, now: later, send }), { proven: 0, woke: 0 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ticket, 'ROWS-2');
});
