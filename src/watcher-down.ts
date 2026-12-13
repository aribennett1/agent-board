import type { DatabaseSync } from 'node:sqlite';
import { clockET } from '../ui/src/liveWork.ts';

// Is the PR watcher (src/pr-watch.ts) still syncing? Every pass stores pr_watch_meta 'last_sync'. When it is more than WATCHER_STALE_MS old
// the watcher is down: nothing it sees reaches Engineer. The board shows a red banner and an In flight row with how many events are
// waiting (pr_watch_seen rows with sent_at NULL). Derived on every read; nothing is stored. A board that never synced has no banner.

export const WATCHER_STALE_MS = 10 * 60_000;
export const WATCHER_ROW_ID = 'watcher:down';

export type WatcherDown = { since: string; unsent: number | null };

/** The watcher's state at `now`: null when it synced inside the window (or never has). */
export function watcherDown(db: DatabaseSync, now: Date): WatcherDown | null {
  const since = (db.prepare("SELECT value FROM pr_watch_meta WHERE key = 'last_sync'").get() as { value: string } | undefined)?.value;
  if (!since || Number.isNaN(Date.parse(since)) || now.getTime() - Date.parse(since) <= WATCHER_STALE_MS) return null;
  let unsent: number | null = null;
  try { unsent = Number((db.prepare('SELECT COUNT(*) AS n FROM pr_watch_seen WHERE sent_at IS NULL').get() as { n: number }).n); } catch { /* table missing: unknown */ }
  return { since, unsent };
}

/** "PR watcher down since 9:13 PM, 24 events unsent" (the count is left out when it is 0 or unknown). */
export function watcherText(w: WatcherDown, now: number = Date.now()): string {
  return `PR watcher down since ${clockET(w.since, now)}${w.unsent ? `, ${w.unsent} event${w.unsent === 1 ? '' : 's'} unsent` : ''}`;
}
