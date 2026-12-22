import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Shared gh read cache (Eric t1304u): identical reads across watchers are served once, joined while in flight, backed off when they keep failing
// the same way, and cleared by invalidateGhReads (writes, webhooks).
const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
const count = join(dir, 'count');
writeFileSync(count, '');
writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho x >> ' + count + '\nsleep 0.2\ncase "$*" in *fail*) echo "HTTP 404: Not Found" >&2; exit 1;; esac\necho \'{"n":1}\'\n');
chmodSync(join(dir, 'gh'), 0o755);
process.env.PATH = dir + ':' + process.env.PATH;
process.env.AB_GH_READ_TTL_MS = '60000';
const { ghRun, invalidateGhReads, ghReadCacheStats, isGhMutation, openPrListArgs } = await import('../src/gh.ts');
const runs = () => readFileSync(count, 'utf8').split('\n').filter(Boolean).length;

test('gh read cache: concurrent identical reads run gh once, a repeat is a hit, invalidation reads again', async () => {
  const args = ['api', 'repos/o/r/pulls/1'];
  const [a, b] = await Promise.all([ghRun(args, 'pr-watch', 'api'), ghRun(args, 'feed', 'api')]);
  assert.equal(a, b);
  assert.equal(runs(), 1, 'second watcher joined the call in flight');
  await ghRun(args, 'work-ledger', 'api');
  assert.equal(runs(), 1, 'served from the cache');
  await ghRun(['api', 'repos/o/r/pulls/2'], 'pr-watch', 'api');
  assert.equal(runs(), 2, 'different argv is a different read');
  invalidateGhReads();
  await ghRun(args, 'pr-watch', 'api');
  assert.equal(runs(), 3);
  const s = ghReadCacheStats();
  assert.ok(s.hits >= 1 && s.deduped >= 1 && s.misses >= 3);
  // A change arriving while a read is in flight: that reply is returned to its caller but never served to the next one.
  const slow = ['api', 'repos/o/r/pulls/3'];
  const first = ghRun(slow, 'pr-watch', 'api');
  invalidateGhReads();
  await first;
  await ghRun(slow, 'pr-watch', 'api');
  assert.equal(runs(), 5);
  // A mutation is never served from the cache and clears it.
  await ghRun(['pr', 'ready', '3'], 'work-ledger', 'pr ready');
  await ghRun(['pr', 'ready', '3'], 'work-ledger', 'pr ready');
  await ghRun(slow, 'pr-watch', 'api');
  assert.equal(runs(), 8);
});

test('gh read cache: the same failure twice backs off without calling gh; never cached as a success', async () => {
  const args = ['api', 'repos/o/r/fail'];
  const before = runs();
  await assert.rejects(ghRun(args, 'pr-watch', 'api'), /HTTP 404/);
  await assert.rejects(ghRun(args, 'pr-watch', 'api'), /HTTP 404/);
  assert.equal(runs(), before + 2);
  await assert.rejects(ghRun(args, 'pr-watch', 'api'), /gh backoff: failed 2x in a row/);
  assert.equal(runs(), before + 2, 'backed off');
  invalidateGhReads();
  await assert.rejects(ghRun(args, 'pr-watch', 'api'), /HTTP 404/);
  assert.equal(runs(), before + 3, 'invalidation lifts the backoff');
  rmSync(dir, { recursive: true, force: true });
});

// Dec 22 2026: one argv for the open-PR list across watchers, mutations never cached, and an invalidation beats a read already in flight.
test('mutations are recognised and reads are not; the watchers share one open-PR list argv', () => {
  for (const a of [['pr', 'ready', '1'], ['run', 'rerun', '2'], ['api', '-X', 'DELETE', 'repos/o/r/x'], ['api', '--method=POST', 'x']]) assert.equal(isGhMutation(a), true, a.join(' '));
  for (const a of [['pr', 'view', '1'], ['pr', 'list'], ['run', 'view', '2'], ['api', 'repos/o/r/pulls'], ['search', 'prs']]) assert.equal(isGhMutation(a), false, a.join(' '));
  assert.deepEqual(openPrListArgs('o/r', 'a'), openPrListArgs('o/r', 'a', 100));
  assert.match(openPrListArgs('o/r', 'a').at(-1)!, /isDraft.*statusCheckRollup/);
});
