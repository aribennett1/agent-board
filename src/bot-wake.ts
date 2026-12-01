import type { DatabaseSync } from 'node:sqlite';
import { deliverToBot, type DeliverOpts } from './deliver.ts';
import type { BoardBot } from '../ui/src/raisedBy.ts';
import { recordEvent } from './ticket-events.ts';
import { withWake, type WakeItem, type WakeKind } from './wake-kind.ts';

export { ACT_HEADER, FYI_HEADER, WAKE_OF, wakeOf, withWake, type WakeItem, type WakeKind } from './wake-kind.ts';

// The ONE wake path. Every wake a script sends a bot (the PR watcher, QA push watcher, Slack replies, Nudge, attention, the re-wakes in
// src/rewake.ts) goes through wakeBot(); the answer forward in src/ui-routes.ts and the resource alert use the same header and item model
// (src/wake-kind.ts). Each watcher decides what to send and when it counts as sent; wakeBot does the common part: it sets `wake`, builds the
// header, sends through the target bot's own webhook only (never throws), logs one console line and one bot_wake_log row per attempt (never
// a URL or secret), and registers one wake_target per item so src/rewake.ts can follow each item to proof.
//
// Wake kinds (WAKE_OF in src/wake-kind.ts is the table in code; an event that is not listed is act):
//   act  decision.answered, item.message, decision.clarify, review.answer  Eric's answers and notes on cards, tickets, PRs
//        ask.rewake, bot.rewake                                              a re-wake of an act item (bot.rewake keeps the target's own kind)
//        pr.watch                                                           comments and reviews from teammates / Bugbot on Eric's PRs, and failed checks
//        pr.attention                                                       changes requested, open human threads, failing checks
//        pr.review_push                                                     new commits on a PR QA reviews: refresh the draft review
//        slack.reply                                                        a product reply in a thread the bot posted
//        board.nudge                                                        Eric pressed Nudge: it asks the bot to act now
//        resource.alert, task.answered, task.message                        untracked: no per-item proof exists for them
//   fyi  decision.not_relevant (the card is closed), slack.sent (the board already posted it)
// An act wake's instruction (and a pr.watch / pr.review_push text) starts with exactly `ACTION REQUIRED: handle each item below`, then one line
// per item with its exact id, and the payload has `items: [{key, kind, ref, link}]`. An fyi wake starts with `FYI (no action required):`.
// Act items are re-woken after 10 minutes without proof and escalated to Eric after the 3rd miss; fyi items keep the 30 minute backstop.

export const NOTICE_TAIL = '(This action was performed via scheduled script, not a bot.)';

const ZONE = 'America/New_York';

/** Friday 1 PM ET through Saturday 9 PM ET. */
export function inShabbos(d: Date): boolean {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: ZONE, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(d).map((p) => [p.type, p.value]));
  const h = Number(parts.hour);
  return (parts.weekday === 'Fri' && h >= 13) || (parts.weekday === 'Sat' && h < 21);
}

/** "9:05 PM ET", the way every time is shown to Eric. */
export const etTime = (d: Date): string => `${new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hour: 'numeric', minute: '2-digit' }).format(d)} ET`;

/** The first moment at or after `d` when nothing is held back by Shabbos. */
export function afterShabbos(d: Date): Date {
  let t = d.getTime();
  while (inShabbos(new Date(t))) t += 15 * 60_000;
  return new Date(t);
}

/** 'shabbos' from Friday 1 PM to Saturday 9 PM ET: nothing runs, nothing is read. */
export const shabbosGate = (now: Date): 'shabbos' | undefined => (inShabbos(now) ? 'shabbos' : undefined);

/** Sends through the bot named in the payload's to_bot, on its own webhook only: with no webhook nothing is sent and it never falls back to Grok Bot's. */
export function makeBotSend<P extends Record<string, any>>(db: DatabaseSync, opts: DeliverOpts = {}): (payload: P) => Promise<boolean> {
  return async (p) => (await deliverToBot(db, p, opts)) === 'delivered';
}

/** What a wake was about: an ask Eric sent a bot (kind 'ask', item_key is the card or item) or a PR (kind 'pr', pr is repo#number). */
export type WakeTarget = {
  kind: 'ask' | 'pr'; bot: BoardBot; item_key: string; pr?: string; label: string; link?: string | null; ask_ids?: string[];
  /** Defaults to fyi (30 minutes); act items are re-woken after 10. */
  wake_kind?: WakeKind;
  /** The item as the bot read it: a re-wake repeats it. */
  item_kind?: string; item_ref?: string;
  /** A PR comment or review item: its GitHub id and the PR head SHA at the wake (a new commit is proof). */
  comment_id?: string; sha?: string | null;
};

export const targetKey = (t: Pick<WakeTarget, 'kind' | 'bot' | 'item_key'>): string => `${t.kind}:${t.bot}:${t.item_key}`;

/** Starts (or restarts) the clock for a wake target. An item already marked acted is left alone: a later wake must not wipe its proof or restart the clock. */
export function recordWakeTarget(db: DatabaseSync, t: WakeTarget, at: string, retries = 0): void {
  const key = targetKey(t);
  const old = db.prepare('SELECT notification_id, state FROM wake_targets WHERE key = ?').get(key) as { notification_id: number | null; state: string } | undefined;
  if (old?.state === 'acted') return;
  if (old?.notification_id != null) db.prepare('UPDATE ui_notifications SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL').run(at, old.notification_id);
  db.prepare(`INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, link, ask_ids, woken_at, retries, state, notification_id, updated_at, wake_kind, item_kind, item_ref, comment_id, branch_sha_at_wake)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', NULL, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET pr = excluded.pr, label = excluded.label, link = excluded.link, ask_ids = excluded.ask_ids, woken_at = excluded.woken_at,
      retries = excluded.retries, state = 'waiting', notification_id = NULL, updated_at = excluded.updated_at, wake_kind = excluded.wake_kind,
      item_kind = excluded.item_kind, item_ref = excluded.item_ref, comment_id = excluded.comment_id, branch_sha_at_wake = excluded.branch_sha_at_wake`)
    .run(key, t.kind, t.bot, t.item_key, t.pr ?? null, t.label, t.link ?? null, JSON.stringify(t.ask_ids ?? []), at, retries, at, t.wake_kind ?? 'fyi', t.item_kind ?? null, t.item_ref ?? null, t.comment_id ?? null, t.sha ?? null);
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
  /** What this wake is about; recorded when the webhook accepts it (not for re-wakes, which update their own target). */
  targets?: WakeTarget[];
  /** act or fyi, written to bot_wake_log. */
  kind?: WakeKind;
};

/** The low-level send, log and register step wakeBot builds on. Sends one wake. Never throws. Logs the attempt (ok or not) and one console line; returns whether the webhook accepted it. */
export async function sendWake<P>(a: WakeAttempt<P>): Promise<boolean> {
  let ok = false;
  try {
    ok = await a.send(a.payload);
  } catch {
    ok = false;
  }
  try {
    a.db?.prepare('INSERT INTO bot_wake_log (task, bot, at, ok, refs, kind) VALUES (?, ?, ?, ?, ?, ?)').run(a.task, a.bot, a.at, ok ? 1 : 0, JSON.stringify(a.refs), a.kind ?? null);
  } catch { /* the ledger never blocks a wake */ }
  // One wake.sent per ticket the wake names: its refs, its targets, and the payload's item_key and link.
  if (a.db) {
    const p = a.payload as Record<string, unknown>;
    recordEvent(a.db, { ticket: [a.refs, a.targets?.flatMap((t) => [t.item_key, t.label, t.link]), p.item_key, p.link], bot: a.bot, kind: 'wake.sent', at: a.at, detail: { ok, task: a.task, refs: a.refs }, source_key: `wake:${a.task}:${a.bot}:${a.at}` });
  }
  if (ok && a.db && a.targets?.length) {
    try {
      for (const t of a.targets) recordWakeTarget(a.db, t, a.at);
    } catch { /* the ledger never blocks a wake */ }
  }
  if (ok) console.log(a.okLine);
  else console.error(a.failLine);
  return ok;
}

/** An item to hand a bot, with what wakeBot needs to follow it: the PR it is about (a PR item), its comment id and the head SHA at the wake. */
export type WakeEntry = WakeItem & { label?: string; pr?: string; comment_id?: string; sha?: string | null; ask_ids?: string[] };

export type WakeBotArgs<P> = Omit<WakeAttempt<P>, 'targets' | 'kind' | 'payload'> & {
  kind: WakeKind;
  items: WakeEntry[];
  payload: P;
  /** Register one wake target per item (default). False for a wake that has no per-item proof (a resource alert) and for re-wakes, which update their own target. */
  track?: boolean;
};

/**
 * Sends one wake to one bot: the payload gets `wake`, `items` and the header (src/wake-kind.ts), goes out through the bot's own webhook, is logged,
 * and, when the webhook accepted it, every item becomes its own wake target (kind act: re-woken after 10 minutes; fyi: 30).
 * Never throws; returns whether the webhook accepted it.
 */
export async function wakeBot<P extends Record<string, any>>(a: WakeBotArgs<P>): Promise<boolean> {
  const payload = withWake(a.payload, a.kind, a.items);
  const targets: WakeTarget[] | undefined = a.track === false ? undefined : a.items.map((e) => ({
    kind: e.pr ? 'pr' : 'ask', bot: (a.payload.to_bot ?? a.bot) as BoardBot, item_key: e.key, pr: e.pr, label: e.label ?? e.ref, link: e.link, ask_ids: e.ask_ids,
    wake_kind: a.kind, item_kind: e.kind, item_ref: e.ref, comment_id: e.comment_id, sha: e.sha,
  }));
  return sendWake({ ...a, payload, targets, kind: a.kind });
}
