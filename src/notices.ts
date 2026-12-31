import type { DatabaseSync } from 'node:sqlite';
import { notifyEvent } from './ticket-events.ts';
import { prOfRef, recordActivity, type ActivityCategory } from './activity.ts';
import { feedHeadOf } from './pr-note.ts';
import { attentionEvent } from './attention-telemetry.ts';
import { cardIdsIn } from './notice-card-ids.ts';
import { splitBoard } from './board-view.ts';
import { cardPr, hydrateRows } from './review-rows.ts';
import { cardIsAboutPr, prRefOf, type PrRef } from '../ui/src/prLink.ts';
import { markMergeOnly } from './merge-only-cards.ts';
import { markBaseGated } from './base-gate.ts';
import { repeatFail } from './qa-repeat-fail.ts';

/**
 * Notification gate (src/notices.ts postNotice). A bot statement (ab say / ab notify) reaches Eric as a NOTIFICATION by one of two paths;
 * otherwise it is written to the activity log only:
 *   (a) it answers one of Eric's own board questions: --answers <ask id>, or his open free-text question on the --ref item
 *       (spec sec. 4, Dec 10 2026; eligibleAsk below);
 *   (b) the bot states Eric authorized the notification outside the board (chat, voice call, group chat): --eric-said "<what Eric said, where/when>"
 *       (NoticeIn.ericSaid; Eric, Dec 23 2026). Add --ref <card id> so the notification points at that card. No tokens or authorization log.
 *   (c) neither: activity log only (reason no_question and the like), never shown to Eric.
 * Example (b): ab notify --bot "dr eggbot" --text "A new card is up for your decision: the retry copy on #2400." --ref engineer-pr-2400-retry-copy --eric-said "Eric asked on the Dec 23 voice call to notify him when a new card is up"
 */
// Notifications are only answers to an informational question Eric asked (spec sec. 4, Dec 10 2026). postNotice is the one runtime
// writer of ui_notifications and enforces that mechanically: a notice is created only when it is linked to one of his own asks on the
// board (free-text kinds below) that no other notification answered yet. Anything else (script notices, CI progress, "QA reviewed",
// "Engineer pushed", "about to raise a card", reminders, refusals) is written to the activity log instead, never shown as a notification.

export type NoticeIn = {
  bot: string; text: string; link?: string | null; title?: string | null; next_update?: string | null; at?: string;
  /** The ask id (board asks[].id) this answers. Without it, an eligible ask on `itemKey` (or the link's item) is found automatically. */
  answers?: string | null;
  /** The wake item key the notice is about, for ask lookup and the activity row. */
  itemKey?: string | null;
  /** Activity-log kind and category when it is not a notification. */
  kind?: string;
  category?: ActivityCategory;
  /** Eric authorized this notification from outside the board (--eric-said "..."): it becomes a notification even without an eligible ask (Eric, Dec 23 2026). */
  ericSaid?: string | null;
  /** A bot's own status line (ab say): a repeat of its line on the same item and head within SAY_DEDUPE_MS is dropped (repeatedStatement), and so is a second line about the same dev-merge push on the same PR (repeatedPush), and the same line again on the same PR and head under another ref, or about another failed check of that head with only the check / run label changed (repeatedCheckStatement, DE-72). */
  dedupe?: boolean;
};

export type NoticeOut =
  | { channel: 'notification'; id: number; created_at: string; ask_id: string | null }
  | { channel: 'activity'; id: null; activity_id: number | null; created_at: string; reason: string; duplicate_of?: number };

/** Ask kinds that are Eric's own words (a free-text question or note), so a notification may answer them. */
export const QUESTION_ASK_KINDS = new Set(['custom', 'note']);
const ASK_WINDOW_MS = 7 * 86400_000;

type Ask = { id: string; item_key: string; at: string; kind?: string; to_bot?: string; text?: string };

function readBoard(db: DatabaseSync): Record<string, any> {
  try {
    const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    const b = row ? JSON.parse(row.json) : {};
    return b && typeof b === 'object' ? b : {};
  } catch { return {}; }
}
function boardAsks(db: DatabaseSync): Ask[] {
  const b = readBoard(db);
  return Array.isArray(b.asks) ? b.asks : [];
}

// "Raised Slack draft card engineer-pr-2328-ask-noah-…" on --ref decision:<card with his open question> became a notification (Eric, dr eggbot chat,
// Dec 12 2026 9:23 PM ET: "notification about a card"). The card is already on his board; a line announcing it is activity, never a notification.
const ANNOUNCES_CARD = /\b(?:raised|raising|opened|opening|filed|filing|created|creating|posted|posting|(?:about|going) to (?:raise|open|file|create|post)|will (?:raise|open|file|create|post))\b[^.!?\n]{0,160}?\bcards?\b/i;

/**
 * True when the text announces a card (raised / opened / filed / created / posted … card) or names an open board card other than the one(s) it answers
 * on (selfKeys: decision:<id> item keys). An answer that only names its own card is not an announcement.
 */
export function announcesCard(db: DatabaseSync, text: string | null | undefined, selfKeys: Iterable<string>): boolean {
  const t = String(text ?? '');
  if (!t.trim()) return false;
  if (ANNOUNCES_CARD.test(t)) return true;
  const ids = cardIdsIn(t);
  if (!ids.length) return false;
  const self = new Set([...selfKeys].filter((k) => k?.startsWith('decision:')).map((k) => k.slice('decision:'.length).toLowerCase()));
  const b = readBoard(db);
  let open: Set<string>;
  try { open = new Set([...splitBoard({ decisions: [], asks: [], details: {}, ...b }).openIds].map((x) => x.toLowerCase())); } catch { return false; }
  return ids.some((id) => open.has(id) && !self.has(id));
}
function archivedAsk(db: DatabaseSync, id: string): Ask | null {
  try { const r = db.prepare('SELECT json FROM archive_asks WHERE ask_id = ?').get(id) as { json: string } | undefined; return r ? JSON.parse(r.json) : null; } catch { return null; }
}
const linked = (db: DatabaseSync, askId: string): boolean => !!db.prepare('SELECT 1 FROM notification_origins WHERE ask_id = ?').get(askId);

/** Item keys a notice's link can name: the key itself, decision:<card id>, or the pr:/mypr: keys of a PR link. */
export function itemKeysOf(link: string | null | undefined, itemKey?: string | null): string[] {
  const out = new Set<string>();
  if (itemKey) out.add(itemKey);
  if (link) {
    if (/^[a-z]+:/.test(link) && !/^https?:/.test(link)) out.add(link);
    else if (!/^https?:/.test(link)) out.add(`decision:${link}`);
    const pr = /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/.exec(link) ?? /^(?:pr|mypr|prc|chk):([\w.-]+)\/(\d+)/.exec(link);
    if (pr) { out.add(`pr:${pr[1]}/${pr[2]}`); out.add(`mypr:${pr[1]}/${pr[2]}`); }
  }
  return [...out];
}

/** Path (a) of the notification gate: the ask this notice may answer, or the reason none qualifies (e.g. no_question). A no_question result still
 * becomes a notification when the caller passes ericSaid (path b). Pure over the db; the ask must be Eric's own question and not answered by a notification yet.
 * With text, a found ask is still refused as card_announcement when announcesCard says the text announces a card on that item.
 * Other reasons: unknown_ask, ask_not_a_question, ask_already_answered (with `answers`), no_question (without it).
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { eligibleAsk } from './notices.ts'
 * const db = open(':memory:')
 * assert.deepEqual(eligibleAsk(db, { bot: 'Engineer', answers: 'd1:answer', link: null, itemKey: null }), { reason: 'unknown_ask' })
 * assert.deepEqual(eligibleAsk(db, { bot: 'Engineer', link: 'pr:widgets/7', itemKey: null, at: '2026-12-01T00:00:00Z' }), { reason: 'no_question' })
 * ```
 */
export function eligibleAsk(db: DatabaseSync, n: Pick<NoticeIn, 'bot' | 'answers' | 'link' | 'itemKey' | 'at'> & { text?: string | null }): { ask: Ask } | { reason: string } {
  const e = askFor(db, n);
  if ('ask' in e && n.text != null && announcesCard(db, n.text, [...itemKeysOf(n.link, n.itemKey), e.ask.item_key])) return { reason: 'card_announcement' };
  return e;
}

function askFor(db: DatabaseSync, n: Pick<NoticeIn, 'bot' | 'answers' | 'link' | 'itemKey' | 'at'>): { ask: Ask } | { reason: string } {
  const now = Date.parse(n.at ?? '') || Date.now();
  const ok = (a: Ask | null | undefined): a is Ask => !!a && QUESTION_ASK_KINDS.has(String(a.kind)) && (!a.to_bot || a.to_bot === n.bot);
  if (n.answers) {
    const a = boardAsks(db).find((x) => x?.id === n.answers) ?? archivedAsk(db, n.answers);
    if (!a) return { reason: 'unknown_ask' };
    if (!ok(a)) return { reason: 'ask_not_a_question' };
    if (linked(db, a.id)) return { reason: 'ask_already_answered' };
    return { ask: a };
  }
  const keys = new Set(itemKeysOf(n.link, n.itemKey));
  if (!keys.size) return { reason: 'no_question' };
  const hit = boardAsks(db).filter((a) => keys.has(a?.item_key) && ok(a) && now - Date.parse(a.at) < ASK_WINDOW_MS && Date.parse(a.at) <= now && !linked(db, a.id))
    .sort((x, y) => y.at.localeCompare(x.at))[0];
  return hit ? { ask: hit } : { reason: 'no_question' };
}

/**
 * The one runtime writer of ui_notifications. Paths (see the gate docblock at the top of this file): (a) an eligible ask -> notification with its
 * origin row; (b) no eligible ask but ericSaid -> notification without an origin row; (c) otherwise -> activity log. Callers validate and own any transaction.
 * In path (c) with n.dedupe (and no n.answers), a statement repeatedStatement matches (this bot, same item / PR / feed head), or repeatedPush
 * matches (this bot, same PR, the same dev-merge / conflict push under another ref), or repeatedCheckStatement matches (this bot, same PR and
 * head: an identical text under any ref, or a failed-check line equal after normalizeCheckLabels), writes nothing and returns
 * reason "duplicate" with duplicate_of (ab say still writes its completion record for the ref). Before any path, with n.dedupe (and no answers or ericSaid), a QA FAIL re-review repeating QA's previous FAIL
 * on the PR (src/qa-repeat-fail.ts: same pending drafts, no new finding) writes one qa.repeat_fail_suppressed activity row and returns reason
 * "repeat_fail" with duplicate_of. A notification's PR link is stored resolved to the PR's open card. Emits notify / attention telemetry.
 * @no-example writes ui_notifications or activity_log and emits telemetry, covered by test/notices.test.ts
 */
export function postNotice(db: DatabaseSync, n: NoticeIn): NoticeOut {
  const created_at = n.at ?? new Date().toISOString();
  // A QA FAIL re-review that repeats its previous FAIL on the PR (same pending drafts, no new finding; src/qa-repeat-fail.ts) is dropped on every path:
  // one activity row records the suppression, nothing reaches Eric. A line Eric asked for (--answers, --eric-said) is never checked.
  const statedKey = n.itemKey ?? (n.link && !/^https?:/.test(n.link) ? n.link : null);
  const qaFail = n.dedupe && !n.answers && !n.ericSaid?.trim() ? repeatFail(db, { bot: n.bot, pr: prOfRef(statedKey, n.link, n.text), text: n.text }) : null;
  if (qaFail?.repeatOf != null) {
    const activity_id = recordActivity(db, { kind: 'qa.repeat_fail_suppressed', category: 'qa_review', bot: n.bot, itemKey: statedKey, pr: prOfRef(statedKey, n.link, n.text), text: n.text,
      data: { duplicate_of: qaFail.repeatOf, qa_fail_drafts: qaFail.snapshot, ...(n.link ? { link: n.link } : {}) }, at: created_at, suppressed: 'repeat_fail' });
    return { channel: 'activity', id: null, activity_id, created_at, reason: 'repeat_fail', duplicate_of: qaFail.repeatOf };
  }
  const failData = qaFail ? { qa_fail_drafts: qaFail.snapshot } : {};
  const e = eligibleAsk(db, { ...n, at: created_at });
  // The gate and the activity row see the link as given; a notification stores a PR ref resolved to its open card, so the feed links the card.
  const link = 'reason' in e && !n.ericSaid?.trim() ? n.link ?? null : resolveNoticeLink(db, n.link);
  // Eric, Dec 23 2026: a bot may also post a notification when it states Eric authorized it (from anywhere outside the board).
  if ('reason' in e && n.ericSaid?.trim()) {
    const id = Number(db.prepare('INSERT INTO ui_notifications (bot, text, next_update, link, title, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(n.bot, n.text, n.next_update ?? null, link, n.title ?? null, created_at).lastInsertRowid);
    notifyEvent(db, { id, bot: n.bot, text: n.text, link, created_at });
    return { channel: 'notification', id, created_at, ask_id: null };
  }
  if ('reason' in e) {
    const itemKey = n.itemKey ?? (link && !/^https?:/.test(link) ? link : null);
    const pr = prOfRef(itemKey, link, n.text);
    const head = n.dedupe && pr ? feedHeadOf(db, `ROWSHR/${pr.split('#')[0]}`, Number(pr.split('#')[1])) : null;
    const first = n.dedupe && !n.answers ? repeatedStatement(db, { bot: n.bot, itemKey, pr, head, at: created_at }) ?? repeatedPush(db, { bot: n.bot, itemKey, pr, head, text: n.text, at: created_at })
      ?? repeatedCheckStatement(db, { bot: n.bot, itemKey, pr, head, text: n.text, at: created_at }) : null;
    if (first !== null) return { channel: 'activity', id: null, activity_id: first, created_at, reason: 'duplicate', duplicate_of: first };
    const activity_id = recordActivity(db, { kind: n.kind ?? 'bot.statement', category: n.category, bot: n.bot, itemKey, text: n.text, data: { ...(link ? { link } : {}), ...(n.title ? { title: n.title } : {}), ...(n.next_update ? { next_update: n.next_update } : {}), ...(head ? { head } : {}), ...failData }, at: created_at, suppressed: e.reason });
    return { channel: 'activity', id: null, activity_id, created_at, reason: e.reason };
  }
  const id = Number(db.prepare('INSERT INTO ui_notifications (bot, text, next_update, link, title, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(n.bot, n.text, n.next_update ?? null, link, n.title ?? null, created_at).lastInsertRowid);
  // A FAIL statement that became a notification keeps its drafts snapshot too, so a later repeat of it is recognized.
  if (qaFail) recordActivity(db, { kind: 'qa.fail_statement', category: 'qa_review', bot: n.bot, itemKey: statedKey, pr: prOfRef(statedKey, n.link, n.text), data: { notification_id: id, ...failData }, at: created_at });
  db.prepare('INSERT INTO notification_origins (notification_id, ask_id, item_key, category, created_at) VALUES (?, ?, ?, ?, ?)').run(id, e.ask.id, e.ask.item_key, 'answer', created_at);
  notifyEvent(db, { id, bot: n.bot, text: n.text, link, created_at });
  attentionEvent('notice.delivered', { bot: n.bot, refs: [e.ask.item_key, link], at: created_at, uid: `notice:${id}:delivered`, meta: { notification_id: id, ask_id: e.ask.id, item_key: e.ask.item_key, category: 'answer', ask_age_ms: Date.parse(created_at) - Date.parse(e.ask.at) }, metrics: { text_chars: n.text.length } });
  return { channel: 'notification', id, created_at, ask_id: e.ask.id };
}

/** How long a bot's status line on one item and head counts as already said (card eggbot-bots-say-dedupe). */
export const SAY_DEDUPE_MS = 5 * 60_000;

/**
 * Keep only the first line (Eric, Dec 17 2026 10:19 AM ET, card eggbot-bots-say-dedupe: "Yes, keep only the first line"): Engineer wrote the same status
 * line 2-3 times for one push. The id of this bot's own activity line on the same item (its key, else its PR) and head (the feed's head SHA, when known)
 * from the last SAY_DEDUPE_MS, or null. A wake on that item since the first line makes the new line its proof, so it is kept.
 */
function repeatedStatement(db: DatabaseSync, s: { bot: string; itemKey: string | null; pr: string | null; head: string | null; at: string }): number | null {
  if (!s.itemKey && !s.pr) return null;
  const since = new Date(Date.parse(s.at) - SAY_DEDUPE_MS).toISOString();
  const row = db.prepare(`SELECT id, at FROM activity_log WHERE kind = 'bot.statement' AND source = 'bot' AND bot = ? AND at >= ? AND at <= ?
    AND ${s.itemKey ? 'item_key = ?' : 'item_key IS NULL AND pr = ?'} AND json_extract(data, '$.head') IS ? ORDER BY id LIMIT 1`)
    .get(s.bot, since, s.at, s.itemKey ?? s.pr, s.head) as { id: number; at: string } | undefined;
  if (!row) return null;
  const woken = db.prepare('SELECT 1 FROM wake_targets WHERE lower(bot) = lower(?) AND (item_key = ? OR pr = ?) AND woken_at > ? LIMIT 1').get(s.bot, s.itemKey ?? '', s.pr ?? '', row.at);
  return woken ? null : row.id;
}

// Engineer closes a dev-merge push twice, once on the conflict blocker (blk:...:conflict) and once on the Claude Code completion (claude:<id>),
// seconds apart: #2024 activities 4584/4585 (same text), #2361 4428/4429 (different wording). Only a statement about a dev merge or conflict
// resolution that names a push counts. A CI-result statement ("[#2750] CI is green at 886e78a after the dev merge.", activity 4590; "CI is green on
// [#2361] at b63068f", 4439) is a later, different statement. A push statement that adds "Pint, PHPStan and the affected tests passed" (4584) or
// "local CI passed, pushed" (4428, 4470) is still a push statement, so only a text that leads with the CI outcome is excluded.
const PUSH_MERGE = /\bmerg(?:e|ed|ing)\b|\bconflicts?\b/i;
const PUSHED = /\bpush(?:ed|ing)?\b/i;
const CI_RESULT = /^\s*(?:\[[^\]]*\](?:\([^)]*\))?[\s:,-]*)?(?:(?:the\s+)?(?:ci|checks?|all checks)\b[^.;\n]{0,30}?\b(?:green|red|pass(?:es|ed|ing)?|fail(?:s|ed|ing)?)\b|all green\b|pr\s+\S+\s+(?:ci\s+)?is\s+(?:green|red)\b)/i;
const isPushNotice = (t: string): boolean => PUSH_MERGE.test(t) && (PUSHED.test(t) || !!pushedSha(t)) && !CI_RESULT.test(t);
// "Resolved [#2361](...) dev merge conflict at 71fd66ebef under standing OK." (activity 4471) names the resulting commit without "pushed": a sha
// later in the same sentence as "resolved ... conflict" (a "." inside a URL or file name does not end the sentence).
const RESOLVED_CONFLICT_SHA = /\bresolv(?:ed|ing)\b(?:[^.\n]|\.(?=\S))*?\bconflicts?\b(?:[^.\n]|\.(?=\S))*?`?\b(?=[a-f]*\d)([0-9a-f]{7,40})\b/i;
/** The commit a push statement names: the sha right after "pushed", else one in parentheses ("into #2361 (b63068f0)"), else one after "resolved ... conflict" in the same sentence, else null. */
function pushedSha(t: string): string | null {
  const m = /\bpushed\s+`?([0-9a-f]{7,40})\b/i.exec(t) ?? /\(`?([0-9a-f]{7,40})`?\)/i.exec(t) ?? RESOLVED_CONFLICT_SHA.exec(t);
  return m ? m[1].toLowerCase() : null;
}
const prNumberOf = (pr: string | null, text: string): string | null => (pr ? pr.split('#')[1] : null) ?? /#(\d{2,6})\b/.exec(text)?.[1] ?? null;
const sameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

/**
 * The id of this bot's earlier line, from the last SAY_DEDUPE_MS, about the same dev-merge / conflict push on the same PR (by number when one
 * side has no repo), or null. Both texts must be push statements (merge or conflict, a push, not a CI-result line); the same push is the same
 * pushed sha (prefix match), or, when either text names none, the same recorded head. Unlike repeatedStatement, a wake does not keep the new
 * line: the wakes behind both says (conflict, Claude Code completion) came before the first one, a re-wake retry can bump woken_at in the
 * seconds between them, and a second report of the same pushed commit carries no new fact either way.
 */
function repeatedPush(db: DatabaseSync, s: { bot: string; itemKey: string | null; pr: string | null; head: string | null; text: string; at: string }): number | null {
  if (!isPushNotice(s.text)) return null;
  const num = prNumberOf(s.pr, s.text);
  if (!num) return null;
  const sha = pushedSha(s.text);
  const since = new Date(Date.parse(s.at) - SAY_DEDUPE_MS).toISOString();
  const rows = db.prepare(`SELECT id, at, pr, text, json_extract(data, '$.head') AS head FROM activity_log WHERE kind = 'bot.statement' AND source = 'bot' AND bot = ? AND at >= ? AND at <= ? ORDER BY id`)
    .all(s.bot, since, s.at) as { id: number; at: string; pr: string | null; text: string | null; head: string | null }[];
  for (const r of rows) {
    const t = String(r.text ?? '');
    if (!isPushNotice(t) || prNumberOf(r.pr, t) !== num) continue;
    if (s.pr && r.pr && s.pr.toLowerCase() !== r.pr.toLowerCase()) continue;
    const rSha = pushedSha(t);
    const head = s.head ?? (r.pr ? feedHeadOf(db, `ROWSHR/${r.pr.split('#')[0]}`, Number(num)) : null);
    const same = sha && rSha ? sameSha(sha, rSha) : !!head && !!r.head && sameSha(head.toLowerCase(), r.head.toLowerCase());
    if (same) return r.id;
  }
  return null;
}

// DE-72: one wake carried several failed checks of one PR head and Engineer said the same thing once per check, seconds apart: rows-backend#2027
// activities 5334-5337 (identical texts on chk:...Run 1, Run 2, Run 10, test), #2104 5284/5285 and 5288-5291 (differing only by "Run 10" / "Run 9",
// on chk: refs and decision:...-blk-failed-check-...-run-<N>-<sha> cards), and #2104 5294/5295 (identical "Pushed 978e5ef" on claude:<id> and chk:).
/**
 * A ref about a failed check: chk:<repo>/<n>:<check>, ci:<repo>/<n>:<check>, a failed_check blocker key, or a decision on a failed-check blocker card.
 *
 * @example
 * ```ts
 * import { isFailedCheckRef } from './notices.ts'
 * assert.equal(isFailedCheckRef('chk:rows-backend/2104:Flaky%20Test%20Check%20%28Run%209%29'), true)
 * assert.equal(isFailedCheckRef('decision:engineer-prc-2104-blk-failed-check-flaky-test-check-run-9-5ae3bf1'), true)
 * assert.equal(isFailedCheckRef('claude:0a1c8067'), false)
 * ```
 */
export const isFailedCheckRef = (key: string | null | undefined): boolean =>
  !!key && (/^(?:chk|ci):/i.test(key) || /^blk:[^:]+:failed_check:/i.test(key) || /^(?:decision:)?[\w-]*-blk-failed-check-/i.test(key));
/** The check name a chk: / ci: ref names (decoded), else null. */
function checkNameOf(key: string | null | undefined): string | null {
  const m = /^(?:chk|ci):[^:]+:(.+)$/i.exec(String(key ?? ''));
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * A statement's text with its check and run labels taken out, so the same statement about two failed checks of one head compares equal:
 * the given check names (from the chk: / ci: refs) become <check>, "Run 10" / "run-9" become "Run N", whitespace is collapsed.
 *
 * @example
 * ```ts
 * import { normalizeCheckLabels } from './notices.ts'
 * assert.equal(normalizeCheckLabels('Run 10 on #2104 has 2 real failures.'), normalizeCheckLabels('Run 9 on #2104 has 2 real failures.'))
 * assert.equal(normalizeCheckLabels('lint fails on #7.', ['lint']), normalizeCheckLabels('phpstan fails on #7.', ['phpstan']))
 * assert.notEqual(normalizeCheckLabels('Run 9 has 2 failures.'), normalizeCheckLabels('Run 9 has 3 failures.'))
 * ```
 */
export function normalizeCheckLabels(text: string, checks: (string | null | undefined)[] = []): string {
  let t = String(text ?? '');
  for (const c of [...new Set(checks.filter((x): x is string => !!x && x.trim().length > 0))].sort((a, b) => b.length - a.length)) {
    t = t.replace(new RegExp('(^|[^\\w])' + escapeRe(c) + '(?![\\w])', 'gi'), '$1<check>');
  }
  return t.replace(/\b(run)([\s#-]*)\d+\b/gi, 'Run N').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * The id of this bot's earlier line, from the last SAY_DEDUPE_MS, on the same PR at the same recorded head that this line repeats, or null:
 * the texts are identical (any refs; when the feed knows no head for either, identical texts on the same PR still match), or this line is about
 * a failed check (isFailedCheckRef) and both texts are the same after normalizeCheckLabels. One statement covers every failed check of a PR head.
 * As in repeatedStatement, a wake on this line's own item since the earlier line makes it that wake's proof, so it is kept (the DE-72 wake
 * carried all the checks before the first line).
 */
function repeatedCheckStatement(db: DatabaseSync, s: { bot: string; itemKey: string | null; pr: string | null; head: string | null; text: string; at: string }): number | null {
  if (!s.pr) return null;
  const since = new Date(Date.parse(s.at) - SAY_DEDUPE_MS).toISOString();
  const rows = db.prepare(`SELECT id, at, item_key, text, json_extract(data, '$.head') AS head FROM activity_log WHERE kind = 'bot.statement' AND source = 'bot' AND bot = ? AND lower(pr) = lower(?) AND at >= ? AND at <= ? ORDER BY id`)
    .all(s.bot, s.pr, since, s.at) as { id: number; at: string; item_key: string | null; text: string | null; head: string | null }[];
  const aboutCheck = isFailedCheckRef(s.itemKey);
  const wokenSince = (at: string) => !!s.itemKey && !!db.prepare('SELECT 1 FROM wake_targets WHERE lower(bot) = lower(?) AND item_key = ? AND woken_at > ? LIMIT 1').get(s.bot, s.itemKey, at);
  for (const r of rows) {
    const t = String(r.text ?? '');
    const sameHead = s.head && r.head ? sameSha(s.head.toLowerCase(), r.head.toLowerCase()) : !s.head && !r.head;
    if (!sameHead) continue;
    const names = [checkNameOf(s.itemKey), checkNameOf(r.item_key)];
    const same = t.trim() === s.text.trim() || (aboutCheck && !!s.head && normalizeCheckLabels(t, names) === normalizeCheckLabels(s.text, names));
    if (same && !wokenSince(r.at)) return r.id;
  }
  return null;
}

/** Sets cleared_at = at on uncleared ui_notifications rows: every one for "all", else the given id(s); null is a no-op. Records the dismissal (individual or bulk). */
export function clearNotices(db: DatabaseSync, target: number | null | readonly number[] | 'all', at: string, o: { by?: 'eric' | 'bot' | 'script' } = {}): void {
  if (target === null) return;
  const ids = target === 'all'
    ? (db.prepare('SELECT id FROM ui_notifications WHERE cleared_at IS NULL').all() as { id: number }[]).map((r) => r.id)
    : [...new Set(typeof target === 'number' ? [target] : target)];
  if (!ids.length) return;
  const rows = db.prepare(`SELECT n.id, n.bot, n.created_at, o.ask_id, o.item_key FROM ui_notifications n LEFT JOIN notification_origins o ON o.notification_id = n.id WHERE n.cleared_at IS NULL AND n.id IN (${ids.map(() => '?').join(',')})`).all(...ids) as { id: number; bot: string; created_at: string; ask_id: string | null; item_key: string | null }[];
  const stmt = db.prepare('UPDATE ui_notifications SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL');
  for (const r of rows) stmt.run(at, r.id);
  if (!rows.length) return;
  const opened = (k: string | null) => { if (!k) return null; try { const r = db.prepare('SELECT read_at FROM ui_item_read WHERE item_key = ?').get(k) as { read_at: string } | undefined; return r ? r.read_at <= at : false; } catch { return null; } };
  const bulk = target === 'all' || rows.length > 1;
  const bots: Record<string, number> = {};
  for (const r of rows) bots[r.bot] = (bots[r.bot] ?? 0) + 1;
  attentionEvent('notice.dismissed', {
    at, outcome: bulk ? 'bulk' : 'individual', uid: `notice-dismiss:${rows.map((r) => r.id).join(',').slice(0, 200)}:${at}`,
    meta: { by: o.by ?? 'eric', bulk, ids: rows.map((r) => r.id).slice(0, 200), bots, ask_ids: rows.map((r) => r.ask_id).filter(Boolean).slice(0, 50), item_opened_before: rows.map((r) => opened(r.item_key)).slice(0, 200) },
    metrics: { count: rows.length, max_age_ms: Math.max(...rows.map((r) => Date.parse(at) - Date.parse(r.created_at))), min_age_ms: Math.min(...rows.map((r) => Date.parse(at) - Date.parse(r.created_at))) },
  });
}

/** Every script notice ends with this, so it is never counted as a bot post. */
export const NOTICE_TAIL = '(This action was performed via scheduled script, not a bot.)';

/**
 * postNotice (text cut to 800 chars), unless a notice (live or archived) or activity row starting with `once.prefix` was created within `once.withinMs`: then nothing is written and null comes back.
 * @no-example writes through postNotice
 */
export function postNoticeOnce(db: DatabaseSync, n: NoticeIn, once: { prefix: string; withinMs: number }): NoticeOut | null {
  const now = n.at ? new Date(n.at) : new Date();
  const since = new Date(now.getTime() - once.withinMs).toISOString();
  const like = once.prefix.replace(/[\\%_]/g, '\\$&') + '%';
  for (const [t, col] of [['ui_notifications', 'created_at'], ['archive_ui_notifications', 'created_at'], ['activity_log', 'at']] as const) {
    if (db.prepare(`SELECT 1 FROM ${t} WHERE text LIKE ? ESCAPE '\\' AND ${col} >= ? LIMIT 1`).get(like, since)) return null;
  }
  return postNotice(db, { ...n, text: n.text.slice(0, 800), at: now.toISOString() });
}

/** The ids of the cards on Eric's Home (waiting on him) in a board document, as the UI works them out: review rows hydrated and the
 * read-time merge-only and base-gate marks applied (src/merge-only-cards.ts, src/base-gate.ts), then splitBoard().openIds. */
function homeOpen(db: DatabaseSync, json: string | null | undefined): { ids: Set<string>; cards: any[] } {
  if (!json) return { ids: new Set(), cards: [] };
  try {
    const b = hydrateRows(JSON.parse(json));
    try { markMergeOnly(b, db); } catch { /* no repo to check: the stored stamps decide, as before */ }
    try { markBaseGated(b, db); } catch { /* base unreadable: nothing held */ }
    const ids = new Set([...splitBoard(b).openIds].map(String));
    return { ids, cards: (Array.isArray(b.decisions) ? b.decisions : []).filter((d: any) => d && ids.has(String(d.id))) };
  } catch { return { ids: new Set(), cards: [] }; }
}
const aboutPr = (d: any, p: Pick<PrRef, 'repo' | 'number'>) => cardIsAboutPr(String(d?.id ?? ''), cardPr(d), p);
// A PR item key (pr: / mypr: / prc: / chk:), never a GitHub URL: an explicit URL link stays a URL.
const prKeyRef = (link: string | null | undefined) => (link && !/^https?:/.test(link) ? prRefOf(link) : null);

/**
 * Dec 24 2026 (Eric, "No link"): QA notified with --ref pr:rows-backend/2718 and the feed showed the raw key. A notice link that is a PR item
 * key is stored as the id of that PR's open card on Home (the newest when there are several), so the feed links the card and dismissing the
 * card dismisses the notice. No open card: the key is kept (the feed links the GitHub PR). Other links are unchanged.
 */
export function resolveNoticeLink(db: DatabaseSync, link: string | null | undefined): string | null {
  if (!link) return null;
  const p = prKeyRef(link);
  if (!p) return link;
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  const hit = homeOpen(db, row?.json).cards.filter((d) => aboutPr(d, p))
    .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))[0];
  return hit ? String(hit.id) : link;
}

/**
 * Eric, Dec 23 2026: dismissing a card also dismisses the notifications linked to it that are already showing, like a pinned Slack
 * draft notice goes when its card is sent or declined. Called once from the one board writer (sqlBoardIO.save, src/raise-core.ts) with
 * the stored board before and after the write: every card that was on his Home before and is not after (cleared, answered, his note,
 * superseded, stale, removed) dismisses the uncleared notifications whose link is that card id (or decision:<id>). A one-time side
 * effect of the write: a notification posted later about the closed card is never touched. Returns the card ids that left Home.
 */
export function dismissNoticesOfClosedCards(db: DatabaseSync, before: string | null | undefined, after: string | null | undefined, at: string): string[] {
  const was = homeOpen(db, before);
  if (!was.ids.size) return [];
  const now = homeOpen(db, after);
  const left = [...was.ids].filter((id) => !now.ids.has(id));
  if (!left.length) return [];
  const links = left.flatMap((id) => [id, 'decision:' + id]);
  const ids = (db.prepare('SELECT id FROM ui_notifications WHERE cleared_at IS NULL AND link IN (' + links.map(() => '?').join(',') + ')').all(...links) as { id: number }[]).map((r) => r.id);
  // A notice still linked by PR key (posted when the PR had no open card, or before links were resolved) goes when the last open card on
  // that PR leaves Home.
  const leftCards = was.cards.filter((d) => left.includes(String(d.id)));
  for (const r of db.prepare("SELECT id, link FROM ui_notifications WHERE cleared_at IS NULL AND link LIKE '%:%/%' AND link NOT LIKE 'http%'").all() as { id: number; link: string }[]) {
    const p = prKeyRef(r.link);
    if (p && leftCards.some((d) => aboutPr(d, p)) && !now.cards.some((d) => aboutPr(d, p))) ids.push(r.id);
  }
  if (ids.length) clearNotices(db, ids, at, { by: 'script' });
  return left;
}
