import type { DatabaseSync } from 'node:sqlite';
import { askTarget } from './context.ts';
import { hydrateRows } from './review-rows.ts';
import { deliverToBot, type DeliverOpts } from './deliver.ts';
import { afterShabbos, etTime, inShabbos, NOTICE_TAIL, recordWakeTarget, sendWake, type WakeTarget } from './bot-wake.ts';
import type { BoardBot } from '../ui/src/raisedBy.ts';
import { rewakeEvent } from './telemetry-board.ts';
import { ticketCards } from './planner-glance.ts';
import { notifyEvent, recordEvent } from './ticket-events.ts';
import { allPosts } from './bot-posts.ts';

// Wake until acted. A bot that was woken (HTTP 200) may still never take a turn, so every wake is followed until the bot writes on the board.
// A wake target is recorded in wake_targets: Eric's answer or note on a board item, or a PR the Engineer / QA watchers woke a bot about.
// - Acted means a bot write tied to the target after the last wake: for an item, a reply, review-status or rewritten draft, a raise,
//   clear, supersede or answer on the card (or a follow-up card in the same group), a notify or an `ab say` notification linking it (handledAfter). For a PR, any
//   raise, reply, notify, review-status or clear by that bot that names the PR by card id, group, card_ref, link or pr.
// - Not acted 30 minutes after a wake (REWAKE_AFTER_MS): wake the same bot again through its own webhook, up to 3 retries, 30 minutes apart.
//   Every attempt is a bot_wake_log row (task rewake) and gets one notification for Eric naming the bot, what it was for and the next try in ET.
//   A webhook that refuses still uses up a retry. After the 3rd retry and 30 more quiet minutes, a last notice says the bot never acted.
// - The notification is cleared when the bot acts. Targets and their retries live in wake_targets, so restarts never repeat or lose one.
// - An answer's first re-wake is found here (ask_rewakes keeps the outcome per ask id); watcher wakes register through sendWake.
// - Nothing fires on a closed item (card gone, cleared or superseded; draft comment posted, skipped or done).
// - Never fires from Friday 1 PM to Saturday 9 PM ET; a deadline in that window waits until it ends.
// - Only answers given after the backstop first ran count, so turning it on does not wake bots for old answers.

type Json = Record<string, any>;

export const REWAKE_AFTER_MS = 30 * 60_000;
export const REWAKE_TICK_MS = 60_000;
export const MAX_RETRIES = 3;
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

export type RewakeSend = (payload: RewakePayload | BotRewakePayload) => Promise<boolean>;

export { inShabbos };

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
type Item = { key: string; card?: Json; pr: string | null; strictBot?: boolean };

function itemOf(b: Json, a: Json): Item {
  const key = String(a.item_key);
  const card = key.startsWith('decision:') ? (b.decisions ?? []).find((d: Json) => d?.id === key.slice('decision:'.length)) : undefined;
  return { key, card, pr: prOf(key, a.link, card?.card_ref) };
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

/** Any bot write tied to the item (a card or a PR) after `after` (ISO). One path for answers and PR wakes. */
function handledAfter(db: DatabaseSync, b: Json, a: Json, it: Item, bot: BoardBot, after: string): boolean {
  // A ticket target (ticket:ROWS-n, a board nudge): a write on any of the ticket's cards counts, like one on the card itself.
  const tid = /^ticket:(ROWS-\d+)$/i.exec(it.key)?.[1].toUpperCase();
  const tCards = tid ? new Set(ticketCards(b.decisions ?? [], tid).map((d) => String(d.id))) : new Set<string>();
  const prKeys = it.pr ? [`pr:${it.pr.replace('#', '/')}`, `mypr:${it.pr.replace('#', '/')}`] : [];
  const keys = [it.key, ...prKeys, ...[...tCards].map((id) => `decision:${id}`)];
  if (keys.some((k) => (b.details?.[k]?.thread ?? []).some((t: Json) => t?.from === 'bot' && typeof t.at === 'string' && t.at > after))) return true;
  const m = typeof a.ref === 'string' ? /^([\w.-]+)#(\d+):(.+)$/.exec(a.ref) : null;
  if (m) {
    const d = (b.reviews ?? []).find((r: Json) => r?.repo === m[1] && r?.pr === Number(m[2]));
    const c = d?.comments?.find((x: Json) => x?.id === m[3]);
    if (typeof c?.revision_at === 'string' && c.revision_at > after) return true;
  }
  const cardId = it.key.startsWith('decision:') ? it.key.slice('decision:'.length) : null;
  const group = typeof it.card?.group === 'string' && it.card.group.trim() ? it.card.group : null;
  const decisions: Json[] = b.decisions ?? [];
  const sameGroup = (id: unknown) => !!group && decisions.some((d) => d?.id === id && d.group === group);
  const namesPr = (id: unknown) => !!it.pr && typeof id === 'string' && cardNamesPr(decisions.find((d) => d?.id === id) ?? { id }, it.pr);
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
      case 'clear':
      case 'priority':
      case 'supersede':
        if (cardId && (e.id === cardId || e.by === cardId)) return true;
        if (tCards.has(e.id) || tCards.has(e.by) || (tid && e.op === 'raise' && ticketOf(e, tid))) return true;
        if (e.op === 'raise' && e.id !== cardId && sameGroup(e.id)) return true;
        if (namesPr(e.id) || namesPr(e.by)) return true;
        break;
    }
  }
  // ab say / ab notify by this bot after the wake: counts when it links the item's card, one of the ticket's cards, the target link or the PR.
  for (const n of allPosts(db, { bot, after, kinds: ['notice'] })) {
    if (n.text?.endsWith(NOTICE_TAIL)) continue;
    if (a.link && n.link === a.link) return true;
    if (n.link && (n.link === cardId || tCards.has(n.link))) return true;
    if (it.pr && (prOf(n.link) === it.pr || cardNamesPr({ id: n.link ?? '', group: String(n.text) }, it.pr))) return true;
  }
  return false;
}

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

/** The script's own notice (shown under Grok Bot, never counted as a bot write: every one ends with NOTICE_TAIL). */
const notify = (db: DatabaseSync, text: string, link: string | null, at: string) => {
  const id = Number(db.prepare('INSERT INTO ui_notifications (bot, text, link, created_at) VALUES (?, ?, ?, ?)').run('Grok Bot', clip(text, 800), link, at).lastInsertRowid);
  notifyEvent(db, { id, bot: 'Grok Bot', text: clip(text, 800), link, created_at: at });
  return id;
};

const clearNotice = (db: DatabaseSync, id: number | null, at: string) => {
  if (id != null) db.prepare('UPDATE ui_notifications SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL').run(at, id);
};

const minutes = Math.round(REWAKE_AFTER_MS / 60_000);

export function rewakePayload(bot: BoardBot, item: string, key: string, link: string | null, asks: Json[], reminder = 1): RewakePayload {
  return {
    event: 'ask.rewake',
    to_bot: bot,
    item_key: key,
    item,
    link,
    reminder,
    of: MAX_RETRIES,
    asks: asks.map((a) => ({ id: a.id, at: a.at, text: clip(a.text) })),
    instruction: `Reminder ${reminder} of ${MAX_RETRIES}: Eric answered you on the board and nothing from you is on this item since the last wake. Act on his words, then write on the board (ab reply or ab raise).`,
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
    of: MAX_RETRIES,
    instruction: `Reminder ${reminder} of ${MAX_RETRIES}: you were woken about ${item} and nothing from you is on the board for it since. Act on it, then write on the board (ab reply or ab raise).`,
    read_more: `ab context --bot ${bot}`,
  };
}

type Target = { key: string; kind: 'ask' | 'pr'; bot: BoardBot; item_key: string; pr: string | null; label: string; link: string | null; ask_ids: string; woken_at: string; retries: number; notification_id: number | null };

/** The PR target as an item: the bot's own write must name the PR. */
const prItem = (t: Target): Item => ({ key: t.item_key, pr: t.pr, strictBot: true });

/** Sends reminder number `n` for the target, logs it, tells Eric once (replacing the notice for the miss before), and restarts the 30 minute clock. */
async function attempt(db: DatabaseSync, b: Json, now: Date, send: RewakeSend, t: Target, n: number): Promise<boolean> {
  const at = now.toISOString();
  const asks: Json[] = t.kind === 'ask' ? (b.asks ?? []).filter((a: Json) => (JSON.parse(t.ask_ids) as string[]).includes(a?.id)) : [];
  const payload = t.kind === 'ask' && asks.length ? rewakePayload(t.bot, t.label, t.item_key, t.link, asks, n) : botRewakePayload(t.bot, t.label, t.item_key, t.link, n);
  const ok = await sendWake<RewakePayload | BotRewakePayload>({
    db, send, payload, task: 'rewake', bot: t.bot.toLowerCase(), at, refs: [t.kind === 'pr' ? t.pr! : t.item_key, `reminder ${n}`],
    okLine: `rewake: woke ${t.bot} again on ${t.label} (reminder ${n} of ${MAX_RETRIES})`,
    failLine: `rewake: ${t.bot}'s webhook did not accept reminder ${n} of ${MAX_RETRIES} on ${t.label}`,
  });
  const next = n < MAX_RETRIES ? `Next retry about ${etTime(afterShabbos(new Date(now.getTime() + REWAKE_AFTER_MS)))}.` : 'Last try.';
  const said = asks.length ? ` (you said "${clip(asks.map((a) => a.text).join(' / '), 200)}")` : '';
  const what = `${t.label}${said}`;
  const text = ok
    ? `${t.bot} did not act ${minutes} minutes after its last wake. Woke it again on ${what}: reminder ${n} of ${MAX_RETRIES}. ${next} Nothing needed from you. ${NOTICE_TAIL}`
    : `${t.bot}'s webhook did not accept reminder ${n} of ${MAX_RETRIES} on ${what}. ${next} Nothing needed from you. ${NOTICE_TAIL}`;
  clearNotice(db, t.notification_id, at);
  const noteId = notify(db, text, t.link, at);
  db.prepare('UPDATE wake_targets SET retries = ?, woken_at = ?, notification_id = ?, updated_at = ? WHERE key = ?').run(n, at, noteId, at, t.key);
  rewakeEvent(ok ? 'woken' : 'wake-refused', { askId: t.key, bot: t.bot, itemKey: t.item_key, link: t.link, attempts: n, at });
  return ok;
}

/** Ends a target: its notice is cleared (the bot acted or the item closed) or replaced by the last notice (gave up). */
function endTarget(db: DatabaseSync, t: Target, state: 'acted' | 'closed' | 'gave-up', at: string) {
  db.prepare('UPDATE wake_targets SET state = ?, updated_at = ? WHERE key = ?').run(state, at, t.key);
  if (state === 'acted') recordEvent(db, { ticket: [t.item_key, t.label, t.link], bot: t.bot, kind: 'bot.acted', at, detail: { item: t.item_key }, source_key: `acted:${t.key}:${at}` });
  if (state !== 'gave-up') clearNotice(db, t.notification_id, at);
  if (t.kind === 'ask') for (const id of JSON.parse(t.ask_ids) as string[]) db.prepare("UPDATE ask_rewakes SET state = 'woken-answered', updated_at = ? WHERE ask_id = ? AND state = 'woken'").run(at, id);
  rewakeEvent(state === 'gave-up' ? 'failed' : 'woken-answered', { askId: t.key, bot: t.bot, itemKey: t.item_key, at });
}

/** Follows every waiting target: stop when the bot acted, wake again after 30 quiet minutes, give up after the 3rd retry. Never in Shabbos. */
async function runRetries(db: DatabaseSync, now: Date, send: RewakeSend, b: Json): Promise<void> {
  const at = now.toISOString();
  for (const t of db.prepare("SELECT key, kind, bot, item_key, pr, label, link, ask_ids, woken_at, retries, notification_id FROM wake_targets WHERE state = 'waiting' ORDER BY rowid").all() as Target[]) {
    let acted: boolean;
    if (t.kind === 'ask') {
      const ids = JSON.parse(t.ask_ids) as string[];
      // A wake about an item with no ask of his (a product reply): the item itself is the target.
      const a = ids.length ? (b.asks ?? []).find((x: Json) => ids.includes(x?.id)) : { item_key: t.item_key, link: t.link };
      const it = a && itemOf(b, a);
      acted = !a || handledAfter(db, b, a, it!, t.bot, t.woken_at) || isClosed(db, b, a, it!);
    } else acted = handledAfter(db, b, { link: t.link }, prItem(t), t.bot, t.woken_at);
    if (acted) { endTarget(db, t, 'acted', at); continue; }
    if (inShabbos(now) || now.getTime() - Date.parse(t.woken_at) < REWAKE_AFTER_MS) continue;
    if (t.retries >= MAX_RETRIES) {
      clearNotice(db, t.notification_id, at);
      notify(db, `${t.bot} never acted on ${t.label} after ${MAX_RETRIES} reminders. You may want to message it directly. ${NOTICE_TAIL}`, t.link, at);
      endTarget(db, t, 'gave-up', at);
      continue;
    }
    await attempt(db, b, now, send, t, t.retries + 1);
  }
}

/** One pass. Returns the ask ids re-woken for the first time now. Safe to run any number of times and after restarts. */
export async function runRewakes(db: DatabaseSync, now: Date, send: RewakeSend): Promise<string[]> {
  const at = now.toISOString();
  const start = since(db, now);
  const b = boardDoc(db);
  const cards: Json[] = b.decisions ?? [];
  const done = new Map((db.prepare('SELECT ask_id, state FROM ask_rewakes').all() as Json[]).map((r) => [r.ask_id, r]));

  const due = new Map<string, { bot: BoardBot; it: Item; asks: Json[] }>();
  for (const a of (b.asks ?? []) as Json[]) {
    if (!counts(a) || a.at < start) continue;
    if (done.has(a.id)) continue;
    if (now.getTime() - Date.parse(a.at) < REWAKE_AFTER_MS) continue;
    const bot: BoardBot = askTarget(a, cards, b.details) ?? 'Grok Bot';
    const it = itemOf(b, a);
    if (handledAfter(db, b, a, it, bot, a.at)) { final(db, a.id, bot, it.key, 'handled', at); continue; }
    if (isClosed(db, b, a, it)) { final(db, a.id, bot, it.key, 'closed', at); continue; }
    if (inShabbos(now)) continue;
    const k = `${bot}\u0000${it.key}`;
    const g = due.get(k) ?? { bot, it, asks: [] };
    g.asks.push(a);
    due.set(k, g);
  }

  const woken: string[] = [];
  for (const { bot, it, asks } of due.values()) {
    const first = asks[0];
    const link = typeof first.link === 'string' ? first.link : typeof it.card?.card_ref === 'string' ? it.card.card_ref : null;
    const target: WakeTarget = { kind: 'ask', bot, item_key: it.key, label: clip(first.label || it.key, 120), link, ask_ids: asks.map((a) => a.id) };
    // The first wake was his answer itself (sent from the board); this is reminder 1.
    recordWakeTarget(db, target, first.at);
    const row = db.prepare('SELECT key, kind, bot, item_key, pr, label, link, ask_ids, woken_at, retries, notification_id FROM wake_targets WHERE key = ?').get(`ask:${bot}:${it.key}`) as Target;
    await attempt(db, b, now, send, row, 1);
    for (const a of asks) {
      db.prepare("INSERT INTO ask_rewakes (ask_id, bot, item_key, state, attempts, woken_at, updated_at) VALUES (?, ?, ?, 'woken', 1, ?, ?) ON CONFLICT(ask_id) DO UPDATE SET state = 'woken', attempts = 1, woken_at = excluded.woken_at, updated_at = excluded.updated_at")
        .run(a.id, bot, it.key, at, at);
      woken.push(a.id);
    }
  }
  await runRetries(db, now, send, boardDoc(db));
  return woken;
}

/** Sends through the bot's own webhook; Grok Bot uses its board webhook. Never logs a URL or secret. */
export function makeRewakeSend(db: DatabaseSync, opts: DeliverOpts = {}): RewakeSend {
  return async (p) => (await deliverToBot(db, p, { ...opts, allowDefaultFor: 'Grok Bot' })) === 'delivered';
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
    } finally {
      running = false;
    }
  };
  const t = setInterval(tick, everyMs);
  t.unref?.();
  void tick();
  return () => clearInterval(t);
}
