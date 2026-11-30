// Cursor DashboardService client (no collection logic; phase 2 builds the collector on top).
// Request shape, headers and checksum copied from grok-bot-usage (gbu.mjs callApi/checksum,
// MIT, Kargatharaakash/grok-bot-usage). Never logs tokens; errors carry only method + status.
import { randomUUID } from "node:crypto";
import { AuthExpired, BACKEND, forceRefresh, getAccessToken } from "./cursor-auth.ts";

type FetchLike = typeof fetch;

/** Non-auth API failure: HTTP status plus the Connect error code/message (token-like text redacted). */
export class CursorApiError extends Error {
  readonly method: string;
  readonly status: number;
  readonly code: string | null;
  readonly detail: string | null;
  constructor(method: string, status: number, code: string | null = null, detail: string | null = null) {
    super(`Cursor ${method} failed: HTTP ${status}${code ? ` ${code}` : ""}${detail ? `: ${detail}` : ""}`);
    this.name = "CursorApiError";
    this.method = method;
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/** Strip anything token-shaped (JWTs, long opaque strings) from provider error text before it is stored. */
export function redactText(s: string): string {
  return s
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "<jwt>")
    .replace(/[A-Za-z0-9_\-]{40,}/g, "<redacted>")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .slice(0, 300);
}

// gbu obfuscate(): rolling XOR over the 6-byte timestamp.
function obfuscate(b: Uint8Array): Uint8Array {
  let p = 165;
  for (let i = 0; i < b.length; i++) {
    const c = b[i] ?? 0;
    b[i] = ((c ^ p) + (i % 256)) & 255;
    p = b[i] ?? 0;
  }
  return b;
}

/** gbu checksum(): base64url(obfuscate(6-byte floor(now/1e6))) + machine id. */
export function checksum(machineId: string, now = Date.now()): string {
  const ks = Math.floor(now / 1e6);
  // >> on numbers > 2^32 wraps in JS exactly as in gbu; kept identical on purpose.
  const b = new Uint8Array([(ks >> 40) & 255, (ks >> 32) & 255, (ks >> 24) & 255, (ks >> 16) & 255, (ks >> 8) & 255, ks & 255]);
  return Buffer.from(obfuscate(b)).toString("base64url") + machineId;
}

export function dashboardHeaders(token: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    "x-cursor-checksum": checksum(randomUUID()),
    "x-cursor-client-type": "sand",
    "x-cursor-client-version": "0.1.0",
    "x-sand-box-namespace": "prod",
    "x-ghost-mode": "true",
    "x-request-id": randomUUID(),
  };
}

async function post(method: string, body: unknown, token: string, f: FetchLike): Promise<Response> {
  return f(`${BACKEND}/aiserver.v1.DashboardService/${method}`, {
    method: "POST",
    headers: dashboardHeaders(token),
    body: JSON.stringify(body ?? {}),
  });
}

export type DashboardResult<T> = { data: T; status: number; bytes: number; httpCalls: number; retries: number };
export type RetryOpts = { maxRetries?: number; baseMs?: number; capMs?: number; sleep?: (ms: number) => Promise<void>; random?: () => number };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Backoff for 429/5xx: Retry-After (seconds or HTTP date) when given, else exponential with full jitter; capped. */
export function backoffMs(attempt: number, retryAfter: string | null, o: RetryOpts = {}, now = Date.now()): number {
  const cap = o.capMs ?? 60_000;
  if (retryAfter) {
    const secs = Number(retryAfter);
    const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(retryAfter) - now;
    if (Number.isFinite(ms) && ms >= 0) return Math.min(ms, cap);
  }
  const base = o.baseMs ?? 1000;
  return Math.min(cap, Math.round(base * 2 ** attempt * (0.5 + (o.random ?? Math.random)() / 2)));
}

async function errorOf(method: string, r: Response): Promise<CursorApiError> {
  let code: string | null = null;
  let detail: string | null = null;
  try {
    const j: any = JSON.parse(await r.text());
    if (typeof j?.code === "string") code = j.code.slice(0, 60);
    if (typeof j?.message === "string") detail = redactText(j.message);
  } catch { /* non-JSON body: status only */ }
  return new CursorApiError(method, r.status, code, detail);
}

/**
 * POST JSON to DashboardService/<method>. Refreshes ahead of expiry (via getAccessToken) and once more on 401
 * (then AuthExpired if still 401). 429 and 5xx retry with backoff (Retry-After honoured, capped). Throws AuthExpired
 * (typed, token-free) or CursorApiError; returns the body plus status, bytes and call counts. Nothing here prints.
 */
export async function dashboardRequest<T = unknown>(method: string, body: unknown = {}, opts: { fetchImpl?: FetchLike; retry?: RetryOpts; onHttp?: (status: number) => void } = {}): Promise<DashboardResult<T>> {
  const f = opts.fetchImpl ?? fetch;
  const ro = opts.retry ?? {};
  const maxRetries = ro.maxRetries ?? 4;
  let token = await getAccessToken(f);
  let httpCalls = 0;
  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    httpCalls++;
    const r = await post(method, body, token, f);
    opts.onHttp?.(r.status);
    if (r.status === 401) {
      if (refreshed) {
        const e = await errorOf(method, r);
        throw new AuthExpired(`${method} still 401 after refresh${e.code ? ` (${e.code}${e.detail ? `: ${e.detail}` : ""})` : ""}`);
      }
      refreshed = true;
      token = (await forceRefresh(token, f)).accessToken;
      attempt--;
      continue;
    }
    if ((r.status === 429 || r.status >= 500) && attempt < maxRetries) {
      await (ro.sleep ?? defaultSleep)(backoffMs(attempt, r.headers.get("retry-after"), ro));
      continue;
    }
    if (!r.ok) throw await errorOf(method, r);
    const text = await r.text();
    return { data: (text ? JSON.parse(text) : {}) as T, status: r.status, bytes: Buffer.byteLength(text), httpCalls, retries: attempt };
  }
}

/** POST JSON to DashboardService/<method>; the body only (see dashboardRequest). */
export async function callDashboard<T = unknown>(method: string, body: unknown = {}, opts: { fetchImpl?: FetchLike; retry?: RetryOpts } = {}): Promise<T> {
  return (await dashboardRequest<T>(method, body, opts)).data;
}

/** Boundary helper: never throws; returns a discriminated result (for collector loops). */
export async function tryCallDashboard<T = unknown>(
  method: string,
  body: unknown = {},
  opts: { fetchImpl?: FetchLike; retry?: RetryOpts } = {},
): Promise<{ ok: true; data: T } | { ok: false; authExpired: boolean; status: number | null; error: string }> {
  try {
    return { ok: true, data: await callDashboard<T>(method, body, opts) };
  } catch (e) {
    if (e instanceof AuthExpired) return { ok: false, authExpired: true, status: null, error: e.message };
    if (e instanceof CursorApiError) return { ok: false, authExpired: false, status: e.status, error: e.message };
    return { ok: false, authExpired: false, status: null, error: e instanceof Error ? e.name : "error" };
  }
}
