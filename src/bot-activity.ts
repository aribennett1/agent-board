// Is a woken bot running? (Eric, Dec 4 2026, card grok-rewake-busy-bot: "Build it".) Every ab call a bot makes is logged as a turn in
// telemetry's bot_turns (src/telemetry-turns.ts), and last_seen_at moves on each call. The reminder check reads that live instead of
// guessing from board writes alone:
// - 'not-started': no ab call by the bot since the wake. The run never started: re-wake, and count toward the not-responding card.
// - 'busy': an ab call in the last BUSY_WINDOW_MS. The bot is working: hold the reminder and check again next tick.
// - 'quiet': it ran after the wake, went quiet, and the item is still untouched: it skipped the item, send the reminder.
// - 'unknown': telemetry is off or unreadable; callers keep the old board-writes-only behavior.
// Blind spot: a bot coding 20+ minutes without any ab call looks 'quiet' and gets one reminder, same as before.
import { withTelemetryDb } from './telemetry.ts';

export const BUSY_WINDOW_MS = 10 * 60_000;
export type RunState = 'not-started' | 'busy' | 'quiet' | 'unknown';

/** The bot's latest ab call (ISO) after `after`; null when none; undefined when telemetry is off or unreadable. */
export function lastAbCallAt(bot: string, after = ''): string | null | undefined {
  return withTelemetryDb((db) => {
    const r = db.prepare('SELECT MAX(last_seen_at) AS at FROM bot_turns WHERE lower(bot) = ? AND last_seen_at > ?').get(bot.toLowerCase(), after) as { at: string | null } | undefined;
    return r?.at ?? null;
  });
}

/**
 * The bot's latest ab call that names this PR (ISO; null when none; undefined when telemetry is off or unreadable): the CLI event carries the PR its refs name
 * ("rows-backend#2104" from a pr:/chk:/prc: key or link; a bare "2104" from a card id like engineer-pr-2104-...). A call on another PR does not count,
 * so a bot busy on one PR no longer holds a lapsed lease on every other PR as working (Dec 12 2026: #2365, #2328, #2104 never re-woken).
 */
export function lastAbCallForPr(bot: string, repo: string, pr: number, after = ''): string | null | undefined {
  return withTelemetryDb((db) => {
    const r = db.prepare("SELECT MAX(coalesce(ended_at, occurred_at)) AS at FROM events WHERE source = 'ab_cli' AND lower(bot) = ? AND pr IN (?, ?) AND coalesce(ended_at, occurred_at) > ?")
      .get(bot.toLowerCase(), `${repo}#${pr}`, String(pr), after) as { at: string | null } | undefined;
    return r?.at ?? null;
  });
}

/** What the bot's ab calls say about it since `wokenAt`. `last` is its latest ab call (see lastAbCallAt). */
export function runStateOf(last: string | null | undefined, wokenAt: string, now: Date): RunState {
  if (last === undefined) return 'unknown';
  if (!last || last <= wokenAt) return 'not-started';
  return now.getTime() - Date.parse(last) < BUSY_WINDOW_MS ? 'busy' : 'quiet';
}
