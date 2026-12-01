import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProbe, startAdaptivePoller } from '../src/gh.ts';

test('parseProbe reads the status line, ETag and rate limit headers case-insensitively', () => {
  const out = 'HTTP/2.0 200 OK\r\nEtag: W/"abc"\r\nX-RateLimit-Remaining: 4321\r\nContent-Type: application/json\r\n\r\n{"a":1}';
  assert.deepEqual(parseProbe(out), { status: 200, etag: 'W/"abc"', remaining: 4321 });
  assert.deepEqual(parseProbe('HTTP/1.1 304 Not Modified\netag: "x"\n\n'), { status: 304, etag: '"x"', remaining: null });
  assert.deepEqual(parseProbe('HTTP/2.0 404 Not Found\nx-ratelimit-remaining: 0\n\n{}'), { status: 404, etag: null, remaining: 0 });
});

test('parseProbe gives status 0 for output that is not an HTTP response', () => {
  for (const s of ['', 'gh: not logged in', '{"a":1}']) assert.deepEqual(parseProbe(s), { status: 0, etag: null, remaining: null });
});

test('startAdaptivePoller chains runs with the delay it is given, skips nothing on failure, and stops', async () => {
  let runs = 0;
  const stop = startAdaptivePoller('t', async () => { runs++; if (runs === 1) throw new Error('boom'); }, () => 5);
  const err = console.error;
  console.error = () => {};
  await new Promise((r) => setTimeout(r, 80));
  console.error = err;
  stop();
  const n = runs;
  assert.ok(n >= 3, `ran ${n} times`);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runs, n);
});
