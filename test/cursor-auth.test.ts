import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AuthExpired, CLIENT_ID, createPkce, credPath, forceRefresh, getAccessToken, loadCredentials, pollForLogin, saveCredentials,
} from '../src/cursor-auth.ts';
import { callDashboard, checksum, tryCallDashboard } from '../src/cursor-api.ts';

// No network: every test passes a mocked fetch. Tokens are fake JWTs built here.
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (expInSec: number, extra: Record<string, unknown> = {}) =>
  `${b64({ alg: 'none' })}.${b64({ sub: 'auth0|user-1', email: 'someone@example.test', exp: Math.floor(Date.now() / 1000) + expInSec, ...extra })}.sig-${Math.random().toString(36).slice(2)}`;

type Call = { url: string; init: any };
function mockFetch(responses: ((c: Call) => { status: number; body?: unknown })[]) {
  const calls: Call[] = [];
  let i = 0;
  const f = (async (url: string, init: any = {}) => {
    const c = { url: String(url), init };
    calls.push(c);
    const r = responses[Math.min(i++, responses.length - 1)](c);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

// Everything printed while a test runs, to prove no token text ever reaches stdout/stderr.
let printed = '';
const origOut = process.stdout.write.bind(process.stdout);
const origErr = process.stderr.write.bind(process.stderr);
let secrets: string[] = [];
beforeEach(() => {
  process.env.CURSOR_USAGE_CRED_DIR = join(mkdtempSync(join(tmpdir(), 'cursor-cred-')), 'cursor-usage');
  printed = '';
  secrets = [];
  process.stdout.write = ((chunk: any, ...rest: any[]) => { printed += String(chunk); return origOut(chunk, ...rest); }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: any, ...rest: any[]) => { printed += String(chunk); return origErr(chunk, ...rest); }) as typeof process.stderr.write;
});
afterEach(() => {
  process.stdout.write = origOut;
  process.stderr.write = origErr;
  for (const s of secrets) assert.ok(!printed.includes(s), 'no token text printed');
});

test('PKCE: 32-byte base64url verifier, challenge = base64url(sha256(verifier)), uuid, login URL shape', () => {
  const p = createPkce();
  secrets.push(p.verifier);
  assert.match(p.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(p.challenge, createHash('sha256').update(p.verifier).digest('base64url'));
  assert.match(p.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(p.url, `https://cursor.com/loginDeepControl?challenge=${p.challenge}&uuid=${p.uuid}&mode=login&redirectTarget=cli`);
  assert.ok(!p.url.includes(p.verifier), 'the URL never carries the verifier');
  assert.notEqual(createPkce().verifier, p.verifier);
});

test('poll: 404 pending twice then success; backoff min(1s*1.2^i, 10s); verifier only in the poll request', async () => {
  const access = jwt(3600), refresh = 'rt-' + 'x'.repeat(30);
  secrets.push(access, refresh);
  const { f, calls } = mockFetch([() => ({ status: 404 }), () => ({ status: 404 }), () => ({ status: 200, body: { accessToken: access, refreshToken: refresh } })]);
  const naps: number[] = [];
  const pk = { uuid: 'u-1', verifier: 'v-secret' };
  const r = await pollForLogin(pk, { fetchImpl: f, sleepImpl: async (ms) => void naps.push(ms) });
  assert.equal(r.accessToken, access);
  assert.equal(r.refreshToken, refresh);
  assert.deepEqual(naps, [1000, 1200]);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://api2.cursor.sh/auth/poll?uuid=u-1&verifier=v-secret');
});

test('poll times out with a clear error', async () => {
  const { f } = mockFetch([() => ({ status: 404 })]);
  await assert.rejects(pollForLogin({ uuid: 'u', verifier: 'v' }, { fetchImpl: f, timeoutMs: 30, sleepImpl: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10))) }), /timed out/);
});

test('credential store: file 0600 in a 0700 dir, atomic replace, expiry from the JWT', () => {
  const access = jwt(3600);
  secrets.push(access);
  const c = saveCredentials({ accessToken: access, refreshToken: 'rt-1' });
  assert.equal(statSync(credPath()).mode & 0o777, 0o600);
  assert.equal(statSync(process.env.CURSOR_USAGE_CRED_DIR!).mode & 0o777, 0o700);
  assert.equal(c.email, 'someone@example.test');
  assert.ok(c.expiresAt && Date.parse(c.expiresAt) > Date.now());
  saveCredentials({ accessToken: jwt(7200), refreshToken: 'rt-2' });
  assert.equal(loadCredentials()!.refreshToken, 'rt-2');
  assert.equal(statSync(credPath()).mode & 0o777, 0o600, 'mode kept after replace');
  assert.ok(credPath().startsWith(process.env.CURSOR_USAGE_CRED_DIR!), 'test override in effect');
});

test('refresh on expiry: <5 min left refreshes once via oauth/token with the client id; stored token replaced', async () => {
  const old = jwt(120), fresh = jwt(3600), rt = 'rt-old-' + 'y'.repeat(20), rt2 = 'rt-new-' + 'z'.repeat(20);
  secrets.push(old, fresh, rt, rt2);
  saveCredentials({ accessToken: old, refreshToken: rt });
  const { f, calls } = mockFetch([() => ({ status: 200, body: { access_token: fresh, refresh_token: rt2 } })]);
  assert.equal(await getAccessToken(f), fresh);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api2.cursor.sh/oauth/token');
  assert.deepEqual(JSON.parse(calls[0].init.body), { client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: rt });
  assert.equal(loadCredentials()!.accessToken, fresh);
  assert.equal(loadCredentials()!.refreshToken, rt2);
  assert.equal(statSync(credPath()).mode & 0o777, 0o600);
  // A fresh token needs no refresh.
  const again = mockFetch([() => ({ status: 500 })]);
  assert.equal(await getAccessToken(again.f), fresh);
  assert.equal(again.calls.length, 0);
});

test('single-flight: concurrent refreshes of the same stale token call oauth/token once', async () => {
  const old = jwt(60), fresh = jwt(3600);
  secrets.push(old, fresh);
  saveCredentials({ accessToken: old, refreshToken: 'rt' });
  const { f, calls } = mockFetch([() => ({ status: 200, body: { access_token: fresh, refresh_token: 'rt2' } })]);
  const [a, b] = await Promise.all([forceRefresh(old, f), forceRefresh(old, f)]);
  assert.equal(a.accessToken, fresh);
  assert.equal(b.accessToken, fresh);
  assert.equal(calls.length, 1);
});

test('callDashboard: gbu headers; 401 -> refresh -> retry with the new token', async () => {
  const old = jwt(3600), fresh = jwt(7200);
  secrets.push(old, fresh);
  saveCredentials({ accessToken: old, refreshToken: 'rt' });
  const { f, calls } = mockFetch([
    () => ({ status: 401 }),
    () => ({ status: 200, body: { access_token: fresh, refresh_token: 'rt2' } }),
    () => ({ status: 200, body: { usagePercent: 12 } }),
  ]);
  const data = await callDashboard<{ usagePercent: number }>('GetSandUsageStatus', {}, { fetchImpl: f });
  assert.deepEqual(data, { usagePercent: 12 });
  assert.equal(calls[0].url, 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetSandUsageStatus');
  assert.equal(calls[1].url, 'https://api2.cursor.sh/oauth/token');
  const h0 = calls[0].init.headers, h2 = calls[2].init.headers;
  assert.equal(h0.Authorization, `Bearer ${old}`);
  assert.equal(h2.Authorization, `Bearer ${fresh}`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, '{}');
  for (const [k, v] of Object.entries({ 'Content-Type': 'application/json', 'x-cursor-client-type': 'sand', 'x-cursor-client-version': '0.1.0', 'x-sand-box-namespace': 'prod', 'x-ghost-mode': 'true' })) assert.equal(h0[k], v, k);
  assert.match(h0['x-request-id'], /^[0-9a-f-]{36}$/);
  assert.match(h0['x-cursor-checksum'], /^[A-Za-z0-9_-]{8}[0-9a-f-]{36}$/);
});

test('checksum matches the gbu algorithm', () => {
  // gbu: ks = floor(now/1e6); 6 bytes big-endian (JS >> wraps the same way); rolling xor obfuscate; base64url + machine id
  const now = 1_764_000_000_000;
  const ks = Math.floor(now / 1e6);
  const b = new Uint8Array([(ks >> 40) & 255, (ks >> 32) & 255, (ks >> 24) & 255, (ks >> 16) & 255, (ks >> 8) & 255, ks & 255]);
  let p = 165;
  for (let i = 0; i < b.length; i++) { b[i] = ((b[i] ^ p) + (i % 256)) & 255; p = b[i]; }
  assert.equal(checksum('mid', now), Buffer.from(b).toString('base64url') + 'mid');
});

test('expired or rejected refresh: typed AuthExpired, and tryCallDashboard returns it instead of throwing', async () => {
  const old = jwt(-60), rt = 'rt-dead-' + 'q'.repeat(20);
  secrets.push(old, rt);
  saveCredentials({ accessToken: old, refreshToken: rt });
  const { f } = mockFetch([() => ({ status: 401, body: { error: 'invalid_grant' } })]);
  await assert.rejects(getAccessToken(f), (e: unknown) => e instanceof AuthExpired && !String((e as Error).message).includes(rt) && !String((e as Error).message).includes(old));
  const r = await tryCallDashboard('GetCurrentPeriodUsage', {}, { fetchImpl: f });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.authExpired, true);
  assert.ok(!JSON.stringify(r).includes(old) && !JSON.stringify(r).includes(rt));
});

test('no credentials at all: AuthExpired (never a crash), nothing printed', async () => {
  const { f, calls } = mockFetch([() => ({ status: 200, body: {} })]);
  await assert.rejects(getAccessToken(f), AuthExpired);
  const r = await tryCallDashboard('GetSandUsageStatus', {}, { fetchImpl: f });
  assert.deepEqual(r.ok, false);
  assert.equal(calls.length, 0);
  assert.equal(printed, '');
});

test('HTTP errors carry only method and status, never the response body', async () => {
  const access = jwt(3600);
  secrets.push(access);
  saveCredentials({ accessToken: access, refreshToken: 'rt' });
  const { f } = mockFetch([() => ({ status: 500, body: { leaked: access } })]);
  const r = await tryCallDashboard('GetFilteredUsageEvents', {}, { fetchImpl: f });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.status, 500);
  assert.ok(!JSON.stringify(r).includes(access));
});

test('login helper source: prints only the URL and status lines, never token fields', () => {
  // Static check (the helper is never run in tests: it would contact Cursor).
  const src = readFileSync(new URL('../bin/cursor-usage-login.mjs', import.meta.url), 'utf8');
  const printedExprs = [...src.matchAll(/console\.(?:log|error)\(([^;]*)\);/g)].map((m) => m[1]);
  assert.ok(printedExprs.length > 0);
  for (const e of printedExprs) assert.ok(!/accessToken|refreshToken|verifier|\bres\b|\bcreds\b/.test(e.replace(/creds\.(expiresAt|email)/g, '')), `prints only safe fields: ${e}`);
});
