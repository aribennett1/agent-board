// Cursor DashboardService client (no collection logic; phase 2 builds the collector on top).
// Request shape, headers and checksum copied from grok-bot-usage (gbu.mjs callApi/checksum,
// MIT, Kargatharaakash/grok-bot-usage). Never logs tokens; errors carry only method + status.
import { randomUUID } from "node:crypto";
import { AuthExpired, BACKEND, forceRefresh, getAccessToken } from "./cursor-auth.ts";

type FetchLike = typeof fetch;

/** Non-auth API failure (HTTP status only; response bodies are never included). */
export class CursorApiError extends Error {
  readonly method: string;
  readonly status: number;
  constructor(method: string, status: number) {
    super(`Cursor ${method} failed: HTTP ${status}`);
    this.name = "CursorApiError";
    this.method = method;
    this.status = status;
  }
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

/**
 * POST JSON to DashboardService/<method>. Refreshes ahead of expiry (via getAccessToken) and
 * once more on 401. Throws AuthExpired (typed, token-free) when auth is unusable, CursorApiError
 * for other HTTP failures. Callers (the collector) catch these; nothing here prints.
 */
export async function callDashboard<T = unknown>(method: string, body: unknown = {}, opts: { fetchImpl?: FetchLike } = {}): Promise<T> {
  const f = opts.fetchImpl ?? fetch;
  let token = await getAccessToken(f);
  let r = await post(method, body, token, f);
  if (r.status === 401) {
    token = (await forceRefresh(token, f)).accessToken;
    r = await post(method, body, token, f);
    if (r.status === 401) throw new AuthExpired(`${method} still 401 after refresh`);
  }
  if (!r.ok) throw new CursorApiError(method, r.status);
  return (await r.json()) as T;
}

/** Boundary helper: never throws; returns a discriminated result (for collector loops). */
export async function tryCallDashboard<T = unknown>(
  method: string,
  body: unknown = {},
  opts: { fetchImpl?: FetchLike } = {},
): Promise<{ ok: true; data: T } | { ok: false; authExpired: boolean; status: number | null; error: string }> {
  try {
    return { ok: true, data: await callDashboard<T>(method, body, opts) };
  } catch (e) {
    if (e instanceof AuthExpired) return { ok: false, authExpired: true, status: null, error: e.message };
    if (e instanceof CursorApiError) return { ok: false, authExpired: false, status: e.status, error: e.message };
    return { ok: false, authExpired: false, status: null, error: e instanceof Error ? e.name : "error" };
  }
}
