// Cursor credential store + PKCE login + token refresh.
// Approach adapted from grok-bot-usage (gbu.mjs, MIT, Kargatharaakash/grok-bot-usage):
// pkceLogin() / refresh() / jwtInfo(). Never log or print token text, refresh tokens or the PKCE verifier.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, chmodSync, fsyncSync } from "node:fs";
import { join } from "node:path";

export const BACKEND = "https://api2.cursor.sh";
export const CLIENT_ID = "KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB";
const DEFAULT_CRED_DIR = "/home/box/.config/cursor-usage";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 30 * 1000;
const LOCK_WAIT_MS = 15 * 1000;

export interface CursorCredentials {
  accessToken: string;
  refreshToken: string | null;
  email?: string | null;
  sub?: string | null;
  expiresAt?: string | null; // ISO, from JWT exp
  savedAt?: string;
}

/** Typed, token-free error: credentials missing, expired, or refresh rejected. */
export class AuthExpired extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Cursor auth expired or unavailable: ${reason}`);
    this.name = "AuthExpired";
    this.reason = reason;
  }
}

type FetchLike = typeof fetch;

export function credDir(): string {
  return process.env.CURSOR_USAGE_CRED_DIR || DEFAULT_CRED_DIR;
}
/**
 * Where the Cursor login credentials are stored: credentials.json in CURSOR_USAGE_CRED_DIR, else the default credentials dir.
 *
 * @example
 * ```ts
 * import { credPath } from './cursor-auth.ts'
 * process.env.CURSOR_USAGE_CRED_DIR = '/tmp/cred-example'
 * assert.equal(credPath(), '/tmp/cred-example/credentials.json')
 * ```
 */
export function credPath(): string {
  return join(credDir(), "credentials.json");
}
function lockPath(): string {
  return join(credDir(), "refresh.lock");
}

function ensureDir(): void {
  const dir = credDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/** Decode JWT payload claims (no verification, never logged). */
export function jwtInfo(token: string): { email?: string; sub?: string; exp?: number } {
  try {
    const part = token.split(".")[1];
    if (!part) return {};
    const p = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return {
      email: typeof p.email === "string" ? p.email : undefined,
      sub: typeof p.sub === "string" ? p.sub : undefined,
      exp: typeof p.exp === "number" ? p.exp : undefined,
    };
  } catch {
    return {};
  }
}

export function expiresAtIso(token: string): string | null {
  const exp = jwtInfo(token).exp;
  return exp ? new Date(exp * 1000).toISOString() : null;
}

export function loadCredentials(): CursorCredentials | null {
  try {
    const j = JSON.parse(readFileSync(credPath(), "utf8"));
    if (!j || typeof j.accessToken !== "string" || !j.accessToken) return null;
    return { ...j, refreshToken: typeof j.refreshToken === "string" && j.refreshToken ? j.refreshToken : null };
  } catch {
    return null;
  }
}

/**
 * Saves the Cursor credentials to credPath(): atomic write (tmp + fsync + rename), file 0600, dir 0700. email and expiry are read from the
 * access token's JWT when not given. Returns what was stored.
 * @no-example writes the credentials file
 */
export function saveCredentials(input: { accessToken: string; refreshToken?: string | null; email?: string | null }): CursorCredentials {
  ensureDir();
  const info = jwtInfo(input.accessToken);
  const creds: CursorCredentials = {
    accessToken: input.accessToken,
    refreshToken: input.refreshToken ?? null,
    email: input.email ?? info.email ?? null,
    sub: info.sub ?? null,
    expiresAt: expiresAtIso(input.accessToken),
    savedAt: new Date().toISOString(),
  };
  const final = credPath();
  const tmp = `${final}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(creds, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, 0o600);
  renameSync(tmp, final);
  return creds;
}

// ── PKCE (gbu pkceLogin) ────────────────────────────────────────────────
export interface PkceSession {
  verifier: string; // memory only
  challenge: string;
  uuid: string;
  url: string;
}

/**
 * A new PKCE login session: a random verifier (keep it in memory only), its S256 challenge, a random uuid, and the cursor.com login URL
 * to open. Pure apart from randomness.
 *
 * @example
 * ```ts
 * import { createHash } from 'node:crypto'
 * import { createPkce } from './cursor-auth.ts'
 * const s = createPkce()
 * assert.equal(s.challenge, createHash('sha256').update(s.verifier).digest('base64url'))
 * assert.ok(s.url.startsWith('https://cursor.com/loginDeepControl?challenge=' + s.challenge))
 * ```
 */
export function createPkce(): PkceSession {
  const verifier = Buffer.from(randomBytes(32)).toString("base64url");
  const challenge = Buffer.from(createHash("sha256").update(verifier).digest()).toString("base64url");
  const uuid = randomUUID();
  const url = `https://cursor.com/loginDeepControl?challenge=${challenge}&uuid=${uuid}&mode=login&redirectTarget=cli`;
  return { verifier, challenge, uuid, url };
}

export interface PollResult {
  accessToken: string;
  refreshToken: string | null;
  email?: string | null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Poll until the browser sign-in completes. 404 = pending; backoff min(1s*1.2^i, 10s). Gives up after timeoutMs (default 30 min).
 * @no-example async network polling (fetch and sleep are injectable), covered by test/cursor-auth.test.ts
 */
export async function pollForLogin(
  pkce: Pick<PkceSession, "uuid" | "verifier">,
  opts: { timeoutMs?: number; fetchImpl?: FetchLike; sleepImpl?: (ms: number) => Promise<void>; onPending?: (i: number) => void } = {},
): Promise<PollResult> {
  const f = opts.fetchImpl ?? fetch;
  const nap = opts.sleepImpl ?? sleep;
  const deadline = Date.now() + (opts.timeoutMs ?? 30 * 60 * 1000);
  const url = `${BACKEND}/auth/poll?uuid=${encodeURIComponent(pkce.uuid)}&verifier=${encodeURIComponent(pkce.verifier)}`;
  for (let i = 0; Date.now() < deadline; i++) {
    try {
      const r = await f(url, { headers: { "Content-Type": "application/json" } });
      if (r.ok) {
        const j: any = await r.json();
        if (j && typeof j.accessToken === "string" && j.accessToken) {
          return {
            accessToken: j.accessToken,
            refreshToken: typeof j.refreshToken === "string" && j.refreshToken ? j.refreshToken : null,
            email: typeof j.email === "string" ? j.email : null,
          };
        }
      }
    } catch {
      /* network blip: keep polling */
    }
    opts.onPending?.(i);
    await nap(Math.min(1000 * 1.2 ** i, 10_000));
  }
  throw new Error("Login timed out");
}

// ── Refresh (gbu refresh) ───────────────────────────────────────────────
export async function refreshTokens(refreshToken: string, fetchImpl: FetchLike = fetch): Promise<{ accessToken: string; refreshToken: string }> {
  let r: Response;
  try {
    r = await fetchImpl(`${BACKEND}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: CLIENT_ID, grant_type: "refresh_token", refresh_token: refreshToken }),
    });
  } catch {
    throw new Error("Refresh request failed (network)");
  }
  if (r.status === 400 || r.status === 401 || r.status === 403) throw new AuthExpired(`refresh rejected (${r.status})`);
  if (!r.ok) throw new Error(`Refresh failed: ${r.status}`);
  const j: any = await r.json().catch(() => null);
  if (!j || typeof j.access_token !== "string" || !j.access_token) throw new AuthExpired("no access_token in refresh response");
  return { accessToken: j.access_token, refreshToken: typeof j.refresh_token === "string" && j.refresh_token ? j.refresh_token : refreshToken };
}

// ── Single-flight lock (cross-process) ──────────────────────────────────
async function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  ensureDir();
  const lp = lockPath();
  const start = Date.now();
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lp, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lp).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lp);
          continue;
        }
      } catch {
        continue; // lock vanished between checks
      }
      if (Date.now() - start > LOCK_WAIT_MS) throw new Error("Timed out waiting for refresh lock");
      await sleep(200);
    }
  }
  try {
    return await fn();
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(lp); } catch {}
  }
}

function needsRefresh(c: CursorCredentials, now = Date.now()): boolean {
  const exp = jwtInfo(c.accessToken).exp;
  return !!exp && exp * 1000 - now < REFRESH_MARGIN_MS;
}

/**
 * Force a refresh under the lock. If another process already refreshed (stored token differs
 * from `staleToken` and is fresh), reuse it instead of refreshing twice.
 */
export async function forceRefresh(staleToken: string | null, fetchImpl: FetchLike = fetch): Promise<CursorCredentials> {
  return withRefreshLock(async () => {
    const cur = loadCredentials();
    if (!cur) throw new AuthExpired("no stored credentials");
    if (staleToken && cur.accessToken !== staleToken && !needsRefresh(cur)) return cur;
    if (!cur.refreshToken) throw new AuthExpired("no refresh token stored");
    const t = await refreshTokens(cur.refreshToken, fetchImpl);
    return saveCredentials({ accessToken: t.accessToken, refreshToken: t.refreshToken, email: cur.email });
  });
}

/** Return a usable access token, refreshing when <5 min left. Throws AuthExpired when unusable. */
export async function getAccessToken(fetchImpl: FetchLike = fetch): Promise<string> {
  const c = loadCredentials();
  if (!c) throw new AuthExpired("no stored credentials");
  if (!needsRefresh(c)) return c.accessToken;
  const exp = jwtInfo(c.accessToken).exp ?? 0;
  try {
    return (await forceRefresh(c.accessToken, fetchImpl)).accessToken;
  } catch (e) {
    // Token still technically valid and the refresh hiccuped (not rejected): use it.
    if (!(e instanceof AuthExpired) && exp * 1000 > Date.now()) return c.accessToken;
    throw e;
  }
}
