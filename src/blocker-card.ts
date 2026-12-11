// A genuine blocker only Eric can clear goes on a card (spec sec. 4), never a notification. Today: gh lost its sign-in, so the board
// cannot post replies he already approved. One card per day at most; a card that exists, was cleared or archived is left alone.
import type { DatabaseSync } from 'node:sqlite';
import { writeCard } from './card-write.ts';
import { AUTH_NOTICE_PREFIX, authNoticeText } from './post-retry.ts';
import { NOTICE_TAIL } from './notices.ts';
import { recordActivity } from './activity.ts';

const etDay = (now: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now).replace(/-/g, '');

export const ghAuthCardId = (now: Date) => `grok-gh-auth-${etDay(now)}`;

/** The gh sign-in blocker card for today, plus one activity row an hour while it lasts. Never throws. */
export function ghAuthBlocker(db: DatabaseSync, where: string, now: Date): void {
  try {
    const recent = db.prepare("SELECT 1 FROM activity_log WHERE kind = 'post.auth_failed' AND at >= ? LIMIT 1").get(new Date(now.getTime() - 3600_000).toISOString());
    if (!recent) recordActivity(db, { kind: 'post.auth_failed', category: 'recovery', bot: 'Grok Bot', text: `${authNoticeText(where)} ${NOTICE_TAIL}`, source: 'script', at: now.toISOString() });
    const r = writeCard(db, {
      id: ghAuthCardId(now), raised_by: 'Grok Bot', priority: 'high',
      title: 'GitHub sign-in needed for approved replies',
      context: `The board posts the GitHub replies you approved by itself, through gh on the box. ${AUTH_NOTICE_PREFIX} gh is not signed in or lacks access, so the latest one (${where}) could not go out.\n\nNothing is lost: every approved reply stays queued with its exact approved text and posts by itself once gh works again. No new approval is needed for them.\n\n${NOTICE_TAIL}`,
      question: 'Can you sign gh in again on the box (gh auth login)?',
      what_happens_after: 'Once gh is signed in, the next sweep (every minute) posts the queued replies; tap Done after signing in.',
      options: [{ id: 'done', label: 'Signed in again' }],
    }, now);
    if (!r.ok && r.reason === 'invalid') console.error(`blocker-card: gh auth card refused: ${r.detail}`);
  } catch (e) { console.error(`blocker-card: ${String((e as Error)?.message ?? e).slice(0, 200)}`); }
}
