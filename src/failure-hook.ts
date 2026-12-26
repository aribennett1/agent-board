import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { open } from './db.ts';
import { makeBotSend, wakeBot } from './bot-wake.ts';
import type { DeliverOpts } from './deliver.ts';
import { boxPauses, inBoxPause } from './box-pause.ts';
import { recordActivity } from './activity.ts';

// The ONE failure hook. Anything on the board that fails (a request that threw, a poller pass, a failed wake, a failed Slack send or GitHub
// post, a linter refusal) calls reportFailure(), which wakes Grok Bot through the normal wake path (wakeBot -> sendWake -> wake_outbox -> its
// own webhook) so it can triage and work out how to stop it happening again. It adds the wake only: every existing notice to Eric stays.
//   - Deduped: the same kind + ref + normalised error inside DEDUPE_MS (2 hours) sends one wake (looked up in wake_outbox by idem_key).
//   - No loops: a failed wake to Grok Bot (this hook's own included) is only logged loudly, never reported again.
//   - Never throws and never blocks: callers `void reportFailure(...)`; every error in here is caught and logged.
//   - Never carries secrets: the error, ref and detail are scrubbed of URLs, auth values and token-shaped strings, then clipped.
// Unwired (no sender) it does nothing, so tests and one-off scripts stay silent; the server calls wireFailureHook() at boot.

// Two hours, not ten minutes: a failure that keeps happening (pr-watch's stale-sync alarm, 33 of 59 failure wakes on Dec 13-14 2026) woke Grok
// Bot every ten minutes about the same thing (Eric, Dec 14 2026: "no unneeded wakes").
export const DEDUPE_MS = 2 * 60 * 60_000;
export const FAILURE_BOT = 'Grok Bot';
const TASK = 'failure-hook';

export type Failure = { kind: string; ref: string; error: unknown; detail?: string; now?: Date };
type Send = (payload: Record<string, any>) => Promise<boolean>;

let wired: { db: DatabaseSync; send: Send } | null = null;

/** Turns the hook on: failures wake Grok Bot through its webhook (opts as for deliverToBot). Pass a `send` of your own in tests; null turns it off. */
export function wireFailureHook(db: DatabaseSync | null, opts: DeliverOpts & { send?: Send } = {}): void {
  wired = db ? { db, send: opts.send ?? makeBotSend(db, { ...opts, allowDefaultFor: 'Grok Bot' }) } : null;
}

const SECRET = [/https?:\/\/\S+/gi, /\b(?:bearer|basic|token)\s+\S+/gi, /\b[\w-]*(?:token|secret|key|auth|password|passwd|cookie)[\w-]*\s*[=:]\s*\S+/gi,
  /\b(?:xox[a-z]-|gh[pousr]_|github_pat_|sk-|lin_api_)[\w-]+/gi, /\b[A-Za-z0-9_-]{32,}\b/g];
/** No URLs, auth values or token-shaped strings; one line; at most `max` characters. */
export const scrub = (v: unknown, max = 300): string =>
  SECRET.reduce((s, re) => s.replace(re, '[redacted]'), String((v as Error)?.message ?? v ?? '')).replace(/\s+/g, ' ').trim().slice(0, max);

const normal = (s: string) => s.toLowerCase().replace(/\d+/g, '#');
const keyOf = (f: { kind: string; ref: string; error: string }) => createHash('sha256').update(JSON.stringify([f.kind, f.ref, normal(f.error)])).digest('hex').slice(0, 32);

/** The wake item key for a failure. No spaces (refs like "Grok Bot:say" have them), so its proof `ab say --ref <key>` parses (Dec 1 2026: the old key with a space was refused as bad_ref every time). */
export const failureKey = (kind: string, ref: string): string => `failure:${kind}:${ref}`.replace(/\s+/g, '-');

/** Wakes Grok Bot about a failure (see above). Resolves when done; callers do not await it. */
export async function reportFailure(db: DatabaseSync | null | undefined, f: Failure): Promise<void> {
  try {
    const w = wired;
    if (!w) return;
    const d = db ?? w.db, at = (f.now ?? new Date()).toISOString();
    const kind = scrub(f.kind, 40), ref = scrub(f.ref, 120), error = scrub(f.error), detail = f.detail ? scrub(f.detail, 400) : undefined;
    const key = keyOf({ kind, ref, error });
    const since = new Date(Date.parse(at) - DEDUPE_MS).toISOString();
    if (d.prepare('SELECT 1 FROM wake_outbox WHERE idem_key = ? AND updated_at > ?').get(key, since)) return;
    const line = `${kind} failed on ${ref}: ${error}`;
    await wakeBot({
      db: d, send: w.send, task: TASK, bot: FAILURE_BOT, at, kind: 'act', track: false, idempotencyKey: key, refs: [kind, ref],
      okLine: `failure-hook: woke ${FAILURE_BOT}: ${line}`.slice(0, 300), failLine: `FAILURE HOOK: could not wake ${FAILURE_BOT} about: ${line}`.slice(0, 300),
      items: [{ key: failureKey(kind, ref), kind: 'failure', ref: line, link: null }],
      payload: {
        event: 'board.failure', to_bot: FAILURE_BOT, failure_kind: kind, ref, error, ...(detail ? { detail } : {}), at,
        instruction: `A board failure just happened (${kind}, ${ref}). Triage it: find the cause, fix it or route it to the bot that owns it, and work out how to stop it happening again. Eric wants to hear about the prevention, not the failure itself.`,
      },
    });
  } catch (e) {
    console.error(`FAILURE HOOK failed (${scrub(f?.kind, 40)}): ${scrub(e)}`);
  }
}

/** Failure of a wake to `bot`. A failed wake stays in wake_outbox and retryFailedWakes (src/bot-wake.ts) retries it at 1, 5, 15 and 60 minutes,
 *  so the first failure (`final` false) alerts no one (the sender logs its failLine and the outbox row keeps the error), and the alert (the failure hook waking Grok Bot) fires only
 *  once those retries ran out (`final` true) (Eric, Dec 17 2026 4:41 PM ET, card eggbot-bots-wake-failure-after-retries: "Yes, alert only after
 *  retries fail"; Engineer's 3:35 PM ET blip went through at 3:36 PM yet raised an alert). Never reported: a wake to Grok Bot itself (only logged, so a
 *  down webhook cannot loop), and a wake that failed in a box pause: only an activity line, since afterBoxPause (src/rewake.ts) re-wakes each bot once
 *  after the recovery (Eric, Dec 15 2026 9:08 PM ET, card grok-bots-pause-wake-failure-quiet: "Yes, build it"). */
export const reportWakeFailure = (db: DatabaseSync | null, bot: string, task: string, error: unknown, now?: Date, final = false): void => {
  if (bot.toLowerCase() === FAILURE_BOT.toLowerCase()) return;
  const d = db ?? wired?.db, t = now ?? new Date();
  try {
    if (wired && d && inBoxPause(boxPauses(d, t), t.toISOString())) {
      recordActivity(d, { kind: 'wake.failed_in_pause', category: 'recovery', bot: FAILURE_BOT, source: 'script', at: t.toISOString(),
        text: `${bot}'s wake (${scrub(task, 40)}) failed during a box pause: ${scrub(error)}. Recovery will re-wake ${bot} once, so no failure alert.` });
      return;
    }
    if (!final) return; // the sender's own failLine and the outbox row record it; reminders post their own miss notice
  } catch (e) { console.error(`FAILURE HOOK pause check failed: ${scrub(e)}`); if (!final) return; }
  void reportFailure(db, { kind: 'wake', ref: `${task}:${bot}`, error, now });
};

/** Off under a test runner (node --test / vitest, inherited by spawned CLIs) or with AB_FAILURE_HOOK_DISABLE=1. The detached child reads the
 *  live .env, so a test that turns telemetry on (TELEMETRY_DB) must still never wake the real Grok Bot. Kept apart from telemetryDisabled(). */
export const failureHookOff = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.AB_FAILURE_HOOK_DISABLE === '1' || !!(env.NODE_TEST_CONTEXT || env.VITEST);

/** The live board DB named in the repo's .env (AGENT_BOARD_DB), resolved; null when .env or the key is missing. */
export function liveBoardDb(envFile = fileURLToPath(new URL('../.env', import.meta.url))): string | null {
  try { const v = parseEnv(readFileSync(envFile, 'utf8')).AGENT_BOARD_DB; return v ? resolve(v) : null; } catch { return null; }
}

/** A CLI run against a scratch board (a demo or mock-up copy, AGENT_BOARD_DB pointed elsewhere) must not wake the real Grok Bot:
 *  on Dec 2 2026 at 11:19 AM ET a demo of the reply_needs_status refusal on /workspace/grok-waiting-demo/board.db woke a triage run.
 *  True only when the live DB is known (live, default from the repo's .env) and dbPath resolves to another file.
 *
 * @example
 * ```ts
 * import { scratchBoard } from './failure-hook.ts'
 * assert.equal(scratchBoard('/tmp/demo/board.db', '/data/board.db'), true)
 * assert.equal(scratchBoard('/data/board.db', '/data/board.db'), false)
 * assert.equal(scratchBoard('/tmp/demo/board.db', null), false)
 * ```
 */
export const scratchBoard = (dbPath: string, live: string | null = liveBoardDb()): boolean => !!live && resolve(dbPath) !== live;

/**
 * For a CLI about to process.exit: reports from a detached child on the same board DB, so the exit does not cut the wake off.
 * The child runs this file, which records the failure and wakes Grok Bot (reportFailure). Skipped under a test runner, with
 * AB_FAILURE_HOOK_DISABLE=1, or on a scratch board (scratchBoard). The error text is scrubbed first; a spawn failure is only logged.
 *
 * @no-example spawns a process that writes the board and wakes a bot
 */
export function reportFailureDetached(f: Omit<Failure, 'now'>, dbPath: string): void {
  if (failureHookOff() || scratchBoard(dbPath)) return;
  try {
    spawn(process.execPath, [fileURLToPath(import.meta.url), JSON.stringify({ ...f, error: scrub(f.error) })], {
      detached: true, stdio: 'ignore', env: { ...process.env, AGENT_BOARD_DB: dbPath },
    }).unref();
  } catch (e) { console.error(`FAILURE HOOK could not start: ${scrub(e)}`); }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && !failureHookOff()) {
  const db = open(process.env.AGENT_BOARD_DB || 'agent-board.db');
  wireFailureHook(db, { envFile: fileURLToPath(new URL('../.env', import.meta.url)) });
  await reportFailure(db, JSON.parse(process.argv[2]));
}
