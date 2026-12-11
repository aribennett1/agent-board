import type { DatabaseSync } from 'node:sqlite';
import { NOTICE_TAIL, shabbosGate } from './bot-wake.ts';
import type { PlannerGlanceConfig } from './config.ts';
import { postNotice } from './notices.ts';
import { hasEric } from './my-pr-status.ts';
import { boardFeed } from './ui-routes.ts';

// One morning notice on the board: the PRs of Eric's that are waiting on him (src/my-pr-status.ts). Off unless AB_MY_PR_DIGEST=1.
// - 9 AM hour (America/New_York), Monday to Friday; nothing during Shabbos (shabbosGate). It is a board notice only: no bot is woken.
// - Once per ET day: the day is kept in pr_watch_meta ('my_pr_digest_day'), so a restart or a second tick in the hour sends nothing.
// - Lists only PRs waiting on Eric, as markdown links, and ends with NOTICE_TAIL. No PR waiting on him means no notice.

type Json = Record<string, any>;
export const DIGEST_EVERY_MS = 60_000;
const DAY_KEY = 'my_pr_digest_day';
const MAX_LINES = 12;

const et = (d: Date) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', hourCycle: 'h23' }).formatToParts(d).map((p) => [p.type, p.value]));

export function digestText(waiting: Json[]): string {
  const line = (p: Json) => `- [${p.repo} #${p.number} ${String(p.title).replace(/[[\]]/g, '')}](${p.link}): ${p.my_status.blockers.filter((b: Json) => b.who === 'eric').map((b: Json) => b.label).join('; ')}`;
  const more = waiting.length - MAX_LINES;
  return [`${waiting.length === 1 ? '1 PR is' : `${waiting.length} PRs are`} waiting on you:`, ...waiting.slice(0, MAX_LINES).map(line), ...(more > 0 ? [`and ${more} more on the My PRs tab`] : []), NOTICE_TAIL].join('\n');
}

/** Writes today's digest if it is due. Returns the notification id, or null when nothing was written. */
export function runMyPrDigest(db: DatabaseSync, now: Date, opts: { enabled?: boolean; planner?: PlannerGlanceConfig } = {}): number | null {
  if (!(opts.enabled ?? process.env.AB_MY_PR_DIGEST === '1') || shabbosGate(now)) return null;
  const t = et(now);
  if (!['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(t.weekday) || Number(t.hour) !== 9) return null;
  const day = `${t.year}-${t.month}-${t.day}`;
  if ((db.prepare('SELECT value FROM pr_watch_meta WHERE key = ?').get(DAY_KEY) as { value: string } | undefined)?.value === day) return null;
  db.prepare('INSERT INTO pr_watch_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(DAY_KEY, day);
  const waiting = (boardFeed(db, opts.planner, now).glance.mine as Json[]).filter((p) => p.my_status && hasEric(p.my_status.blockers));
  if (!waiting.length) return null;
  const o = postNotice(db, { bot: 'Grok Bot', kind: 'digest.my_prs', category: 'monitoring', text: digestText(waiting), at: now.toISOString() });
  return o.id ?? o.activity_id;
}
