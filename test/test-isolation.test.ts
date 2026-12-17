import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { open } from '../src/db.ts';
import { deliverToBot } from '../src/deliver.ts';
import { makeNotify } from '../src/webhook.ts';
import { isTestRun, LIVE_BOARD_DB_PATH, wakeFetch } from '../src/test-run.ts';

// Eric, Dec 17 2026 2:18 PM ET, card eggbot-bots-test-wake-isolation: "Yes, isolate tests and drop non-feed infra events".
// Before: a test without a grokSend stub reached Grok Bot's real webhook from the repo .env (rows-backend#61 "test", run 888).
type Json = Record<string, any>;
const dir = mkdtempSync(join(tmpdir(), 'test-isolation-'));
const envWith = (url: string) => { const f = join(dir, 'env-' + Math.random().toString(36).slice(2)); writeFileSync(f, 'AGENT_BOARD_WEBHOOK_URL=' + url + '\nAGENT_BOARD_WEBHOOK_AUTH=Bearer x\n'); return f; };
const payload = { event: 'ci.infra', to_bot: 'Grok Bot', item_key: 'ci-infra:9ecd49fc2686', prs: ['rows-backend#61'] };

test('a test run is NODE_ENV=test, node --test or vitest; the live server is none of them', () => {
  assert.equal(isTestRun({ NODE_ENV: 'test' }), true);
  assert.equal(isTestRun({ NODE_TEST_CONTEXT: 'child-v8' }), true);
  assert.equal(isTestRun({ VITEST: 'true' }), true);
  assert.equal(isTestRun({ NODE_ENV: 'production' }), false);
  assert.equal(isTestRun({}), false);
});

test('under a test run the default wake fetch never reaches a real webhook; a loopback stub and the live server still get the POST', async () => {
  const calls: string[] = [];
  const f = async (url: string, _init: unknown) => (calls.push(url), { ok: false, status: 500 });
  const guarded = wakeFetch(f, { NODE_ENV: 'test' });
  assert.deepEqual(await guarded('https://example.com/hook', {}), { ok: true, status: 200 });
  assert.deepEqual(calls, [], 'no network call');
  assert.equal((await guarded('http://127.0.0.1:9/hook', {})).status, 500, 'a 127.0.0.1 stub server is called');
  assert.equal((await guarded('http://localhost:9/hook', {})).status, 500);
  assert.equal(wakeFetch(f, {}), f, 'outside a test run it is plain fetch');
});

test('deliverToBot with no fetchImpl and a real webhook in .env: no-op under npm test (example.invalid would fail if it were fetched)', async () => {
  const db = open(':memory:');
  assert.equal(await deliverToBot(db, payload, { envFile: envWith('https://example.invalid/hook'), allowDefaultFor: 'Grok Bot' }), 'delivered');
  const notify = makeNotify({ url: 'https://example.invalid/hook' } as any);
  assert.equal(await notify({ event: 'decision.answered' } as any), 'sent');
});

test('deliverToBot still posts to a loopback stub server under a test run', async () => {
  const got: Json[] = [];
  const srv = createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { got.push(JSON.parse(b)); res.end('ok'); }); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    const port = (srv.address() as { port: number }).port;
    const db = open(':memory:');
    assert.equal(await deliverToBot(db, payload, { envFile: envWith('http://127.0.0.1:' + port + '/hook'), allowDefaultFor: 'Grok Bot' }), 'delivered');
    assert.equal(got.length, 1);
    assert.equal(got[0].item_key, 'ci-infra:9ecd49fc2686');
  } finally { srv.close(); }
});

test('a test run never opens the live board DB', () => {
  assert.throws(() => open(LIVE_BOARD_DB_PATH), /live board DB/);
});

test('npm test runs against its own temp data dir', { skip: !process.env.AB_TEST_DATA_DIR && 'not run through npm test' }, () => {
  const d = resolve(process.env.AB_TEST_DATA_DIR!);
  assert.equal(process.env.NODE_ENV, 'test');
  assert.ok(!d.startsWith('/workspace/agent-board-data'));
  for (const k of ['AGENT_BOARD_DB', 'AB_GITHUB_WRITES_FILE', 'AB_GH_NONCE_DIR', 'AB_WORK_JOBS_DIR', 'AB_FLOW_HEARTBEAT_FILE']) {
    assert.ok(resolve(process.env[k]!).startsWith(d + '/'), k + ' is inside the temp dir');
  }
  assert.equal(process.env.TELEMETRY_DB, undefined);
});
