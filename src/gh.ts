import { execFile } from 'node:child_process';
import { ghEventMeta, subprocessEvent } from './telemetry-board.ts';
import { withCycle } from './telemetry-exec.ts';
import { randomUUID } from 'node:crypto';
import { reportFailure } from './failure-hook.ts';
import { emit } from './telemetry.ts';
import { GH_NONCE_ENV, mayWrite, mintGhPostNonce } from './gh-post-nonce.ts';

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0].slice(0, 200);

/** Set by src/github-held.ts: told about every board gh call gh-guard held (GitHub writes off), so it can be let out later. */
let heldRecorder: ((args: string[], input: string | undefined, caller: string, guardPr?: number) => void) | null = null;
export const setHeldRecorder = (f: typeof heldRecorder) => { heldRecorder = f; };
const HELD_STDERR = /GitHub writes are paused/;

type Exec = { stdout: string; stderr: string; err: (Error & { code?: unknown; killed?: boolean }) | null };

/** For `gh api -i` (conditional probes): HTTP status, whether an ETag was sent, cache hit (304) or miss, rate limit left. */
function probeMeta(args: string[], stdout: unknown): Record<string, unknown> {
  if (!args.includes('-i') || typeof stdout !== 'string') return {};
  try {
    const p = parseProbe(stdout);
    const etagSent = args.some((a) => /^If-None-Match:/i.test(a));
    return { http_status: p.status || null, etag_sent: etagSent, cache: p.status === 304 ? 'hit' : etagSent ? 'miss' : 'none', rate_remaining: p.remaining };
  } catch { return {}; }
}

/** The one execFile wrapper: runs gh (stdin from `input` when given) and records the subprocess event. Never rejects. */
// GH_GUARD_PR: the PR number a board write is for, set only by board code that knows it (a GraphQL resolve has no PR in argv).
// gh-guard lets it through while writes are off only when that PR is an exception and not labeled Not Ready For Tests.
export const GH_GUARD_PR_ENV = 'GH_GUARD_PR';
function execGh(args: string[], caller: string, subcommand: string, input?: string, maxBuffer = 8 << 20, post = false, guardPr?: number): Promise<Exec> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    // A post that may write gets the gh-guard shim's one-use nonce (src/gh-post-nonce.ts); every other call runs as a bot's would.
    const nonce = post ? mintGhPostNonce(args, caller) : null;
    const pr = Number.isInteger(guardPr) && (guardPr as number) > 0 ? String(guardPr) : null;
    const extra: Record<string, string> = { ...(nonce ? { [GH_NONCE_ENV]: nonce.id } : {}), ...(pr ? { [GH_GUARD_PR_ENV]: pr } : {}) };
    const env = Object.keys(extra).length ? { ...process.env, [GH_GUARD_PR_ENV]: undefined, ...extra } : undefined;
    const child = execFile('gh', args, { timeout: 60_000, maxBuffer, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
      nonce?.release();
      subprocessEvent({ category: 'gh', startedAt, code: err ? (typeof err.code === 'number' ? err.code : null) : 0, outBytes: typeof stdout === 'string' ? Buffer.byteLength(stdout) : null, meta: { caller, subcommand, ...ghEventMeta(args, args.includes('-i') ? null : stdout), ...probeMeta(args, stdout) } });
      if (err && HELD_STDERR.test(String(stderr ?? ''))) { try { heldRecorder?.(args, input, caller, pr ? Number(pr) : undefined); } catch { /* never breaks the call */ } }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), err });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** A network blip on GitHub's side or ours (dropped connection, TLS timeout, DNS hiccup, 502/503/504, GraphQL's generic
 * "Something went wrong while executing your query" server error): safe to retry a read (feed pr-status rows-backend#1821, Dec 8 2:36 PM ET). */
export const TRANSIENT_NET = /\bEOF\b|TLS handshake timeout|connection reset|connection refused|i\/o timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|no such host|stream error|HTTP 50[234]\b|Something went wrong while executing your query/i;
/** Read-only retry: a transient network error is tried again after 2 s, then 5 s, before it counts as a failure. Anything else throws at once. */
export async function retryTransientRead<T>(fn: () => Promise<T>, delaysMs: number[] = [2_000, 5_000], transient: (text: string) => boolean = (t) => TRANSIENT_NET.test(t)): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= delaysMs.length || !transient(errText(e))) throw e;
      await new Promise((r) => setTimeout(r, delaysMs[i]));
    }
  }
}


// Shared read cache (Eric t1304u, Dec 13 2026: 2,378 gh calls in 36 minutes, 83.6% identical to the previous matching call). Every watcher in this
// process reads through ghRun, so one short-lived cache keyed by the exact argv serves them all: a fresh entry is a hit, an identical call already
// in flight is joined (dedupe), and a call that failed the same way twice in a row backs off (bounded exponential) instead of hammering GitHub.
// Any board write (ghWrite) or GitHub webhook clears it, so a meaningful PR change is seen on the next read. Off under node --test unless
// AB_GH_READ_TTL_MS is set; AB_GH_READ_TTL_MS=0 turns it off. Counters go out as one gh.read_cache telemetry event per minute.
const readTtlMs = (): number => { const v = process.env.AB_GH_READ_TTL_MS; if (v !== undefined && v !== '') return Number(v) || 0; return process.env.NODE_TEST_CONTEXT ? 0 : 20_000; };
export const GH_BACKOFF_BASE_MS = 10_000;
export const GH_BACKOFF_MAX_MS = 5 * 60_000;
const readCache = new Map<string, { at: number; out: string }>();
const inflight = new Map<string, Promise<string>>();
const failing = new Map<string, { n: number; err: string; until: number }>();
// Bumped on every invalidation: a read that was already in flight when something changed must not be cached as fresh.
let generation = 0;
const counters = { hits: 0, misses: 0, deduped: 0, backoff_skips: 0, failures: 0, repeat_failures: 0, invalidations: 0 };
let countersSince = Date.now();
function flushCounters(force = false): void {
  if (!force && Date.now() - countersSince < 60_000) return;
  if (Object.values(counters).some((n) => n > 0)) emit({ source: 'poller', kind: 'gh.read_cache', occurred_at: new Date(countersSince).toISOString(), ended_at: new Date().toISOString(), duration_ms: Date.now() - countersSince,
    outcome: 'summary', metrics: { ...counters, entries: readCache.size, ttl_ms: readTtlMs(), backing_off: [...failing.values()].filter((f) => f.until > Date.now()).length } });
  for (const k of Object.keys(counters) as (keyof typeof counters)[]) counters[k] = 0;
  countersSince = Date.now();
}
/** Clears the shared read cache (after a write, or a webhook says something changed). match narrows it to argv keys containing that text. */
export function invalidateGhReads(match?: string): void {
  for (const k of [...readCache.keys()]) if (!match || k.includes(match)) readCache.delete(k);
  if (!match) failing.clear();
  for (const k of [...inflight.keys()]) if (!match || k.includes(match)) inflight.delete(k);
  generation++;
  counters.invalidations++;
}

/** A gh call that changes GitHub: it never comes from the cache and it clears it. */
export const isGhMutation = (args: string[]): boolean =>
  (args[0] === 'pr' && /^(ready|merge|close|reopen|comment|edit|review|create)$/.test(args[1] ?? '')) || (args[0] === 'run' && /^(rerun|cancel)$/.test(args[1] ?? '')) ||
  mayWrite(args) || args.some((a, i) => /^(-XDELETE|--method=DELETE)$/i.test(a) || (/^(-X|--method)$/.test(a) && /^DELETE$/i.test(args[i + 1] ?? '')));

/** The open-PR list every watcher asks for: one argv with every field any of them reads, so their reads are the same read. */
export const openPrListArgs = (repo: string, author: string, limit = 100): string[] =>
  ['pr', 'list', '--repo', repo, '--author', author, '--state', 'open', '--limit', String(limit), '--json', 'number,url,title,headRefOid,headRefName,baseRefName,isDraft,author,mergeable,statusCheckRollup'];
/** Test hook: counters and sizes right now. */
export const ghReadCacheStats = () => ({ ...counters, entries: readCache.size, inflight: inflight.size });
/** One read through the shared cache: hit, join an identical call in flight, back off a repeated identical failure, else run. */
async function cachedRead(args: string[], run: () => Promise<string>): Promise<string> {
  const ttl = readTtlMs();
  if (ttl <= 0) return run();
  const key = JSON.stringify(args);
  const now = Date.now();
  const hit = readCache.get(key);
  if (hit && now - hit.at < ttl) { counters.hits++; flushCounters(); return hit.out; }
  const fail = failing.get(key);
  if (fail && fail.until > now) { counters.backoff_skips++; flushCounters(); throw new Error(fail.err + ' (gh backoff: failed ' + fail.n + 'x in a row)'); }
  const joined = inflight.get(key);
  if (joined) { counters.deduped++; flushCounters(); return joined; }
  counters.misses++;
  const born = generation;
  const p: Promise<string> = (async () => {
    try {
      const out = await run();
      if (born === generation) readCache.set(key, { at: Date.now(), out });
      failing.delete(key);
      if (readCache.size > 2000) for (const [k, v] of readCache) if (Date.now() - v.at >= ttl) readCache.delete(k);
      return out;
    } catch (e) {
      const err = errText(e);
      const prev = failing.get(key);
      const n = prev && prev.err === err ? prev.n + 1 : 1;
      counters.failures++;
      if (n >= 2) counters.repeat_failures++;
      // Only a repeat of the same failure backs off; a first failure (or a different one) is retried on the next pass as before.
      failing.set(key, { n, err, until: n >= 2 ? Date.now() + Math.min(GH_BACKOFF_MAX_MS, GH_BACKOFF_BASE_MS * 2 ** (n - 2)) : 0 });
      throw e;
    } finally { if (born === generation) inflight.delete(key); flushCounters(); }
  })();
  inflight.set(key, p);
  return p;
}

/** Runs `gh <args>` and returns stdout. Read-only callers only; shared read cache (cachedRead); retries transient network errors; rejects with the first line of stderr. */
export async function ghRun(args: string[], caller: string, subcommand: string, maxBuffer?: number): Promise<string> {
  const mutation = isGhMutation(args);
  const run = () => retryTransientRead(async () => {
    const r = await execGh(args, caller, subcommand, undefined, maxBuffer);
    if (r.err) {
      // A gh run killed by the 60 s timeout, or one that exits with nothing on stderr, says only "Command failed: gh ...":
      // name it as a timeout / silent exit so retryTransientRead tries it again (pr-watch failure on rows-backend#2016, Dec 2 8:28 AM ET).
      const e = r.err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
      const stderr = String(r.stderr ?? '').trim();
      if (!stderr && (e.killed || e.signal)) throw new Error(`gh ${args.slice(0, 2).join(' ')} timed out (ETIMEDOUT, killed by ${e.signal ?? 'timeout'})`);
      if (!stderr) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed with no stderr (exit ${e.code ?? '?'}, i/o timeout or dropped connection)`);
      throw new Error(stderr.split('\n')[0].slice(0, 200));
    }
    // gh can exit 0 with empty or cut-off stdout when GitHub drops the reply mid-way; JSON.parse then fails with
    // "Unexpected end of JSON input" and the pass is reported. Name it as an EOF so it is retried like any dropped
    // connection (pr-watch "gh search returned unreadable output" + feed rows-backend#2085, Dec 3 2026 12:36 PM ET).
    if (expectsJson(args) && !parsesAsJson(r.stdout)) throw new Error(`gh ${args.slice(0, 2).join(' ')} returned cut-off output (${Buffer.byteLength(r.stdout)} bytes, unexpected EOF)`);
    return r.stdout;
  });
  if (!mutation) return cachedRead(args, run);
  try { return await run(); } finally { invalidateGhReads(); }
}

/** True when gh prints exactly one JSON document: `--json` lists and `gh api` without --jq/--template/--paginate (unslurped pages are several documents). */
export const expectsJson = (args: string[]) => {
  if (args.some((a) => a === '--jq' || a === '-q' || a === '--template' || a === '-t' || a.startsWith('--jq=') || a.startsWith('--template='))) return false;
  if (args.includes('--json')) return true;
  return args[0] === 'api' && (!args.includes('--paginate') || args.includes('--slurp'));
};
const parsesAsJson = (s: string) => {
  if (!s.trim()) return false;
  try { JSON.parse(s); return true; } catch { return false; }
};

/** A failed gh api call: the HTTP status when gh reported one, and the clipped error text (gh's stderr plus the API's JSON message). */
export class GhApiError extends Error {
  status: number | null;
  timedOut: boolean;
  constructor(message: string, status: number | null, timedOut = false) {
    super(message);
    this.status = status;
    this.timedOut = timedOut;
  }
}

/**
 * Runs `gh <args>` for a call that may write to GitHub (the board's own Post, src/review-auto-post.ts). A JSON request body
 * goes in through stdin (`--input -`), so its text is never on argv. Resolves with stdout; rejects with a GhApiError.
 * Nothing here logs the arguments, the input or stdout.
 */
export async function ghWrite(args: string[], caller: string, subcommand: string, input?: string, guardPr?: number): Promise<string> {
  const r = await execGh(args, caller, subcommand, input, undefined, mayWrite(args, input), guardPr);
  invalidateGhReads(); // a write changes what the next read must see
  if (!r.err) return r.stdout;
  const text = `${r.stderr}\n${r.stdout}`.trim().replace(/\s+/g, ' ').slice(0, 300) || r.err.message;
  const status = /\bHTTP (\d{3})\b/.exec(r.stderr)?.[1];
  throw new GhApiError(text, status ? Number(status) : null, !!r.err.killed);
}

/** A pass that fails only on a transient GitHub/network blip (TRANSIENT_NET, already retried inside the pass) is logged but
 * reported only when the next pass fails too; any other error, or a second failure in a row, is reported at once
 * (pr-watch "HTTP 503: 503 Service Unavailable" one-off while githubstatus.com showed all green, Dec 10 2026 10:48 AM ET). */
function pollerFailureGate(name: string): { start: () => void; ok: () => void; failed: (e: unknown) => void } {
  let lastFailed = false;
  let startedAt = Date.now();
  // Telemetry C: one poller.run heartbeat per pass (report 41-poller-reliability); a poller that stops leaves a gap.
  const beat = (outcome: 'ok' | 'failed', e?: unknown) => emit({ source: 'poller', kind: 'poller.run', occurred_at: new Date(startedAt).toISOString(), ended_at: new Date().toISOString(),
    duration_ms: Date.now() - startedAt, outcome, meta: { poller: name, error: e === undefined ? null : errText(e).slice(0, 200), deploy: process.env.AB_DEPLOY_SHA ?? null } });
  return {
    start: () => { startedAt = Date.now(); },
    ok: () => { lastFailed = false; beat('ok'); },
    failed: (e) => {
      beat('failed', e);
      console.error(`${name} pass failed: ${errText(e)}`);
      const quiet = !lastFailed && TRANSIENT_NET.test(errText(e));
      lastFailed = true;
      if (!quiet) void reportFailure(null, { kind: 'poller', ref: name, error: e });
    },
  };
}

/** Runs `tick` now and every everyMs; overlapping runs are skipped and a failed run is logged. Returns a stop function. */
export function startPoller(name: string, tick: () => Promise<unknown>, everyMs: number): () => void {
  let running = false;
  const gate = pollerFailureGate(name);
  const run = async () => {
    if (running) return;
    running = true;
    gate.start();
    try {
      await withCycle(name, `${name}:${randomUUID()}`, tick);
      gate.ok();
    } catch (e) {
      gate.failed(e);
    } finally {
      running = false;
    }
  };
  const t = setInterval(run, everyMs);
  t.unref?.();
  void run();
  return () => clearInterval(t);
}

/** The adaptive twin of startPoller: runs `tick` now, then again after nextDelayMs() once each run finishes (no overlap). Returns a stop function. */
export function startAdaptivePoller(name: string, tick: () => Promise<unknown>, nextDelayMs: () => number): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gate = pollerFailureGate(name);
  const run = async () => {
    gate.start();
    try {
      await withCycle(name, `${name}:${randomUUID()}`, tick);
      gate.ok();
    } catch (e) {
      gate.failed(e);
    }
    if (stopped) return;
    let delay = 60_000;
    try { delay = nextDelayMs(); } catch (e) { console.error(`${name} delay failed: ${errText(e)}`); void reportFailure(null, { kind: 'poller', ref: name, error: e }); }
    timer = setTimeout(run, delay);
    timer.unref?.();
  };
  void run();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

export type Probe = { status: number; etag: string | null; remaining: number | null };

/** Parses `gh api -i` output: the HTTP status line, ETag and X-Ratelimit-Remaining headers (names case-insensitive). status 0 when unparseable. */
export function parseProbe(stdout: string): Probe {
  const head = stdout.split(/\r?\n\r?\n/, 1)[0].split(/\r?\n/);
  const status = Number(/^HTTP\/\S+\s+(\d{3})\b/.exec(head[0] ?? '')?.[1] ?? 0);
  if (!status) return { status: 0, etag: null, remaining: null };
  const header = (name: string) => {
    for (const l of head.slice(1)) {
      const i = l.indexOf(':');
      if (i > 0 && l.slice(0, i).trim().toLowerCase() === name) return l.slice(i + 1).trim();
    }
    return null;
  };
  const rem = header('x-ratelimit-remaining');
  return { status, etag: header('etag'), remaining: rem !== null && /^\d+$/.test(rem) ? Number(rem) : null };
}

let lastRateRemaining: number | null = null;
/** X-Ratelimit-Remaining from the most recent probe that had one (null before any). */
export const getLastRateRemaining = () => lastRateRemaining;

/** A conditional GET that costs nothing against the primary rate limit on 304. gh exits 1 for a 304, so a non-zero exit is not an error here. */
export async function ghProbe(path: string, etag?: string | null): Promise<Probe> {
  const args = ['api', '-i', ...(etag ? ['-H', `If-None-Match: ${etag}`] : []), path];
  const r = await execGh(args, 'pr-watch', 'probe');
  const p = parseProbe(r.stdout);
  if (p.remaining !== null) lastRateRemaining = p.remaining;
  return p;
}
