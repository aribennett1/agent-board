// A board write made through `ab` on Eric's behalf (the posting path's post-hold / posted / send-error, the route's `ab ask` that stores his
// answer) must not be lost to a busy board. `ab` exits 5 when another ab holds the board lock for over 10 s (bin/ab.mjs lock()), and the
// server's runner reports a timeout as timedOut. Those are retried with a short backoff (1 s, then 3 s); a refusal (any other exit) is not.
// A write that still fails is logged loudly: console.error and one activity line. GB-340: engineer-prc-2745-5090545589, Dec 29 2026 3:22 PM ET,
// lost both its post-hold and its stored answer to the lock while the browser replayed a backlog of /__ab/ask writes, so nothing ever posted.
import type { DatabaseSync } from 'node:sqlite';
import { recordActivity } from './activity.ts';
import { NOTICE_TAIL } from './notices.ts';

export type AbResult = { code: number | null; timedOut?: boolean };
export type AbRunner = (args: string[], stdin?: string) => Promise<AbResult>;

/** The default waits before the 2nd and 3rd try. */
export const AB_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];

/** Busy, not refused: the board lock (exit 5), a timeout, or a runner that threw. */
const transient = (r: AbResult | null): boolean => r === null || r.code === 5 || r.timedOut === true;

/**
 * Runs `ab args` and retries it while the board is busy (lock exit 5, timeout, runner error), waiting `delays` between tries.
 * True when a try exited 0. When every try failed it says so on stderr and, given db, in one activity_log line naming `what`.
 *
 * @no-example spawns `ab` through the runner it is given and writes activity_log; covered by test/github-post.test.ts
 */
export async function runAbRetrying(run: AbRunner, args: string[], o: { stdin?: string; delays?: readonly number[]; db?: DatabaseSync; what?: string; now?: () => Date } = {}): Promise<boolean> {
  const delays = o.delays ?? AB_RETRY_DELAYS_MS;
  let last: AbResult | null = null;
  for (let i = 0; ; i++) {
    last = await run(args, o.stdin).catch(() => null);
    if (last?.code === 0) return true;
    if (!transient(last) || i >= delays.length) break;
    await new Promise((r) => setTimeout(r, delays[i]));
  }
  const how = last === null ? 'the runner failed' : last.timedOut ? 'it timed out' : `exit ${last.code}`;
  const what = o.what ?? `ab ${args[0] ?? ''}`;
  console.error(`board write lost: ${what} (ab ${args.slice(0, 2).join(' ')}) failed after ${transient(last) ? delays.length + 1 : 1} tries, ${how}`);
  if (o.db) recordActivity(o.db, { kind: 'board_write_failed', category: 'internal', bot: 'Grok Bot', text: `A board write failed: ${what} (ab ${args.slice(0, 2).join(' ')}, ${how}). ${NOTICE_TAIL}`, source: 'script', at: (o.now ?? (() => new Date()))().toISOString() });
  return false;
}
