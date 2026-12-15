import type { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Box pauses (Eric, Dec 15 2026 2:16 PM ET, card eggbot-bots-wake-stuck-box-pause: "Yes, build it"). The host pauses the box, and nothing runs then,
// bots included. The Tailscale watchdog (eric-skills ops/tailscale-watch.sh) logs each pause on recovery as an activity line
// "Tailscale on the box was restarted (box paused for Ns) ...", written up to a minute after the box is back. Before that line, its state file
// (tailscale-watch.state next to the board DB) still holds the last pass before the pause. src/rewake.ts leaves wakes and reminders that landed
// in a pause out of the stuck check, and re-wakes each bot once after a recovery.

export type PauseWindow = { start: number; end: number };
/** The watchdog calls it a pause after this long without a pass (PAUSE_GAP_SECS). */
export const PAUSE_GAP_MS = 180_000;

function stateFile(db: DatabaseSync): string {
  if (process.env.AB_TS_WATCH_STATE) return process.env.AB_TS_WATCH_STATE;
  let loc: string | null = null;
  try { loc = db.location(); } catch { /* closed */ }
  return loc && loc !== ':memory:' ? join(dirname(loc), 'tailscale-watch.state') : '';
}

/** The watchdog's last pass (ms), or null when there is no readable state file. */
function lastPass(db: DatabaseSync): number | null {
  const f = stateFile(db);
  if (!f) return null;
  try {
    const m = /^last_pass=(\d+)$/m.exec(readFileSync(f, 'utf8'));
    return m && Number(m[1]) > 0 ? Number(m[1]) * 1000 : null;
  } catch { return null; }
}

/** Every box pause known at `now`: one per recovery line, plus the one just ended when the state file's last pass is still the pre-pause one. */
export function boxPauses(db: DatabaseSync, now: Date): PauseWindow[] {
  const out: PauseWindow[] = [];
  const rows = db.prepare("SELECT at, text FROM activity_log WHERE text LIKE '%box paused for %' AND at > ?").all(new Date(now.getTime() - 7 * 86_400_000).toISOString()) as { at: string; text: string }[];
  for (const r of rows) {
    const m = /box paused for (\d+)s/.exec(r.text);
    const end = Date.parse(r.at);
    if (m && !Number.isNaN(end)) out.push({ start: end - Number(m[1]) * 1000, end });
  }
  const lp = lastPass(db);
  if (lp !== null && now.getTime() - lp >= PAUSE_GAP_MS) out.push({ start: lp, end: now.getTime() });
  return out;
}

/** Whether `at` (ISO) falls in a box pause. */
export function inBoxPause(pauses: PauseWindow[], at: string | null | undefined): boolean {
  const t = at ? Date.parse(at) : NaN;
  return !Number.isNaN(t) && pauses.some((p) => t >= p.start && t <= p.end);
}
