import type { DatabaseSync } from 'node:sqlite';
import { askTarget } from './context.ts';
import { hydrateRows } from './review-rows.ts';
import { deliverToBot, type DeliverOpts } from './deliver.ts';
import { etTime, hadLastTry, markLastTry, NOTICE_TAIL, recordWakeTarget, wakeBot, type WakeEntry, type WakeItem, type WakeKind, type WakeTarget } from './bot-wake.ts';
import { blockerPlaceholderId, cardNamesComment, namesComment, placeholderId } from './pr-comment-card.ts';
import { openCard, openCardIds, settleCards } from './card-write.ts';
import { alertNoWakeLink, noWakeLinkCardId } from './wake-alert.ts';
import { hasWakeLink, pausedBot } from './routing.ts';
import { createHash } from 'node:crypto';
import { hiddenFromEric } from './card-lifecycle.ts';
import { BOARD_BOTS, type BoardBot } from '../ui/src/raisedBy.ts';
import { rewakeEvent } from './telemetry-board.ts';
import { ticketCards } from './planner-glance.ts';
import { recordEvent } from './ticket-events.ts';
import { clearNotices, postNotice } from './notices.ts';
import { recordActivity } from './activity.ts';
import { allPosts } from './bot-posts.ts';
import { reportFailure } from './failure-hook.ts';
import { lastAbCallAt, runStateOf, type RunState } from './bot-activity.ts';
import { withTelemetryDb } from './telemetry.ts';
import { checkWakePickup } from './wake-pickup.ts';
import { boxPauses, inBoxPause, type PauseWindow } from './box-pause.ts';
import { claudeItemDone } from './claude-item.ts';
import { externalWait, noteSuppressed } from './wake-actionable.ts';

export { noWakeLinkCardId };

// Wake until acted. A bot that was woken (HTTP 200) may still never take a turn, so every wake is followed until the bot writes on the board.
// A wake target is recorded in wake_targets: Eric's answer or note on a board item, or a PR the Engineer / QA watchers woke a bot about.
// - Acted means a bot write tied to the target after the last wake: for an item, a reply, review-status or rewritten draft, a raise,
//   clear, supersede or answer on the card (or a repeat card whose repeat_of chain leads back to it), a notify or an `ab say` notification linking it (handledAfter). For a PR, any
//   raise, reply, notify, review-status or clear by that bot that names the PR by card id, group, card_ref, link or pr.
// - Every target is one item (an answer key, a card, a ticket, or one PR comment) with its own wake_kind. A must-act item (act) with no proof after its wait
//   is handed back to the bot at most maxRetries() = 2 times, the wait doubling (30, 60, 120 minutes: backoffMs), and only when the bot is not busy: it
//   finished a run without handling the item, or never started one (t1254u §10, Dec 10 2026, replacing the zero-retry that sent every miss to Eric).
//   Failed checks and conflicts (ledgerOwned) are not followed here: their target ends quietly and src/work-ledger.ts, which reads GitHub, owns them.
//   An fyi item just ends. AB_LEGACY_REWAKE=1 restores the old fixed 30-minute reminders (rollback only). One item's proof never closes another item.
//   Every attempt is a bot_wake_log row (task rewake). After the last retry an act item goes on ONE card per bot from Grok Bot
//   (grok-stuck-<bot>-<hash of its first item>, high priority, ending in NOTICE_TAIL; later stuck items of that bot join it while it is open).
// - A bot that is not taking turns at all is not re-woken forever. After 2 delivered wakes (webhook 200: bot_wake_log ok = 1 or wake_outbox 'completed', which mean
//   delivered, never acted) with no board write by THAT bot since (unrespondingBot, from silenceStart), runRetries stops re-waking it and raises ONE card, grok-unresponsive-<bot>, listing
//   its waiting items and last delivery times; the per-item grok-stuck cards for it are folded into that card. Its targets stay waiting. The card closes by itself
//   once the bot writes again (closeRecovered). A card Eric answered (a board ask on decision:<id>, even as a closed-card note) stays answered while the bot stays silent; if it writes and goes silent again the same id is raised again, quoting his last answer. A bot that writes on other items is not unresponsive.
// - A missing webhook fails loudly once per bot (grok-no-wake-link-<slug>) and does not burn retries or raise a stuck card; targets stay waiting until the link exists.
// - A PR comment item is also proved from pr-watch's own poll (src/pr-watch.ts settleProof: a later thread reply by Eric's account, or board proof for that comment; a failed
//   check only when that same check is passing; a new commit is never itself completion),
//   or here by a card, say or notify naming that comment (its URL, id, or placeholder card id engineer-prc-<pr>-<commentid>), or by Engineer re-raising that id.
// - The notification is cleared when the bot acts. Targets and their retries live in wake_targets, so restarts never repeat or lose one.
// - An answer's first re-wake is found here (ask_rewakes keeps the outcome per ask id); watcher wakes register through sendWake.
// - Nothing fires on a closed item (card gone, cleared or superseded; draft comment posted, skipped or done).
// - Run-aware (Eric, Dec 4 2026, card grok-rewake-busy-bot): a due item first checks the bot's ab calls (src/bot-activity.ts). An ab call in the
//   last 10 minutes means busy: the reminder waits (at most MAX_BUSY_HOLD_MS past due, then it is re-woken or becomes a stuck card). Any ab call also ends a silent stretch, so the
//   not-responding card keys off "no run started", not "no board write". The notice says which: never started, or ran and skipped the item.
// - Never fires from Friday 1 PM to Saturday 9 PM ET; a deadline in that window waits until it ends.
// - Only answers given after the backstop first ran count, so turning it on does not wake bots for old answers.

type Json = Record<string, any>;

/** The backstop for an fyi item. */
export const REWAKE_AFTER_MS = 30 * 60_000;
/** A must-act item with no proof this long after its wake is woken again. */
export const ACT_RETRY_MS = 30 * 60_000;
export const retryMsOf = (kind: WakeKind | null | undefined): number => (kind === 'act' ? ACT_RETRY_MS : REWAKE_AFTER_MS);
export const REWAKE_TICK_MS = 60_000;
/**
 * Re-wakes per item: 1 (Eric, Dec 14 2026 10:11 AM ET, card eggbot-bots-spend-cap: "Cut empty re-wakes"). An item nobody handled is re-woken once, then
 * the board escalates it with UNCHANGED_CAUSE and stops waking: a must-act item to one grok-stuck card for Eric, an fyi item to the last notice.
 * Since card eggbot-bots-reminder-cap (Dec 17 2026) that one last try is shared by every reminder path and box-pause recovery (hadLastTry, src/bot-wake.ts);
 * a change on the item no longer resets it, because the change's own watcher wake already reaches the bot. AB_LEGACY_REWAKE=1 brings back the old 3 reminders (rollback only).
 */
export const legacyRewake = (): boolean => process.env.AB_LEGACY_REWAKE === '1';
export const maxRetries = (): number => (legacyRewake() ? 3 : 1);
/** The cause an escalated wake target records (wake_targets.cause) when its re-wake changed nothing. */
export const UNCHANGED_CAUSE = 'no change after re-wake';
/**
 * Bounded redispatch (Eric, Dec 10 2026, t1254u §10, replacing the zero-retry of grok-ecost-q5 that dumped abandoned work on him): an item whose
 * bot finished a run without handling it, or never started one, is handed back up to maxRetries() times, the wait doubling each time
 * (30, 60, then 120 minutes). A busy bot is never reminded (it is working); nothing changed and nobody ran is still not a reason to spam:
 * the doubling wait and the cap are. PR blockers the work ledger owns (failed checks, conflicts: src/work-ledger.ts) are not followed here at all:
 * their wake target ends quietly at its due time and the ledger, which checks GitHub, redispatches or escalates them.
 */
export const backoffMs = (kind: WakeKind | null | undefined, retries: number): number => retryMsOf(kind) * (legacyRewake() ? 1 : 2 ** retries);
/** Wake keys whose follow-up belongs to the work ledger. */
export const ledgerOwned = (itemKey: string): boolean => /^chk:/.test(itemKey) || /^blk:[^:]+:conflict:/.test(itemKey);
/** A due reminder waits while the bot is busy (an ab call in the last 10 minutes, src/bot-activity.ts), but never longer than this past its due time. */
export const MAX_BUSY_HOLD_MS = 90 * 60_000;

/**
 * Real elapsed time since the item's last wake or delivery, in words ("34 seconds", "1 minute", "60 minutes"). Reminder notices say this, never the
 * backoff interval: on Dec 31 2026 a box-pause recovery 34 s after Eric's answer reached Planner said "did not act 60 minutes after its last wake".
 */
function elapsedWords(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`;
  const m = Math.round(s / 60);
  return `${m} minute${m === 1 ? '' : 's'}`;
}

/** The notice's opening line, from what the bot's ab calls say since its last wake. `elapsed` is the real time since that wake (elapsedWords). */
function missLine(bot: string, elapsed: string, state: RunState | undefined): string {
  if (state === 'not-started') return `${bot} has not started a run in the ${elapsed} since its last wake.`;
  if (state === 'quiet' || state === 'busy') return `${bot} ran after its last wake but did not act on the item.`;
  return `${bot} did not act ${elapsed} after its last wake.`;
}

/**
 * When the item was last woken or delivered (ms): the target's woken_at, or a later recorded delivery of Eric's answer for it
 * (ui_ask_delivered.delivered_at for its ask ids, ask_rewakes.woken_at for its asks or item). Stamps at or after `now` are the
 * reminder being sent in this very pass (runRewakes writes ask_rewakes.woken_at just before it), not a past wake.
 */
function lastWakeMs(db: DatabaseSync, t: Target, now: Date): number {
  let ms = Date.parse(t.woken_at);
  for (const at of answerDeliveries(db, t, now)) ms = Math.max(ms, Date.parse(at));
  return Number.isNaN(ms) ? now.getTime() : ms;
}

/** Recorded deliveries of Eric's answers for this target before `now` (ISO): ui_ask_delivered for its ask ids, ask_rewakes.woken_at for its ask ids or bot + item. */
function answerDeliveries(db: DatabaseSync, t: Pick<Target, 'kind' | 'bot' | 'item_key' | 'ask_ids'>, now: Date): string[] {
  if (t.kind !== 'ask') return [];
  let ids: string[] = [];
  try { ids = JSON.parse(String(t.ask_ids ?? '[]')); } catch { /* none */ }
  const out: string[] = [];
  if (ids.length) {
    const marks = ids.map(() => '?').join(', ');
    for (const r of db.prepare(`SELECT delivered_at AS at FROM ui_ask_delivered WHERE ask_id IN (${marks})`).all(...ids) as { at: string | null }[]) if (r.at) out.push(r.at);
    for (const r of db.prepare(`SELECT woken_at AS at FROM ask_rewakes WHERE ask_id IN (${marks})`).all(...ids) as { at: string | null }[]) if (r.at) out.push(r.at);
  }
  for (const r of db.prepare('SELECT woken_at AS at FROM ask_rewakes WHERE lower(bot) = ? AND item_key = ?').all(t.bot.toLowerCase(), t.item_key) as { at: string | null }[]) if (r.at) out.push(r.at);
  return out.filter((at) => Date.parse(at) < now.getTime());
}
const TEXT_CLIP = 600;

export type RewakePayload = {
  event: 'ask.rewake';
  to_bot: BoardBot;
  item_key: string;
  item: string;
  link: string | null;
  reminder: number;
  of: number;
  asks: { id: string; at: string; text: string }[];
  instruction: string;
  read_more: string;
};

/** The re-wake of a wake that was not an answer from Eric: a PR a watcher woke a bot about, or a product reply in Slack. */
export type BotRewakePayload = {
  event: 'bot.rewake';
  to_bot: BoardBot;
  item_key: string;
  item: string;
  link: string | null;
  reminder: number;
  of: number;
  instruction: string;
  read_more: string;
};

/** The one wake a bot gets about items the board stopped following (stuck after its re-wake, or the bot is silent): see tellStuck. */
export type BotStuckPayload = { event: 'bot.stuck'; to_bot: BoardBot; item_key: string; instruction: string; read_more: string };

export type RewakeSend = (payload: RewakePayload | BotRewakePayload) => Promise<boolean>;

const clip = (s: unknown, n = TEXT_CLIP) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

function boardDoc(db: DatabaseSync): Json {
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  try {
    return row ? hydrateRows(JSON.parse(row.json)) : {};
  } catch {
    return {};
  }
}

/** "rows-backend#1994" from an item key, a GitHub PR link or a card's ref. */
function prOf(...xs: unknown[]): string | null {
  for (const x of xs) {
    if (typeof x !== 'string') continue;
    const k = /^(?:pr|mypr):([\w.-]+)\/(\d+)$/.exec(x);
    if (k) return `${k[1]}#${k[2]}`;
    const u = /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/.exec(x);
    if (u) return `${u[1]}#${u[2]}`;
  }
  return null;
}

/** strictBot: a PR target, where only a write by the woken bot counts (log rows carry the bot that ran ab). */
/** commitPr: the PR whose new commits count as Engineer acting on this item (a card's own PR; Eric, Dec 1 2026). */
type Item = { key: string; card?: Json; pr: string | null; strictBot?: boolean; strict?: boolean; commitPr?: string | null };

function itemOf(b: Json, a: Json): Item {
  const key = String(a.item_key);
  const card = key.startsWith('decision:') ? (b.decisions ?? []).find((d: Json) => d?.id === key.slice('decision:'.length)) : undefined;
  // A card item is judged on its own card only (plus cards whose repeat_of chain leads back to it, see repeatsOf): a write on another card of the same PR or group is that card's proof, not this one's.
  const pr = card ? null : prOf(key, a.link);
  return { key, card, pr, strict: !!card, commitPr: card ? prOf(card.card_ref, card.link, a.link) : pr };
}

/** Closed: the card is gone, cleared or superseded; a draft comment he answered is posted, skipped or the draft is done. */
function isClosed(db: DatabaseSync, b: Json, a: Json, it: Item): boolean {
  if (it.key.startsWith('decision:')) {
    const id = it.key.slice('decision:'.length);
    if (!it.card || it.card.superseded_by) return true;
    if (it.card.slack_posted?.via === 'board') return true; // the board posted his Send itself; there is nothing for the bot to act on
    const t = db.prepare('SELECT json FROM ui_tombstones WHERE card_id = ? ORDER BY id DESC LIMIT 1').get(id) as { json: string } | undefined;
    if (t && !JSON.parse(t.json).restored) return true;
    const ref = typeof a.ref === 'string' ? a.ref : '';
    const n = ref.startsWith(`${id}:`) ? ref.slice(id.length + 1) : '';
    if (n === 'all' && Array.isArray(it.card.post_comments)) return it.card.post_comments.every((c: Json) => c?.status === 'posted' || c?.status === 'skipped');
    if (n && Array.isArray(it.card.post_comments)) {
      const f = it.card.post_comments.find((c: Json, i: number) => String(c?.n ?? i + 1) === n);
      if (f && (f.status === 'posted' || f.status === 'skipped')) return true;
    }
    return false;
  }
  const m = typeof a.ref === 'string' ? /^([\w.-]+)#(\d+):(.+)$/.exec(a.ref) : null;
  if (a.kind === 'review' && m) {
    const d = (b.reviews ?? []).find((r: Json) => r?.repo === m[1] && r?.pr === Number(m[2]));
    if (!d || d.done) return true;
    const c = (d.comments ?? []).find((x: Json) => x?.id === m[3]);
    if (c && (c.status === 'posted' || c.status === 'skipped')) return true;
  }
  return false;
}

/** True when a card names this PR (repo#number) by its card_ref or link, or its id or group reads "repo#1994", "PR 1994" or "pr-1994". */
function cardNamesPr(d: Json, pr: string): boolean {
  if (prOf(d.card_ref, d.link) === pr) return true;
  const [repo, num] = pr.split('#');
  const re = new RegExp(`(?:${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}#|\\bpr[ -]?#?|#)${num}(?!\\d)`, 'i');
  return [d.id, d.group].some((t) => typeof t === 'string' && re.test(t));
}

/** A raise whose group names the ticket (a first card that is not on the board doc yet). */
const ticketOf = (e: Json, tid: string) => typeof e.group === 'string' && [tid, `ticket:${tid}`].includes(e.group.toUpperCase().replace(/^TICKET:/, 'ticket:'));

/** Ids of the cards whose repeat_of chain leads back to cardId (v3 -> v2 -> original). Cycle-safe. */
function repeatsOf(decisions: Json[], cardId: string | null): Set<string> {
  const out = new Set<string>();
  if (!cardId) return out;
  const parent = new Map<string, string>();
  for (const d of decisions) if (typeof d?.id === 'string' && typeof d.repeat_of === 'string') parent.set(d.id, d.repeat_of);
  for (const id of parent.keys()) {
    const seen = new Set<string>([id]);
    for (let p = parent.get(id); p && !seen.has(p); p = parent.get(p)) {
      if (p === cardId) { out.add(id); break; }
      seen.add(p);
    }
  }
  return out;
}

/** Any bot write tied to the item (a card or a PR) after `after` (ISO). One path for answers and PR wakes. */
function handledAfter(db: DatabaseSync, b: Json, a: Json, it: Item, bot: BoardBot, after: string): boolean {
  // A ticket target (ticket:ROWS-n, a board nudge): a write on any of the ticket's cards counts, like one on the card itself.
  const tid = /^ticket:(ROWS-\d+)$/i.exec(it.key)?.[1].toUpperCase();
  const tCards = tid ? new Set(ticketCards(b.decisions ?? [], tid).map((d) => String(d.id))) : new Set<string>();
  const prKeys = it.pr ? [`pr:${it.pr.replace('#', '/')}`, `mypr:${it.pr.replace('#', '/')}`] : [];
  const cardId = it.key.startsWith('decision:') ? it.key.slice('decision:'.length) : null;
  const repeats = repeatsOf(b.decisions ?? [], cardId); // a write on a re-raise of this card (repeat_of chain) is proof for it
  const keys = [it.key, ...prKeys, ...[...tCards, ...repeats].map((id) => `decision:${id}`)];
  if (keys.some((k) => (b.details?.[k]?.thread ?? []).some((t: Json) => t?.from === 'bot' && typeof t.at === 'string' && t.at > after))) return true;
  const m = typeof a.ref === 'string' ? /^([\w.-]+)#(\d+):(.+)$/.exec(a.ref) : null;
  if (m) {
    const d = (b.reviews ?? []).find((r: Json) => r?.repo === m[1] && r?.pr === Number(m[2]));
    const c = d?.comments?.find((x: Json) => x?.id === m[3]);
    if (typeof c?.revision_at === 'string' && c.revision_at > after) return true;
  }
  const group = typeof it.card?.group === 'string' && it.card.group.trim() ? it.card.group : null;
  const decisions: Json[] = b.decisions ?? [];
  const sameGroup = (id: unknown) => !it.strict && !!group && decisions.some((d) => d?.id === id && d.group === group);
  const namesPr = (id: unknown) => !it.strict && !!it.pr && typeof id === 'string' && cardNamesPr(decisions.find((d) => d?.id === id) ?? { id }, it.pr);
  const rows = db.prepare("SELECT json FROM ui_log WHERE json_extract(json, '$.at') > ? ORDER BY id").all(after) as { json: string }[];
  for (const r of rows) {
    let e: Json;
    try {
      e = JSON.parse(r.json);
    } catch {
      continue;
    }
    if (it.strictBot && typeof e.bot === 'string' && e.bot !== bot) continue;
    switch (e.op) {
      case 'reply':
      case 'ticket':
      case 'plan':
        if (keys.includes(e.key) || (typeof e.key === 'string' && e.key.startsWith('decision:') && namesPr(e.key.slice('decision:'.length)))) return true;
        break;
      case 'review-status':
        if (e.code_changed) break; // the board hiding a comment is not QA acting
        if (it.pr && e.pr === it.pr) return true;
        break;
      case 'reviews':
        if (it.pr && Array.isArray(e.prs) && e.prs.includes(it.pr)) return true;
        break;
      case 'answer':
        if (!e.healed && cardId && e.id === cardId) return true;
        break;
      case 'raise':
      case 'assistant':
      case 'slack-draft':
      case 'posted':
      case 'clear':
      case 'priority':
      case 'supersede':
        if (cardId && (e.id === cardId || e.by === cardId)) return true;
        if (repeats.has(e.id) || repeats.has(e.by) || (e.op === 'raise' && cardId && typeof e.repeat_of === 'string' && (e.repeat_of === cardId || repeats.has(e.repeat_of)))) return true;
        if (tCards.has(e.id) || tCards.has(e.by) || (tid && e.op === 'raise' && ticketOf(e, tid))) return true;
        if (e.op === 'raise' && e.id !== cardId && sameGroup(e.id)) return true;
        if (namesPr(e.id) || namesPr(e.by)) return true;
        break;
    }
  }
  // A new commit on the item's PR after the wake counts as Engineer acting (Eric, Dec 1 2026: "Yes, make all three fixes").
  if (bot === 'Engineer' && it.commitPr && prCommittedAfter(db, it.commitPr, after)) return true;
  // ab say / ab notify by this bot after the wake: counts when it links the item's card, one of the ticket's cards, the target link or the PR.
  for (const n of allPosts(db, { bot, after, kinds: ['notice'] })) {
    if (n.text?.endsWith(NOTICE_TAIL)) continue;
    if (a.link && n.link === a.link) return true;
    if (n.link && (n.link === it.key || n.link === cardId || tCards.has(n.link) || repeats.has(n.link))) return true;
    if (it.pr && (prOf(n.link) === it.pr || cardNamesPr({ id: n.link ?? '', group: String(n.text) }, it.pr))) return true;
  }
  return false;
}

/** True when the board's PR feed saw one of `kinds` on pr (repo#n) after `after` (ISO); by default a new head commit. */
function prEventAfter(db: DatabaseSync, pr: string, after: string, kinds: readonly string[] = ['pr.commit']): boolean {
  return !!db.prepare(`SELECT 1 FROM ticket_events WHERE kind IN (${kinds.map(() => '?').join(', ')}) AND at > ? AND json_extract(detail, '$.pr') = ? LIMIT 1`).get(...kinds, after, pr);
}
const prCommittedAfter = (db: DatabaseSync, pr: string, after: string): boolean => prEventAfter(db, pr, after);

/** Answers that wait for a bot: everything he sends except "Not relevant anymore", which closes the card. */
const counts = (a: Json) => typeof a?.id === 'string' && typeof a.at === 'string' && typeof a.item_key === 'string' && !a.id.endsWith(':not-relevant') && !a.item_key.startsWith('decision:task:') && !a.id.startsWith('local-');

function since(db: DatabaseSync, now: Date): string {
  const row = db.prepare("SELECT value FROM ask_rewake_meta WHERE key = 'since'").get() as { value: string } | undefined;
  if (row) return row.value;
  const at = now.toISOString();
  db.prepare("INSERT OR IGNORE INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(at);
  return (db.prepare("SELECT value FROM ask_rewake_meta WHERE key = 'since'").get() as { value: string }).value;
}

const final = (db: DatabaseSync, id: string, bot: string, key: string, state: string, at: string) =>
  (rewakeEvent(state, { askId: id, bot, itemKey: key, at }), db).prepare('INSERT INTO ask_rewakes (ask_id, bot, item_key, state, attempts, updated_at) VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT(ask_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at').run(id, bot, key, state, at);

/** The script's own notice (shown under Grok Bot, never counted as a bot write: every one ends with NOTICE_TAIL). A box-pause recovery re-wake is kind wake.recovery. */
const notify = (db: DatabaseSync, text: string, link: string | null, at: string, recovery = false) => {
  return postNotice(db, { bot: 'Grok Bot', kind: recovery ? 'wake.recovery' : 'wake.reminder', category: 'recovery', text: clip(text, 800), link, at }).id;
};

/** How a reminder was sent: an ordinary due reminder, or a box-pause recovery re-wake (labeled as one in the notice, the payload and the log refs). */
type SendOpts = { recovery?: boolean };
const RECOVERY_REF = 'box-pause recovery';
const RECOVERY_LEAD = 'Box-pause recovery re-wake (the box was paused; this is not an ordinary reminder): ';

export function rewakePayload(bot: BoardBot, item: string, key: string, link: string | null, asks: Json[], reminder = 1): RewakePayload {
  return {
    event: 'ask.rewake',
    to_bot: bot,
    item_key: key,
    item,
    link,
    reminder,
    of: maxRetries(),
    asks: asks.map((a) => ({ id: a.id, at: a.at, text: clip(a.text) })),
    instruction: `Reminder ${reminder} of ${maxRetries()}: Eric answered you on the board and nothing from you is on this item since the last wake. Act on his words, then write on the board (ab reply or ab raise).`,
    read_more: `ab context --bot ${bot}`,
  };
}

export function botRewakePayload(bot: BoardBot, item: string, key: string, link: string | null, reminder: number): BotRewakePayload {
  return {
    event: 'bot.rewake',
    to_bot: bot,
    item_key: key,
    item,
    link,
    reminder,
    of: maxRetries(),
    instruction: `Reminder ${reminder} of ${maxRetries()}: you were woken about ${item} and nothing from you is on the board for it since. Act on it, then write on the board (ab reply or ab raise).`,
    read_more: `ab context --bot ${bot}`,
  };
}

export type WakeTargetRow = { key: string; kind: 'ask' | 'pr'; bot: BoardBot; item_key: string; pr: string | null; label: string; link: string | null; ask_ids: string; woken_at: string; retries: number; notification_id: number | null; wake_kind: WakeKind; item_kind: string | null; item_ref: string | null; comment_id: string | null; branch_sha_at_wake: string | null; rewoken_at: string | null };
type Target = WakeTargetRow;
const TARGET_COLS = 'key, kind, bot, item_key, pr, label, link, ask_ids, woken_at, retries, notification_id, wake_kind, item_kind, item_ref, comment_id, branch_sha_at_wake, rewoken_at';

/** The PR target as an item: the bot's own write must name the PR. */
const prItem = (t: Target): Item => ({ key: t.item_key, pr: t.pr, strictBot: true });

/** The one item a re-wake of this target lists. */
const itemOfTarget = (t: Target): WakeItem => ({ key: t.item_key, kind: t.item_kind ?? (t.kind === 'pr' ? 'pr' : 'answer'), ref: t.item_ref ?? t.label, link: t.link });

/** The earliest time proof can count for this comment: its GitHub created_at (in pr_watch_seen.detail), else first_seen, else the wake. */
export function commentProofAfter(db: DatabaseSync, link: string | null | undefined, wokenAt?: string): string {
  if (link) {
    const row = db.prepare('SELECT first_seen, detail FROM pr_watch_seen WHERE url = ?').get(link) as { first_seen: string; detail: string | null } | undefined;
    if (row) {
      try {
        const d = row.detail ? JSON.parse(row.detail) : {};
        if (typeof d.created_at === 'string' && d.created_at) return d.created_at;
      } catch { /* use first_seen */ }
      if (row.first_seen) return row.first_seen;
    }
  }
  return wokenAt ?? '';
}

/**
 * Proof that one PR comment item was handled after the comment existed, by the bot's own write: Engineer re-raising the
 * placeholder card id, a card that names the comment, or an `ab say` / `ab notify` with the comment URL or that placeholder id
 * as --ref or in the text. (A new commit or a reply on the thread is proved from pr-watch's poll.) A later wake must not
 * ignore proof that landed before it. Nothing about another comment, or the PR as a whole, counts.
 */
export function commentHasProof(db: DatabaseSync, b: Json, t: { bot: string; pr?: string | null; link?: string | null; comment_id?: string | null; woken_at?: string }): boolean {
  const n = Number(t.pr?.split('#')[1]);
  const id = t.comment_id;
  if (!id || !t.link || !Number.isInteger(n)) return false;
  const after = commentProofAfter(db, t.link, t.woken_at);
  const cards: Json[] = (b.decisions ?? []).filter((d: Json) => cardNamesComment(d, t.link!, id, n));
  const mine = new Set(cards.map((d) => d.id));
  const ph = cards.find((d) => d.id === placeholderId(n, id));
  if (ph && typeof ph.reraised_at === 'string' && ph.reraised_at > after) return true;
  const rows = db.prepare("SELECT json FROM ui_log WHERE json_extract(json, '$.at') > ? ORDER BY id").all(after) as { json: string }[];
  for (const r of rows) {
    let e: Json;
    try { e = JSON.parse(r.json); } catch { continue; }
    if (e.by === 'script' || (typeof e.bot === 'string' && e.bot.toLowerCase() !== t.bot.toLowerCase())) continue;
    const card = e.op === 'reply' || e.op === 'ticket' ? String(e.key ?? '').replace(/^decision:/, '') : e.id;
    if (['reply', 'raise', 'assistant', 'slack-draft', 'posted', 'clear', 'supersede', 'priority'].includes(e.op) && mine.has(card)) return true;
    if (e.op === 'reply' && namesComment(String(e.key ?? ''), t.link!, id, n)) return true;
    if (e.op === 'say' && (namesComment(e.ref ?? e.link, t.link!, id, n) || namesComment(e.text, t.link!, id, n))) return true;
  }
  for (const nt of db.prepare('SELECT text, link FROM ui_notifications WHERE bot = ? AND created_at > ?').all(t.bot, after) as Json[]) {
    if (String(nt.text).endsWith(NOTICE_TAIL)) continue;
    if (namesComment(nt.link, t.link!, id, n) || namesComment(nt.text, t.link!, id, n)) return true;
  }
  return false;
}

function commentHandled(db: DatabaseSync, b: Json, t: Target): boolean {
  return commentHasProof(db, b, t);
}

/** Sends reminder `n` for one or more due targets of the same bot as a single webhook. */
async function attemptMany(db: DatabaseSync, b: Json, now: Date, send: RewakeSend, group: { t: Target; n: number }[], state?: RunState, o: SendOpts = {}): Promise<boolean> {
  if (!group.length) return false;
  if (group.length === 1) return attempt(db, b, now, send, group[0].t, group[0].n, state, o);
  const at = now.toISOString();
  const bot = group[0].t.bot;
  const items = group.map((g) => itemOfTarget(g.t));
  const asks: Json[] = [];
  for (const g of group) {
    if (g.t.kind !== 'ask') continue;
    asks.push(...((b.asks ?? []) as Json[]).filter((a: Json) => (JSON.parse(g.t.ask_ids) as string[]).includes(a?.id)));
  }
  const n = Math.max(...group.map((g) => g.n));
  // Each item keeps its own reminder number; the shared notice links an item only when every item has that same link.
  const sameN = group.every((g) => g.n === n);
  const labels = group.map((g) => (sameN ? g.t.label : `${g.t.label} (reminder ${g.n} of ${maxRetries()})`));
  const what = labels.length <= 3 ? labels.join(', ') : `${labels.slice(0, 3).join(', ')} and ${labels.length - 3} more`;
  const links = [...new Set(group.map((g) => g.t.link ?? null))];
  const noticeLink = links.length === 1 ? links[0] : null;
  const count = sameN ? `: reminder ${n} of ${maxRetries()}` : '';
  const allAsk = group.every((g) => g.t.kind === 'ask') && asks.length > 0;
  const payload = allAsk
    ? rewakePayload(bot, what, group[0].t.item_key, group[0].t.link, asks, n)
    : botRewakePayload(bot, what, group[0].t.item_key, group[0].t.link, n);
  if (o.recovery) payload.instruction = RECOVERY_LEAD + payload.instruction;
  const kind: WakeKind = payload.event === 'ask.rewake' || group.some((g) => g.t.wake_kind === 'act') ? 'act' : group[0].t.wake_kind;
  const refs = [...new Set(group.map((g) => (g.t.kind === 'pr' ? g.t.pr! : g.t.item_key))), `reminder ${n}`, ...(o.recovery ? [RECOVERY_REF] : [])];
  const what2 = o.recovery ? 'recovery re-wake' : 'reminder';
  const ok = await wakeBot<RewakePayload | BotRewakePayload>({
    db, send, kind, items, track: false, payload, task: 'rewake', bot: bot.toLowerCase(), at, refs,
    okLine: `rewake: woke ${bot} again on ${group.length} items (${o.recovery ? 'box-pause recovery, ' : ''}reminder ${n} of ${maxRetries()})`,
    failLine: `rewake: ${bot}'s webhook did not accept ${what2} ${n} of ${maxRetries()} on ${group.length} items`,
  });
  const every = Math.min(...group.map((g) => backoffMs(g.t.wake_kind, g.n)));
  const next = group.some((g) => g.n < maxRetries()) ? `Next retry about ${etTime(new Date(now.getTime() + every))}.` : 'Last try.';
  // Real time since the most recent wake or delivery of any of these items, never the backoff interval.
  const elapsed = elapsedWords(Math.min(...group.map((g) => now.getTime() - lastWakeMs(db, g.t, now))));
  const miss = missLine(bot, elapsed, state).replace('the item', 'these items');
  const text = ok
    ? (o.recovery
      ? `Box-pause recovery re-wake: ${miss} The box was paused, so the board woke it again on ${group.length} items: ${what}${count}. ${next} Nothing needed from you. ${NOTICE_TAIL}`
      : `${miss} Woke it again on ${group.length} items: ${what}${count}. ${next} Nothing needed from you. ${NOTICE_TAIL}`)
    : `${bot}'s webhook did not accept the ${what2} on ${group.length} items: ${what}${count}. ${next} Nothing needed from you. ${NOTICE_TAIL}`;
  const noteId = notify(db, text, noticeLink, at, o.recovery);
  for (const g of group) {
    db.prepare('UPDATE wake_targets SET retries = ?, woken_at = ?, rewoken_at = ?, notification_id = ?, updated_at = ? WHERE key = ?').run(g.n, at, at, noteId, at, g.t.key);
    if (ok && g.n >= maxRetries()) markLastTry(db, g.t, at);
    rewakeEvent(ok ? 'woken' : 'wake-refused', { askId: g.t.key, bot, itemKey: g.t.item_key, link: g.t.link, attempts: g.n, at });
  }
  for (const id of new Set(group.map((g) => g.t.notification_id))) releaseNotice(db, id, at);
  return ok;
}

/** Sends reminder number `n` for the target as a wake listing just that item, logs it, tells Eric once (replacing the notice for the miss before), and restarts the clock. */
async function attempt(db: DatabaseSync, b: Json, now: Date, send: RewakeSend, t: Target, n: number, state?: RunState, o: SendOpts = {}): Promise<boolean> {
  const at = now.toISOString();
  const asks: Json[] = t.kind === 'ask' ? (b.asks ?? []).filter((a: Json) => (JSON.parse(t.ask_ids) as string[]).includes(a?.id)) : [];
  const payload = t.kind === 'ask' && asks.length ? rewakePayload(t.bot, t.label, t.item_key, t.link, asks, n) : botRewakePayload(t.bot, t.label, t.item_key, t.link, n);
  if (o.recovery) payload.instruction = RECOVERY_LEAD + payload.instruction;
  // Eric's own words always make an act wake; a watcher item keeps the kind it was woken with.
  const kind: WakeKind = payload.event === 'ask.rewake' ? 'act' : t.wake_kind;
  const what2 = o.recovery ? 'recovery re-wake' : 'reminder';
  const ok = await wakeBot<RewakePayload | BotRewakePayload>({
    db, send, kind, items: [itemOfTarget(t)], track: false, payload, task: 'rewake', bot: t.bot.toLowerCase(), at, refs: [t.kind === 'pr' ? t.pr! : t.item_key, `reminder ${n}`, ...(o.recovery ? [RECOVERY_REF] : [])],
    okLine: `rewake: woke ${t.bot} again on ${t.label} (${o.recovery ? 'box-pause recovery, ' : ''}reminder ${n} of ${maxRetries()})`,
    failLine: `rewake: ${t.bot}'s webhook did not accept ${what2} ${n} of ${maxRetries()} on ${t.label}`,
  });
  const every = backoffMs(t.wake_kind, n);
  const next = n < maxRetries() ? `Next retry about ${etTime(new Date(now.getTime() + every))}.` : 'Last try.';
  const said = asks.length ? ` (you said "${clip(asks.map((a) => a.text).join(' / '), 200)}")` : '';
  const what = `${t.label}${said}`;
  // Real time since the item's last wake or delivery, never the backoff interval.
  const miss = missLine(t.bot, elapsedWords(now.getTime() - lastWakeMs(db, t, now)), state);
  const text = ok
    ? (o.recovery
      ? `Box-pause recovery re-wake: ${miss} The box was paused, so the board woke it again on ${what}: reminder ${n} of ${maxRetries()}. ${next} Nothing needed from you. ${NOTICE_TAIL}`
      : `${miss} Woke it again on ${what}: reminder ${n} of ${maxRetries()}. ${next} Nothing needed from you. ${NOTICE_TAIL}`)
    : `${t.bot}'s webhook did not accept ${what2} ${n} of ${maxRetries()} on ${what}. ${next} Nothing needed from you. ${NOTICE_TAIL}`;
  const noteId = notify(db, text, t.link, at, o.recovery);
  db.prepare('UPDATE wake_targets SET retries = ?, woken_at = ?, rewoken_at = ?, notification_id = ?, updated_at = ? WHERE key = ?').run(n, at, at, noteId, at, t.key);
  if (ok && n >= maxRetries()) markLastTry(db, t, at);
  releaseNotice(db, t.notification_id, at);
  rewakeEvent(ok ? 'woken' : 'wake-refused', { askId: t.key, bot: t.bot, itemKey: t.item_key, link: t.link, attempts: n, at });
  return ok;
}


/** Clears a reminder notice once no waiting target still shares it, so proof on one grouped item never hides the others' notice. */
function releaseNotice(db: DatabaseSync, id: number | null, at: string) {
  if (id == null) return;
  if (db.prepare("SELECT 1 FROM wake_targets WHERE state = 'waiting' AND notification_id = ? LIMIT 1").get(id)) return;
  clearNotices(db, id, at, { by: 'script' });
}

/** Ends a target: its notice is cleared (the bot acted or the item closed) or replaced by the last notice (gave up). */
export function endTarget(db: DatabaseSync, t: Pick<Target, 'key' | 'kind' | 'bot' | 'item_key' | 'label' | 'link' | 'ask_ids' | 'notification_id'>, state: 'acted' | 'closed' | 'gave-up', at: string) {
  db.prepare('UPDATE wake_targets SET state = ?, updated_at = ? WHERE key = ?').run(state, at, t.key);
  if (state === 'acted') recordEvent(db, { ticket: [t.item_key, t.label, t.link], bot: t.bot, kind: 'bot.acted', at, detail: { item: t.item_key }, source_key: `acted:${t.key}:${at}` });
  if (state !== 'gave-up') releaseNotice(db, t.notification_id, at);
  if (t.kind === 'ask') for (const id of JSON.parse(t.ask_ids) as string[]) db.prepare("UPDATE ask_rewakes SET state = 'woken-answered', updated_at = ? WHERE ask_id = ? AND state = 'woken'").run(at, id);
  rewakeEvent(state === 'gave-up' ? 'failed' : 'woken-answered', { askId: t.key, bot: t.bot, itemKey: t.item_key, at });
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** The activity-log kind of a stuck or silent bot's statement (src/activity.ts); its data.key makes it once per bot and state. */
export const STUCK_KIND = 'wake.stuck';

/**
 * A stuck or silent bot never becomes a card on Eric's Home (Eric, Dec 14 2026 10:13 AM ET, card grok-stuck-engineer-c86c4af481: "I don't want to see
 * these cards"). It goes to the activity log as one script statement (like ab say) and to the bot itself as one act wake listing the items; nothing
 * follows that wake (track: false) and the items stay the bot's. Once per bot and `state` (a stuck batch, or one silent stretch).
 */
/** One activity statement and one untracked act wake, the shape of every alert that must not become a card on Eric's Home. */
export type BotAlert = {
  kind: string; key: string; bot: BoardBot; category: Parameters<typeof recordActivity>[1]['category'];
  itemKey: string | null; text: string; data: Record<string, unknown>;
  items: WakeEntry[]; refs: string[]; payload: Record<string, any>; task: string; okLine: string; failLine: string;
  /** Only a statement of the same kind and key written within this long ago holds it back (none: any earlier one does). */
  withinMs?: number;
};

/**
 * The one path for an alert Eric does not want as a card (stuck and silent bots since Dec 14 2026, CI infrastructure failures since Dec 14 2026
 * 9:09 PM ET): one script activity_log row, then one act wake (track: false) to the bot, through the given sender. Once per kind and key, or once per
 * withinMs. Returns whether it was written and sent.
 */
export async function tellBotNoCard(db: DatabaseSync, send: (p: Record<string, any>) => Promise<boolean>, a: BotAlert, now: Date): Promise<boolean> {
  const at = now.toISOString();
  const since = a.withinMs === undefined ? '' : ' AND at > ?';
  const args = a.withinMs === undefined ? [] : [new Date(now.getTime() - a.withinMs).toISOString()];
  if (db.prepare("SELECT 1 FROM activity_log WHERE kind = ? AND json_extract(data, '$.key') = ?" + since + " LIMIT 1").get(a.kind, a.key, ...args)) return false;
  recordActivity(db, { kind: a.kind, category: a.category, bot: 'Grok Bot', source: 'script', itemKey: a.itemKey, text: a.text, data: a.data, at });
  if (!a.items.length) return true;
  await wakeBot<Record<string, any>>({
    // The same webhook sender as the re-wakes (a recording test sender sees this payload too).
    db, send, kind: 'act', track: false, task: a.task, bot: a.bot.toLowerCase(), at,
    items: a.items, refs: a.refs,
    payload: a.payload,
    okLine: a.okLine, failLine: a.failLine,
  });
  return true;
}

/**
 * A stuck or silent bot never becomes a card on Eric's Home (Eric, Dec 14 2026 10:13 AM ET, card grok-stuck-engineer-c86c4af481: "I don't want to see
 * these cards"). It goes to the activity log as one script statement (like ab say) and to the bot itself as one act wake listing the items; nothing
 * follows that wake (track: false) and the items stay the bot's. Once per bot and state (a stuck batch, or one silent stretch).
 */
async function tellStuck(db: DatabaseSync, send: RewakeSend, bot: BoardBot, targets: Target[], o: { state: string; text: string; instruction: string }, now: Date): Promise<void> {
  if (!targets.length) return;
  const key = bot + ':' + o.state;
  const links = [...new Set(targets.map((t) => t.link ?? null))];
  const act = targets.filter((t) => t.wake_kind === 'act');
  await tellBotNoCard(db, send as unknown as (p: Record<string, any>) => Promise<boolean>, {
    kind: STUCK_KIND, key, bot, category: 'recovery', itemKey: targets.length === 1 ? targets[0].item_key : null, text: clip(o.text + ' ' + NOTICE_TAIL, 800),
    data: { key, bot, items: targets.map((t) => t.item_key), ...(links.length === 1 && links[0] ? { link: links[0] } : {}) },
    items: act.map((t) => ({ ...itemOfTarget(t), state: o.state })), refs: [...act.map((t) => t.item_key), o.state],
    payload: { event: 'bot.stuck', to_bot: bot, item_key: act[0]?.item_key, instruction: o.instruction, read_more: 'ab context --bot ' + bot },
    task: 'stuck', okLine: 'rewake: told ' + bot + ' about ' + act.length + ' stuck items (' + o.state + ')', failLine: 'rewake: ' + bot + "'s webhook did not accept the stuck-items wake (" + o.state + ')',
  }, now);
}

/** The items a bot never acted on after its last re-wake: one activity statement and one wake to the bot, never a card for Eric. */
function stuckItems(db: DatabaseSync, send: RewakeSend, bot: BoardBot, targets: Target[], now: Date): Promise<void> {
  const why = legacyRewake() ? '' : ` (escalated: ${UNCHANGED_CAUSE})`;
  const lines = targets.map((t) => `${clip(t.label, 90)}${t.link ? ` (${t.link})` : ''}, last woken ${etTime(new Date(t.woken_at))}`).join('; ');
  const n = `${targets.length} item${targets.length === 1 ? '' : 's'}`;
  const state = `stuck:${createHash('sha256').update(targets.map((t) => `${t.key}@${t.woken_at}`).join('\n')).digest('hex').slice(0, 10)}`;
  return tellStuck(db, send, bot, targets, {
    state,
    text: `${bot} has not acted on ${n} after ${maxRetries() + 1} wakes${why}: ${lines}. Handed back to ${bot}; the board stopped re-waking it on these.`,
    instruction: `The board stopped re-waking you on ${n}${why}: you were woken ${maxRetries() + 1} times and nothing from you on the board covers them. They are still yours and Eric gets no card about them: work each one, or say on the board why not (ab say --ref <key>).`,
  }, now);
}

/** Delivered wakes with no write by that bot since: a bot with this many is not taking turns. */
export const UNRESPONSIVE_AFTER = 2;

/** The id of the card Eric used to get when a bot took no turns (before Dec 14 2026); closeRecovered still settles an open one. */
export const unresponsiveCardId = (bot: string): string => `grok-unresponsive-${slug(bot)}`;

/** Board ops that are a bot writing (by the bot named on the log row). Eric's answers and the script's own ops are not. */
const BOT_WRITE_OPS = ['raise', 'reply', 'ticket', 'plan', 'assistant', 'slack-draft', 'posted', 'slack-posted', 'clear', 'supersede', 'priority', 'say', 'review-status', 'reviews', 'detail', 'glance', 'mypr', 'ask', 'brief', 'restore', 'already-answered'];

/** When `bot` (any case) last wrote on the board: a log row it ran (never by: 'script') or a notification of its own that is not a script notice. '' when never. */
function lastBotWrite(db: DatabaseSync, bot: string): string {
  const lc = bot.toLowerCase();
  const row = db.prepare(`SELECT MAX(json_extract(json, '$.at')) AS at FROM ui_log WHERE lower(json_extract(json, '$.bot')) = ? AND coalesce(json_extract(json, '$.by'), '') <> 'script' AND json_extract(json, '$.op') IN (${BOT_WRITE_OPS.map(() => '?').join(',')})`).get(lc, ...BOT_WRITE_OPS) as { at: string | null };
  const notes = allPosts(db, { kinds: ['notice'] }).filter((p) => p.bot.toLowerCase() === lc && !p.text?.endsWith(NOTICE_TAIL)).map((p) => p.at);
  return [row.at ?? '', ...notes].reduce((a, b) => (b > a ? b : a), '');
}

/** Times (ISO, oldest first) the webhook accepted a wake for `bot` after `after`: a bot_wake_log ok row or a completed outbox row (one wake is one time). */
function deliveredWakes(db: DatabaseSync, bot: string, after: string, pauses: PauseWindow[] = []): string[] {
  const lc = bot.toLowerCase();
  const rows = db.prepare("SELECT at FROM bot_wake_log WHERE ok = 1 AND lower(bot) = ? AND at > ? UNION SELECT completed_at FROM wake_outbox WHERE state = 'completed' AND lower(bot) = ? AND completed_at > ? ORDER BY 1").all(lc, after, lc, after) as { at: string }[];
  // A wake delivered while the box was paused reached no bot that could run: it is not a missed turn (Dec 15 2026 1:54 PM ET, a false Engineer stuck alert).
  // After a recovery the count starts fresh: only wakes delivered after the latest pause ended count, so a stuck pause from before it is cleared
  // (live, Engineer's 2:14 PM wake after the 2:06 PM recovery plus its 12:47 PM wake would otherwise keep it silent).
  const recovered = pauses.reduce((m, p) => Math.max(m, p.end), 0);
  return rows.map((r) => r.at).filter((at) => !inBoxPause(pauses, at) && Date.parse(at) > recovered);
}

/** The delivery times when `bot` has had UNRESPONSIVE_AFTER or more delivered wakes since its last board write, else null. Grok Bot is never one (its own writes are script notices). */
/** The latest unattributed review-status write (ab review-status logs no bot) on a PR one of `bot`'s waiting targets is about, never the board's own hide write (code_changed). '' when none. */
function lastPrWrite(db: DatabaseSync, bot: string): string {
  const prs = (db.prepare("SELECT DISTINCT pr FROM wake_targets WHERE state = 'waiting' AND lower(bot) = ? AND pr IS NOT NULL").all(bot.toLowerCase()) as { pr: string }[]).map((r) => r.pr);
  if (!prs.length) return '';
  const row = db.prepare(`SELECT MAX(json_extract(json, '$.at')) AS at FROM ui_log WHERE json_extract(json, '$.op') = 'review-status' AND json_extract(json, '$.bot') IS NULL AND json_extract(json, '$.code_changed') IS NULL AND json_extract(json, '$.pr') IN (${prs.map(() => '?').join(',')})`).get(...prs) as { at: string | null };
  return row.at ?? '';
}

/** Where the bot's current silent stretch began: its latest board write, its latest ab call, or the latest unattributed review-status write on a PR it waits on. '' when none. */
function silenceStart(db: DatabaseSync, bot: string): string {
  // Any ab call is the bot taking a turn (src/bot-activity.ts), so a bot that runs but has not written yet is not unresponsive.
  return [lastBotWrite(db, bot), lastPrWrite(db, bot), lastAbCallAt(bot) ?? ''].reduce((a, x) => (x > a ? x : a), '');
}

function unrespondingBot(db: DatabaseSync, bot: string, pauses: PauseWindow[] = []): string[] | null {
  if (bot === 'Grok Bot') return null;
  const d = deliveredWakes(db, bot, silenceStart(db, bot), pauses);
  return d.length >= UNRESPONSIVE_AFTER ? d : null;
}

/** A bot taking no turns: one activity statement and one wake to it per silent stretch (`since` is where it began), never a card for Eric. */
function silentBot(db: DatabaseSync, send: RewakeSend, bot: BoardBot, delivered: string[], since: string, now: Date): Promise<void> {
  const targets = db.prepare(`SELECT ${TARGET_COLS} FROM wake_targets WHERE state = 'waiting' AND lower(bot) = ? ORDER BY rowid`).all(bot.toLowerCase()) as Target[];
  const keys = targets.map((t) => clip(t.item_key, 45));
  const shown = keys.slice(0, 4).join(', ') + (keys.length > 4 ? ` and ${keys.length - 4} more` : '');
  const last = delivered.slice(-3).map((a) => etTime(new Date(a))).join(', ');
  return tellStuck(db, send, bot, targets, {
    state: `silent:${since || 'never'}`,
    text: `${bot} is not taking turns: woken ${delivered.length} times, every webhook said 200, and it has written nothing on the board since. Re-waking it is paused. Still waiting on: ${shown}. Last delivered wakes: ${last}.`,
    instruction: `You were woken ${delivered.length} times and wrote nothing on the board, so the board paused re-waking you. These are still yours: ${shown}. Write on the board (ab reply or ab say --ref <key>) as you pick them up; re-wakes resume once you do.`,
  }, now);
}

/** Closes each open grok-unresponsive card once its bot has written since the card was raised. Closed by the script (by: 'script'), so it never reads as a bot write. */
function closeRecovered(db: DatabaseSync, now: Date): void {
  for (const id of openCardIds(db, 'grok-unresponsive-')) {
    const bot = BOARD_BOTS.find((b) => unresponsiveCardId(b) === id);
    const card = openCard(db, id);
    if (bot && card && lastBotWrite(db, bot) > String(card.reraised_at ?? card.updated_at ?? card.created_at ?? '')) settleCards(db, [id], { answer: `${bot} wrote again` }, now);
  }
}

/** A comment the board hid (code changed) is still waiting on QA: a PR target is not acted while one is left, so it is re-woken and ends in the stuck card, never lost. */
function hasHiddenDraft(b: Json, pr: string | null): boolean {
  const m = /^([\w.-]+)#(\d+)$/.exec(pr ?? '');
  const d = m && (b.reviews ?? []).find((r: Json) => r?.repo === m[1] && r?.pr === Number(m[2]));
  return !!d && (d.comments ?? []).some(hiddenFromEric);
}

/**
 * A PR item whose placeholder card (engineer-prc-<pr>-<comment>, or the -blk- card of a merge blocker) was superseded is handled, whoever superseded it:
 * a real card took its place (Eric t1314u, Dec 13 2026). Cards the board no longer lists leave the item to its other proofs.
 */
export function placeholderSuperseded(b: Json, t: Pick<Target, 'pr' | 'comment_id' | 'item_key'>): boolean {
  const n = Number(t.pr?.split('#')[1]);
  if (!Number.isInteger(n)) return false;
  const blk = /^blk:[^:]+:([a-z_]+):(([0-9a-f]{7,40})[^ ]*)$/.exec(t.item_key); // blk:<repo>/<n>:<kind>:<head sha>:<...>
  const id = t.comment_id ? placeholderId(n, t.comment_id) : blk ? blockerPlaceholderId({ number: n, kind: blk[1], ext_id: blk[2], sha: blk[3] }) : null;
  return !!id && (b.decisions ?? []).some((d: Json) => (d?.id === id || String(d?.id).startsWith(`${id}-`)) && !!d.superseded_by);
}

/** The one test for "has the woken bot already handled this wake?", shared by auto-nudge (runRetries) and the In flight table. */
export function targetHandled(db: DatabaseSync, b: Json, t: Target): boolean {
  if (claudeItemDone(db, t)) return true; // a finished Claude Code run whose work was pushed or handed off (card eggbot-bots-claude-item-autoclose)
  if (t.kind === 'pr' && placeholderSuperseded(b, t)) return true;
  if (t.kind === 'ask') {
    const ids = JSON.parse(t.ask_ids || '[]') as string[];
    // A wake about an item with no ask of his (a product reply): the item itself is the target.
    const a = ids.length ? (b.asks ?? []).find((x: Json) => ids.includes(x?.id)) : { item_key: t.item_key, link: t.link };
    const it = a && itemOf(b, a);
    return !a || handledAfter(db, b, a, it!, t.bot, t.woken_at) || isClosed(db, b, a, it!);
  }
  if (t.comment_id) return commentHandled(db, b, t);
  return handledAfter(db, b, { link: t.link }, prItem(t), t.bot, t.woken_at) && !hasHiddenDraft(b, t.pr);
}

/** An answer of his that never reached the bot (it was paused, or its webhook refused): its first send is a delivery, not a reminder. */
function undelivered(db: DatabaseSync, t: Target): boolean {
  if (t.retries > 0 || t.kind !== 'ask') return false;
  let ids: string[] = [];
  try { ids = JSON.parse(String(t.ask_ids ?? '[]')); } catch { return false; }
  if (!ids.length) return false;
  const got = db.prepare('SELECT 1 FROM ui_ask_delivered WHERE ask_id = ?');
  return ids.every((id) => !got.get(id));
}

/** A reminder about something that waits on someone else (src/wake-actionable.ts externalWait), counted once per wake episode. Eric's asks never. */
function waitsElsewhere(db: DatabaseSync, t: Target, at: string): boolean {
  if (t.kind === 'ask') return false;
  const reason = externalWait(db, t);
  if (reason) noteSuppressed(t.bot, t.item_key, reason, t.woken_at, at, t.pr);
  return !!reason;
}

const sameItem = (a: Target, b: Target): boolean => a.item_key === b.item_key && a.bot.toLowerCase() === b.bot.toLowerCase();

const metaGet = (db: DatabaseSync, key: string): string | undefined => (db.prepare('SELECT value FROM ask_rewake_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
const metaSet = (db: DatabaseSync, key: string, value: string): void =>
  void db.prepare('INSERT INTO ask_rewake_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

/**
 * A bot marked stuck (card eggbot-bots-stuck-bot-rewake-cap, Eric, Dec 15 2026 4:21 PM ET: "Yes, build it"): a wake.stuck statement named it after its
 * last turn of its own (silenceStart: a board write or ab call). It gets no reminders and no box-pause recovery re-wakes until it takes a turn.
 */
function markedStuck(db: DatabaseSync, bot: string): boolean {
  const row = db.prepare("SELECT MAX(at) AS at FROM activity_log WHERE kind = ? AND lower(json_extract(data, '$.bot')) = ?").get(STUCK_KIND, bot.toLowerCase()) as { at: string | null };
  return !!row.at && silenceStart(db, bot) <= row.at;
}

/** How long a work claim stays live without a handoff: the routed-run TTL (AB_SESSION_RUN_TTL_MIN, default 60, as src/session-route.ts routingConfig). */
function claimTtlMs(): number {
  const m = Number(process.env.AB_SESSION_RUN_TTL_MIN?.trim());
  return Number.isFinite(m) && m > 0 ? Math.round(m * 60_000) : 60 * 60_000;
}

/**
 * The target's bot is working the item right now: an open job on its active task session for that work item (an `ab brief` claim, brief:..., or a
 * routed run, run:..., src/work-claim.ts / src/session-registry.ts) added within the claim TTL, or an ab call naming the item (telemetry: the brief's
 * item / claim_work_item, the card id in the args, or the PR) since the item's last wake and within that TTL.
 */
function workingOn(db: DatabaseSync, t: Target, now: Date): boolean {
  const ttl = claimTtlMs();
  const live = new Date(now.getTime() - ttl).toISOString();
  const hasSessions = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_session_jobs'").get();
  if (hasSessions && db.prepare(`SELECT 1 FROM task_session_jobs j JOIN task_sessions s ON s.id = j.session_id
      WHERE lower(j.role) = ? AND j.work_item = ? AND j.done_at IS NULL AND s.status = 'active' AND (j.job_id LIKE 'brief:%' OR j.job_id LIKE 'run:%') AND j.added_at >= ? AND j.added_at <= ? LIMIT 1`)
    .get(t.bot.toLowerCase(), t.item_key, live, now.toISOString())) return true;
  const since = new Date(Math.max(lastWakeMs(db, t, now), now.getTime() - ttl)).toISOString();
  const card = t.item_key.startsWith('decision:') ? t.item_key.slice('decision:'.length) : null;
  const pr = t.pr ?? null;
  const hit = withTelemetryDb((tdb) => !!tdb.prepare(`SELECT 1 FROM events WHERE source = 'ab_cli' AND lower(bot) = ? AND coalesce(ended_at, occurred_at) > ? AND coalesce(ended_at, occurred_at) <= ?
      AND (json_extract(meta, '$.item') = ? OR json_extract(meta, '$.claim_work_item') = ? OR (? IS NOT NULL AND json_extract(meta, '$.args_shape') LIKE ?) OR (? IS NOT NULL AND pr = ?)) LIMIT 1`)
    .get(t.bot.toLowerCase(), since, now.toISOString(), t.item_key, t.item_key, card, `%"${card ?? ''}"%`, pr, pr));
  return hit === true;
}

/**
 * After a box pause (card eggbot-bots-wake-stuck-box-pause): once per recovery, each bot with waiting items (not the work ledger's) gets ONE wake
 * listing them, through wakeBot (batching and dedup unchanged), even when it still counts as silent from wakes after the recovery.
 * Since card eggbot-bots-stuck-bot-rewake-cap: a recovery never resets the "1 of 1" reminder count; a bot gets at most one recovery re-wake until it
 * takes a turn of its own (ask_rewake_meta 'box_pause_rewake:<bot>' is when it got one); and a bot marked stuck gets none.
 * The latest recovery handled is kept in ask_rewake_meta 'box_pause_rewoken'.
 */
async function afterBoxPause(db: DatabaseSync, b: Json, pauses: PauseWindow[], now: Date, send: RewakeSend): Promise<Set<string>> {
  const done = new Set<string>();
  if (!pauses.length) return done;
  const recovered = pauses.reduce((m, p) => Math.max(m, p.end), 0);
  const seen = Number(metaGet(db, 'box_pause_rewoken') ?? 0);
  // The state file shows a pause ending at "now" until its recovery line is written; a later end within 5 minutes is the same recovery.
  if (recovered > now.getTime() || recovered <= seen + 5 * 60_000) return done;
  const byBot = new Map<string, Target[]>();
  // A recovery re-wake is for wakes the pause cut off. A wake delivered since the pause began can only have gone out after the box came back
  // (nothing runs during a pause), so the bot has it fresh: #2682's ci-wait wake at 19:13:42Z, 4s before this sweep on Dec 22 2026, was re-woken
  // as overdue. A reminder that failed during the pause was not delivered, so its target still gets the recovery re-wake.
  const pause = pauses.reduce((m, p) => (p.end >= m.end ? p : m), pauses[0]);
  const deliveredSince = db.prepare(`SELECT 1 FROM bot_wake_log WHERE ok = 1 AND lower(bot) = ? AND at >= ? AND at <= ?
    UNION ALL SELECT 1 FROM wake_outbox WHERE state IN ('completed', 'coalesced') AND lower(bot) = ? AND completed_at >= ? AND completed_at <= ? LIMIT 1`);
  const freshAfterPause = (t: Target) => {
    const w = Date.parse(t.woken_at);
    // Eric's answer delivered since the pause began (ui_ask_delivered / ask_rewakes, not bot_wake_log or wake_outbox): fresh too.
    // Dec 31 2026: his 10:07 AM ET answer reached Planner at 10:08:21 as the box came back, and this sweep re-woke Planner 34 s later, burning its only retry.
    if (answerDeliveries(db, t, now).some((d) => { const x = Date.parse(d); return x >= pause.start && x >= w - 5_000; })) return true;
    if (!(w >= pause.start)) return false;
    const b = t.bot.toLowerCase(), lo = new Date(w - 5_000).toISOString(), hi = new Date(w + 5_000).toISOString();
    return !!deliveredSince.get(b, lo, hi, b, lo, hi);
  };
  for (const t of db.prepare(`SELECT ${TARGET_COLS} FROM wake_targets WHERE state = 'waiting' ORDER BY rowid`).all() as Target[]) {
    if (freshAfterPause(t)) continue;
    // The bot is on it: a live claim on the item (ab brief, or a routed run) or ab calls on the item since its wake. Skipped, not marked handled:
    // the ordinary reminder path still follows it.
    if (workingOn(db, t, now)) continue;
    if (pausedBot(db, t.bot) || (!legacyRewake() && ledgerOwned(t.item_key)) || hadLastTry(db, t) || targetHandled(db, b, t) || waitsElsewhere(db, t, now.toISOString())) continue;
    if (!(byBot.get(t.bot) ?? []).some((x) => sameItem(x, t))) byBot.set(t.bot, [...(byBot.get(t.bot) ?? []), t]);
  }
  for (const [bot, ts] of byBot) {
    const k = bot.toLowerCase();
    const last = metaGet(db, 'box_pause_rewake:' + k);
    if (markedStuck(db, bot) || (last && silenceStart(db, bot) <= last)) { done.add(k); continue; }
    // A recovery re-wake is a reminder like any other: it uses the item's next try (with one try per item, its last), never a fresh "1 of 1".
    await attemptMany(db, b, now, send, ts.map((t) => ({ t, n: Math.min(t.retries + 1, maxRetries()) })), undefined, { recovery: true });
    metaSet(db, 'box_pause_rewake:' + k, now.toISOString());
    done.add(k);
  }
  metaSet(db, 'box_pause_rewoken', String(recovered));
  return done;
}

async function runRetries(db: DatabaseSync, now: Date, send: RewakeSend, b: Json): Promise<void> {
  const at = now.toISOString();
  const pauses = boxPauses(db, now);
  const pauseRewoken = await afterBoxPause(db, b, pauses, now, send);
  const due: { t: Target; n: number }[] = [];
  const exhausted: Target[] = [];
  // A Claude Code item the board already gave up on closes too once its work is pushed or handed off: it leaves the stuck lists.
  for (const t of db.prepare("SELECT " + TARGET_COLS + " FROM wake_targets WHERE state = 'gave-up' AND item_key LIKE 'claude:%'").all() as Target[]) {
    if (claudeItemDone(db, t)) endTarget(db, t, 'acted', at);
  }
  const calls = new Map<string, string | null | undefined>();
  const callOf = (bot: string) => { const k = bot.toLowerCase(); if (!calls.has(k)) calls.set(k, lastAbCallAt(bot)); return calls.get(k); };
  const stateOf = (t: Target) => runStateOf(callOf(t.bot), t.woken_at, now);
  for (const t of db.prepare(`SELECT ${TARGET_COLS} FROM wake_targets WHERE state = 'waiting' ORDER BY rowid`).all() as Target[]) {
    if (t.kind === 'pr' && placeholderSuperseded(b, t)) { endTarget(db, t, 'closed', at); continue; } // a real card took the placeholder's place: nothing is waiting
    const acted = targetHandled(db, b, t);
    if (acted) { endTarget(db, t, 'acted', at); continue; }
    if (pausedBot(db, t.bot)) continue; // a paused bot: no reminder, no stuck or unresponsive card, no retry used
    // Counted from the item's last wake or recorded delivery of Eric's answer (lastWakeMs), so a fresh delivery restarts the clock.
    const dueAt = lastWakeMs(db, t, now) + backoffMs(t.wake_kind, t.retries);
    if (now.getTime() < dueAt) continue;
    if (!legacyRewake() && ledgerOwned(t.item_key)) { endTarget(db, t, 'gave-up', at); releaseNotice(db, t.notification_id, at); continue; }
    // Waiting on someone else with nothing new: no reminder, no try used, not handed back. It is judged again on every pass.
    if (waitsElsewhere(db, t, at)) continue;
    // Busy right now (an ab call in the last 10 minutes): hold and check again next tick, but never past MAX_BUSY_HOLD_MS after it came due. Then the item
    // is re-woken or, with no retries left, handed back as stuck, the same path as any other miss (Eric t1314u, Dec 13 2026: rows froze at 4h44m).
    // A live claim or ab calls on this very item since its wake (workingOn) hold it the same way: the bot is on it.
    if ((stateOf(t) === 'busy' || workingOn(db, t, now)) && now.getTime() - dueAt < MAX_BUSY_HOLD_MS) continue;
    // One last try per item (card eggbot-bots-reminder-cap): once any path sent the item its last reminder, none sends another; it is handed back instead.
    const used = hadLastTry(db, t) ? maxRetries() : t.retries;
    if (used >= maxRetries() && !undelivered(db, t)) exhausted.push(t);
    else if (!due.some((g) => sameItem(g.t, t))) due.push({ t, n: used + 1 }); // two targets for one item (ask: and pr:) send one reminder
  }
  // A bot that took no turn through 2 delivered wakes gets no more wakes: one activity statement and one wake to it, instead of a reminder or a stuck notice per item.
  const silent = new Set<string>();
  for (const bot of new Set([...due.map((g) => g.t.bot), ...exhausted.map((t) => t.bot)])) {
    const delivered = unrespondingBot(db, bot, pauses);
    if (!delivered) continue;
    silent.add(bot.toLowerCase());
    await silentBot(db, send, bot, delivered, silenceStart(db, bot), now);
  }
  // Items still unhandled after the last re-wake leave the board's follow-up: per bot, one activity statement and one wake (src/rewake.ts tellStuck).
  const stuck = new Map<BoardBot, Target[]>();
  for (const t of exhausted) {
    if (silent.has(t.bot.toLowerCase())) continue;
    // Re-woken once for a box-pause recovery in this pass: stays waiting, not handed back in the same pass.
    if (pauseRewoken.has(t.bot.toLowerCase())) continue;
    if (!legacyRewake()) db.prepare('UPDATE wake_targets SET cause = ? WHERE key = ?').run(UNCHANGED_CAUSE, t.key);
    stuck.set(t.bot, [...(stuck.get(t.bot) ?? []), t]);
    endTarget(db, t, 'gave-up', at);
    releaseNotice(db, t.notification_id, at);
  }
  for (const [bot, ts] of stuck) await stuckItems(db, send, bot, ts, now);
  const byBot = new Map<string, { t: Target; n: number }[]>();
  for (const g of due) {
    if (silent.has(g.t.bot.toLowerCase()) || pauseRewoken.has(g.t.bot.toLowerCase()) || markedStuck(db, g.t.bot)) continue;
    const list = byBot.get(g.t.bot) ?? [];
    list.push(g);
    byBot.set(g.t.bot, list);
  }
  for (const [bot, group] of byBot) {
    const envFile = sendEnv.get(send);
    if (envFile !== undefined && !hasWakeLink(db, bot as BoardBot, envFile)) {
      alertNoWakeLink(db, bot as BoardBot, now);
      continue;
    }
    await attemptMany(db, b, now, send, group, stateOf(group[0].t));
  }
}

/** One pass. Returns the ask ids re-woken for the first time now. Safe to run any number of times and after restarts. */
export async function runRewakes(db: DatabaseSync, now: Date, send: RewakeSend): Promise<string[]> {
  const at = now.toISOString();
  closeRecovered(db, now);
  const start = since(db, now);
  const b = boardDoc(db);
  const cards: Json[] = b.decisions ?? [];
  const done = new Map((db.prepare('SELECT ask_id, state FROM ask_rewakes').all() as Json[]).map((r) => [r.ask_id, r]));

  const due = new Map<string, { bot: BoardBot; it: Item; asks: Json[] }>();
  for (const a of (b.asks ?? []) as Json[]) {
    if (!counts(a) || a.at < start) continue;
    if (done.has(a.id)) continue;
    // His words are always a must-act item: first reminder 30 minutes after he said them.
    if (now.getTime() - Date.parse(a.at) < ACT_RETRY_MS) continue;
    const bot: BoardBot = askTarget(a, cards, b.details) ?? 'Grok Bot';
    const it = itemOf(b, a);
    if (handledAfter(db, b, a, it, bot, a.at)) { final(db, a.id, bot, it.key, 'handled', at); continue; }
    if (isClosed(db, b, a, it)) { final(db, a.id, bot, it.key, 'closed', at); continue; }
    if (pausedBot(db, bot)) continue; // picked up after the bot is unpaused
    const k = `${bot}\u0000${it.key}`;
    const g = due.get(k) ?? { bot, it, asks: [] };
    g.asks.push(a);
    due.set(k, g);
  }

  const woken: string[] = [];
  for (const { bot, it, asks } of due.values()) {
    const first = asks[0];
    const link = typeof first.link === 'string' ? first.link : typeof it.card?.card_ref === 'string' ? it.card.card_ref : null;
    const label = clip(first.label || it.key, 120);
    const target: WakeTarget = { kind: 'ask', bot, item_key: it.key, label, link, ask_ids: asks.map((a) => a.id), wake_kind: 'act', item_kind: first.kind === 'click' ? 'clarify' : first.kind === 'note' ? 'note' : 'answer', item_ref: `${it.key} – Eric's ${first.kind === 'note' ? 'note' : 'answer'} on "${label.slice(0, 80)}"` };
    // The first wake was his answer itself (sent from the board); this is reminder 1, sent in the grouped retry pass below.
    recordWakeTarget(db, target, first.at);
    for (const a of asks) {
      db.prepare("INSERT INTO ask_rewakes (ask_id, bot, item_key, state, attempts, woken_at, updated_at) VALUES (?, ?, ?, 'woken', 1, ?, ?) ON CONFLICT(ask_id) DO UPDATE SET state = 'woken', attempts = 1, woken_at = excluded.woken_at, updated_at = excluded.updated_at")
        .run(a.id, bot, it.key, at, at);
      woken.push(a.id);
    }
  }
  await runRetries(db, now, send, boardDoc(db));
  return woken;
}

const sendEnv = new WeakMap<RewakeSend, string | undefined>();

/** Sends through the bot's own webhook; Grok Bot uses its board webhook. Never logs a URL or secret. */
export function makeRewakeSend(db: DatabaseSync, opts: DeliverOpts = {}): RewakeSend {
  const send: RewakeSend = async (p) => (await deliverToBot(db, p, { ...opts, allowDefaultFor: 'Grok Bot' })) === 'delivered';
  sendEnv.set(send, opts.envFile);
  return send;
}

/** Runs every REWAKE_TICK_MS inside the server; overlapping runs are skipped. Returns a stop function. */
export function startRewakeTimer(db: DatabaseSync, send: RewakeSend, now: () => Date = () => new Date(), everyMs = REWAKE_TICK_MS): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runRewakes(db, now(), send);
    } catch (e) {
      console.error(`rewake pass failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
      void reportFailure(db, { kind: 'rewake', ref: 'pass', error: e });
    }
    // Delivered wakes no bot picked up: one wake to its main session, then Grok Bot (src/wake-pickup.ts).
    try {
      await checkWakePickup(db, now(), send as unknown as (p: Record<string, any>) => Promise<boolean>);
    } catch (e) {
      console.error(`wake-pickup check failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
      void reportFailure(db, { kind: 'rewake', ref: 'pass', error: e });
    } finally {
      running = false;
    }
  };
  const t = setInterval(tick, everyMs);
  t.unref?.();
  void tick();
  return () => clearInterval(t);
}
