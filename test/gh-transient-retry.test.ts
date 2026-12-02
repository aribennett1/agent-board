import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryTransientRead, TRANSIENT_NET } from '../src/gh.ts';

test('a transient network error on a read is retried, then succeeds', async () => {
  let calls = 0;
  const out = await retryTransientRead(async () => { if (++calls < 3) throw new Error('Post "https://api.github.com/graphql": EOF'); return 'ok'; }, [1, 1]);
  assert.equal(out, 'ok');
  assert.equal(calls, 3);
});

test('a transient error that keeps happening still fails after the retries', async () => {
  let calls = 0;
  await assert.rejects(retryTransientRead(async () => { calls++; throw new Error('net/http: TLS handshake timeout'); }, [1, 1]), /TLS handshake/);
  assert.equal(calls, 3);
});

test('a real error (404, auth) is not retried', async () => {
  let calls = 0;
  await assert.rejects(retryTransientRead(async () => { calls++; throw new Error('HTTP 404: Not Found'); }, [1, 1]), /404/);
  assert.equal(calls, 1);
});

test('the transient pattern matches what pr-watch actually logged', () => {
  for (const s of ['Post "https://api.github.com/graphql": EOF', 'Get "https://x/y": net/http: TLS handshake timeout', 'HTTP 502: Bad Gateway'])
    assert.ok(TRANSIENT_NET.test(s), s);
  for (const s of ['HTTP 401: Bad credentials', 'GraphQL: Could not resolve to a PullRequest']) assert.ok(!TRANSIENT_NET.test(s), s);
});

test('a gh run that dies with no stderr (timeout kill or silent exit) is retried, not reported (rows-backend#2016, Dec 2)', () => {
  for (const s of ['gh api --paginate timed out (ETIMEDOUT, killed by SIGTERM)', 'gh api --paginate failed with no stderr (exit 1, i/o timeout or dropped connection)'])
    assert.ok(TRANSIENT_NET.test(s), s);
});
