import type { DatabaseSync } from 'node:sqlite';
import { cardEverExisted, writeCard } from './card-write.ts';
import { NOTICE_TAIL, postNoticeOnce } from './notices.ts';
import { BOT_KEY, hasWakeLink } from './routing.ts';
import type { BoardBot } from '../ui/src/raisedBy.ts';

const HOUR_MS = 3_600_000;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

export const noWakeLinkCardId = (bot: string): string => `grok-no-wake-link-${slug(bot)}`;

const keyOf = (bot: BoardBot) => BOT_KEY[bot] ?? bot.toUpperCase().replace(/ /g, '_');

/** A bot with no wake webhook: one card ever, a loud console line, and a notice at most once an hour. Names env keys, never values. */
export function alertNoWakeLink(db: DatabaseSync, bot: BoardBot, now: Date): void {
  const k = keyOf(bot);
  const id = noWakeLinkCardId(bot);
  if (!cardEverExisted(db, id)) {
    const r = writeCard(db, {
      id, raised_by: 'Grok Bot', priority: 'high',
      title: `${bot} has no wake link`.slice(0, 60),
      context: `The board has no wake URL for ${bot}, so wakes and reminders to it cannot be sent. They are paused until that link is added (AB_WEBHOOK_URL_${k}).\n\n${NOTICE_TAIL}`,
      question: `The board cannot wake ${bot}. Who will add its wake link?`,
      what_happens_after: 'Reminders stay paused until the wake link is in place. Nothing else is needed from you if the bot is adding it.',
      options: [{ id: 'ok', label: 'OK, I will add it' }, { id: 'bot', label: 'The bot is adding it' }],
    }, now);
    if (!r.ok && r.reason === 'invalid') console.error(`wake-alert: no-wake-link card for ${bot} refused: ${r.detail}`);
  }
  console.error(`WAKE LINK MISSING for ${bot}: set AB_WEBHOOK_URL_${k} and AB_WEBHOOK_SECRET_${k} in .env; wakes to ${bot} cannot be sent until then.`);
  postNoticeOnce(db, { bot: 'Grok Bot', kind: 'wake.no_link', category: 'internal', text: `${bot} has no wake link, so the board cannot wake it. Nothing needed from you if the bot is adding the link. ${NOTICE_TAIL}`, at: now.toISOString() }, { prefix: `${bot} has no wake link`, withinMs: HOUR_MS });
}

/** Boot check: alert for each keyed bot with no wake link. Returns the bots missing. */
export function alertMissingWakeLinks(db: DatabaseSync, envFile: string | undefined, now: Date): BoardBot[] {
  const missing = (Object.keys(BOT_KEY) as BoardBot[]).filter((b) => !hasWakeLink(db, b, envFile));
  for (const b of missing) alertNoWakeLink(db, b, now);
  return missing;
}
