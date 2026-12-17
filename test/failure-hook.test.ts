import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { failureHookOff, scratchBoard, reportFailure, reportWakeFailure, scrub, wireFailureHook, DEDUPE_MS } from '../src/failure-hook.ts';
import { retryFailedWakes, sendWake } from '../src/bot-wake.ts';
import { startAdaptivePoller, startPoller } from '../src/gh.ts';
import { createApp } from '../src/server.ts';

// Synthetic fixtures only: a temp .env with a dummy Grok Bot webhook, a recording fetch, in-memory DBs.
const T0 = Date.parse('2026-11-26T10:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const envFile = () => {
  const f = join(mkdtempSync(join(tmpdir(), 'ab-failhook-')), '.env');
  writeFileSync(f, 'AGENT_BOARD_WEBHOOK_URL=https://grok.example.test/hook\nAGENT_BOARD_WEBHOOK_AUTH=Bearer dummy-secret-value\n');
  return f;
};
function setup(ok = true) {
  const db = open(':memory:');
  const calls: any[] = [];
  const fetchImpl = async (url: string, init: { body: string }) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok, status: ok ? 200 : 500 }; };
  wireFailureHook(db, { envFile: envFile(), fetchImpl });
  return { db, calls };
}
const outbox = (db: ReturnType<typeof open>) => db.prepare('SELECT * FROM wake_outbox ORDER BY id').all() as any[];
const loud = async <T>(fn: () => Promise<T>): Promise<{ r: T; lines: string[] }> => {
  const l = console.log, e = console.error, lines: string[] = [];
  console.log = () => {}; console.error = (...m: unknown[]) => void lines.push(m.join(' '));
  try { return { r: await fn(), lines }; } finally { console.log = l; console.error = e; }
};
afterEach(() => wireFailureHook(null));

test('a failure wakes Grok Bot once with kind, error and ref, and leaves a wake_outbox row', async () => {
  const { db, calls } = setup();
  await loud(() => reportFailure(db, { kind: 'poller', ref: 'feed', error: new Error('boom at https://x.example.test/a?token=abc123'), now: at(0) }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://grok.example.test/hook');
  const b = calls[0].body;
  assert.equal(b.event, 'board.failure');
  assert.equal(b.wake, 'act');
  assert.equal(b.failure_kind, 'poller');
  assert.equal(b.ref, 'feed');
  assert.match(b.error, /^boom at/);
  assert.doesNotMatch(JSON.stringify(b), /abc123|x\.example\.test|dummy-secret/);
  assert.match(b.instruction, /prevent|stop it happening again/);
  const rows = outbox(db);
  assert.deepEqual(rows.map((r) => [r.task, r.bot, r.state]), [['failure-hook', 'Grok Bot', 'completed']]);
});

test('the same failure inside 10 minutes is deduped; a different error or ref, or 10 minutes later, wakes again', async () => {
  const { db, calls } = setup();
  const f = (kind: string, ref: string, error: string, ms: number) => loud(() => reportFailure(db, { kind, ref, error, now: at(ms) }));
  await f('poller', 'feed', 'HTTP 502 after 31 ms', 0);
  await f('poller', 'feed', 'HTTP 502 after 44 ms', 5 * MIN); // same once numbers are normalised
  assert.equal(calls.length, 1);
  await f('poller', 'feed', 'socket hang up', 6 * MIN);
  await f('poller', 'other', 'HTTP 502 after 31 ms', 6 * MIN);
  assert.equal(calls.length, 3);
  await f('poller', 'feed', 'HTTP 502 after 31 ms', DEDUPE_MS + MIN);
  assert.equal(calls.length, 4);
  assert.equal(outbox(db).length, 4);
});

test('no loop: a failed wake to Grok Bot is only logged loudly, and the hook never throws', async () => {
  const { db, calls } = setup(false);
  const { r, lines } = await loud(() => reportFailure(db, { kind: 'poller', ref: 'feed', error: 'x', now: at(0) }));
  assert.equal(r, undefined);
  assert.equal(calls.length, 1); // the one attempt; no wake about the failed wake
  assert.ok(lines.some((l) => /FAILURE HOOK: could not wake Grok Bot/.test(l)));
  assert.equal(outbox(db).length, 1);
  // A failed wake to Grok Bot from anywhere else is not reported either; one to another bot is.
  await loud(async () => { reportWakeFailure(db, 'Grok Bot', 'rewake', 'down', at(20 * MIN)); reportWakeFailure(db, 'grok bot', 'rewake', 'down', at(20 * MIN)); });
  assert.equal(calls.length, 1);
  await loud(async () => { reportWakeFailure(db, 'QA', 'pr-watch', 'down', at(20 * MIN)); });
  assert.equal(calls.length, 1, 'a first failure is not an alert: the outbox still retries it');
  await loud(async () => { reportWakeFailure(db, 'QA', 'pr-watch', 'down', at(20 * MIN), true); });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.failure_kind, 'wake');
  // Never throws, even with a broken DB; unwired it does nothing.
  const broken = open(':memory:');
  broken.close();
  const b = await loud(() => reportFailure(broken, { kind: 'x', ref: 'y', error: 'z' }));
  assert.equal(b.r, undefined);
  assert.ok(b.lines.some((l) => /FAILURE HOOK failed/.test(l)));
  wireFailureHook(null);
  assert.equal(await reportFailure(db, { kind: 'x', ref: 'y', error: 'z' }), undefined);
});

// Card eggbot-bots-wake-failure-after-retries (Eric, Dec 17 2026 4:41 PM ET: "Yes, alert only after retries fail"): Engineer's 3:35 PM ET blip went
// through on the 3:36 PM retry yet raised an alert. Now the first failure writes a quiet line, and the alert waits for every outbox retry to fail.
test('a failed wake to another bot alerts only after the outbox retries (1, 5, 15, 60 min) all fail; one to Grok Bot never does', async () => {
  const { db, calls } = setup();
  const t0 = at(0).getTime();
  const wake = (bot: string) => sendWake({ db, send: async () => false, payload: { to_bot: bot }, task: 'pr-watch', bot, at: at(0).toISOString(), refs: [bot], okLine: 'ok', failLine: 'failed' });
  const settle = () => new Promise((r) => setTimeout(r, 20));
  await loud(async () => { await wake('Grok Bot'); await wake('QA'); await settle(); });
  assert.equal(calls.length, 0, 'no alert on the first failure');
  const quietLines = db.prepare("SELECT text FROM activity_log WHERE kind = 'wake.retrying'").all() as { text: string }[];
  assert.equal(quietLines.length, 1, 'one quiet line, for QA only');
  assert.match(quietLines[0].text, /QA's wake \(pr-watch\) failed: webhook did not accept\. The outbox retries it/);
  const retry = (min: number) => loud(() => retryFailedWakes(db, new Date(t0 + min * MIN).toISOString(), { send: async () => false, hasLink: () => true }));
  for (const m of [1, 6, 21, 81]) { await retry(m); await settle(); assert.equal(calls.length, 0, 'retry at minute ' + m + ' failed quietly'); }
  await retry(200);
  await settle();
  assert.equal(calls.length, 1, 'retries ran out: one alert, about QA');
  assert.match(calls[0].body.ref, /pr-watch:QA/);
  await retry(300);
  await settle();
  assert.equal(calls.length, 1);
});

test('a wake that fails once and goes through on the 1-minute retry never alerts', async () => {
  const { db, calls } = setup();
  const t0 = at(0).getTime();
  await loud(async () => { await sendWake({ db, send: async () => false, payload: { to_bot: 'Engineer' }, task: 'rewake', bot: 'engineer', at: at(0).toISOString(), refs: ['x'], okLine: 'ok', failLine: 'failed' }); });
  await loud(() => retryFailedWakes(db, new Date(t0 + MIN).toISOString(), { send: async () => true, hasLink: () => true }));
  await loud(() => retryFailedWakes(db, new Date(t0 + 300 * MIN).toISOString(), { send: async () => true, hasLink: () => true }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 0);
});

test('scrub removes URLs, auth values and token-shaped strings and clips', () => {
  const s = scrub('Authorization: Bearer abc.def https://h.example.test/x SLACK_TOKEN=xoxb-123-456 ghp_abcdefghijklmnop ' + 'a'.repeat(400));
  assert.doesNotMatch(s, /abc\.def|h\.example|xoxb|ghp_|aaaaaaaa/);
  assert.ok(s.length <= 300);
});

test('wiring: startPoller reports a failing pass', async () => {
  const { db, calls } = setup();
  const stop = startPoller('demo-poller', async () => { throw new Error('pass exploded'); }, 3_600_000);
  const { } = await loud(async () => { await new Promise((r) => setTimeout(r, 50)); });
  stop();
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].body.failure_kind, calls[0].body.ref, calls[0].body.error], ['poller', 'demo-poller', 'pass exploded']);
  assert.equal(outbox(db).length, 1);
});

test('wiring: a poller pass failing on one transient blip (HTTP 503) is not reported; a second failure in a row is', async () => {
  const { calls } = setup();
  let runs = 0;
  const stop = startAdaptivePoller('blip-poller', async () => { runs++; if (runs <= 2) throw new Error('HTTP 503: 503 Service Unavailable'); }, () => 20);
  await loud(async () => { await new Promise((r) => setTimeout(r, 15)); });
  assert.equal(calls.length, 0);
  await loud(async () => { await new Promise((r) => setTimeout(r, 80)); });
  stop();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.ref, 'blip-poller');
});

test('wiring: the server onError reports a throwing route as a 500', async () => {
  const { db, calls } = setup();
  const app = createApp(db, { now: () => at(0) });
  db.exec('DROP TABLE tasks');
  const { r } = await loud(async () => { const res = await app.request('/api/tasks'); await new Promise((x) => setTimeout(x, 20)); return res.status; });
  assert.equal(r, 500);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].body.failure_kind, calls[0].body.ref], ['request', 'GET /api/tasks']);
});

test('detached failure wakes are off under any test runner, even with telemetry turned on (no test can wake the live Grok Bot)', () => {
  assert.equal(failureHookOff({ NODE_TEST_CONTEXT: 'child', TELEMETRY_DB: '/tmp/t.db' }), true);
  assert.equal(failureHookOff({ VITEST: 'true' }), true);
  assert.equal(failureHookOff({ AB_FAILURE_HOOK_DISABLE: '1' }), true);
  assert.equal(failureHookOff({ AB_TELEMETRY_DISABLE: '1' }), false);
  assert.equal(failureHookOff({}), false);
  assert.equal(failureHookOff(), true); // this very run
});

import { failureKey } from '../src/failure-hook.ts';
import { parseSayRef } from '../src/item-keys.ts';
test('a failure wake key is a valid ab say --ref, even when the ref has spaces', () => {
  const key = failureKey('refusal', 'Grok Bot:say');
  assert.equal(key, 'failure:refusal:Grok-Bot:say');
  assert.deepEqual(parseSayRef(key), { kind: 'item', key });
});

test('a CLI refusal on a scratch board (demo copy) never wakes the real Grok Bot', () => {
  assert.equal(scratchBoard('/workspace/grok-waiting-demo/board.db', '/workspace/agent-board-data/board.db'), true);
  assert.equal(scratchBoard('/workspace/agent-board-data/board.db', '/workspace/agent-board-data/board.db'), false);
  assert.equal(scratchBoard('/workspace/agent-board-data/../agent-board-data/board.db', '/workspace/agent-board-data/board.db'), false);
  assert.equal(scratchBoard('/tmp/x.db', null), false); // no .env: keep reporting
});
