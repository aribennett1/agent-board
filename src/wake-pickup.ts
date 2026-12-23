import type { DatabaseSync } from 'node:sqlite';
import { wakeBot, NOTICE_TAIL } from './bot-wake.ts';
import { tellBotNoCard, STUCK_KIND } from './rewake.ts';
import { withTelemetryDb } from './telemetry.ts';
import { pausedBot } from './routing.ts';
import { itemKey } from './item-keys.ts';
import { BOARD_BOTS, type BoardBot } from '../ui/src/raisedBy.ts';

// A wake no bot ever picks up (GB-272, Eric, Dec 15 2026 11:49 AM ET: "Yes, build it").
// Dec 15 2026: wakes to Engineer from 10:23 to 11:38 AM ET were all delivered, but no Engineer turn started until 11:41 AM ET.
// A delivered wake is not picked up when, about 10 minutes later, the bot started no turn, or its turns since then only read the board.
// Then: one wake to the bot's main session (its own webhook). If that is still not picked up about 10 minutes later: one activity-log line
// and one wake to Grok Bot, through the stuck-bot path (tellBotNoCard). Never a card on Eric's Home.
// Untracked wakes (track: false: planner-video results, rewake reminders, and a coalesced wake made only of those) register no wake target,
// so the bot owes no proof and nothing says whether it picked them up; they are left out (pickup-main re-woke Planner at 5:59 PM ET
// Dec 22 2026 for video wakes 2918/2919 whose videos were already attached).

export const PICKUP_WAIT_MS = 10 * 60_000;
/** Wakes older than this are history, not followed (a deploy does not chase yesterday's wakes). */
const LOOKBACK_MS = 2 * 60 * 60_000;
export const MAIN_TASK = 'pickup-main';
const READ_COMMANDS = new Set(['brief', 'context', 'help', 'rules', 'schema', 'activity', 'status', 'cards', 'card', 'list', 'show', 'history', 'inbox', 'asks',
  'decisions', 'prs', 'wakes', 'glance', 'get', 'detail', 'search', 'heads', 'ls', 'log', 'read', 'reviews', 'review-rows', 'pr-comments', 'ticket', 'mypr',
  'stamps', 'checks', 'failures', 'already-answered', '--help', '--version', 'lint', 'ticket-summaries', 'thread']);

type Send = (p: Record<string, any>) => Promise<boolean>;
type Row = { id: number; task: string; bot: string; completed_at: string };

/** Whether the bot picked up work after `after`: a turn started that ran some command other than a board read. undefined = telemetry unreadable. */
export function pickedUpAfter(bot: string, after: string): boolean | undefined {
  return withTelemetryDb((t) => {
    const turns = t.prepare('SELECT invocation_id FROM bot_turns WHERE lower(bot) = lower(?) AND started_at > ? ORDER BY started_at').all(bot, after) as { invocation_id: string }[];
    for (const turn of turns) {
      const cmds = (t.prepare("SELECT kind FROM events WHERE invocation_id = ? AND kind LIKE 'ab.%'").all(turn.invocation_id) as { kind: string }[]).map((e) => e.kind.slice(3));
      if (!cmds.length || cmds.some((c) => !READ_COMMANDS.has(c))) return true;
    }
    return false;
  });
}

const boardBot = (b: string): BoardBot | null => BOARD_BOTS.find((x) => x.toLowerCase() === b.toLowerCase()) ?? null;

export async function checkWakePickup(db: DatabaseSync, now: Date, send: Send): Promise<void> {
  const at = now.toISOString();
  const since = new Date(now.getTime() - LOOKBACK_MS).toISOString();
  const due = new Date(now.getTime() - PICKUP_WAIT_MS).toISOString();
  const rows = db.prepare(`SELECT id, task, bot, completed_at FROM wake_outbox WHERE state = 'completed' AND completed_at > ? AND completed_at <= ?
    AND task NOT IN ('stuck', ?) AND lower(bot) <> 'grok bot'
    AND targets IS NOT NULL AND targets <> '[]' ORDER BY id`).all(since, due, MAIN_TASK) as Row[];
  const byBot = new Map<string, Row[]>();
  for (const r of rows) byBot.set(r.bot.toLowerCase(), [...(byBot.get(r.bot.toLowerCase()) ?? []), r]);
  for (const [b, list] of byBot) {
    const bot = boardBot(b);
    if (!bot || pausedBot(db, b)) continue;
    const main = db.prepare("SELECT id, completed_at FROM wake_outbox WHERE task = ? AND lower(bot) = ? AND state = 'completed' AND completed_at > ? ORDER BY id DESC LIMIT 1")
      .get(MAIN_TASK, b, since) as { id: number; completed_at: string } | undefined;
    if (!main) {
      if (pickedUpAfter(bot, list[0].completed_at) !== false) continue;
      await mainWake(db, send, bot, b, list.map((r) => r.id), at);
      continue;
    }
    const before = list.filter((r) => r.completed_at <= main.completed_at);
    const after = list.filter((r) => r.completed_at > main.completed_at);
    const earlierStuck = before.length > 0 && pickedUpAfter(bot, before[0].completed_at) === false;
    if (earlierStuck && now.getTime() - Date.parse(main.completed_at) >= PICKUP_WAIT_MS) await escalate(db, send, bot, b, before.map((r) => r.id), main.id, now);
    // Wakes delivered after the main-session wake start a new stretch only once the earlier one was picked up.
    if (earlierStuck || !after.length) continue;
    if (pickedUpAfter(bot, after[0].completed_at) !== false) continue;
    await mainWake(db, send, bot, b, after.map((r) => r.id), at);
  }
}

/** `attn:pickup:<bot>:<outbox id>`: an attn key, so `ab done` and `ab say --ref` accept it (card eggbot-bots-pickup-item-keys). */
export const pickupKey = (b: string, id: number): string => itemKey('attn', `pickup:${b.toLowerCase()}:${id}`);
/** `attn:not-picked-up:<bot>:<main-session outbox id>`; the dedupe key of the escalation to Grok Bot. */
export const notPickedUpKey = (b: string, mainId: number): string => itemKey('attn', `not-picked-up:${b.toLowerCase()}:${mainId}`);

async function mainWake(db: DatabaseSync, send: Send, bot: BoardBot, b: string, ids: number[], at: string): Promise<void> {
  await wakeBot<Record<string, any>>({
    db, send, kind: 'act', track: false, task: MAIN_TASK, bot: b, at,
    items: [{ key: pickupKey(b, ids[0]), kind: 'pickup', ref: `pickup:${b}`, label: `${ids.length} wake(s) not picked up`, link: null }],
    refs: ids.map((id) => `wake:${id}`),
    payload: { event: 'wake.not_picked_up', to_bot: bot, wake_outbox_ids: ids,
      instruction: `${ids.length} wake(s) to you were delivered, but no turn of yours started on them (or it only read the board) within 10 minutes. This goes to your main session: pick them up. ab context --bot "${bot}" lists what is waiting.`,
      read_more: `ab context --bot "${bot}"` },
    okLine: `wake-pickup: ${ids.length} delivered wake(s) to ${bot} not picked up in 10 minutes; woke its main session once`,
    failLine: `wake-pickup: ${bot}'s webhook did not accept the main-session wake`,
  });
}

async function escalate(db: DatabaseSync, send: Send, bot: BoardBot, b: string, ids: number[], mainId: number, now: Date): Promise<void> {
  const key = notPickedUpKey(b, mainId);
  // Told already under the old key (before Dec 15 2026 4:21 PM ET, `not-picked-up:<bot>:<id>`): still once per cause.
  if (db.prepare("SELECT 1 FROM activity_log WHERE kind = ? AND json_extract(data, '$.key') = ? LIMIT 1").get(STUCK_KIND, `not-picked-up:${b}:${mainId}`)) return;
  await tellBotNoCard(db, send, {
    kind: STUCK_KIND, key, bot: 'Grok Bot', category: 'recovery', itemKey: null,
    text: `${bot} did not pick up ${ids.length} delivered wake(s) (outbox ${ids.join(', ')}), and did not pick up the follow-up wake to its main session (outbox ${mainId}) within 10 minutes either. ${NOTICE_TAIL}`,
    data: { key, bot, wakes: ids, main_wake: mainId },
    items: [{ key, kind: 'stuck', ref: key, label: `${bot} not picking up wakes`, link: null }], refs: [key],
    payload: { event: 'bot.stuck', to_bot: 'Grok Bot', item_key: key, instruction: `${bot} is not picking up delivered wakes, even after one follow-up to its main session. Check whether ${bot} is running.`, read_more: 'ab context --bot "Grok Bot"' },
    task: 'stuck', okLine: `wake-pickup: told Grok Bot that ${bot} is not picking up wakes`, failLine: `wake-pickup: Grok Bot's webhook did not accept the not-picked-up wake for ${bot}`,
  }, now);
}
