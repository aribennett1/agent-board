import type { DatabaseSync } from 'node:sqlite';
import { deliverToBot, type DeliverOpts } from './deliver.ts';
import { inShabbos } from './rewake.ts';

// The wake path shared by the QA push watcher (src/review-push-watch.ts) and the Engineer PR watcher (src/pr-watch.ts).
// Each watcher decides what to send and when it counts as sent; this file does the common part:
// the Shabbos gate, sending through the target bot's own webhook only, a send that never throws,
// one console line, and one row per attempt in bot_wake_log (never a URL or secret).

export const NOTICE_TAIL = '(This action was performed via scheduled script, not a bot.)';

/** 'shabbos' from Friday 1 PM to Saturday 9 PM ET: nothing runs, nothing is read. */
export const shabbosGate = (now: Date): 'shabbos' | undefined => (inShabbos(now) ? 'shabbos' : undefined);

/** Sends through the bot named in the payload's to_bot, on its own webhook only: with no webhook nothing is sent and it never falls back to Grok Bot's. */
export function makeBotSend<P extends Record<string, any>>(db: DatabaseSync, opts: DeliverOpts = {}): (payload: P) => Promise<boolean> {
  return async (p) => (await deliverToBot(db, p, opts)) === 'delivered';
}

export type WakeAttempt<P> = {
  db: DatabaseSync | null;
  send: (payload: P) => Promise<boolean>;
  payload: P;
  /** The watcher's task name, e.g. 'pr-watch'. */
  task: string;
  bot: string;
  at: string;
  /** What this wake carries, as short ids (no URLs): written to bot_wake_log. */
  refs: string[];
  okLine: string;
  failLine: string;
};

/** Sends one wake. Never throws. Logs the attempt (ok or not) and one console line; returns whether the webhook accepted it. */
export async function sendWake<P>(a: WakeAttempt<P>): Promise<boolean> {
  let ok = false;
  try {
    ok = await a.send(a.payload);
  } catch {
    ok = false;
  }
  try {
    a.db?.prepare('INSERT INTO bot_wake_log (task, bot, at, ok, refs) VALUES (?, ?, ?, ?, ?)').run(a.task, a.bot, a.at, ok ? 1 : 0, JSON.stringify(a.refs));
  } catch { /* the ledger never blocks a wake */ }
  if (ok) console.log(a.okLine);
  else console.error(a.failLine);
  return ok;
}
