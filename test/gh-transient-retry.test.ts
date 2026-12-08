import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryTransientRead, TRANSIENT_NET } from '../src/gh.ts';
import { ghErrorLine, prReply } from '../bin/gh-enrich.mjs';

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
  for (const s of ['Post "https://api.github.com/graphql": EOF', 'Get "https://x/y": net/http: TLS handshake timeout', 'HTTP 502: Bad Gateway', 'gh: Something went wrong while executing your query on 2026-12-08T19:36:42Z. Please include `C92F:298E1E` when reporting this issue.'])
    assert.ok(TRANSIENT_NET.test(s), s);
  for (const s of ['HTTP 401: Bad credentials', 'GraphQL: Could not resolve to a PullRequest']) assert.ok(!TRANSIENT_NET.test(s), s);
});

test('a gh run that dies with no stderr (timeout kill or silent exit) is retried, not reported (rows-backend#2016, Dec 2)', () => {
  for (const s of ['gh api --paginate timed out (ETIMEDOUT, killed by SIGTERM)', 'gh api --paginate failed with no stderr (exit 1, i/o timeout or dropped connection)'])
    assert.ok(TRANSIENT_NET.test(s), s);
});

test('pr-watch PR read (prDataAsync) names a silent gh failure so it is retried, not reported (rows-backend#1838, Dec 2)', () => {
  const args = ['api', 'graphql', '-f', 'query=query($o:String!){...}'];
  const silent = ghErrorLine(args, Object.assign(new Error('Command failed: gh api graphql -f query=...'), { code: 1 }), '');
  assert.ok(TRANSIENT_NET.test(silent), silent);
  const killed = ghErrorLine(args, Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), '');
  assert.ok(TRANSIENT_NET.test(killed), killed);
  assert.equal(ghErrorLine(args, new Error('x'), 'HTTP 401: Bad credentials\nmore'), 'HTTP 401: Bad credentials');
});

test('only src/gh.ts runs gh, so every caller gets the silent-exit/timeout naming and retry (feed pr-status failures on rows-backend#2012 and 3 more, Dec 3)', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = new URL('../src/', import.meta.url);
  const offenders = readdirSync(dir).filter((f) => f.endsWith('.ts') && f !== 'gh.ts')
    .filter((f) => /\b(execFile|execFileSync|spawn|spawnSync)\(\s*['"]gh['"]/.test(readFileSync(new URL(f, dir), 'utf8')));
  assert.deepEqual(offenders, []);
});

test('gh output that should be JSON but is empty or cut off counts as a dropped connection and is retried (pr-watch search + feed #2085, Dec 3)', async () => {
  const { expectsJson } = await import('../src/gh.ts');
  assert.ok(expectsJson(['search', 'prs', '--owner', 'ROWSHR', '--json', 'number,repository']));
  assert.ok(expectsJson(['api', 'graphql', '-f', 'query=x']));
  assert.ok(expectsJson(['api', '--paginate', '--slurp', 'repos/x/y/pulls/1/comments']));
  assert.ok(!expectsJson(['api', 'user', '--jq', '.login']));
  assert.ok(!expectsJson(['api', '--paginate', 'repos/x/y/pulls']));
  assert.ok(!expectsJson(['pr', 'checkout', '12']));
  assert.ok(TRANSIENT_NET.test('gh search prs returned cut-off output (0 bytes, unexpected EOF)'));
});

test('prReply: cut-off output and GraphQL server errors are retried as transient; a real PR comes back (rows-backend#1820, Dec 8 2026)', () => {
  assert.deepEqual(prReply('{"data":{"repository":{"pullRequest":{"number":1820}}}}'), { number: 1820 });
  assert.equal(prReply('{"data":{"repository":{"pullRequest":null}}}'), null);
  for (const out of ['', '{"data":{"repository":{"pullRe']) {
    assert.throws(() => prReply(out), (e: Error) => TRANSIENT_NET.test(e.message));
  }
  assert.throws(() => prReply('{"errors":[{"message":"Something went wrong while executing your query. Please include ABC in any email"}]}'), (e: Error) => TRANSIENT_NET.test(e.message));
  assert.throws(() => prReply('{"errors":[{"message":"Could not resolve to a Repository"}]}'), (e: Error) => !TRANSIENT_NET.test(e.message) && /Could not resolve/.test(e.message));
});
