import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { saveCredentials } from '../src/cursor-auth.ts';
import { backoffMs } from '../src/cursor-api.ts';
import { _resetTelemetryForTests, closeTelemetry } from '../src/telemetry.ts';
import { AUTH_CARD_NOTICE, AUTH_CARD_TEXT, applyRetention, collectorHealth, importCsv, openCollectorDb, runPass, withLock, type CollectorDeps } from '../src/usage-collector.ts';

// No network: a fake DashboardService keyed by method. Fixtures are the redacted real responses (test/fixtures/cursor).
const fx = (m: string) => JSON.parse(readFileSync(new URL(`./fixtures/cursor/${m}.json`, import.meta.url), 'utf8'));
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (expInSec: number) => `${b64({ alg: 'none' })}.${b64({ sub: 'auth0|user-1', exp: Math.floor(Date.now() / 1000) + expInSec })}.sig-${Math.random().toString(36).slice(2)}`;

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Handler = (body: any, n: number) => Reply;
let handlers: Record<string, Handler>;
let calls: { method: string; body: any }[];
let refreshReply: Reply;
let dir: string;
let db: DatabaseSync;
let cards: number;
let slept: number[];

const fetchImpl = (async (url: string, init: any = {}) => {
  const u = String(url);
  if (u.endsWith('/oauth/token')) {
    const r = refreshReply;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  }
  const method = u.split('/').pop()!;
  const body = init.body ? JSON.parse(init.body) : {};
  calls.push({ method, body });
  const n = calls.filter((c) => c.method === method).length;
  const r = (handlers[method] ?? (() => ({ status: 200, body: fx(method) })))(body, n);
  return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers });
}) as unknown as typeof fetch;

const deps = (extra: Partial<CollectorDeps> = {}): CollectorDeps => ({
  db, fetchImpl, sleep: async (ms) => { slept.push(ms); }, raiseAuthCard: () => { cards++; return true; },
  agentNames: () => new Map([['<bot-1>', 'Engineer']]), env: { USAGE_CALL_SPACING_MS: '0', USAGE_PAGE_SIZE: '2' }, ...extra,
});

const rows = (sql: string, ...a: any[]) => db.prepare(sql).all(...a) as any[];
const one = (sql: string, ...a: any[]) => db.prepare(sql).get(...a) as any;
const event = (id: string, ts: number, cents = 4.1) => ({ ...fx('GetFilteredUsageEvents').usageEventsDisplay[0], usageEventId: id, timestamp: String(ts), chargedCents: cents });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-col-'));
  process.env.TELEMETRY_DB = join(dir, 'telemetry.db');
  process.env.CURSOR_USAGE_CRED_DIR = join(dir, 'cred');
  _resetTelemetryForTests();
  saveCredentials({ accessToken: jwt(3600), refreshToken: 'rt-test' });
  db = openCollectorDb(process.env.TELEMETRY_DB);
  handlers = {};
  calls = [];
  cards = 0;
  slept = [];
  refreshReply = { status: 200, body: { access_token: jwt(3600), refresh_token: 'rt-2' } };
});
afterEach(() => {
  db.close();
  closeTelemetry();
});

test('quota + detail from fixtures: typed columns, original units, bot names from agent profiles', async () => {
  const r = await runPass({ quota: true, detail: true }, deps());
  assert.deepEqual(r.results.map((x) => [x.endpoint, x.outcome]), [
    ['GetSandUsageStatus', 'ok'], ['GetCurrentPeriodUsage', 'ok'], ['GetGrokBotUsageBreakdown', 'ok'], ['GetFilteredUsageEvents', 'ok'], ['GetAggregatedUsageEvents', 'ok'],
  ]);
  const q = one('SELECT usage_percent, period_start, next_reset_at FROM provider_quota_snapshots');
  assert.equal(q.usage_percent, 100);
  assert.equal(q.period_start, '2026-11-26T15:24:41.958Z');
  assert.equal(one('SELECT on_demand_limit_cents FROM provider_period_usage').on_demand_limit_cents, 150000);
  const b = one("SELECT unit, value, bot_name FROM provider_usage_breakdown WHERE dimension = 'bot' AND dim_key = '<bot-1>'");
  assert.equal(b.unit, 'weekly_limit_ppm');
  assert.equal(b.bot_name, 'Engineer');
  assert.equal(one('SELECT count(*) n FROM provider_usage_events').n, 3);
  assert.ok(one('SELECT count(*) n FROM collector_runs').n >= 5);
  const ev = rows("SELECT kind FROM events WHERE source = 'collector' AND kind LIKE 'usage.Get%'");
  assert.equal(ev.length, 5, 'one telemetry event per endpoint run');
});

test('dedup: the same provider rows collected twice are stored once', async () => {
  const big = { env: { USAGE_CALL_SPACING_MS: '0' } };
  await runPass({ detail: true }, deps(big));
  const second = await runPass({ detail: true }, deps(big));
  const ev = second.results.find((x) => x.endpoint === 'GetFilteredUsageEvents')!;
  assert.equal(ev.counts.seen, 3);
  assert.equal(ev.counts.inserted, 0);
  assert.equal(ev.counts.revised, 0);
  assert.equal(one('SELECT count(*) n FROM provider_usage_events').n, 3);
  assert.equal(one('SELECT count(*) n FROM provider_revisions').n, 0);
});

test('delayed accounting: a changed value is a revision with the previous raw kept, not an overwrite', async () => {
  const t = Date.now() - 3600_000;
  handlers.GetFilteredUsageEvents = () => ({ status: 200, body: { totalUsageEventsCount: 1, usageEventsDisplay: [event('e1', t, 4.1)] } });
  await runPass({ detail: true }, deps());
  const first = one("SELECT first_seen_at, charged_cents FROM provider_usage_events WHERE dedup_key = 'e1'");
  handlers.GetFilteredUsageEvents = () => ({ status: 200, body: { totalUsageEventsCount: 1, usageEventsDisplay: [event('e1', t, 5.5)] } });
  const r = await runPass({ detail: true }, deps());
  assert.equal(r.results.find((x) => x.endpoint === 'GetFilteredUsageEvents')!.counts.revised, 1);
  const now = one("SELECT first_seen_at, charged_cents, revisions FROM provider_usage_events WHERE dedup_key = 'e1'");
  assert.equal(now.charged_cents, 5.5);
  assert.equal(now.revisions, 1);
  assert.equal(now.first_seen_at, first.first_seen_at);
  const rev = one("SELECT prev_raw_json FROM provider_revisions WHERE table_name = 'provider_usage_events'");
  assert.equal(JSON.parse(rev.prev_raw_json).chargedCents, 4.1);
});

test('weekly reset: new period starts a new series (delta NULL + one reset event); a drop inside a period never goes negative', async () => {
  const sand = (start: string, pct: number) => () => ({ status: 200, body: { ...fx('GetSandUsageStatus'), currentPeriodStart: start, usagePercent: pct } });
  handlers.GetSandUsageStatus = sand('2026-11-19T15:24:41.958Z', 80);
  await runPass({ quota: true }, deps());
  handlers.GetSandUsageStatus = sand('2026-11-19T15:24:41.958Z', 90);
  await runPass({ quota: true }, deps());
  handlers.GetSandUsageStatus = sand('2026-11-26T15:24:41.958Z', 5);
  await runPass({ quota: true }, deps());
  handlers.GetSandUsageStatus = sand('2026-11-26T15:24:41.958Z', 3);
  await runPass({ quota: true }, deps());
  assert.deepEqual(rows('SELECT delta_percent d FROM provider_quota_snapshots ORDER BY id').map((x) => x.d), [null, 10, null, 0]);
  assert.equal(one("SELECT count(*) n FROM events WHERE kind = 'usage.period_reset' AND outcome = 'weekly'").n, 1);
  assert.equal(one("SELECT count(*) n FROM events WHERE kind = 'usage.schema_warning' AND outcome = 'negative_delta'").n, 1);
});

test('billing cycle reset is detected the same way for GetCurrentPeriodUsage', async () => {
  const per = (start: string, used: number) => () => ({ status: 200, body: { ...fx('GetCurrentPeriodUsage'), billingCycleStart: start, spendLimitUsage: { individualUsed: used } } });
  handlers.GetCurrentPeriodUsage = per('1793322887000', 900);
  await runPass({ quota: true }, deps());
  handlers.GetCurrentPeriodUsage = per('1795979376000', 10);
  await runPass({ quota: true }, deps());
  assert.deepEqual(rows('SELECT delta_on_demand_cents d FROM provider_period_usage ORDER BY id').map((x) => x.d), [null, null]);
  assert.equal(one("SELECT count(*) n FROM events WHERE kind = 'usage.period_reset' AND outcome = 'billing_cycle'").n, 1);
});

test('expired auth: refresh rejected -> auth_expired, one card per expired credential, no calls until re-login', async () => {
  saveCredentials({ accessToken: jwt(60), refreshToken: 'rt-dead' }); // inside the 5 min refresh margin
  refreshReply = { status: 401, body: {} };
  const r1 = await runPass({ quota: true, detail: true }, deps());
  assert.equal(r1.results[0].outcome, 'auth_expired');
  assert.equal(r1.results.length, 1, 'stops after the first auth failure');
  const r2 = await runPass({ quota: true, detail: true }, deps());
  assert.equal(r2.skipped, 'auth_expired');
  assert.equal(cards, 1, 'card raised once');
  assert.equal(calls.length, 0, 'no API calls with a credential known to be dead');
  assert.equal(collectorHealth(db).auth_expired, true);
  assert.equal(one("SELECT count(*) n FROM events WHERE kind = 'usage.auth_expired'").n, 1);
  // Eric signs in again: collection resumes and the flag clears
  refreshReply = { status: 200, body: { access_token: jwt(3600), refresh_token: 'rt-3' } };
  saveCredentials({ accessToken: jwt(3600), refreshToken: 'rt-new' });
  const r3 = await runPass({ quota: true }, deps());
  assert.equal(r3.results[0].outcome, 'ok');
  assert.equal(collectorHealth(db).auth_expired, false);
});

test('auth card text is plain and ends with the scheduled-script notice', () => {
  assert.ok(AUTH_CARD_TEXT.endsWith(AUTH_CARD_NOTICE));
  assert.equal(AUTH_CARD_NOTICE, '(This action was performed via scheduled script, not a bot.)');
});

test('401 -> refresh -> retry once succeeds', async () => {
  handlers.GetSandUsageStatus = (_b, n) => (n === 1 ? { status: 401, body: { code: 'unauthenticated' } } : { status: 200, body: fx('GetSandUsageStatus') });
  const r = await runPass({ quota: true }, deps());
  assert.equal(r.results[0].outcome, 'ok');
  assert.equal(r.results[0].httpCalls, 2);
  assert.equal(cards, 0);
});

test('an endpoint-specific 401 (bad request field) is "unauthorized", not an expired login', async () => {
  handlers.GetFilteredUsageEvents = () => ({ status: 401, body: { code: 'unauthenticated', message: 'Team ID is required' } });
  const r = await runPass({ detail: true }, deps());
  const ev = r.results.find((x) => x.endpoint === 'GetFilteredUsageEvents')!;
  assert.equal(ev.outcome, 'unauthorized');
  assert.match(ev.error!, /Team ID is required/);
  assert.equal(r.results.find((x) => x.endpoint === 'GetAggregatedUsageEvents')!.outcome, 'ok', 'other endpoints still run');
  assert.equal(cards, 0);
});

test('429: honours Retry-After, then succeeds; backoff is exponential with jitter and capped', async () => {
  handlers.GetSandUsageStatus = (_b, n) => (n === 1 ? { status: 429, headers: { 'Retry-After': '2' } } : { status: 200, body: fx('GetSandUsageStatus') });
  const r = await runPass({ quota: true }, deps());
  assert.equal(r.results[0].outcome, 'ok');
  assert.ok(slept.includes(2000));
  assert.equal(backoffMs(0, null, { random: () => 1 }), 1000);
  assert.equal(backoffMs(3, null, { random: () => 0 }), 4000);
  assert.equal(backoffMs(20, null, { random: () => 1, capMs: 60_000 }), 60_000);
  assert.equal(backoffMs(0, '9999', { capMs: 5000 }), 5000);
});

test('persistent 5xx: retries then records http_error; nothing throws', async () => {
  handlers.GetSandUsageStatus = () => ({ status: 503 });
  const r = await runPass({ quota: true }, deps({ retry: { maxRetries: 2 } }));
  assert.equal(r.results[0].outcome, 'http_error');
  assert.equal(r.results[0].httpCalls, 3);
  assert.equal(one("SELECT consecutive_failures c FROM collector_state WHERE endpoint = 'GetSandUsageStatus'").c, 1);
});

test('schema change: unknown fields kept in raw_json, missing expected fields -> NULL + warning, no crash', async () => {
  handlers.GetSandUsageStatus = () => ({ status: 200, body: { usagePercent: 7, brandNewField: { x: 1 } } });
  const { usageEventId: _id, ...noId } = event('x', Date.now() - 1000);
  handlers.GetFilteredUsageEvents = () => ({ status: 200, body: { totalUsageEventsCount: 1, usageEventsDisplay: [{ ...noId, futureField: 1 }] } });
  const r = await runPass({ quota: true, detail: true }, deps());
  assert.equal(r.results[0].outcome, 'schema_changed');
  const q = one('SELECT period_start, usage_percent, raw_json FROM provider_quota_snapshots');
  assert.equal(q.period_start, null);
  assert.equal(q.usage_percent, 7);
  assert.ok(JSON.parse(q.raw_json).brandNewField);
  const e = one('SELECT dedup_key, raw_json FROM provider_usage_events');
  assert.match(e.dedup_key, /^m:/, 'falls back to the content match key');
  assert.equal(JSON.parse(e.raw_json).futureField, 1);
  assert.ok(one("SELECT count(*) n FROM events WHERE kind = 'usage.schema_warning'").n >= 2, JSON.stringify(rows("SELECT kind, outcome, meta FROM events WHERE source = 'collector'")));
});

test('pagination runs to exhaustion', async () => {
  const t = Date.now() - 60_000;
  const all = [1, 2, 3, 4, 5].map((i) => event(`p${i}`, t - i));
  handlers.GetFilteredUsageEvents = (b) => ({ status: 200, body: { totalUsageEventsCount: 5, usageEventsDisplay: all.slice((b.page - 1) * b.pageSize, b.page * b.pageSize) } });
  const r = await runPass({ detail: true }, deps());
  assert.equal(r.results.find((x) => x.endpoint === 'GetFilteredUsageEvents')!.counts.inserted, 5);
  // the first pass sweeps the 48 h lookback as two day windows; this fake returns all rows for each, so 3 pages each
  const pages = calls.filter((c) => c.method === 'GetFilteredUsageEvents').map((c) => c.body.page);
  assert.deepEqual(pages, [1, 2, 3, 1, 2, 3]);
  assert.equal(one('SELECT count(*) n FROM provider_usage_events').n, 5);
});

test('incremental window: after the first sweep, the next pass starts at the covered end minus the overlap', async () => {
  handlers.GetFilteredUsageEvents = () => ({ status: 200, body: { totalUsageEventsCount: 0 } });
  await runPass({ detail: true }, deps());
  calls = [];
  await runPass({ detail: true }, deps());
  const c = calls.filter((x) => x.method === 'GetFilteredUsageEvents');
  assert.equal(c.length, 1);
  const span = Number(c[0].body.endDate) - Number(c[0].body.startDate);
  assert.ok(span >= 2 * 3600_000 && span < 3 * 3600_000, `window ${span} ms`);
});

test('CSV import: columns by header name, dedup against API rows and re-imports; API later adopts a CSV row', async () => {
  const t = Date.parse('2026-11-29T10:00:00.000Z');
  const api = event('api-1', t, 4.1);
  handlers.GetFilteredUsageEvents = () => ({ status: 200, body: { totalUsageEventsCount: 1, usageEventsDisplay: [api] } });
  await runPass({ detail: true }, deps());
  const tu = api.tokenUsage;
  const csv = [
    'Date,Kind,Model,Max Mode,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost',
    `2026-11-29T10:00:00.000Z,Usage-based,grok-bot-default,No,${tu.inputTokens + tu.cacheWriteTokens},${tu.inputTokens},${tu.cacheReadTokens},${tu.outputTokens},1,$0.04`,
    '"2026-11-29T11:00:00.000Z",Usage-based,grok-bot-default,No,12,2,1000,50,1062,"$0.10"',
    'not a date,x,y,,,,,,,',
  ].join('\n');
  const f = join(dir, 'usage.csv');
  writeFileSync(f, csv);
  const r = importCsv(f, { db });
  assert.deepEqual({ ...r }, { rows: 3, inserted: 1, duplicates: 1, skipped: 1 });
  const c = one("SELECT origin, charged_cents, cache_write_tokens FROM provider_usage_events WHERE origin = 'csv'");
  assert.equal(c.charged_cents, 10);
  assert.equal(c.cache_write_tokens, 10);
  assert.deepEqual({ ...importCsv(f, { db }) }, { rows: 3, inserted: 0, duplicates: 2, skipped: 1 }, 're-import adds nothing');
  // the API now reports the second call: the CSV row becomes that API row instead of a duplicate
  const later = { ...api, usageEventId: 'api-2', timestamp: String(Date.parse('2026-11-29T11:00:00.000Z')), tokenUsage: { inputTokens: 2, cacheWriteTokens: 10, cacheReadTokens: 1000, outputTokens: 50, totalCents: 10 } };
  handlers.GetFilteredUsageEvents = () => ({ status: 200, body: { totalUsageEventsCount: 2, usageEventsDisplay: [api, later] } });
  await runPass({ detail: true }, deps());
  assert.equal(one('SELECT count(*) n FROM provider_usage_events').n, 2);
  assert.equal(one("SELECT origin FROM provider_usage_events WHERE dedup_key = 'api-2'").origin, 'api');
});

test('collection failure (network down) never throws and records health', async () => {
  const failing = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  const r = await runPass({ quota: true, detail: true }, deps({ fetchImpl: failing }));
  assert.ok(r.results.every((x) => x.outcome === 'error'));
  const st = one("SELECT consecutive_failures c, last_error e FROM collector_state WHERE endpoint = 'GetSandUsageStatus'");
  assert.equal(st.c, 1);
  assert.match(st.e, /fetch failed/);
  assert.ok(one("SELECT count(*) n FROM events WHERE source = 'collector' AND outcome = 'error'").n >= 5);
  assert.equal(collectorHealth(db).auth_expired, false);
});

test('unusable DB: runPass resolves with skipped, never throws', async () => {
  process.env.TELEMETRY_DB = '/proc/definitely/not/writable/t.db';
  const r = await runPass({ quota: true }, { fetchImpl, sleep: async () => {} });
  assert.equal(r.skipped, 'db_unavailable');
});

test('one pass at a time: a concurrent pass is skipped by the lock', async () => {
  let release!: () => void;
  const first = withLock(() => new Promise<string>((res) => { release = () => res('first'); }));
  const second = await withLock(async () => 'second');
  assert.equal(second, null);
  release();
  assert.equal(await first, 'first');
  assert.equal(await withLock(async () => 'third'), 'third');
});

test('retention: resource samples older than the window are downsampled to one per hour; other events kept', () => {
  const ins = db.prepare("INSERT INTO events (event_uid, occurred_at, source, kind) VALUES (?, ?, ?, ?)");
  const old = Date.parse('2026-01-01T10:00:00Z');
  for (let i = 0; i < 60; i++) ins.run(`r${i}`, new Date(old + i * 60_000).toISOString(), 'resource', 'sample');
  ins.run('recent', new Date().toISOString(), 'resource', 'sample');
  ins.run('pr', new Date(old).toISOString(), 'github', 'pr.lifecycle');
  const removed = applyRetention(db, 90);
  assert.equal(removed, 59);
  assert.equal(one("SELECT count(*) n FROM events WHERE source = 'resource'").n, 2);
  assert.equal(one("SELECT count(*) n FROM events WHERE source = 'github'").n, 1);
});

test('migration v1 -> v2: empty placeholder provider tables are rebuilt, events and collector rows kept', () => {
  const path = join(dir, 'v1.db');
  const v1 = new DatabaseSync(path);
  // the events table is unchanged between v1 and v2: take its definition from the schema file
  const schema = readFileSync(new URL('../telemetry-schema.sql', import.meta.url), 'utf8');
  v1.exec(/CREATE TABLE IF NOT EXISTS events \([\s\S]*?\n\);/.exec(schema)![0]);
  v1.exec(`INSERT INTO events (event_uid, source, kind) VALUES ('keep-me', 'resource', 'sample');
    CREATE TABLE provider_usage_events (id INTEGER PRIMARY KEY, account_sub TEXT, dedup_key TEXT NOT NULL, raw_json TEXT NOT NULL);
    CREATE TABLE provider_quota_snapshots (id INTEGER PRIMARY KEY, raw_json TEXT);
    INSERT INTO provider_quota_snapshots (raw_json) VALUES ('{}');
    CREATE TABLE collector_runs (id INTEGER PRIMARY KEY, collector TEXT NOT NULL, endpoint TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, outcome TEXT, http_status INTEGER, rows_seen INTEGER, rows_inserted INTEGER, window_start TEXT, window_end TEXT, error TEXT);
    INSERT INTO collector_runs (collector, endpoint, started_at) VALUES ('cursor', 'x', 'now');
    PRAGMA user_version = 1;`);
  v1.close();
  const db2 = openCollectorDb(path);
  const cols = (t: string) => (db2.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols('provider_usage_events').includes('match_key'));
  assert.ok(cols('collector_runs').includes('rows_revised'));
  assert.equal((db2.prepare("SELECT count(*) n FROM events WHERE event_uid = 'keep-me'").get() as any).n, 1);
  assert.equal((db2.prepare('SELECT count(*) n FROM collector_runs').get() as any).n, 1);
  assert.equal((db2.prepare('SELECT count(*) n FROM provider_quota_snapshots_v1').get() as any).n, 1, 'non-empty v1 table kept aside, never dropped');
  db2.close();
});

test('reports: every sql/reports file runs on a fresh DB; health JSON is read-only and reports the collector', async () => {
  const { listReports, runReport, telemetryHealthJson } = await import('../src/telemetry-reports.ts');
  await runPass({ quota: true, detail: true }, deps());
  const ro = new DatabaseSync(process.env.TELEMETRY_DB!, { readOnly: true });
  const names = listReports();
  assert.ok(names.length >= 9);
  for (const n of names) assert.ok(Array.isArray(runReport(ro, n, '2000-01-01T00:00:00Z')), n);
  assert.ok(runReport(ro, 'collector-health', '2000-01-01T00:00:00Z').some((r) => r.endpoint === 'GetSandUsageStatus'));
  ro.close();
  const h = telemetryHealthJson(process.env.TELEMETRY_DB!) as any;
  assert.equal(h.available, true);
  assert.equal(h.collector.auth_expired, false);
  assert.equal(h.latest_quota.usage_percent, 100);
  assert.equal((telemetryHealthJson(join(dir, 'missing.db')) as any).available, false);
});

test('GET /api/telemetry/health on the board app', async () => {
  const { createApp } = await import('../src/server.ts');
  const { open } = await import('../src/db.ts');
  const board = open(join(dir, 'board.db'));
  const app = createApp(board, { now: () => new Date() } as any);
  const r = await app.request('/api/telemetry/health');
  assert.equal(r.status, 200);
  const j = await r.json() as any;
  assert.equal(j.available, true);
  assert.ok(Array.isArray(j.collector.endpoints));
  board.close();
});

test('no token text anywhere in telemetry.db; provider error text is redacted', async () => {
  const token = jwt(3600);
  saveCredentials({ accessToken: token, refreshToken: 'rt-secret-refresh-value' });
  handlers.GetFilteredUsageEvents = () => ({ status: 400, body: { code: 'invalid_argument', message: `bad token ${token} for someone@example.test` } });
  await runPass({ quota: true, detail: true }, deps());
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  closeTelemetry();
  const bytes = readFileSync(process.env.TELEMETRY_DB!).toString('latin1');
  assert.ok(!bytes.includes(token.split('.')[1]), 'no JWT payload');
  assert.ok(!bytes.includes('rt-secret-refresh-value'));
  assert.ok(!bytes.includes('someone@example.test'));
  const err = one("SELECT last_error FROM collector_state WHERE endpoint = 'GetFilteredUsageEvents'").last_error;
  assert.match(err, /<jwt>.*<email>/);
});
