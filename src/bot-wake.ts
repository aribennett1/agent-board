import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { deliverToBot, type DeliverOpts } from './deliver.ts';
import { BOARD_BOTS, type BoardBot } from '../ui/src/raisedBy.ts';
import { tx } from './board.ts';
import { recordEvent } from './ticket-events.ts';
import { clearNotices, postNotice, NOTICE_TAIL } from './notices.ts';
import { reportFailure, reportWakeFailure } from './failure-hook.ts';
import { wakeHeader, withWake, type WakeItem, type WakeKind } from './wake-kind.ts';
import { slimPayload } from './context.ts';
import { hasWakeLink, pausedBot } from './routing.ts';
import { isHttpRef, isItemKey, unprovableReason } from './item-keys.ts';
import { isNotReady } from './not-ready.ts';
import { wakeKeyEvent } from './telemetry-board.ts';
import { wakeSent } from './telemetry-flow.ts';
import { handledReason, noteSuppressed } from './wake-actionable.ts';
import { settleHeldDispositions, shadowBegin, shadowFinish, type LegacyTrace } from './disposition-log.ts';

export { ACT_HEADER, ACT_PROOF, FYI_HEADER, WAKE_OF, wakeOf, withWake, type WakeItem, type WakeKind } from './wake-kind.ts';

// The ONE wake path. Every wake a script sends a bot (the PR watcher, QA push watcher, Slack replies, Nudge, the re-wakes in
// src/rewake.ts) goes through wakeBot(); the answer forward in src/ui-routes.ts and the resource alert use the same header and item model
// (src/wake-kind.ts). Each watcher decides what to send and when it counts as sent; wakeBot does the common part: it sets `wake`, builds the
// header, sends through the target bot's own webhook only (the webhook never throws out; see sendWake for when the DB can), logs one console line and one bot_wake_log row per attempt (never
// a URL or secret), and registers one wake_target per item so src/rewake.ts can follow each item to proof.
//
// Wake kinds (WAKE_OF in src/wake-kind.ts is the table in code; an event that is not listed is act):
//   act  decision.answered, item.message, decision.clarify, review.answer  Eric's answers and notes on cards, tickets, PRs
//        ask.rewake, bot.rewake                                              a re-wake of an act item (bot.rewake keeps the target's own kind)
//        pr.watch                                                           comments and reviews from teammates / Bugbot on Eric's PRs, and failed checks
//        pr.attention                                                       legacy (src/attention.ts was retired; old logged wakes still read)
//        pr.review_push                                                     new commits on a PR QA reviews: refresh the draft review
//        pr.opened                                                          one of Eric's PRs was opened or reopened: QA reviews it
//        pr.ready_check                                                     one of Eric's drafts may be ready (checks green at its head, or its base PR merged): QA marks it ready or says what blocks it
//        slack.reply                                                        a product reply in a thread the bot posted
//        board.nudge                                                        Eric pressed Nudge: it asks the bot to act now
//        resource.alert, task.answered, task.message                        untracked: no per-item proof exists for them
//   fyi  decision.not_relevant (the card is closed), slack.sent (the board already posted it)
// An act wake's instruction (and a pr.watch / pr.review_push text) starts with exactly ACT_HEADER, then one line
// per item with its exact id, then ACT_PROOF, and the payload has `items: [{key, kind, ref, link, proof}]`. An fyi wake starts with FYI_HEADER.
// wake_outbox.state 'completed' = delivered (webhook accepted), not acted; acted is wake_targets.state. A bot with 2+ delivered wakes and no board write since is
// unresponsive (src/rewake.ts): re-waking stops; the activity log and the bot itself are told, never a card for Eric (Dec 14 2026).
// No re-wakes when nothing changed (Eric, Dec 10 2026, grok-ecost-q5): an item with no proof after its re-wake is handed back to its bot (src/rewake.ts), and a wake
// whose every item was already delivered is not sent at all (wakeStateKey below).

export { NOTICE_TAIL };

const ZONE = 'America/New_York';

// No Shabbos lock anywhere on the board: Eric keeps Shabbos and won't be around for those 25 hours, but nothing is gated or held for it
// (Eric, board card eggbot-shabbos-window-and-guards, Dec 12 2026 8:59 PM ET: "Lift the whole thing").

/** "9:05 PM ET", the way every time is shown to Eric. */
export const etTime = (d: Date): string => `${new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hour: 'numeric', minute: '2-digit' }).format(d)} ET`;

/** Sends through the bot named in the payload's to_bot, on its own webhook only: with no webhook nothing is sent and it never falls back to Grok Bot's. */
export function makeBotSend<P extends Record<string, any>>(db: DatabaseSync, opts: DeliverOpts = {}): (payload: P) => Promise<boolean> {
  return async (p) => (await deliverToBot(db, p, opts)) === 'delivered';
}

/** What a wake was about: an ask Eric sent a bot (kind 'ask', item_key is the card or item) or a PR (kind 'pr', pr is repo#number). */
export type WakeTarget = {
  kind: 'ask' | 'pr'; bot: BoardBot; item_key: string; pr?: string; label: string; link?: string | null; ask_ids?: string[];
  /** Defaults to fyi. An act item with no proof goes to a card for Eric (src/rewake.ts); nothing is re-woken. */
  wake_kind?: WakeKind;
  /** The item as the bot read it: a re-wake repeats it. */
  item_kind?: string; item_ref?: string;
  /** A PR comment or review item: its GitHub id and the PR head SHA at the wake (a new commit is proof). */
  comment_id?: string; sha?: string | null;
};

export const targetKey = (t: Pick<WakeTarget, 'kind' | 'bot' | 'item_key'>): string => `${t.kind}:${t.bot}:${t.item_key}`;

/**
 * One last try per item (card eggbot-bots-reminder-cap, Eric, Dec 17 2026 10:18 AM ET: "Yes, share one count per item"). Every reminder path ("ran but did
 * not act", "did not act / no run in 60 minutes" and box-pause recovery) records the item's last try under ONE key per bot and item key (ask_rewake_meta
 * 'last_try:<bot>:<item key>'), so an ask: and a pr: target for the same item, a change on the item or a recovery never earn it another last try.
 * A re-armed target (a failed check on a new head, a blocker that came back) is a new episode and starts clean.
 */
const lastTryKey = (t: { bot: string; item_key: string }): string => `last_try:${t.bot.toLowerCase()}:${t.item_key}`;
export const hadLastTry = (db: DatabaseSync, t: { bot: string; item_key: string }): boolean =>
  !!db.prepare('SELECT 1 FROM ask_rewake_meta WHERE key = ?').get(lastTryKey(t));
export const markLastTry = (db: DatabaseSync, t: { bot: string; item_key: string }, at: string): void =>
  void db.prepare('INSERT INTO ask_rewake_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING').run(lastTryKey(t), at);

/**
 * Starts the clock for a wake target (`retries` only seeds a new row). A target already acted, gave-up or closed is left alone: a later wake must not wipe
 * its proof, revive a target the board gave up on, or reopen a closed one. A still-waiting target takes the new label / link and its clock may restart,
 * but it keeps the retries it already used: a later pr-watch wake never resets the count.
 */
export function recordWakeTarget(db: DatabaseSync, t: WakeTarget, at: string, retries = 0): void {
  const key = targetKey(t);
  const old = db.prepare('SELECT notification_id, state, branch_sha_at_wake AS sha FROM wake_targets WHERE key = ?').get(key) as { notification_id: number | null; state: string; sha: string | null } | undefined;
  // A failed check keeps one target per PR and check name, not per commit: an old acted / closed / gave-up row must not swallow the same check failing on a newer commit
  // (Dec 12 2026: #2365's Dec 10 row blocked every re-wake of its new failure). A wake with a new head SHA re-arms it: waiting again, fresh clock and retries.
  // A merge blocker that was closed as gone and is woken again came back (e.g. a PR's reviewers dropped below the gate's need): a new episode, waiting again.
  const rearm = !!old && old.state !== 'waiting' && ((t.item_key.startsWith('chk:') && !!t.sha && old.sha !== t.sha) || (t.item_key.startsWith('blk:') && old.state === 'closed'));
  if (old && old.state !== 'waiting' && !rearm) return;
  clearNotices(db, old?.notification_id ?? null, at, { by: 'script' });
  db.prepare(`INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, link, ask_ids, woken_at, retries, state, notification_id, updated_at, wake_kind, item_kind, item_ref, comment_id, branch_sha_at_wake)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', NULL, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET pr = excluded.pr, label = excluded.label, link = excluded.link, ask_ids = excluded.ask_ids, woken_at = excluded.woken_at,
      state = 'waiting', notification_id = NULL, updated_at = excluded.updated_at, wake_kind = excluded.wake_kind,
      item_kind = excluded.item_kind, item_ref = excluded.item_ref, comment_id = excluded.comment_id, branch_sha_at_wake = excluded.branch_sha_at_wake`)
    .run(key, t.kind, t.bot, t.item_key, t.pr ?? null, t.label, t.link ?? null, JSON.stringify(t.ask_ids ?? []), at, retries, at, t.wake_kind ?? 'fyi', t.item_kind ?? null, t.item_ref ?? null, t.comment_id ?? null, t.sha ?? null);
  if (rearm) {
    db.prepare('UPDATE wake_targets SET retries = ? WHERE key = ?').run(retries, key);
    db.prepare('DELETE FROM ask_rewake_meta WHERE key = ?').run(lastTryKey(t));
  }
}

/**
 * After a board act wake (Eric's answer or note) is delivered: start the same 30-minute re-wake clock and In flight
 * auto-nudge as watcher wakes. INSERT OR IGNORE on ask_rewakes so a retry does not reset an already-tracked ask.
 */
export function trackActWake(db: DatabaseSync, p: { bot: BoardBot; item: WakeItem; askId?: string | null; label?: string; at: string }): void {
  recordWakeTarget(db, {
    kind: 'ask', bot: p.bot, item_key: p.item.key, label: p.label ?? p.item.ref, link: p.item.link,
    ask_ids: p.askId ? [p.askId] : [], wake_kind: 'act', item_kind: p.item.kind, item_ref: p.item.ref,
  }, p.at);
  if (p.askId) {
    db.prepare("INSERT OR IGNORE INTO ask_rewakes (ask_id, bot, item_key, state, attempts, woken_at, updated_at) VALUES (?, ?, ?, 'woken', 1, ?, ?)")
      .run(p.askId, p.bot, p.item.key, p.at, p.at);
  }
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
  /** Names this exact wake in the outbox; default: a hash of task, bot, kind, refs and target keys. */
  idempotencyKey?: string;
  /** Webhook tries per call, in-process (default 1: every caller re-drives a failed wake on its next tick, and that reuses the same outbox row). */
  maxAttempts?: number;
  /** Runs inside the completion transaction, exactly once per delivered wake: the caller's "it was sent" writes. */
  onDelivered?: (db: DatabaseSync) => void;
};

const uniq = (xs: string[]): string[] => [...new Set(xs)].sort();
const idemKey = (a: Pick<WakeAttempt<unknown>, 'task' | 'bot' | 'kind' | 'refs' | 'targets'>): string =>
  createHash('sha256').update(JSON.stringify([a.task, a.bot, a.kind ?? null, uniq(a.refs), uniq((a.targets ?? []).map((t) => t.item_key))])).digest('hex').slice(0, 32);
/** A failure reason for the outbox: no URLs (they can hold secrets), at most 300 characters. */
const errText = (e: unknown): string => String((e as Error)?.message ?? e).replace(/https?:\/\/\S+/g, '').slice(0, 300);

type Outbox = { id: number; state: string; targets: string | null };

/**
 * A held pr-watch wake delivered later by the held-wake sender (alone or coalesced into a wake.batch) never ran pr-watch's onDelivered,
 * so its pr_watch_seen events stayed unsent until the next pass and the watcher banner counted them as "events unsent" (Dec 15 2026).
 * Every delivered wake marks the pending pr-watch events its refs name as sent. A ref is `<pr>:<kind>:<ext_id tail>` (eventKeyOf, tail after # and /).
 */
function markPrWatchSeenSent(db: DatabaseSync, refs: string[], at: string): void {
  const keys = new Set(refs.filter((r) => r.includes('#') && r.split(':').length >= 3));
  if (!keys.size) return;
  try {
    const prs = [...new Set([...keys].map((k) => k.split(':')[0]))];
    const rows = db.prepare(`SELECT pr, kind, ext_id FROM pr_watch_seen WHERE sent_at IS NULL AND pr IN (${prs.map(() => '?').join(',')})`).all(...prs) as { pr: string; kind: string; ext_id: string }[];
    const upd = db.prepare("UPDATE pr_watch_seen SET sent_at = ?, delivery = 'sent' WHERE pr = ? AND kind = ? AND ext_id = ? AND sent_at IS NULL");
    for (const r of rows) if (keys.has(`${r.pr}:${r.kind}:${r.ext_id.split('#').pop()!.split('/').pop()}`)) upd.run(at, r.pr, r.kind, r.ext_id);
  } catch { /* no pr_watch_seen table yet */ }
}

/**
 * Registers the wake's targets, logs it and closes its outbox row; the caller's `extra` runs in the same transaction.
 * 'completed' means DELIVERED: the webhook accepted the wake (HTTP 200). It is the delivery and crash-safety record, never proof the bot took a turn;
 * whether the bot acted lives on wake_targets.state (see src/rewake.ts).
 */
function complete(db: DatabaseSync, row: number, at: string, task: string, bot: string, refs: string[], kind: WakeKind | undefined, targets: WakeTarget[] | undefined, extra?: (db: DatabaseSync) => void): void {
  tx(db, () => {
    db.prepare('INSERT INTO bot_wake_log (task, bot, at, ok, refs, kind) VALUES (?, ?, ?, 1, ?, ?)').run(task, bot, at, JSON.stringify(refs), kind ?? null);
    for (const t of targets ?? []) recordWakeTarget(db, t, at);
    extra?.(db);
    markPrWatchSeenSent(db, refs, at);
    db.prepare("UPDATE wake_outbox SET state = 'completed', completed_at = ?, updated_at = ?, payload = NULL WHERE id = ?").run(at, at, row);
  });
}

/**
 * Finishes wakes the webhook accepted but a crash left in 'acked': re-registers their stored targets and closes them. Returns how many.
 * The caller's onDelivered cannot be replayed here; the next identical wake takes the 'acked' path in sendWake and runs it then.
 */
export function completeAckedWakes(db: DatabaseSync, at: string): number {
  const rows = db.prepare("SELECT id, task, bot, kind, refs, targets FROM wake_outbox WHERE state = 'acked' AND completed_at IS NULL").all() as { id: number; task: string; bot: string; kind: WakeKind | null; refs: string; targets: string | null }[];
  for (const r of rows) complete(db, r.id, at, r.task, r.bot, JSON.parse(r.refs), r.kind ?? undefined, r.targets ? JSON.parse(r.targets) : undefined);
  return rows.length;
}

/**
 * The low-level send, log and register step wakeBot builds on. Sends one wake, crash-safe: the wake is written to wake_outbox before the webhook
 * is called, marked acked the moment the webhook accepts it, and completed (log row, wake targets, onDelivered) in one transaction.
 * The webhook itself never throws out; a failed send is logged and returns false. It throws only when the board DB cannot record the wake:
 * before sending (nothing was sent), or after the webhook accepted it (the row stays 'acked' and the next identical wake completes it without resending).
 */
export async function sendWake<P>(a: WakeAttempt<P>): Promise<boolean> {
  const db = a.db;
  if (!db) {
    let ok = false;
    try { ok = await a.send(a.payload); } catch { /* a thrown send is a failed send */ }
    console[ok ? 'log' : 'error'](ok ? a.okLine : a.failLine);
    return ok;
  }
  const key = a.idempotencyKey ?? idemKey(a);
  const refs = JSON.stringify(a.refs), targets = a.targets ? JSON.stringify(a.targets) : null, body = JSON.stringify(a.payload);
  const open = db.prepare('SELECT id, state, targets FROM wake_outbox WHERE idem_key = ? AND completed_at IS NULL').get(key) as Outbox | undefined;
  const p = a.payload as Record<string, unknown>;
  // A paused bot: hold the wake (state 'paused', nothing sent, no failure, no retry). The caller's next identical wake after unpausing reuses this row.
  if (open?.state !== 'acked' && pausedBot(db, String(p.to_bot ?? a.bot))) {
    if (open) db.prepare("UPDATE wake_outbox SET state = 'paused', refs = ?, targets = ?, payload = ?, last_error = 'held: bot paused', updated_at = ? WHERE id = ?").run(refs, targets, body, a.at, open.id);
    else db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, targets, payload, state, attempts, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'paused', 0, 'held: bot paused', ?, ?)").run(key, a.task, a.bot, a.kind ?? null, refs, targets, body, a.at, a.at);
    console.log(`${a.task}: ${String(p.to_bot ?? a.bot)} is paused; wake held, not sent`);
    return false;
  }
  let ok = open?.state === 'acked';
  let row = open?.id ?? 0;
  const event = (ok: boolean) => recordEvent(db, { ticket: [a.refs, a.targets?.flatMap((t) => [t.item_key, t.label, t.link]), p.item_key, p.link], bot: a.bot, kind: 'wake.sent', at: a.at, detail: { ok, task: a.task, refs: a.refs }, source_key: `wake:${a.task}:${a.bot}:${a.at}` });
  if (!ok) {
    if (open) db.prepare("UPDATE wake_outbox SET state = 'sending', attempts = attempts + 1, refs = ?, targets = ?, payload = ?, updated_at = ? WHERE id = ?").run(refs, targets, body, a.at, open.id);
    else row = Number(db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, targets, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'sending', 1, ?, ?)").run(key, a.task, a.bot, a.kind ?? null, refs, targets, body, a.at, a.at).lastInsertRowid);
    let err = '';
    const sendStarted = Date.now();
    for (let n = 1, max = a.maxAttempts ?? 1; !ok && n <= max; n++) {
      if (n > 1) db.prepare('UPDATE wake_outbox SET attempts = attempts + 1 WHERE id = ?').run(row);
      try { ok = await a.send(a.payload); err = ok ? '' : 'webhook did not accept'; } catch (e) { err = errText(e); }
    }
    wakeSent(db, { row, task: a.task, bot: String(p.to_bot ?? a.bot), kind: a.kind ?? null, event: typeof p.event === 'string' ? p.event : null, refs: a.refs, targetKeys: (a.targets ?? []).map((t) => t.item_key), at: a.at, startedMs: sendStarted, ok, error: ok ? null : err }); // flow telemetry, before targets are re-registered; never throws
    if (!ok) {
      db.prepare("UPDATE wake_outbox SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ?").run(err, a.at, row);
      db.prepare('INSERT INTO bot_wake_log (task, bot, at, ok, refs, kind) VALUES (?, ?, ?, 0, ?, ?)').run(a.task, a.bot, a.at, refs, a.kind ?? null);
      event(false);
      console.error(a.failLine);
      if (!open) reportWakeFailure(db, String(p.to_bot ?? a.bot), a.task, err, new Date(a.at)); // first failure: a quiet line only; the alert waits for the outbox retries (retryFailedWakes)
      return false;
    }
    db.prepare("UPDATE wake_outbox SET state = 'acked', acked_at = ?, updated_at = ?, last_error = NULL WHERE id = ?").run(a.at, a.at, row);
  }
  complete(db, row, a.at, a.task, a.bot, a.refs, a.kind, a.targets, a.onDelivered);
  event(true);
  console.log(a.okLine);
  return true;
}

/** An item to hand a bot, with what wakeBot needs to follow it: the PR it is about (a PR item), its comment id and the head SHA at the wake. */
export type WakeEntry = WakeItem & {
  label?: string; pr?: string; comment_id?: string; sha?: string | null; ask_ids?: string[];
  /** What changed, for the dedup key only (e.g. the newest Slack reply ts, a pushed head SHA): never shown to the bot. */
  state?: string | null;
};

export type WakeBotArgs<P> = Omit<WakeAttempt<P>, 'targets' | 'kind' | 'payload'> & {
  kind: WakeKind;
  items: WakeEntry[];
  payload: P;
  /** Register one wake target per item (default). False for a wake that has no per-item proof (a resource alert) and for re-wakes, which update their own target. */
  track?: boolean;
};

/**
 * Sends one wake to one bot: the payload gets `wake`, `items` and the header (src/wake-kind.ts), goes out through the bot's own webhook, is logged,
 * and, when the webhook accepted it, every item becomes its own wake target (src/rewake.ts follows it to proof). A wake with nothing new is not sent.
 * An item whose key its proof `ab say --ref` would refuse is left out and reported once (failure hook); it never aborts the other items' wake.
 * Throws only when the board DB cannot record the wake (see sendWake); returns whether the webhook accepted it.
 * Shadow disposition (src/disposition-log.ts, docs/disposition.md): one wake_dispositions row per item records what the deterministic rules would
 * decide next to what this path did. It never changes what is sent, when, or the return value; a failure in it is logged and ignored.
 * @no-example sends a webhook; covered by test/bot-wake.test.ts and test/disposition-shadow.test.ts
 */
export async function wakeBot<P extends Record<string, any>>(a: WakeBotArgs<P>): Promise<boolean> {
  const trace: LegacyTrace = { outcome: 'unknown', items: new Map() };
  let shadow: ReturnType<typeof shadowBegin> = null;
  try {
    const bot = String(a.payload?.to_bot ?? a.bot);
    const stateKeys = a.db && !DEDUP_EXEMPT_TASKS.has(a.task) ? new Map(a.items.map((e) => [e.key, wakeStateKey(bot, a.task, e).key])) : undefined;
    shadow = shadowBegin({ db: a.db, task: a.task, bot, at: a.at, event: typeof a.payload?.event === 'string' ? a.payload.event : null, status: shadowStatus(a.payload), items: a.items, stateKeys });
  } catch { /* shadow only: the wake goes on */ }
  let ok: boolean | undefined;
  try {
    ok = await wakeBotLegacy(a, trace);
    return ok;
  } catch (e) {
    trace.outcome = 'error';
    throw e;
  } finally {
    try { shadowFinish(shadow, trace, trace.outcome === 'held' ? null : ok === true && trace.outcome === 'sent'); } catch { /* never reaches the caller */ }
  }
}

/** The outcome an ops wake reports on its payload (a Claude run status, a CI result, a tooling-sync problem, a boxq exit code): an id, never text. */
const shadowStatus = (p: Record<string, any> | undefined): string | null => {
  const v = p?.event === 'tooling_sync.alert' ? p.problem : p?.event === 'boxq.done' ? p.exit_code : p?.event === 'ci.result' ? p.result : p?.status;
  return typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, 40) : null;
};

async function wakeBotLegacy<P extends Record<string, any>>(a: WakeBotArgs<P>, trace: LegacyTrace): Promise<boolean> {
  // A PR labeled "Not Ready For Tests" wakes no bot (Eric, Dec 16 2026 11:18 AM ET); only his own nudge goes through. Its items stay as they are and wake once the label is gone.
  if (a.task !== 'board-nudge' && a.items.some((e) => isNotReady(a.db, e.pr))) {
    for (const e of a.items) if (isNotReady(a.db, e.pr)) trace.items.set(e.key, 'not_ready');
    a = { ...a, items: a.items.filter((e) => !isNotReady(a.db, e.pr)) };
    console.log(a.task + ': items on "Not Ready For Tests" PRs are not woken for');
    if (!a.items.length) { trace.outcome = 'not_ready'; return false; }
  }
  // Verify the originating condition is still open before a bot is woken about it (Eric, Dec 22 2026: no redundant inference).
  if (a.db && a.task !== 'board-nudge') {
    const db = a.db;
    const open = a.items.filter((e) => {
      const why = handledReason(db, a.bot, e, a.at);
      if (why) trace.items.set(e.key, 'handled:' + why);
      if (why) { noteSuppressed(a.bot, e.key, why, a.at, a.at, e.pr); console.log(a.task + ': no wake for ' + e.key + ', already handled (' + why + ')'); }
      return !why;
    });
    // Nothing left to say counts as dealt with, like a deduped wake: the watcher marks its rows and does not ask again.
    if (!open.length && a.items.length) { trace.outcome = 'handled'; if (a.onDelivered) tx(db, () => a.onDelivered!(db)); return true; }
    if (open.length < a.items.length) a = { ...a, items: open };
  }
  // Also untracked wakes (track: false): wake-pickup minted `pickup:` and `not-picked-up:` keys that ab say --ref refused (card eggbot-bots-pickup-item-keys).
  {
    const bad = new Set(a.items.map((e) => e.key).filter((k) => /^[a-z][a-z0-9_-]*:/.test(k) && !isItemKey(k) && !isHttpRef(k)));
    if (bad.size) {
      console.error(`${a.task}: ${bad.size} wake item(s) left out, their key would be refused by ab say --ref: ${[...bad].map(unprovableReason).join('; ')}`);
      void reportFailure(a.db, { kind: 'wake', ref: `${a.task}:unprovable item key`, error: [...bad].map(unprovableReason).join('; ') });
      for (const k of bad) trace.items.set(k, 'unprovable_key');
      a = { ...a, items: a.items.filter((e) => !bad.has(e.key)) };
      if (!a.items.length) { trace.outcome = 'unprovable_key'; return false; }
    }
  }
  const payload = withWake(a.payload, a.kind, a.items.map(({ state: _s, ...e }) => e), a.payload.to_bot ?? a.bot);
  const targets: WakeTarget[] | undefined = a.track === false ? undefined : a.items.map((e) => ({
    kind: e.pr ? 'pr' : 'ask', bot: (a.payload.to_bot ?? a.bot) as BoardBot, item_key: e.key, pr: e.pr, label: e.label ?? e.ref, link: e.link, ask_ids: e.ask_ids,
    wake_kind: a.kind, item_kind: e.kind, item_ref: e.ref, comment_id: e.comment_id, sha: e.sha,
  }));
  const db = a.db;
  const bot = String(a.payload.to_bot ?? a.bot);
  trace.bot = bot;
  if (!db || DEDUP_EXEMPT_TASKS.has(a.task) || !a.items.length) {
    if (db && holdWake(db, { ...a, payload, targets, kind: a.kind }, bot, [])) { trace.outcome = 'held'; return true; }
    const sent = await sendWake({ ...a, payload, targets, kind: a.kind });
    trace.outcome = sent ? 'sent' : 'not_sent';
    return sent;
  }
  const keys = a.items.map((e) => wakeStateKey(bot, a.task, e));
  const gate = claimWake(db, keys, a.at);
  if (gate.verdict !== 'send') {
    trace.outcome = gate.verdict === 'delivered' ? 'deduped' : 'in_flight';
    // Nothing new: no webhook, so no model call. An already-delivered wake runs the caller's "it was sent" writes (its rows were handed over);
    // one another worker is sending right now does not (that send may still fail), so the caller keeps its rows for the next tick.
    if (gate.verdict === 'delivered' && a.onDelivered) tx(db, () => a.onDelivered!(db));
    wakeKeyEvent(gate.verdict === 'delivered' ? 'wake.suppressed' : 'wake.in_flight', { bot, task: a.task, kind: a.kind, at: a.at, keys });
    console.log(`${a.task}: ${gate.verdict === 'delivered' ? 'not waking' : 'already waking'} ${bot}: nothing new since the last wake (${keys.length} item(s))`);
    return gate.verdict === 'delivered';
  }
  // A burst: the keys stay claimed (a watcher's next tick sees 'already waking') until flushHeldWakes sends the held wake and marks them delivered.
  if (holdWake(db, { ...a, payload, targets, kind: a.kind }, bot, keys)) { trace.outcome = 'held'; return true; }
  let ok = false;
  try {
    ok = await sendWake({ ...a, payload, targets, kind: a.kind });
  } finally {
    settleClaims(db, keys, gate.prev, ok, a.at);
  }
  trace.outcome = ok ? 'sent' : 'not_sent';
  if (ok) wakeKeyEvent('wake.delivered', { bot, task: a.task, kind: a.kind, at: a.at, keys });
  return ok;
}

// Wake dedup (Eric, Dec 10 2026 10:12 AM ET, card grok-ecost-q5: "No reminders when nothing changed"). Every watcher wake goes through wakeBot, so the
// rule lives here once: an item's key is bot + subject (PR and item) + head SHA + trigger (the watcher) + state version (kind, comment id, ask ids,
// the caller's `state`). A wake whose every item key was already delivered is not sent; the same failure fingerprint at the same SHA never wakes twice.
// Items with no SHA (a Slack thread) may wake again after DEDUP_TTL_MS. Exempt: Eric's Nudge (a person acted), the failure hook (its own error-fingerprint dedup,
// src/failure-hook.ts), the resource watch (its own spike rules) and the legacy re-wake (the
// re-wake is the retry itself). Claims make two workers sending the same wake send it once: the second sees 'claimed' and leaves its rows pending.
export const DEDUP_EXEMPT_TASKS = new Set(['rewake', 'board-nudge', 'failure-hook', 'resource-watch']);
export const DEDUP_TTL_MS = 24 * 3_600_000;
/** A claim older than this is a crashed worker's: it no longer blocks a send. */
export const CLAIM_STALE_MS = 5 * 60_000;
export type WakeStateKey = { key: string; bot: string; subject: string; sha: string | null; trigger: string; version: string };

const h16 = (x: unknown): string => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 32);

/**
 * Items whose state does not move with the PR head: a comment or review (its id is its identity) and the review-gate blockers (their state is
 * the blocker text, e.g. which approvals are missing). A new commit alone does not make them new: they dedup on bot + subject without the head
 * SHA + trigger + state, for DEDUP_TTL_MS. Every push used to re-wake Engineer about the same missing approvals (82 of 181 pr-watch wakes were
 * only that, Dec 13-14 2026) and about every still-unanswered comment (Eric, Dec 14 2026 1:57 PM ET: "no unneeded wakes").
 */
export const SHA_FREE_KINDS: ReadonlySet<string> = new Set(['comment', 'review', 'missing_approvals', 'resolved_unfixed']);
const SHA_RE = /\b[0-9a-f]{40}\b/g;

/** The subject of an item's dedup key: its PR and item key, with a head SHA taken out for the kinds that do not move with the head. */
export const wakeSubject = (e: Pick<WakeEntry, 'kind' | 'pr' | 'key'>): string => {
  const raw = e.pr ? e.pr + '|' + e.key : e.key;
  return SHA_FREE_KINDS.has(e.kind) ? raw.replace(SHA_RE, '') : raw;
};

/** Forget what was delivered for one item subject, so the item coming back wakes the bot again instead of deduping against its old wake. */
export const forgetWakeState = (db: DatabaseSync, bot: string, subject: string): void => {
  db.prepare('DELETE FROM wake_state_keys WHERE bot = ? AND subject = ?').run(bot.toLowerCase(), subject);
};

export function wakeStateKey(bot: string, task: string, e: WakeEntry): WakeStateKey {
  const b = bot.toLowerCase();
  const shaFree = SHA_FREE_KINDS.has(e.kind);
  const subject = wakeSubject(e);
  const sha = shaFree ? null : e.sha ?? null;
  const version = h16([e.kind ?? null, e.comment_id ?? null, uniq(e.ask_ids ?? []), e.state ?? null]).slice(0, 16);
  return { key: h16([b, subject, sha, task, version]), bot: b, subject, sha, trigger: task, version };
}

type KeyRow = { state_key: string; state: string; first_at: string; updated_at: string; suppressed: number };
type Gate = { verdict: 'send' | 'delivered' | 'in_flight'; prev: Map<string, KeyRow | undefined> };

/** In one write transaction (so concurrent workers serialize): is every item already delivered or being sent? If not, claim every key. */
export function claimWake(db: DatabaseSync, keys: WakeStateKey[], at: string): Gate {
  return tx(db, () => {
    const now = Date.parse(at);
    const get = db.prepare('SELECT state_key, state, first_at, updated_at, suppressed FROM wake_state_keys WHERE state_key = ?');
    const prev = new Map<string, KeyRow | undefined>();
    let delivered = 0, inFlight = 0;
    for (const k of keys) {
      const r = get.get(k.key) as KeyRow | undefined;
      prev.set(k.key, r);
      if (!r) continue;
      if (r.state === 'claimed' && now - Date.parse(r.updated_at) < CLAIM_STALE_MS) inFlight++;
      else if (r.state === 'delivered' && (k.sha || now - Date.parse(r.updated_at) < DEDUP_TTL_MS)) delivered++;
    }
    if (delivered + inFlight === keys.length) {
      if (!inFlight) for (const k of keys) db.prepare('UPDATE wake_state_keys SET suppressed = suppressed + 1 WHERE state_key = ?').run(k.key);
      return { verdict: inFlight ? 'in_flight' : 'delivered', prev };
    }
    const up = db.prepare(`INSERT INTO wake_state_keys (state_key, bot, subject, sha, trigger, state_version, state, first_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'claimed', ?, ?)
      ON CONFLICT(state_key) DO UPDATE SET state = 'claimed', updated_at = excluded.updated_at`);
    for (const k of keys) up.run(k.key, k.bot, k.subject, k.sha, k.trigger, k.version, at, at);
    return { verdict: 'send', prev };
  });
}

/** After the send: delivered keys stay; a failed send puts every key back as it was, so the next tick sends again (nothing is lost). */
function settleClaims(db: DatabaseSync, keys: WakeStateKey[], prev: Map<string, KeyRow | undefined>, ok: boolean, at: string): void {
  tx(db, () => {
    for (const k of keys) {
      if (ok) { db.prepare("UPDATE wake_state_keys SET state = 'delivered', updated_at = ? WHERE state_key = ?").run(at, k.key); continue; }
      const p = prev.get(k.key);
      if (!p) db.prepare("DELETE FROM wake_state_keys WHERE state_key = ? AND state = 'claimed'").run(k.key);
      else db.prepare('UPDATE wake_state_keys SET state = ?, updated_at = ? WHERE state_key = ?').run(p.state, p.updated_at, k.key);
    }
  });
}

// Wake bursts (Eric, Dec 14 2026 1:57 PM ET: "no unneeded wakes"). A wake to a bot within coalesceMs() of the last wake it was delivered, or
// while another wake to it is already held, is held in wake_outbox (state 'held'). flushHeldWakes sends every held wake of that bot as ONE
// webhook call once the window ends. Engineer was handed 107 wakes within a minute of the one before on Dec 13-14 2026, each a full turn
// re-reading its context. Eric's own actions never wait: his answers go out through the answer forward (src/ui-routes.ts), and Nudge is exempt.
export const COALESCE_EXEMPT_TASKS = new Set(['board-nudge', 'resource-watch']);
/** The burst window (AB_WAKE_COALESCE_MS, default 3 minutes); 0 turns holding off, the default under a test runner so a test that sends twice sees two webhooks. */
export const coalesceMs = (env: NodeJS.ProcessEnv = process.env): number => {
  const v = Number(env.AB_WAKE_COALESCE_MS ?? (env.NODE_TEST_CONTEXT ? 0 : 180_000));
  return Number.isFinite(v) && v > 0 ? v : 0;
};

const lastDeliveredMs = (db: DatabaseSync, bot: string): number => {
  const r = db.prepare("SELECT max(completed_at) AS at FROM wake_outbox WHERE lower(bot) = ? AND state = 'completed'").get(bot.toLowerCase()) as { at: string | null } | undefined;
  return r?.at ? Date.parse(r.at) : 0;
};

/**
 * Holds a wake that lands inside its bot's burst window (see above) and returns true; returns false when it should go out now. The held row
 * keeps everything a send needs (payload, targets, refs) plus the dedup keys it claimed, so the flush marks them delivered.
 */
function holdWake<P>(db: DatabaseSync, a: WakeAttempt<P>, bot: string, keys: WakeStateKey[]): boolean {
  const win = coalesceMs();
  const b = bot.toLowerCase();
  if (!win || COALESCE_EXEMPT_TASKS.has(a.task) || pausedBot(db, bot)) return false;
  const held = !!db.prepare("SELECT 1 FROM wake_outbox WHERE lower(bot) = ? AND state = 'held' AND completed_at IS NULL LIMIT 1").get(b);
  if (!held && Date.parse(a.at) - lastDeliveredMs(db, b) >= win) return false;
  const key = a.idempotencyKey ?? idemKey(a);
  const refs = JSON.stringify(a.refs), targets = a.targets ? JSON.stringify(a.targets) : null, body = JSON.stringify(a.payload), sk = JSON.stringify(keys.map((k) => k.key));
  const ok = tx(db, () => {
    const open = db.prepare('SELECT id, state FROM wake_outbox WHERE idem_key = ? AND completed_at IS NULL').get(key) as { id: number; state: string } | undefined;
    if (open && open.state !== 'held') return false; // already sending, failed or paused: its own path finishes it
    if (open) db.prepare('UPDATE wake_outbox SET refs = ?, targets = ?, payload = ?, state_keys = ?, updated_at = ? WHERE id = ?').run(refs, targets, body, sk, a.at, open.id);
    else db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, targets, payload, state, attempts, last_error, created_at, updated_at, state_keys) VALUES (?, ?, ?, ?, ?, ?, ?, 'held', 0, 'held: coalescing a burst', ?, ?, ?)")
      .run(key, a.task, b, a.kind ?? null, refs, targets, body, a.at, a.at, sk);
    return true;
  });
  if (!ok) return false;
  wakeKeyEvent('wake.coalesced', { bot: b, task: a.task, kind: a.kind ?? 'act', at: a.at, keys });
  console.log(a.task + ': holding the wake to ' + b + ' (another went out under ' + Math.round(win / 1000) + 's ago); it goes out with any others as one wake');
  return true;
}

/** The item keys a held wake's stored payload carries (for settling its shadow disposition rows). */
const heldItemKeys = (payload: string | null): string[] => {
  try { const p = payload ? JSON.parse(payload) : null; return Array.isArray(p?.items) ? p.items.map((i: { key?: unknown }) => i?.key).filter((k: unknown): k is string => typeof k === 'string') : []; } catch { return []; }
};

type HeldRow = { id: number; idem_key: string; task: string; bot: string; kind: WakeKind | null; refs: string; targets: string | null; payload: string | null; state_keys: string | null; created_at: string };

/**
 * A held reminder (task rewake) whose items the bot has since acted on: every wake target of its items is no longer waiting. Reminders carry no
 * targets (track: false), so the items in the payload name them. #2682's reminder 1 of 1 (Dec 22 2026) went out at 19:16:45Z, after Engineer acted.
 */
function settledReminder(db: DatabaseSync, r: HeldRow): boolean {
  if (r.task !== 'rewake' || !r.payload) return false;
  try {
    const p = JSON.parse(r.payload) as { items?: { key?: unknown }[]; item_key?: unknown };
    const keys = [...new Set((Array.isArray(p.items) && p.items.length ? p.items.map((i) => i?.key) : [p.item_key]).filter((k): k is string => typeof k === 'string' && !!k))];
    if (!keys.length) return false;
    const waiting = db.prepare("SELECT 1 FROM wake_targets WHERE lower(bot) = ? AND item_key = ? AND state = 'waiting' LIMIT 1");
    const known = db.prepare('SELECT 1 FROM wake_targets WHERE lower(bot) = ? AND item_key = ? LIMIT 1');
    return keys.every((k) => !!known.get(r.bot.toLowerCase(), k) && !waiting.get(r.bot.toLowerCase(), k));
  } catch { return false; }
}

/**
 * Sends each bot's held wakes once its burst window has ended: one wake as it was, or several as one 'wake.batch' (the union of their items
 * under one header, each original in 'wakes'). A held wake whose refs a later held wake of the same task carries is folded into it (a watcher
 * re-sends its whole pending list). A failed send stays in the outbox as 'failed' for retryFailedWakes. Returns how many webhook calls it made.
 */
export async function flushHeldWakes(db: DatabaseSync, at: string, opts: { send?: (payload: Record<string, unknown>) => Promise<boolean>; envFile?: string } = {}): Promise<number> {
  const rows = db.prepare("SELECT id, idem_key, task, bot, kind, refs, targets, payload, state_keys, created_at FROM wake_outbox WHERE state = 'held' AND completed_at IS NULL ORDER BY id").all() as HeldRow[];
  if (!rows.length) return 0;
  const win = coalesceMs(), now = Date.parse(at);
  const send = opts.send ?? makeBotSend(db, { envFile: opts.envFile, allowDefaultFor: 'Grok Bot' });
  const byBot = new Map<string, HeldRow[]>();
  for (const r of rows) {
    if (settledReminder(db, r)) {
      db.prepare("UPDATE wake_outbox SET state = 'coalesced', completed_at = ?, updated_at = ?, payload = NULL, last_error = 'dropped: the bot acted on the reminder before it went out' WHERE id = ? AND state = 'held'").run(at, at, r.id);
      settleHeldDispositions(db, r.bot, heldItemKeys(r.payload), false, at);
      continue;
    }
    const handled = dropHandledItems(db, r, at);
    if (handled) { expireRow(db, r.id, at, handled); settleHeldDispositions(db, r.bot, heldItemKeys(r.payload), false, at); continue; }
    byBot.set(r.bot.toLowerCase(), [...(byBot.get(r.bot.toLowerCase()) ?? []), r]);
  }
  let calls = 0;
  for (const [b, list] of byBot) {
    if (pausedBot(db, b) || (win && now - lastDeliveredMs(db, b) < win)) continue;
    const refsOf = (r: HeldRow) => JSON.parse(r.refs) as string[];
    const live = list.filter((r, i) => r.payload && !list.slice(i + 1).some((l) => l.task === r.task && refsOf(r).every((x) => refsOf(l).includes(x))));
    const keys = list.flatMap((r) => (r.state_keys ? JSON.parse(r.state_keys) as string[] : []));
    const close = (d: DatabaseSync, ids: number[], why: string) => {
      const up = d.prepare("UPDATE wake_outbox SET state = 'coalesced', completed_at = ?, updated_at = ?, payload = NULL, last_error = ? WHERE id = ? AND state = 'held'");
      for (const id of ids) up.run(at, at, why, id);
    };
    const onDelivered = (d: DatabaseSync) => { const up = d.prepare("UPDATE wake_state_keys SET state = 'delivered', updated_at = ? WHERE state_key = ?"); for (const k of keys) up.run(at, k); };
    if (!live.length) { close(db, list.map((r) => r.id), 'coalesced: nothing left to send'); settleHeldDispositions(db, b, list.flatMap((r) => heldItemKeys(r.payload)), false, at); continue; }
    const listKeys = list.flatMap((r) => heldItemKeys(r.payload));
    const one = live.length === 1 ? live[0] : null;
    close(db, list.filter((r) => r !== one).map((r) => r.id), 'coalesced into the next wake to ' + b);
    const payloads = live.map((r) => JSON.parse(r.payload!) as Record<string, any>);
    const targets = live.flatMap((r) => (r.targets ? JSON.parse(r.targets) as WakeTarget[] : []));
    const refs = uniq(live.flatMap(refsOf));
    if (one) {
      calls++;
      if (await sendWake({ db, send, payload: payloads[0], task: one.task, bot: one.bot, at, kind: one.kind ?? undefined, refs: refsOf(one), targets: one.targets ? targets : undefined,
        idempotencyKey: one.idem_key, onDelivered, okLine: 'wake-coalesce: sent the held ' + one.task + ' wake to ' + b, failLine: 'wake-coalesce: the held ' + one.task + ' wake to ' + b + ' was not accepted; the outbox retries it' })) settleHeldDispositions(db, b, listKeys, true, at);
      continue;
    }
    const kind: WakeKind = live.some((r) => (r.kind ?? 'act') === 'act') ? 'act' : 'fyi';
    const items = [...new Map(payloads.flatMap((p) => (Array.isArray(p.items) ? p.items as WakeItem[] : [])).map((i) => [i.key, i] as const)).values()];
    const toBot = payloads.find((p) => typeof p.to_bot === 'string')?.to_bot ?? b;
    const payload = {
      event: 'wake.batch', to_bot: toBot, wake: kind, items,
      instruction: wakeHeader(kind, items, toBot) + '\n\n' + payloads.length + ' board events for you came within ' + Math.round(win / 60_000) + ' minutes of each other, so they arrive as this one wake. Each is in "wakes", as it would have come alone.',
      wakes: payloads.map((p) => slimPayload(p, null)),
      read_more: 'ab context --bot ' + toBot,
    };
    calls++;
    if (await sendWake({ db, send, payload, task: 'wake-coalesce', bot: b, at, kind, refs, targets: targets.length ? targets : undefined,
      idempotencyKey: 'coalesced:' + createHash('sha256').update(live.map((r) => r.id).join(',')).digest('hex').slice(0, 24),
      onDelivered, okLine: 'wake-coalesce: woke ' + b + ' once for ' + live.length + ' held wakes (' + uniq(live.map((r) => r.task)).join(', ') + ')',
      failLine: 'wake-coalesce: ' + b + "'s webhook did not accept " + live.length + ' held wakes; the outbox retries them as one' })) settleHeldDispositions(db, b, listKeys, true, at);
  }
  return calls;
}

/** A queued or retried wake whose PR item was since delivered at a different head SHA is stale: drop it rather than wake about an old commit. */
export function staleShaWake(db: DatabaseSync, bot: string, task: string, targets: WakeTarget[], createdAt: string): boolean {
  const withSha = targets.filter((t) => t.sha && t.pr);
  if (!withSha.length) return false;
  const q = db.prepare("SELECT 1 FROM wake_state_keys WHERE bot = ? AND subject = ? AND trigger = ? AND state = 'delivered' AND sha IS NOT NULL AND sha != ? AND first_at > ? LIMIT 1");
  return withSha.every((t) => !!q.get(bot.toLowerCase(), `${t.pr}|${t.item_key}`, task, t.sha!, createdAt));
}

/** Backoff after a failed send: 1, 5, 15, then 60 minutes. A fifth failure expires the row and posts a notice. */
export const OUTBOX_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
/** Failed rows older than this are expired, not retried. */
export const OUTBOX_EXPIRE_AFTER_MS = 24 * 60 * 60_000;

export type RetryFailedWakesOpts = {
  send?: (payload: Record<string, unknown>) => Promise<boolean>;
  envFile?: string;
  hasLink?: (bot: string) => boolean;
  /** Bots whose wake keys were missing on the previous pass. Mutated so a key that reappears is retried immediately. */
  missing?: Set<string>;
};

export type RetryFailedWakesResult = { retried: number; expired: number; givenUp: number };

const BOT_BY_LOWER = new Map(BOARD_BOTS.map((b) => [b.toLowerCase(), b]));
const boardBotOf = (name: string): BoardBot | undefined => BOT_BY_LOWER.get(name.toLowerCase());

type FailedRow = {
  id: number; idem_key: string; task: string; bot: string; kind: WakeKind | null;
  refs: string; targets: string | null; payload: string | null; attempts: number;
  last_error: string | null; created_at: string; updated_at: string; state: 'failed' | 'paused';
};

const expireRow = (db: DatabaseSync, id: number, at: string, reason: string): void => {
  db.prepare("UPDATE wake_outbox SET state = 'expired', completed_at = ?, updated_at = ?, payload = NULL, last_error = ? WHERE id = ?").run(at, at, reason, id);
};

type OutboxItem = { key?: unknown; pr?: string | null; state?: string | null };
const parseJson = (s: string | null): any => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const workItemsOf = (r: { payload: string | null; targets: string | null }): string[] => uniq([
  ...((parseJson(r.payload)?.items ?? []) as OutboxItem[]).map((i) => i?.pr), ...((parseJson(r.targets) ?? []) as WakeTarget[]).map((t) => t.pr)].filter((x): x is string => !!x));

/**
 * A queued (held, failed or paused) wake is checked again just before it goes out: items whose condition is gone are cut from it, and a wake
 * with none left is dropped (the returned reason). Rewrites the row in place. A wake carrying one of Eric's asks is left exactly as it is.
 */
function dropHandledItems(db: DatabaseSync, r: { id: number; bot: string; payload: string | null; targets: string | null; created_at: string }, at: string): string | null {
  const p = parseJson(r.payload), targets = (parseJson(r.targets) ?? []) as WakeTarget[];
  const items = (Array.isArray(p?.items) ? p.items : []) as OutboxItem[];
  if (!items.length || targets.some((t) => t.kind === 'ask')) return null;
  const why = new Map<string, string>();
  for (const i of items) {
    if (typeof i?.key !== 'string') continue;
    // A claude-launch result carries its outcome on the payload, not the item.
    const reason = handledReason(db, r.bot, { key: i.key, pr: i.pr, state: p.event === 'claude_code.result' ? p.status : i.state }, r.created_at);
    if (reason) { why.set(i.key, reason); noteSuppressed(r.bot, i.key, reason, r.created_at, at, i.pr); }
  }
  if (!why.size) return null;
  const left = items.filter((i) => !why.has(String(i.key)));
  if (!left.length) return 'expired: already handled (' + uniq([...why.values()]).join(', ') + ')';
  r.payload = JSON.stringify({ ...p, items: left });
  r.targets = r.targets ? JSON.stringify(targets.filter((t) => !why.has(t.item_key))) : null;
  db.prepare('UPDATE wake_outbox SET payload = ?, targets = ?, updated_at = updated_at WHERE id = ?').run(r.payload, r.targets, r.id);
  return null;
}

/**
 * Two or more failed wakes to one bot about the same PR go back to the burst hold, so they leave as ONE wake (flushHeldWakes) instead of
 * one turn each when the webhook comes back. Off when holding is off.
 */
function holdRelatedRetries(db: DatabaseSync, open: FailedRow[], at: string): void {
  if (!coalesceMs()) return;
  const byItem = new Map<string, Set<FailedRow>>();
  for (const r of open) {
    if (r.state !== 'failed' || COALESCE_EXEMPT_TASKS.has(r.task)) continue;
    for (const pr of workItemsOf(r)) { const k = r.bot.toLowerCase() + '|' + pr; byItem.set(k, (byItem.get(k) ?? new Set()).add(r)); }
  }
  const related = new Set([...byItem.values()].filter((s) => s.size > 1).flatMap((s) => [...s]));
  for (const r of related) {
    db.prepare("UPDATE wake_outbox SET state = 'held', updated_at = ?, last_error = 'held: coalescing wakes about one PR' WHERE id = ?").run(at, r.id);
    open.splice(open.indexOf(r), 1);
  }
}

/** Why this failed or held row should be dropped rather than resent, or null if it may still be retried. */
function expireReason(db: DatabaseSync, r: FailedRow, nowMs: number): string | null {
  if (nowMs - Date.parse(r.created_at) > OUTBOX_EXPIRE_AFTER_MS) return 'expired: older than 24h';
  if (!r.payload) return 'expired: no payload';
  try {
    const p = JSON.parse(r.payload);
    if (!p || typeof p !== 'object' || Array.isArray(p)) return 'expired: no payload';
  } catch {
    return 'expired: no payload';
  }
  if (r.targets) {
    let targets: WakeTarget[] = [];
    try { targets = JSON.parse(r.targets); } catch { /* treat as no targets */ }
    if (Array.isArray(targets) && targets.length && targets.every((t) => {
      const row = db.prepare('SELECT state FROM wake_targets WHERE key = ?').get(targetKey(t)) as { state: string } | undefined;
      return row?.state === 'acted';
    })) return 'expired: already acted';
  }
  if (r.targets) {
    let targets: WakeTarget[] = [];
    try { targets = JSON.parse(r.targets); } catch { /* none */ }
    if (Array.isArray(targets) && staleShaWake(db, r.bot, r.task, targets, r.created_at)) return 'expired: stale sha';
  }
  // Delivered since, alone or inside a larger wake: the watchers key a wake by its whole item list, so a list that grew or shrank is a new row
  // and the old one is never reused (Engineer's #2024 and #2323 wakes held while paused, Dec 10 2026).
  const mine = JSON.parse(r.refs) as string[];
  const later = db.prepare("SELECT refs FROM wake_outbox WHERE id != ? AND task = ? AND bot = ? AND state = 'completed' AND created_at > ?").all(r.id, r.task, r.bot, r.created_at) as { refs: string }[];
  if (later.some((l) => { const have = new Set(JSON.parse(l.refs) as string[]); return mine.every((x) => have.has(x)); })) return 'expired: already delivered';
  return null;
}

/**
 * Retries failed wake_outbox rows: same row, never a duplicate wake. Rows held while their bot was paused ('paused') go out the same way
 * once it is unpaused, with no wait, because nothing watches for them again (a one-shot claude-launch result, or a watcher whose item list
 * has changed). Backoff is 1/5/15/60 minutes; a row is retried
 * immediately when its bot's wake keys go from missing to present (keys are re-read from .env on each forward).
 * Rows older than 24 hours, with no stored payload, or whose purpose is already resolved are marked expired.
 * After the fourth retry still fails, the row is expired, a notice is posted and only then the wake failure is reported (failure hook; a failed wake to
 * Grok Bot itself is never reported, so a down hook cannot loop). The first failure and the retries in between alert no one.
 * The caller's onDelivered cannot be replayed here (same as completeAckedWakes).
 */
export async function retryFailedWakes(db: DatabaseSync, at: string, opts: RetryFailedWakesOpts = {}): Promise<RetryFailedWakesResult> {
  const nowMs = Date.parse(at);
  const missing = opts.missing ?? new Set<string>();
  const hasLink = opts.hasLink ?? ((bot: string) => {
    const name = boardBotOf(bot);
    return !!name && hasWakeLink(db, name, opts.envFile);
  });
  const send = opts.send ?? makeBotSend(db, { envFile: opts.envFile, allowDefaultFor: 'Grok Bot' });
  const rows = db.prepare("SELECT id, idem_key, task, bot, kind, refs, targets, payload, attempts, last_error, created_at, updated_at, state FROM wake_outbox WHERE state IN ('failed', 'paused') AND completed_at IS NULL ORDER BY id").all() as FailedRow[];
  const result: RetryFailedWakesResult = { retried: 0, expired: 0, givenUp: 0 };
  const open: FailedRow[] = [];
  for (const r of rows) {
    if (pausedBot(db, r.bot)) continue; // held while paused: no retry, no expiry, no give-up notice
    const reason = expireReason(db, r, nowMs) ?? dropHandledItems(db, r, at);
    if (reason) {
      expireRow(db, r.id, at, reason);
      result.expired++;
      continue;
    }
    if ((r.attempts - 1) >= OUTBOX_BACKOFF_MS.length) {
      expireRow(db, r.id, at, 'expired: retries exhausted');
      result.givenUp++;
      result.expired++;
      const err = (r.last_error || 'webhook did not accept').slice(0, 200);
      let toBot = r.bot;
      try { toBot = String(JSON.parse(r.payload ?? '{}')?.to_bot ?? r.bot); } catch { /* keep the row's bot */ }
      reportWakeFailure(db, toBot, r.task, err, new Date(at), true); // every retry failed: now the alert
      postNotice(db, { bot: 'Grok Bot', kind: 'wake.dropped', category: 'recovery', text: `A wake to ${r.bot} (${r.task}) was retried 4 times and still failed, so it was dropped. Last error: ${err}.`, at });
      continue;
    }
    open.push(r);
  }
  holdRelatedRetries(db, open, at);
  const appeared = new Set<string>();
  for (const r of open) {
    if (!hasLink(r.bot)) missing.add(r.bot);
    else if (missing.has(r.bot)) appeared.add(r.bot);
  }
  for (const r of open) {
    const linked = hasLink(r.bot);
    if (!linked) continue;
    const wait = r.state === 'paused' ? 0 : OUTBOX_BACKOFF_MS[Math.max(0, r.attempts - 1)];
    if (!appeared.has(r.bot) && nowMs < Date.parse(r.updated_at) + wait) continue;
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(r.payload!); } catch { expireRow(db, r.id, at, 'expired: no payload'); result.expired++; continue; }
    await sendWake({
      db, send, payload, task: r.task, bot: r.bot, at, kind: r.kind ?? undefined,
      refs: JSON.parse(r.refs), targets: r.targets ? JSON.parse(r.targets) : undefined,
      idempotencyKey: r.idem_key,
      okLine: `wake-outbox: retried ${r.task} -> ${r.bot} (#${r.id})`,
      failLine: `wake-outbox: retry failed ${r.task} -> ${r.bot} (#${r.id})`,
    });
    result.retried++;
  }
  for (const bot of appeared) missing.delete(bot);
  const stillFailed = new Set((db.prepare("SELECT DISTINCT bot FROM wake_outbox WHERE state IN ('failed', 'paused') AND completed_at IS NULL").all() as { bot: string }[]).map((x) => x.bot));
  for (const bot of [...missing]) if (!stillFailed.has(bot)) missing.delete(bot);
  return result;
}
