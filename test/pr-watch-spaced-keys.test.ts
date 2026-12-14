import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { assertProvableKeys, checkItemKey, checkNameFromKey, isItemKey, itemKey, parseSayRef, unprovableKeys } from '../src/item-keys.ts';
import { recordWakeTarget, wakeBot } from '../src/bot-wake.ts';
import { freezeClock, runPrWatch, settleProof, syncWatchdog, STALE_SYNC_MS, type PrWatchPayload } from '../src/pr-watch.ts';
import { decideWork, LEASE_MS, type ExecFacts } from '../src/work-ledger.ts';
import { lastAbCallForPr, BUSY_WINDOW_MS } from '../src/bot-activity.ts';
import { _resetTelemetryForTests, closeTelemetry, emit } from '../src/telemetry.ts';

type Json = Record<string, any>;
const FLAKY = 'Flaky Test Check (Run 10)';
const T0 = Date.parse('2026-12-12T21:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const iso = (ms: number) => at(ms).toISOString();
const base = 'https://github.com/ROWSHR/rows-backend/pull/';
const run = (n: string) => base.replace('pull/', 'actions/runs/') + encodeURIComponent(n).replace(/%/g, '');

// ── 1. keys ─────────────────────────────────────────────────────────────
test('a check name with spaces and parentheses makes a key every consumer accepts: itemKey, isItemKey, parseSayRef and checkNameFromKey', () => {
  const key = checkItemKey('rows-backend', 2104, FLAKY);
  assert.equal(key, 'chk:rows-backend/2104:Flaky%20Test%20Check%20%28Run%2010%29');
  assert.ok(isItemKey(key));
  assert.deepEqual(parseSayRef(key), { kind: 'item', key });
  assert.equal(checkNameFromKey(key), FLAKY);
  assert.deepEqual(unprovableKeys([key]), []);
  assert.doesNotThrow(() => assertProvableKeys([key]));
  assert.doesNotMatch(key, /[\s()'"\x60$&;|<>*?!\\#{}[\]^]/, 'safe to paste unquoted into a shell');
});

test('plain check names keep their key; unsafe characters, a percent sign and tabs round-trip', () => {
  assert.equal(checkItemKey('rows-backend', 2365, 'test'), 'chk:rows-backend/2365:test');
  assert.equal(checkItemKey('rows-backend', 1, 'lint/phpstan'), 'chk:rows-backend/1:lint/phpstan');
  for (const name of ['100% done', 'a\tb\nc', "it's \"quoted\" $(rm) & ; | <x>", 'unicode\u00a0space', 'Tests (PHP 8.3) / unit']) {
    const key = checkItemKey('rows-backend', 7, name);
    assert.ok(isItemKey(key), key);
    assert.equal(parseSayRef(key).kind, 'item', key);
    assert.equal(checkNameFromKey(key), name);
  }
  assert.equal(checkNameFromKey('chk:rows-backend/1:Flaky Test Check (Run 5)'), 'Flaky Test Check (Run 5)', 'a key minted with the raw name still reads');
  assert.equal(checkNameFromKey('pr:rows-backend/1'), null);
});

test('itemKey encodes whitespace itself, so no producer can mint a key its proof refuses', () => {
  assert.equal(itemKey('chk', 'rows-backend/9:a b'), 'chk:rows-backend/9:a%20b');
  assert.ok(isItemKey(itemKey('blk', 'rows-backend/9:conflict:x y')));
});

test('assertProvableKeys names the real problem: whitespace says whitespace, an unknown kind says to add the kind', () => {
  assert.throws(() => assertProvableKeys(['chk:rows-backend/1:a b']), /contains whitespace/);
  assert.throws(() => assertProvableKeys(['chk:rows-backend/1:a b']), (e: Error) => !/add the kind/.test(e.message));
  assert.throws(() => assertProvableKeys(['bogus:1']), /unknown kind "bogus"; add the kind to ITEM_KEY_KINDS/);
});

// ── 2. pr-watch with a spaced check name ────────────────────────────────
const fail = (name: string) => ({ __typename: 'CheckRun', name, conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: run(name) });
const pass = (name: string) => ({ __typename: 'CheckRun', name, conclusion: 'SUCCESS', status: 'COMPLETED', detailsUrl: run(name) });
const pr = (num: number, checks: Json[], sha = 'aaa'): Json => ({
  url: base + num, headRefOid: sha, reviewThreads: { nodes: [] }, reviews: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
});
function setup(initial: Record<number, Json>, sendOk = true) {
  const db = open(':memory:');
  let data = initial;
  let ok = sendOk;
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), ok);
  const deps = { listPrs: async () => Object.keys(data).map((n) => ({ repo: 'rows-backend', number: Number(n) })), prData: (_r: string, n: number) => data[n] ?? null };
  return {
    db, sent, set: (d: Record<number, Json>) => void (data = d), setOk: (v: boolean) => void (ok = v),
    run: (ms: number) => runPrWatch(db, at(ms), send, deps),
    targets: () => db.prepare("SELECT item_key, state, item_kind, branch_sha_at_wake FROM wake_targets WHERE item_key LIKE 'chk:%' ORDER BY item_key").all() as Json[],
    lastSync: () => (db.prepare("SELECT value FROM pr_watch_meta WHERE key = 'last_sync'").get() as Json | undefined)?.value as string | undefined,
  };
}

test('regression Dec 12 2026: a failed "Flaky Test Check (Run 10)" next to "test" wakes Engineer with provable keys, last_sync advances, and a pass closes its target', async () => {
  const e = setup({ 2104: pr(2104, []) });
  await e.run(0);
  e.set({ 2104: pr(2104, [fail('test'), fail(FLAKY)]) });
  const r = await e.run(10 * MIN);
  assert.equal(r.woke, true, 'the wake went out; one spaced name did not abort the pass');
  assert.equal(e.lastSync(), iso(10 * MIN), 'last_sync advanced');
  const keys = ((e.sent[0] as Json).wake?.items ?? (e.sent[0] as Json).items).map((i: Json) => i.key) as string[];
  assert.deepEqual(keys.sort(), ['chk:rows-backend/2104:Flaky%20Test%20Check%20%28Run%2010%29', 'chk:rows-backend/2104:test']);
  for (const k of keys) assert.equal(parseSayRef(k).kind, 'item', k);
  assert.deepEqual(e.targets().map((t) => [t.item_key, t.state]), [['chk:rows-backend/2104:Flaky%20Test%20Check%20%28Run%2010%29', 'waiting'], ['chk:rows-backend/2104:test', 'waiting']]);
  // The spaced check passes: its target is found by the decoded name and closed; "test" still fails and stays waiting.
  e.db.prepare("UPDATE wake_targets SET item_kind = 'check' WHERE item_key LIKE 'chk:%'").run();
  settleProof(e.db, 'rows-backend#2104', pr(2104, [fail('test'), pass(FLAKY)]), iso(15 * MIN));
  assert.deepEqual(e.targets().map((t) => [t.item_key.includes('Flaky') ? 'flaky' : 'test', t.state]), [['flaky', 'acted'], ['test', 'waiting']]);
});

test('the failure notice says "Engineer is on it" only when the act wake was delivered', async () => {
  for (const [ok, claim] of [[true, true], [false, false]] as const) {
    const e = setup({ 5: pr(5, []) }, ok);
    await e.run(0);
    e.set({ 5: pr(5, [fail(FLAKY)]) });
    await e.run(10 * MIN);
    const [n] = e.db.prepare("SELECT text FROM activity_log WHERE kind = 'ci.failed'").all() as Json[];
    assert.ok(n, 'the failure is announced either way');
    assert.equal(/Engineer is on it/.test(n.text), claim, n.text);
  }
});

// ── 2b. one bad key does not abort the wake ─────────────────────────────
const item = (key: string) => ({ key, kind: 'check', ref: key, link: null });
const wake = (db: ReturnType<typeof open>, items: Json[], sent: Json[]) => wakeBot({
  db, kind: 'act', bot: 'engineer', task: 'pr-watch', at: iso(0), refs: [], okLine: '', failLine: '', items: items as any, payload: { to_bot: 'Engineer' },
  send: async (p: Json) => (sent.push(p), true),
} as any);

test('wakeBot leaves out an item whose key its proof would refuse and still wakes for the rest', async () => {
  const db = open(':memory:');
  const sent: Json[] = [];
  const quietly = async <T>(f: () => Promise<T>) => { const w = console.error; console.error = () => {}; try { return await f(); } finally { console.error = w; } };
  assert.equal(await quietly(() => wake(db, [item('chk:rows-backend/1:a b'), item('chk:rows-backend/1:ok')], sent)), true);
  assert.equal(sent.length, 1);
  assert.deepEqual((sent[0].items as Json[]).map((i) => i.key), ['chk:rows-backend/1:ok']);
  assert.deepEqual((db.prepare('SELECT item_key FROM wake_targets').all() as Json[]).map((r) => r.item_key), ['chk:rows-backend/1:ok']);
  assert.equal(await quietly(() => wake(db, [item('bogus:1')], sent)), false, 'nothing valid left: nothing sent');
  assert.equal(sent.length, 1);
});

// ── 2c. watchdog ────────────────────────────────────────────────────────
test('the watchdog flags a last_sync older than 10 minutes and nothing else', () => {
  const db = open(':memory:');
  assert.equal(syncWatchdog(db, at(0)), false, 'never synced: nothing to compare');
  db.prepare("INSERT INTO pr_watch_meta (key, value) VALUES ('last_sync', ?)").run(iso(0));
  assert.equal(syncWatchdog(db, at(STALE_SYNC_MS - MIN)), false);
  assert.equal(syncWatchdog(db, at(STALE_SYNC_MS + MIN)), true);
});

test('Dec 14 2026: the watchdog skips frozen box time and the pass that just finished, and still flags real staleness', () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO pr_watch_meta (key, value) VALUES ('last_sync', ?)").run(iso(0));
  assert.equal(syncWatchdog(db, at(39 * MIN), undefined, at(0)), false, 'a 39 min pass that stamped last_sync at its start is fresh');
  const clock = freezeClock(T0);
  for (let s = 5; s <= 60; s += 5) clock.tick(T0 + s * 1000);
  clock.tick(T0 + 60_000 + 30 * MIN); // the heartbeat lands 30 min late: the box was frozen
  assert.equal(syncWatchdog(db, at(31 * MIN + 30_000), clock), false, '30 min frozen of 31.5 min is not staleness');
  assert.equal(syncWatchdog(db, at(31 * MIN + 30_000)), true, 'without the clock the same age is stale');
  for (let ms = 31 * MIN + 35_000; ms <= 42 * MIN; ms += 5_000) clock.tick(T0 + ms); // awake again, heartbeat on time
  assert.equal(syncWatchdog(db, at(42 * MIN), clock, at(41 * MIN)), true, 'over 10 min awake with no finished pass is stale');
});

// ── 3. a new head re-arms a finished failed-check target ────────────────
const CHK = (sha: string, label = 'test failed') => ({ kind: 'pr' as const, bot: 'Engineer' as const, item_key: 'chk:rows-backend/2365:test', pr: 'rows-backend#2365', label, link: null, wake_kind: 'act' as const, item_kind: 'check', sha });
const row = (db: ReturnType<typeof open>) => db.prepare("SELECT state, retries, woken_at, branch_sha_at_wake AS sha, label FROM wake_targets WHERE item_key = 'chk:rows-backend/2365:test'").get() as Json;

test('recordWakeTarget: an acted, closed or gave-up failed-check target is re-armed by a wake at a new head, and left alone at the same head', () => {
  for (const state of ['acted', 'closed', 'gave-up']) {
    const db = open(':memory:');
    recordWakeTarget(db, CHK('bad9cb5'), iso(0));
    db.prepare('UPDATE wake_targets SET state = ?, retries = 2').run(state);
    recordWakeTarget(db, CHK('bad9cb5', 'same head'), iso(5 * MIN));
    assert.deepEqual([row(db).state, row(db).retries, row(db).label], [state, 2, 'test failed'], state + ': same head leaves it alone');
    recordWakeTarget(db, CHK('6c15a81', 'new head'), iso(40 * MIN));
    assert.deepEqual([row(db).state, row(db).retries, row(db).woken_at, row(db).sha, row(db).label], ['waiting', 0, iso(40 * MIN), '6c15a81', 'new head'], state);
  }
});

test('a new head does not re-arm a finished comment target, and a waiting failed-check target keeps its retries', () => {
  const db = open(':memory:');
  const c = { kind: 'pr' as const, bot: 'Engineer' as const, item_key: 'prc:rows-backend/9:31', pr: 'rows-backend#9', label: 'c', link: null, wake_kind: 'act' as const, comment_id: '31', sha: 'one' };
  recordWakeTarget(db, c, iso(0));
  db.prepare("UPDATE wake_targets SET state = 'acted'").run();
  recordWakeTarget(db, { ...c, sha: 'two' }, iso(MIN));
  assert.equal((db.prepare('SELECT state FROM wake_targets').get() as Json).state, 'acted');
  const d = open(':memory:');
  recordWakeTarget(d, CHK('a'), iso(0));
  d.prepare('UPDATE wake_targets SET retries = 1').run();
  recordWakeTarget(d, CHK('b'), iso(MIN));
  assert.deepEqual([row(d).state, row(d).retries], ['waiting', 1]);
});

// ── 4. owner_busy is per item ───────────────────────────────────────────
const facts = (o: Partial<ExecFacts>): ExecFacts => ({ now: T0, activeTarget: false, dispatchedAt: T0 - 2 * LEASE_MS, leaseUntil: T0 - LEASE_MS, lastCall: new Date(T0 - 2 * MIN).toISOString(), claudeRunning: false, waitingOn: null, cardOpen: false, attempts: 1, nextTryAt: T0 - MIN, ...o });

test('decideWork: an ab call on another PR no longer holds this PR\'s lapsed lease as working', () => {
  const recent = new Date(T0 - 2 * MIN).toISOString();
  assert.equal(decideWork(facts({ lastItemCall: null })).reason, 'redispatch_unhandled', 'Engineer was busy elsewhere, not here');
  assert.equal(decideWork(facts({ lastItemCall: null })).action, 'dispatch');
  assert.equal(decideWork(facts({ lastItemCall: recent })).reason, 'owner_busy');
  assert.equal(decideWork(facts({ lastItemCall: new Date(T0 - BUSY_WINDOW_MS - MIN).toISOString() })).action, 'dispatch');
  assert.equal(decideWork(facts({})).reason, 'owner_busy', 'no per-item fact: the owner\'s latest call decides, as before');
});

test('lastAbCallForPr reads only ab calls that name that PR (repo#N or a bare card-id number)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'busy-pr-'));
  process.env.TELEMETRY_DB = join(dir, 'telemetry.db');
  _resetTelemetryForTests();
  try {
    const ev = (uid: string, ms: number, o: Json) => emit({ source: 'ab_cli', kind: 'ab.say', event_uid: uid, occurred_at: iso(ms), ended_at: iso(ms + 1000), ...o });
    ev('e1', 0, { bot: 'Engineer', pr: 'rows-backend#2104' });
    ev('e2', 5 * MIN, { bot: 'Engineer', pr: '2104' });
    ev('e3', 9 * MIN, { bot: 'Engineer', pr: 'rows-backend#2365' });
    ev('e4', 9 * MIN, { bot: 'QA', pr: 'rows-backend#2104' });
    assert.equal(lastAbCallForPr('Engineer', 'rows-backend', 2104), iso(5 * MIN + 1000));
    assert.equal(lastAbCallForPr('Engineer', 'rows-backend', 2365), iso(9 * MIN + 1000));
    assert.equal(lastAbCallForPr('Engineer', 'rows-backend', 2328), null);
    assert.equal(lastAbCallForPr('engineer', 'rows-backend', 2104, iso(6 * MIN)), null);
  } finally { closeTelemetry(); delete process.env.TELEMETRY_DB; _resetTelemetryForTests(); }
});
