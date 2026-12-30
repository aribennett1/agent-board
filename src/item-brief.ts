import type { DatabaseSync } from 'node:sqlite';
import { ID_RE } from './raise-core.ts';
import { cardContract } from './card-builders.ts';
import { prIdentity } from './ui-modules.ts';
import { prOfRef } from './activity.ts';
import { createHash } from 'node:crypto';

// One fresh session per work item (Eric, Dec 14 2026, 10:09 PM ET: "Build it", on "Build the per-item fresh sessions with a board brief?").
// Telemetry that night: bot sessions longer than 60 steps cost $134.55 of $216.52, because every step re-read a long chat that covered many PRs.
// So the board hands a bot one compact brief per item (ab brief <item> --bot <name>), the bot starts a fresh subagent with only that brief, and
// the subagent leaves a short handoff note (ab handoff <item> --bot <name>) that the next brief shows. This file is the item model, the note
// store and the renderer; bin/ab.mjs gathers the facts from the helpers that already compute them (the feed, tiedCardsOf, the work ledger,
// handed-reason's pickReason) and src/wake-kind.ts puts the brief command in every act wake.

type Json = Record<string, any>;

/** What a brief is about: one PR, or one card (which may be tied to a PR). */
export type BriefItem = { kind: 'pr'; repo: string; number: number } | { kind: 'card'; id: string };

/** A handoff note is short on purpose: what was done, what is left, where things are. */
export const HANDOFF_MAX = 1500;
/** The brief's hard cap, about 4k tokens at ~4 characters per token. */
export const BRIEF_MAX_CHARS = 16_000;
/** A reviewer comment or card text longer than this is cut, with a pointer to the full text. */
export const COMMENT_CLIP = 600;

const WAKE_PR_KEY = /^(?:pr|mypr|prc|chk|rev|attn|blk|ci):([\w.-]+)[/#](\d+)(?::|$)/;

/** The brief item a wake key names: "<repo>#<n>" for any PR-scoped key, the card id for decision:<id>, null for anything else (tickets, pages). */
export function briefItemOfKey(key: string): string | null {
  const pr = WAKE_PR_KEY.exec(key);
  if (pr) return pr[1].toLowerCase() + '#' + pr[2];
  const card = /^decision:(.+)$/.exec(key);
  return card && ID_RE.test(card[1]) ? card[1] : null;
}

/**
 * "2095", "#2095", "rows-backend#2095", a PR link, a PR-scoped wake key, "decision:<id>" or a bare card id. defaultRepo names the repo of a bare number.
 * Null for blank text, text with whitespace, or anything that is none of those.
 *
 * @example
 * ```ts
 * import { parseBriefItem } from './item-brief.ts'
 * assert.deepEqual(parseBriefItem('#2095', 'rows-backend'), { kind: 'pr', repo: 'rows-backend', number: 2095 })
 * assert.deepEqual(parseBriefItem('pr:rows-backend/2095', 'x'), { kind: 'pr', repo: 'rows-backend', number: 2095 })
 * assert.deepEqual(parseBriefItem('decision:engineer-pr-2095-merge', 'x'), { kind: 'card', id: 'engineer-pr-2095-merge' })
 * assert.equal(parseBriefItem('two words', 'x'), null)
 * ```
 */
export function parseBriefItem(raw: string, defaultRepo: string): BriefItem | null {
  const s = String(raw ?? '').trim();
  if (!s || /\s/.test(s)) return null;
  const n = /^#?(\d+)$/.exec(s);
  if (n) return { kind: 'pr', repo: defaultRepo, number: Number(n[1]) };
  const key = briefItemOfKey(s);
  const id = prIdentity(key ?? s);
  if (id) { const [repo, num] = id.split('/'); return { kind: 'pr', repo, number: Number(num) }; }
  if (key) return { kind: 'card', id: key };
  return ID_RE.test(s) ? { kind: 'card', id: s } : null;
}

/**
 * The key notes are stored under: "<repo>#<n>" for a PR (repo lower-cased), "decision:<id>" for a card.
 *
 * @example
 * ```ts
 * import { briefKey } from './item-brief.ts'
 * assert.equal(briefKey({ kind: 'pr', repo: 'Rows-Backend', number: 12 }), 'rows-backend#12')
 * assert.equal(briefKey({ kind: 'card', id: 'qa-pr-12-tests' }), 'decision:qa-pr-12-tests')
 * ```
 */
export const briefKey = (i: BriefItem): string => (i.kind === 'pr' ? i.repo.toLowerCase() + '#' + i.number : 'decision:' + i.id);
/**
 * How the item is written in a command: "<repo>#<n>" (repo lower-cased) for a PR, the bare id for a card.
 *
 * @example
 * ```ts
 * import { itemArg } from './item-brief.ts'
 * assert.equal(itemArg({ kind: 'pr', repo: 'rows-backend', number: 12 }), 'rows-backend#12')
 * assert.equal(itemArg({ kind: 'card', id: 'qa-pr-12-tests' }), 'qa-pr-12-tests')
 * ```
 */
export const itemArg = (i: BriefItem): string => (i.kind === 'pr' ? i.repo.toLowerCase() + '#' + i.number : i.id);

const botArg = (bot: string): string => (/^[\w-]+$/.test(bot) ? bot : JSON.stringify(bot));
export const briefCommand = (item: string, bot: string): string => 'ab brief ' + item + ' --bot ' + botArg(bot);
export const handoffCommand = (item: string, bot: string): string => 'ab handoff ' + item + ' --bot ' + botArg(bot) + ' --note "what was done, what is left"';

/**
 * The one line `ab brief` prints after the brief so the subagent started from it carries telemetry identity (cost audit Dec 29 2026: 224 of
 * about 420 subagent conversations ran `ab` with no bot, and every subagent's parent was a time guess). The subagent exports it once:
 * AGENT_BOT gives its `ab` calls a bot (and so a turn), AB_PARENT_INVOCATION_ID names the turn that ran the brief (src/telemetry.ts
 * fromEnv), which turn attribution records as confirmed parentage. Printed outside the versioned brief text, so an unchanged brief still
 * collapses to one line. Without a run id (not a bot runtime) only AGENT_BOT is exported. Values are shell-quoted when they need it.
 *
 * @example
 * ```ts
 * import { subagentEnvLine } from './item-brief.ts'
 * assert.equal(subagentEnvLine('Planner', { CURSOR_REQUEST_ID: '3fe65acc-9d85' }), 'SUBAGENT ENV (a subagent started from this brief runs it once, first): export AGENT_BOT=Planner AB_PARENT_INVOCATION_ID=3fe65acc-9d85')
 * assert.equal(subagentEnvLine('Grok Bot', {}), "SUBAGENT ENV (a subagent started from this brief runs it once, first): export AGENT_BOT='Grok Bot'")
 * ```
 */
export function subagentEnvLine(bot: string, env: Record<string, string | undefined>): string {
  const q = (v: string) => (/^[\w.:-]+$/.test(v) ? v : "'" + v.replace(/'/g, "'\\''") + "'");
  const inv = env.CURSOR_REQUEST_ID?.trim();
  return 'SUBAGENT ENV (a subagent started from this brief runs it once, first): export AGENT_BOT=' + q(bot) + (inv ? ' AB_PARENT_INVOCATION_ID=' + q(inv) : '');
}

/** The one line an act wake adds after its items: start fresh from the brief, leave a note when done. */
export const FRESH_SESSION_LINE = 'Fresh session per item: start a fresh subagent for each item with only the output of its brief command below as context (not this chat), and when it is done have it run ab handoff <item> --bot <you> --note "what was done, what is left" (or the note on stdin).';

/** The brief lines for a wake: the fresh-session line and one exact command per distinct item. Empty when no item has a brief. */
export function wakeBriefLines(keys: string[], bot: string | null | undefined): string[] {
  if (!bot) return [];
  const items = [...new Set(keys.map(briefItemOfKey).filter((x): x is string => !!x))];
  return items.length ? [FRESH_SESSION_LINE, ...items.map((i) => 'Brief: ' + briefCommand(i, bot))] : [];
}

// ---- Handoff notes (the board DB's handoff_notes table, schema.sql) ----

export type HandoffNote = { id: number; item: string; bot: string; note: string; head_sha: string | null; at: string };

/**
 * Why a note is refused, or null. Refused only when blank or over HANDOFF_MAX characters after trimming
 * (bin/ab.mjs stores a blank handoff with fallbackHandoffNote instead of refusing it).
 *
 * @example
 * ```ts
 * import { handoffNoteError } from './item-brief.ts'
 * assert.equal(handoffNoteError('Pushed abc1234; CI pending.'), null)
 * assert.match(handoffNoteError('  '), /^the note is empty/)
 * assert.match(handoffNoteError('x'.repeat(1501)), /^the note is 1501 characters; the limit is 1500/)
 * ```
 */
export function handoffNoteError(note: string): string | null {
  const t = note.trim();
  if (!t) return 'the note is empty: pass --note "what was done, what is left"';
  if (t.length > HANDOFF_MAX) return 'the note is ' + t.length + ' characters; the limit is ' + HANDOFF_MAX + '. Keep it to what was done, what is left and where things are (paths, shas, card ids); the next session reads it with the brief';
  return null;
}

/** The note a blank handoff stores when the bot has never written anything to reuse. */
export const HANDOFF_PLACEHOLDER = '(auto) no note given';
export const HANDOFF_REUSED_MARK = '(auto: reused last message) ';

/**
 * A blank handoff is not refused (Eric, Dec 17 2026 12:25 AM ET, card grok-bots-handoff-empty-note: "Sure, make it easier to send"; Engineer sent
 * it blank three times, Dec 15 to Dec 16 11:50 PM ET, and each refusal woke a triage run). The bot's newest board message stands in for the note:
 * its newest reply on the item's thread or ab say line about the item, else its newest anywhere. Null when it has written nothing.
 * Reads thread replies in `details`, the bot's ab say lines (activity_log) and its notices (ui_notifications); the bot name is matched case-insensitively.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { lastBotMessage } from './item-brief.ts'
 * const db = open(':memory:')
 * const details = {
 *   'pr:rows-backend/12': { thread: [{ from: 'bot', bot: 'Engineer', text: 'Pushed abc1234.', at: '2026-12-01T10:00:00Z' }] },
 *   'pr:rows-backend/13': { thread: [{ from: 'bot', bot: 'Engineer', text: 'Other PR.', at: '2026-12-02T10:00:00Z' }] },
 * }
 * assert.deepEqual(lastBotMessage(db, details, { kind: 'pr', repo: 'rows-backend', number: 12 }, 'engineer'), { text: 'Pushed abc1234.', at: '2026-12-01T10:00:00Z', on_item: true })
 * assert.equal(lastBotMessage(db, details, { kind: 'pr', repo: 'rows-backend', number: 99 }, 'Engineer').text, 'Other PR.') // newest anywhere
 * assert.equal(lastBotMessage(db, {}, { kind: 'card', id: 'qa-x' }, 'QA'), null)
 * ```
 */
export function lastBotMessage(db: DatabaseSync, details: Json | null | undefined, item: BriefItem, bot: string): { text: string; at: string; on_item: boolean } | null {
  const who = bot.toLowerCase();
  const prRef = item.kind === 'pr' ? item.repo.toLowerCase() + '#' + item.number : null;
  const cardKeys = item.kind === 'card' ? [item.id, 'decision:' + item.id] : [];
  const threadOnItem = (key: string) => (prRef ? prOfRef(key)?.toLowerCase() === prRef : cardKeys.includes(key));
  const all: { text: string; at: string; on_item: boolean }[] = [];
  for (const [key, d] of Object.entries(details && typeof details === 'object' ? details : {})) {
    for (const t of (d as Json)?.thread ?? []) {
      if (t?.from === 'bot' && String(t.bot ?? '').toLowerCase() === who && typeof t.text === 'string' && t.text.trim() && t.at) all.push({ text: t.text.trim(), at: t.at, on_item: threadOnItem(key) });
    }
  }
  const says = db.prepare("SELECT at, text, item_key, pr FROM activity_log WHERE source = 'bot' AND kind = 'bot.statement' AND lower(bot) = ? AND text IS NOT NULL AND trim(text) != '' ORDER BY at DESC, id DESC LIMIT 200").all(who) as Json[];
  for (const r of says) all.push({ text: String(r.text).trim(), at: r.at, on_item: prRef ? String(r.pr ?? '').toLowerCase() === prRef : cardKeys.includes(r.item_key) });
  const notes = db.prepare("SELECT created_at AS at, text, link FROM ui_notifications WHERE lower(bot) = ? AND text IS NOT NULL AND trim(text) != '' ORDER BY created_at DESC, id DESC LIMIT 50").all(who) as Json[];
  for (const r of notes) all.push({ text: String(r.text).trim(), at: r.at, on_item: prRef ? prOfRef(r.link)?.toLowerCase() === prRef : cardKeys.includes(r.link) });
  const newest = (xs: typeof all) => xs.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0))[0] ?? null;
  return newest(all.filter((x) => x.on_item)) ?? newest(all);
}

/**
 * The note to store for a blank handoff: the reused message (marked, cut to the cap) or the placeholder.
 *
 * @example
 * ```ts
 * import { fallbackHandoffNote, HANDOFF_PLACEHOLDER } from './item-brief.ts'
 * assert.equal(fallbackHandoffNote({ text: 'Pushed abc1234.' }), '(auto: reused last message) Pushed abc1234.')
 * assert.equal(fallbackHandoffNote(null), HANDOFF_PLACEHOLDER)
 * assert.equal(fallbackHandoffNote({ text: 'x'.repeat(2000) }).length, 1500)
 * ```
 */
export function fallbackHandoffNote(m: { text: string } | null): string {
  if (!m) return HANDOFF_PLACEHOLDER;
  const t = HANDOFF_REUSED_MARK + m.text;
  return t.length <= HANDOFF_MAX ? t : t.slice(0, HANDOFF_MAX - 1).trimEnd() + '…';
}

/**
 * Stores an `ab handoff` note (trimmed) in handoff_notes, with what the brief showed (seen, as JSON) for the next brief to compare.
 * Returns the stored note with its id. Does not check the note: see handoffNoteError.
 *
 * @no-example writes handoff_notes in the board database
 */
export function saveHandoff(db: DatabaseSync, n: Omit<HandoffNote, 'id'>, seen: Seen | null = null): HandoffNote {
  const r = db.prepare('INSERT INTO handoff_notes (item, bot, note, head_sha, at, seen) VALUES (?, ?, ?, ?, ?, ?)').run(n.item, n.bot, n.note.trim(), n.head_sha, n.at, seen ? JSON.stringify(seen) : null);
  return { id: Number(r.lastInsertRowid), ...n, note: n.note.trim() };
}

/** The newest notes on any of these keys, newest first. */
export function handoffNotes(db: DatabaseSync, keys: string[], limit = 3): HandoffNote[] {
  if (!keys.length) return [];
  return db.prepare('SELECT id, item, bot, note, head_sha, at FROM handoff_notes WHERE item IN (' + keys.map(() => '?').join(', ') + ') ORDER BY at DESC, id DESC LIMIT ?')
    .all(...keys, limit) as HandoffNote[];
}

/** True when `bot` wrote a handoff note on one of these items at this head (either sha may be short, 7+ characters). */
export function handedOffAt(db: DatabaseSync, bot: string, keys: string[], sha: string): boolean {
  if (!keys.length || sha.length < 7) return false;
  const rows = db.prepare('SELECT head_sha FROM handoff_notes WHERE bot = ? AND head_sha IS NOT NULL AND item IN (' + keys.map(() => '?').join(', ') + ')').all(bot, ...keys) as { head_sha: string }[];
  return rows.some((r) => r.head_sha.length >= 7 && (sha.startsWith(r.head_sha) || r.head_sha.startsWith(sha)));
}

// ---- QA's verdict in a handoff note (Dec 28 2026: #2780 sat with no card after "Delta re-review 1406afaa5..2216bc152: PASS, 0 findings.") ----

export type QaVerdict = 'pass' | 'fail';
const sameSha = (a: string, b: string): boolean => a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
/** Words that make a verdict incidental, negated or conditional when they come before it in its sentence ("previous review was PASS", "would PASS"). */
const HEDGE_BEFORE = /\b(?:not|never|no longer|previous(?:ly)?|prev|earlier|last|would|if|unless|once|until|whether|expect(?:ed)?|should|could|might|may)\b|n't\b/i;
const HEDGE_AFTER = /^\s*(?:if|once|when|unless|until|pending|assuming|provided)\b/i;
const VERDICT_RES: RegExp[] = [
  /(?:^|[:;]\s*|\b[Vv]erdict:?\s+)(PASS|FAIL)(?:ED)?\b/g, // "...: PASS, 0 findings", "PASS at <sha>", "Verdict: FAIL"
  /\b[Rr]e-?view\s+(PASS|FAIL)(?:ED)?\s+at\b/g, // "Delta re-review PASS at <sha>", "First review FAIL at <sha>"
  /^(?:QA\s+)?(passed|failed)\s+[0-9a-f]{7,40}\b/g, // "QA passed 201dbe9294"
  /^(?:[A-Z][\w-]*\s+)?(?:[Rr]e-?)?[Rr]eview(?:ed)?\s+(?:of\s+)?(?:[\w#-]+\s+){0,4}?[0-9a-f]{7,40}\s+(passed|failed)(?=,|$)/g, // "First review of 5bb2d8a15a passed, no findings"
];

/** One sentence's verdict: undefined when it states none, null when it is ambiguous (a question, a hedge, both verdicts, another head). */
function sentenceVerdict(raw: string, head: string | null | undefined): QaVerdict | null | undefined {
  const s = raw.replace(/\([^()]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  const found = new Set<QaVerdict>();
  for (const re of VERDICT_RES) {
    for (const m of s.matchAll(re)) {
      const v: QaVerdict = /^pass/i.test(m[1]) ? 'pass' : 'fail';
      const end = (m.index ?? 0) + m[0].length;
      if (HEDGE_BEFORE.test(s.slice(0, m.index ?? 0)) || HEDGE_AFTER.test(s.slice(end))) return null;
      found.add(v);
    }
  }
  if (!found.size) return undefined;
  if (found.size > 1 || s.includes('?')) return null;
  if (head) {
    const named = [...raw.matchAll(/\bat\s+([0-9a-f]{7,40})\b|\.\.([0-9a-f]{7,40})\b|^(?:QA\s+)?(?:passed|failed)\s+([0-9a-f]{7,40})\b|\b([0-9a-f]{7,40})\s+(?:passed|failed)\b/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]);
    if (named.some((x) => !sameSha(x, head))) return null;
  }
  return [...found][0];
}

/**
 * The PASS / FAIL verdict QA states in the opening of a handoff note, or null. Deterministic and conservative: only the first sentence, or a
 * second one that starts with "Verdict" / PASS / FAIL, is read (parentheses dropped), and only in the forms QA writes ("<review> <range>: PASS, 0
 * findings", "PASS at <sha>", "Verdict: FAIL", "QA passed <sha>", "<review> of <sha> passed,"). A question, a hedge before it (not, previous,
 * would, if...), a condition after it (if, pending...), both verdicts, a sha other than head, or an auto-filled note gives null.
 *
 * @example
 * ```ts
 * import { handoffVerdict } from './item-brief.ts'
 * assert.equal(handoffVerdict('Delta re-review 1406afaa5..2216bc152: PASS, 0 findings. Teammate PR: no qa-record.', '2216bc152c06975b'), 'pass')
 * assert.equal(handoffVerdict('QA passed 201dbe9294 (delta from 07f2da35a), no findings.'), 'pass')
 * assert.equal(handoffVerdict('First review at 4efc24a21: FAIL. Drafts on qa-pr-2780-review.'), 'fail')
 * assert.equal(handoffVerdict('Delta 0a7de0d..dbcc802: 28 commits, no merge. PASS, 0 findings.'), 'pass')
 * assert.equal(handoffVerdict('Delta re-review 1406afaa5..2216bc152: PASS, 0 findings.', 'abcdef1234'), null) // another head
 * assert.equal(handoffVerdict('Revert check GUARDED; 16 tests passed.'), null)
 * assert.equal(handoffVerdict('Delta re-review at abc1234: previous review was PASS.'), null)
 * assert.equal(handoffVerdict('Re-review: PASS?'), null)
 * assert.equal(handoffVerdict('Re-review: PASS if CI goes green.'), null)
 * assert.equal(handoffVerdict('Re-review at abc1234: did not pass.'), null)
 * ```
 */
export function handoffVerdict(note: string, head?: string | null): QaVerdict | null {
  const text = String(note ?? '').replace(/\s+/g, ' ').trim();
  if (!text || text.startsWith('(auto')) return null;
  const [first = '', second = ''] = text.split(/(?<!\.)\.(?:\s+|$)/);
  const a = sentenceVerdict(first, head);
  if (a === null) return null;
  const b = /^(?:[Vv]erdict\b|PASS\b|FAIL\b)/.test(second) ? sentenceVerdict(second, head) : undefined;
  if (b === null || (a && b && a !== b)) return null;
  return a ?? b ?? null;
}

/** QA's latest review of one head: from a qa-record or a handoff note; verdict null when QA handed off there without a PASS / FAIL. */
export type QaReview = { head: string; verdict: QaVerdict | null; source: 'qa-record' | 'handoff'; at: string };

/**
 * QA's latest review at `head` (any head when not given: the head of its newest qa-record or handoff). Among the reviews at that head the newest
 * one with a verdict wins (a later follow-up note with no verdict does not erase it; a later FAIL beats an earlier PASS, a later handoff beats an
 * older qa-record and the other way round); with no verdict there, the newest handoff (verdict null). A qa-record verdict approve is a pass,
 * any other a fail. Only QA's handoffs count. Null when QA never reviewed that head.
 *
 * @example
 * ```ts
 * import { latestQaReview } from './item-brief.ts'
 * const recs = [{ sha: '1406afaa5', verdict: 'request_changes', at: '2026-12-28T16:21:00Z' }]
 * const notes = [
 *   { bot: 'QA', note: 'Delta re-review 1406afaa5..2216bc152: PASS, 0 findings.', head_sha: '2216bc152c06', at: '2026-12-28T21:17:00Z' },
 *   { bot: 'QA', note: 'Raised ready card for Eric.', head_sha: '2216bc152c06', at: '2026-12-28T21:30:00Z' },
 * ]
 * assert.deepEqual(latestQaReview(recs, notes, '2216bc152c06975b'), { head: '2216bc152c06', verdict: 'pass', source: 'handoff', at: '2026-12-28T21:17:00Z' })
 * assert.equal(latestQaReview(recs, notes)!.head, '2216bc152c06') // newest review overall
 * assert.equal(latestQaReview(recs, [], '2216bc152c06975b'), null)
 * assert.equal(latestQaReview([], [{ bot: 'QA', note: 'Looked again.', head_sha: '2216bc152c06', at: 't' }], '2216bc152')!.verdict, null)
 * ```
 */
export function latestQaReview(records: { sha: string; verdict?: string | null; at?: string | null }[], handoffs: Pick<HandoffNote, 'bot' | 'note' | 'head_sha' | 'at'>[], head?: string | null): QaReview | null {
  const ev: QaReview[] = [
    ...records.filter((r) => r.sha).map((r): QaReview => ({ head: r.sha, verdict: r.verdict === 'approve' ? 'pass' : r.verdict ? 'fail' : null, source: 'qa-record', at: String(r.at ?? '') })),
    ...handoffs.filter((h) => String(h.bot).toLowerCase() === 'qa' && h.head_sha && h.head_sha.length >= 7)
      .map((h): QaReview => ({ head: h.head_sha!, verdict: handoffVerdict(h.note, h.head_sha), source: 'handoff', at: h.at })),
  ].sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
  const at = head ?? ev.at(-1)?.head;
  if (!at) return null;
  const here = ev.filter((e) => sameSha(e.head, at));
  return [...here].reverse().find((e) => e.verdict) ?? here.at(-1) ?? null;
}

/**
 * Every handoff note QA left on these keys (the bot matched case-insensitively), oldest first: latestQaReview's input. [] when there are none.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { qaHandoffs } from './item-brief.ts'
 * const db = open(':memory:')
 * const add = (bot: string, note: string, at: string) => db.prepare('INSERT INTO handoff_notes (item, bot, note, head_sha, at) VALUES (?, ?, ?, ?, ?)').run('rows-backend#7', bot, note, 'abc1234', at)
 * add('QA', 'Re-review at abc1234: PASS, 0 findings.', '2026-12-28T10:00:00Z')
 * add('Engineer', 'Pushed abc1234.', '2026-12-28T09:00:00Z')
 * assert.deepEqual(qaHandoffs(db, ['rows-backend#7']).map((n) => n.note), ['Re-review at abc1234: PASS, 0 findings.'])
 * assert.deepEqual(qaHandoffs(db, []), [])
 * ```
 */
export function qaHandoffs(db: DatabaseSync, keys: string[]): HandoffNote[] {
  if (!keys.length) return [];
  try {
    return db.prepare("SELECT id, item, bot, note, head_sha, at FROM handoff_notes WHERE lower(bot) = 'qa' AND item IN (" + keys.map(() => '?').join(', ') + ') ORDER BY at, id').all(...keys) as HandoffNote[];
  } catch { return []; }
}

// ---- What changed since the bot's last handoff, and what to do now (Eric, Dec 22 2026: decision-ready context, nothing repeated) ----

/** What one brief held, in fingerprints: stored with a handoff note, compared by the next brief. */
export type Seen = { head: string | null; threads: string[]; cards: string[]; failing: string[]; approved: string[]; changes: string[] };
export type SinceHandoff = { at: string; seen: Seen };

const fp = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const threadFp = (t: { url: string; body: string }) => fp(t.url + '\n' + t.body);
const cardFp = (c: BriefCard) => fp([c.id, c.open, c.answer?.at ?? '', c.answer?.label ?? '', c.question ?? ''].join('|'));
const failingOf = (f: Pick<BriefFacts, 'pr'>): string[] => (Array.isArray(f.pr?.checks?.failing) ? f.pr.checks.failing.map(String) : []);
/**
 * What a brief showed, as fingerprints stored with a handoff: the PR head, a hash per unresolved thread (url + body) and per card (id,
 * open, answer, question), failing checks, approvers and who requested changes. Pure.
 *
 * @example
 * ```ts
 * import { seenOf } from './item-brief.ts'
 * assert.deepEqual(seenOf({ pr: null, cards: [] }), { head: null, threads: [], cards: [], failing: [], approved: [], changes: [] })
 * const s = seenOf({ pr: { head_sha: 'abc1234', unresolved: [{ url: 'u', body: 'b' }], checks: { failing: ['php'] }, approved_by: ['ann'], changes_requested_by: [] },
 *   cards: [{ id: 'qa-x', title: 't', open: true, at: 't' }] })
 * assert.deepEqual([s.head, s.threads.length, s.cards.length, s.failing, s.approved], ['abc1234', 1, 1, ['php'], ['ann']])
 * assert.match(s.threads[0], /^[0-9a-f]{16}$/)
 * ```
 */
export const seenOf = (f: BriefFacts): Seen => ({ head: f.pr?.head_sha ?? null, threads: (f.pr?.unresolved ?? []).map(threadFp), cards: f.cards.map(cardFp),
  failing: failingOf(f), approved: f.pr?.approved_by ?? [], changes: f.pr?.changes_requested_by ?? [] });

/** The newest handoff by this bot on these keys that recorded what it saw. */
export function sinceHandoff(db: DatabaseSync, bot: string, keys: string[]): SinceHandoff | null {
  if (!keys.length) return null;
  try {
    const r = db.prepare('SELECT at, seen FROM handoff_notes WHERE lower(bot) = lower(?) AND seen IS NOT NULL AND item IN (' + keys.map(() => '?').join(', ') + ') ORDER BY at DESC, id DESC LIMIT 1').get(bot, ...keys) as { at: string; seen: string } | undefined;
    return r ? { at: r.at, seen: JSON.parse(r.seen) as Seen } : null;
  } catch { return null; }
}

const fresh = (now: string[], before: string[] | undefined) => now.filter((x) => !(before ?? []).includes(x));

/** The lines saying what moved since that handoff. */
function changesSince(f: BriefFacts): string[] {
  const s = f.since?.seen;
  if (!s || !f.since) return [];
  const out: string[] = [], head = f.pr?.head_sha ?? null;
  if (head && s.head && head !== s.head) out.push('head moved ' + s.head.slice(0, 9) + ' -> ' + head.slice(0, 9));
  const threads = fresh((f.pr?.unresolved ?? []).map(threadFp), s.threads).length;
  if (threads) out.push(threads + ' new or changed review thread(s)');
  const cards = f.cards.filter((c) => !s.cards.includes(cardFp(c))).map((c) => c.id);
  if (cards.length) out.push('new or changed card(s): ' + cards.slice(0, 5).join(', '));
  if (f.pr) {
    const failing = fresh(failingOf(f), s.failing), approved = fresh(f.pr.approved_by, s.approved), changes = fresh(f.pr.changes_requested_by, s.changes);
    if (failing.length) out.push('newly failing: ' + failing.join(', '));
    if (approved.length) out.push('approved by ' + approved.join(', '));
    if (changes.length) out.push('changes requested by ' + changes.join(', '));
  }
  return out.length ? out : ['nothing the board records has changed'];
}

const WAIT_WORDS: Record<string, string> = {
  eric_approve_comments: "Eric approving QA's drafted comments",
  eric_final_review: 'Eric looking the PR over himself (he answered the ready card)',
  eric_card: "Eric's answer on the card",
  eric: 'Eric (he took it: "I\'ll handle it")',
  author_addressing: "the author addressing QA's findings (QA reviews again on the next push)",
  review_push_held: "review-push-watch, holding this head until QA's running review of the PR ends",
  owner_cooldown: "QA's dispatch cooldown",
  ready_card_refused: "the board's ready card, which was refused (see the server log)",
  qa_reviewed_at_head: 'nothing: QA handed off at this head',
};

/**
 * A work-ledger waiting_on in plain words: the codes reconcileReviewWork and friends store, with the stored reason kept ("ready_conditions: a, b",
 * "qa_verdict_missing: <reason>"). Unknown codes print with spaces for underscores. Null for none.
 *
 * @example
 * ```ts
 * import { ledgerWaitText } from './item-brief.ts'
 * assert.equal(ledgerWaitText('eric_card', 'qa-pr-7-ready-abc1234'), "Eric's answer on card qa-pr-7-ready-abc1234")
 * assert.equal(ledgerWaitText('ready_conditions: checks_running, open_threads'), 'ready conditions at this head: checks running, open threads (rechecked on every review-push-watch pass)')
 * assert.equal(ledgerWaitText('qa_verdict_missing: QA handed off without a verdict'), 'QA handed off without a verdict')
 * assert.equal(ledgerWaitText('author_addressing'), "the author addressing QA's findings (QA reviews again on the next push)")
 * assert.equal(ledgerWaitText(null), null)
 * ```
 */
export function ledgerWaitText(waiting: string | null | undefined, card?: string | null): string | null {
  const w = String(waiting ?? '').trim();
  if (!w) return null;
  const i = w.indexOf(':');
  const code = i < 0 ? w : w.slice(0, i).trim(), rest = i < 0 ? '' : w.slice(i + 1).trim();
  if (code === 'eric_card' && card) return "Eric's answer on card " + card;
  if (code === 'ready_conditions') return 'ready conditions at this head: ' + rest.replace(/_/g, ' ') + ' (rechecked on every review-push-watch pass)';
  if (rest && !WAIT_WORDS[code]) return rest;
  return WAIT_WORDS[code] ?? w.replace(/_/g, ' ');
}

/** QA's next operation on a PR: from its latest review at the head (a qa-record or a handoff, f.qa), else whether its last handoff saw this head. */
function qaNext(f: BriefFacts, pr: BriefPr, s: Seen | undefined, waitingCard: BriefCard | undefined): string {
  const head = pr.head_sha ?? '?', q = f.qa ?? null;
  const sawHead = !!s && s.head === pr.head_sha;
  if (q?.verdict === 'pass') {
    const done = 'no new review needed: you passed head ' + short(head) + ' (' + (q.source === 'handoff' ? 'handoff' : 'qa-record') + ' ' + etStamp(q.at) + ')';
    const threads = sawHead ? fresh(pr.unresolved.map(threadFp), s!.threads).length : 0;
    if (threads) return done + '; read the ' + threads + ' review thread(s) new since your handoff';
    if (waitingCard) return done + "; waiting on Eric's answer on card " + waitingCard.id;
    const review = f.ledger.find((w) => w.kind === 'review_request' && w.state !== 'resolved');
    const why = ledgerWaitText(review?.waiting_on);
    return done + (why ? '; waiting on ' + why : ': hand off');
  }
  if (q && !q.verdict) return 'record your verdict at head ' + short(head) + ': ab qa-record --pass|--fail (you handed off here without a PASS/FAIL)';
  const failed = q?.verdict === 'fail' ? ' (your latest verdict at this head is FAIL)' : '';
  // A FAIL or no review at this head: as before, review the head unless the last handoff already saw it.
  return sawHead ? 'nothing new at this head since your handoff' + failed + ': hand off' : 'review head ' + short(head) + failed;
}

/**
 * The next required operation, first match. It reads only recorded facts, so it never tells a bot to drop local work it has not finished.
 * Eric's parked note and an answer since the handoff come first. For QA it reads f.qa, its latest review at the head (a qa-record or a handoff,
 * even one stored without what it saw): a pass there needs no new review and says what is left; a handoff without a verdict asks for the
 * qa-record; a FAIL or no review asks to review the head unless the last handoff already saw it.
 *
 * @example
 * ```ts
 * import { nextOperation } from './item-brief.ts'
 * const pr = { repo: 'rows-backend', repo_full: null, number: 2526, title: 't', link: null, branch: null, base: 'dev', head_sha: '4823271f8aa', head_committed_at: null,
 *   state: 'ready', ci: 'passing', checks: null, requested: ['aribennett1'], approved_by: [], changes_requested_by: [], additions: null, deletions: null, files_count: null, unresolved_count: 0, unresolved: [] }
 * const f = { item: { kind: 'pr', repo: 'rows-backend', number: 2526 }, bot: 'QA', card_text: null, pr, pr_missing: null, wait: null, status_note: null, files: null, notes: [], feed_at: null,
 *   cards: [], ledger: [{ id: 'review:rows-backend/2526', kind: 'review_request', state: 'waiting', owner: 'QA', waiting_on: 'ready_conditions: checks_running', attempts: 0 }] }
 * assert.equal(nextOperation(f), 'review head 4823271f8')
 * const passed = nextOperation({ ...f, qa: { head: '4823271f8', verdict: 'pass', source: 'handoff', at: '2026-12-28T15:00:00Z' } })
 * assert.match(passed, /^no new review needed: you passed head 4823271f8 \(handoff Dec 28 10:00 AM ET\); waiting on ready conditions at this head: checks running/)
 * assert.equal(nextOperation({ ...f, qa: { head: '4823271f8', verdict: 'fail', source: 'qa-record', at: 't' } }), 'review head 4823271f8 (your latest verdict at this head is FAIL)')
 * assert.match(nextOperation({ ...f, qa: { head: '4823271f8', verdict: null, source: 'handoff', at: 't' } }), /^record your verdict at head 4823271f8: ab qa-record/)
 * ```
 */
export function nextOperation(f: BriefFacts): string {
  const pr = f.pr, s = f.since?.seen, open = f.cards.filter((c) => c.open);
  const parked = open.find((c) => c.parked);
  if (parked) return "act on Eric's note on card " + parked.id;
  const answered = f.since ? f.cards.find((c) => c.answer && c.answer.at > f.since!.at) : undefined;
  if (answered) return "act on Eric's answer on card " + answered.id + ' ("' + clipText(answered.answer!.label, 80) + '")';
  const waitingCard = open.find((c) => !c.parked);
  if (!pr) return f.pr_missing ? 'check the PR state (gh pr view), then hand off' : waitingCard ? 'nothing to do until Eric answers card ' + waitingCard.id : 'no open blocker recorded: finish any local work the handoff note names, then hand off';
  if (f.bot === 'QA') return qaNext(f, pr, s, waitingCard);
  const unresolvedWork = f.ledger.filter((w) => w.state !== 'resolved');
  if (unresolvedWork.some((w) => w.kind === 'conflict')) return 'resolve the merge conflict: /workspace/eric-skills/ops/dev-merge-loop.sh --resolve ' + (pr.branch ?? '<branch>');
  const failing = failingOf(f);
  const scripted = unresolvedWork.filter((w) => w.kind === 'failed_check' || w.kind === 'infra_check');
  const boardHasIt = scripted.length > 0 && scripted.every((w) => w.owner === 'script' && w.state === 'waiting');
  if (failing.length && !boardHasIt) return 'diagnose and fix the failing check(s): ' + failing.join(', ');
  const threads = fresh(pr.unresolved.map(threadFp), s?.threads).length;
  if (threads) return 'answer ' + threads + ' review thread(s)' + (s ? ' that are new since your handoff' : '');
  if (s && fresh(pr.changes_requested_by, s.changes).length) return 'address the changes requested by ' + pr.changes_requested_by.join(', ');
  const tail = ' (finish any local work the handoff note names first)';
  if (waitingCard) return 'nothing to do until Eric answers card ' + waitingCard.id + tail;
  if (failing.length) return 'wait: the board is handling ' + failing.join(', ') + tail;
  if (Number(pr.checks?.pending ?? 0) + Number(pr.checks?.queued ?? 0) > 0) return 'wait for CI; the board watches it' + tail;
  if (pr.requested.length && !pr.approved_by.length) return 'waiting on reviewers: ' + pr.requested.join(', ') + tail;
  return 'no open blocker recorded: finish any local work the handoff note names, then hand off';
}

// ---- The brief ----

export type BriefPr = {
  repo: string; repo_full: string | null; number: number; title: string | null; link: string | null; branch: string | null; base: string | null;
  head_sha: string | null; head_committed_at: string | null; state: string | null; ci: string | null; checks: Json | null;
  requested: string[]; approved_by: string[]; changes_requested_by: string[]; additions: number | null; deletions: number | null; files_count: number | null;
  unresolved_count: number; unresolved: { author: string; path: string; body: string; url: string }[];
};
export type BriefCard = { id: string; title: string; open: boolean; raised_by?: string; at: string; question?: string; answer?: { label: string; at: string; words?: string }; draft?: boolean; parked?: boolean };
export type BriefFacts = {
  item: BriefItem; bot: string;
  /** For a card item: its own text, already clipped. */
  card_text: string | null;
  pr: BriefPr | null;
  /** Set when the feed does not know the PR. */
  pr_missing: string | null;
  wait: { text: string; since: string | null } | null;
  cards: BriefCard[];
  ledger: { id: string; kind: string; state: string; owner: string | null; waiting_on: string | null; attempts: number; proof?: string | null; evidence?: string | null; check?: string; run?: string }[];
  status_note: { bot: string; note: string; set_at: string; head_sha: string | null } | null;
  files: string[] | null;
  notes: HandoffNote[];
  feed_at: string | null;
  /** QA's review-prep bundle (src/qa-review-prep.ts), printed right under NEXT. */
  prep?: string[];
  /** This bot's last handoff that recorded what it saw (null: everything prints in full). */
  since?: SinceHandoff | null;
  /** QA's latest review at the PR's head, from a qa-record or a QA handoff (latestQaReview); null or absent when QA has none there. */
  qa?: QaReview | null;
};

const ZONE = 'America/New_York';
/** An absolute ET time ("Dec 14 9:10 PM ET"): the brief never says "ago", so the same facts print the same text. */
export function etStamp(iso: string | null | undefined): string {
  const t = new Date(String(iso ?? ''));
  if (Number.isNaN(t.getTime())) return '?';
  return t.toLocaleString('en-US', { timeZone: ZONE, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(',', '') + ' ET';
}
/** One plain line: markdown links keep their text. */
const oneLine = (t: unknown) => String(t ?? '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
export function clipText(t: unknown, max: number, pointer?: string): string {
  const s = oneLine(t);
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + '… (cut' + (pointer ? '; full: ' + pointer : '') + ')';
}
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 9) : '?');
const list = (xs: string[]) => (xs.length ? xs.join(', ') : '-');

/** The commands a bot most likely needs for this item (cost audit Dec 29 2026: what fresh subagents looked up next after a help call was
 * context, build, say, qa-record, reply, qa-finding, push-card and ci-diagnosis, so those are here when the item calls for them). */
function commandsFor(f: BriefFacts): string[] {
  const arg = itemArg(f.item), b = botArg(f.bot), pr = f.pr;
  const out = [handoffCommand(arg, f.bot) + '   (when done; ' + HANDOFF_MAX + ' chars max)'];
  out.push('ab say --bot ' + b + ' --text "..." --ref ' + (f.item.kind === 'card' ? f.item.id : arg) + '   (a statement that needs no answer)');
  if (f.item.kind === 'card') out.push('ab context --bot ' + b + ' --card ' + f.item.id + '   (the card in full)', 'ab reply ' + f.item.id + ' "..." --status <working|done|waiting:eric>');
  if (pr) {
    out.push('ab work --pr ' + pr.repo + '#' + pr.number, 'ab decisions --pr ' + pr.number + '   (what Eric already decided)');
    if (f.cards.length) out.push('ab context --bot ' + b + ' --card <card id>   (one card with its whole thread)');
    out.push('gh pr view ' + pr.number + ' --repo ' + (pr.repo_full ?? pr.repo) + ' --comments   (full comment text)');
    if (f.bot === 'Engineer') {
      if (pr.branch) out.push('php-check ' + pr.branch + ' --bot Engineer');
      if (failingOf(f).length) out.push('ab ci-diagnosis ci:' + pr.repo + '/' + pr.number + ':<check> --verdict code|not_ours|flaky --summary "<one line>" --bot Engineer   (record what a failing check is)');
      out.push('ab push-card --bot Engineer --pr ' + pr.number + ' --worktree <path>', 'ab build decision --bot Engineer --pr ' + pr.number + ' --raise < prose.json');
    }
    if (f.bot === 'QA' && pr.head_sha) out.push('ab qa-record --bot QA --pass|--fail ' + pr.repo + '#' + pr.number + ' ' + pr.head_sha + ' [--note "..."]',
      'ab qa-finding --bot QA < finding.json   (one finding event; its fields: ab help qa-finding)');
  }
  return out;
}

/**
 * The skills this item needs, decided from the facts instead of "check the catalog and load every one that fits" (Eric, Dec 17 2026: load only
 * the relevant instructions). Each bot's base set is the one its profile skill names; the situational ones are added only when the item shows
 * the situation (a failing check, review threads to answer, a card that asks Eric). Bodies load on demand, so every skill left out is context saved.
 */
export const BASE_SKILLS: Record<string, string[]> = {
  Engineer: ['engineer-plan-and-verify', 'rows-backend-standards', 'ponytail', 'learn-from-misses'],
  QA: ['qa-clean-context-check', 'rows-backend-standards', 'ponytail-review', 'learn-from-misses'],
  Planner: ['planner-learn-from-feedback', 'eric-context-story'],
};
/**
 * QA re-reviewing a new push on a PR it already reviewed at an earlier head (Eric, Dec 24 2026: standing-load cuts). The review-prep bundle
 * (qa-review-prep.ts) prints "Delta since then" exactly when the last reviewed head is set and is not the current head; a first review prints
 * "Last reviewed head: none: ...", an already-recorded head prints no delta, and a brief without prep is never a re-review.
 */
const isQaRereview = (f: BriefFacts): boolean =>
  f.bot === 'QA' && f.item.kind === 'pr' && !!f.pr && !!f.prep?.some((l) => l.startsWith('Delta since then'))
  && !!f.prep.some((l) => l.startsWith('Last reviewed head: ') && !l.startsWith('Last reviewed head: none'));
export function skillsFor(f: BriefFacts): string[] {
  const out = isQaRereview(f) ? ['qa-rereview'] : [...(BASE_SKILLS[f.bot] ?? [])];
  const add = (s: string) => { if (!out.includes(s)) out.push(s); };
  const c = f.pr?.checks ?? {};
  const failing = (Array.isArray(c.failing) && c.failing.length > 0) || f.ledger.some((w) => w.kind === 'failed_check' && w.state !== 'resolved');
  if (f.bot === 'Engineer' && failing) add('ci-flake-triage');
  if ((f.bot === 'Engineer' || f.bot === 'Grok Bot') && (f.pr?.unresolved_count ?? 0) > 0) add('eric-writing');
  if (f.bot !== 'QA' && (f.item.kind === 'card' || f.cards.some((x) => x.open))) { add('eric-context-story'); add('bro'); }
  return out;
}

/**
 * The USAGE lines under COMMANDS: for each distinct `ab <cmd>` the COMMANDS section names, in order, its synopsis from `usage` (the help
 * header line ab help <cmd> starts with), so a fresh subagent has every flag it needs without a lookup. Commands with no synopsis are
 * left out; no usage function prints nothing.
 *
 * @example
 * ```ts
 * import { usageLines } from './item-brief.ts'
 * const usage = (c: string) => ({ handoff: 'ab handoff <item> --bot B --note "..."', say: 'ab say --bot B --text "..."' } as Record<string, string>)[c] ?? null
 * assert.deepEqual(usageLines(['ab handoff x --bot QA', 'ab say --bot QA --text "..."', 'gh pr view 1', 'ab handoff y', 'ab nope'], usage),
 *   ['USAGE (flags of the commands above; ab help <cmd> prints one command in full)', '  ab handoff <item> --bot B --note "..."', '  ab say --bot B --text "..."'])
 * assert.deepEqual(usageLines(['ab handoff x'], undefined), [])
 * ```
 */
export function usageLines(commands: string[], usage: ((cmd: string) => string | null) | undefined): string[] {
  if (!usage) return [];
  const seen = new Set<string>(), out: string[] = [];
  for (const c of commands) {
    const m = /^ab ([a-z][\w-]*)/.exec(c.trim());
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    const u = usage(m[1]);
    if (u) out.push('  ' + u);
  }
  return out.length ? ['USAGE (flags of the commands above; ab help <cmd> prints one command in full)', ...out] : [];
}

/**
 * The brief as text: deterministic for the same facts, at most BRIEF_MAX_CHARS. Starts "BRIEF <item> for <bot>", then "NEXT: <nextOperation>".
 * Threads and cards unchanged since the bot's last handoff (f.since) print as one line each; `full` prints them in full again. `usage`
 * (cmd -> its help synopsis) adds the USAGE block under COMMANDS (usageLines).
 *
 * @example
 * ```ts
 * import { renderBrief } from './item-brief.ts'
 * const f = { item: { kind: 'card', id: 'engineer-pr-12-merge' }, bot: 'Engineer', card_text: 'Merge the cache fix?', pr: null, pr_missing: null, wait: null,
 *   cards: [], ledger: [], status_note: null, files: null, notes: [], feed_at: null }
 * const lines = renderBrief(f).split('\n')
 * assert.equal(lines[0], 'BRIEF engineer-pr-12-merge for Engineer')
 * assert.match(lines[1], /^NEXT: no open blocker recorded/)
 * assert.ok(lines.includes('HANDOFF NOTES (newest first)'))
 * ```
 */
export function renderBrief(f: BriefFacts, o: { full?: boolean; usage?: (cmd: string) => string | null } = {}): string {
  const arg = itemArg(f.item), L: string[] = [];
  // Text the bot had at its last handoff prints as one line; ab brief --full prints it all again.
  const had = o.full ? null : f.since?.seen ?? null;
  L.push('BRIEF ' + arg + ' for ' + f.bot + (f.feed_at ? ' (PR facts as of ' + etStamp(f.feed_at) + ')' : ''));
  L.push('NEXT: ' + nextOperation(f));
  if (f.prep?.length) L.push('', ...f.prep, '');
  if (f.since) L.push('SINCE YOUR LAST HANDOFF (' + etStamp(f.since.at) + '): ' + changesSince(f).join('; '));
  const evidence = f.ledger.filter((w) => w.evidence || w.run);
  if (evidence.length) L.push('EVIDENCE:', ...evidence.slice(0, 5).map((w) => '  - ' + w.kind + (w.check ? ' "' + w.check + '"' : '') + (w.run ? ': ' + w.run : '') + (w.evidence ? ' (' + clipText(w.evidence, 200) + ')' : '')));
  if (f.card_text) L.push('', 'CARD ' + (f.item.kind === 'card' ? f.item.id : ''), f.card_text);
  const pr = f.pr;
  if (pr) {
    L.push('', 'PR #' + pr.number + ' ' + oneLine(pr.title ?? '(no title)'));
    if (pr.link) L.push('  ' + pr.link);
    L.push('  branch ' + (pr.branch ?? '?') + ' -> base ' + (pr.base ?? '?') + ', head ' + short(pr.head_sha) + (pr.head_committed_at ? ' (committed ' + etStamp(pr.head_committed_at) + ')' : ''));
    const c = pr.checks ?? {};
    L.push('  state ' + (pr.state ?? '?') + '; CI ' + (pr.ci ?? '?') + ' (' + [['passed', c.passed], ['failed', c.failed], ['pending', c.pending], ['queued', c.queued]].filter(([, v]) => typeof v === 'number').map(([k, v]) => v + ' ' + k).join(', ') + ')' + (Array.isArray(c.failing) && c.failing.length ? '; failing: ' + c.failing.join(', ') : ''));
    L.push('  reviewers asked: ' + list(pr.requested) + '; approved: ' + list(pr.approved_by) + '; changes requested: ' + list(pr.changes_requested_by));
  } else if (f.pr_missing) L.push('', 'PR: ' + f.pr_missing);
  if (f.wait) L.push('', 'WAITING ON: ' + f.wait.text + (f.wait.since ? ' (since ' + etStamp(f.wait.since) + ')' : ''));
  if (pr) {
    L.push('', 'UNRESOLVED REVIEW THREADS (' + pr.unresolved_count + ')');
    if (!pr.unresolved.length) L.push('  none');
    for (const t of pr.unresolved) {
      if (had?.threads.includes(threadFp(t))) L.push('  - ' + (t.path || '(PR)') + ' by ' + t.author + ' (unchanged since your handoff; --full prints it) ' + t.url);
      else L.push('  - ' + (t.path || '(PR)') + ' by ' + t.author + ': "' + clipText(t.body, COMMENT_CLIP, t.url) + '"', '    ' + t.url);
    }
    if (pr.unresolved_count > pr.unresolved.length) L.push('  (' + (pr.unresolved_count - pr.unresolved.length) + ' more: gh pr view ' + pr.number + ' --comments)');
  }
  const open = f.cards.filter((c) => c.open), done = f.cards.filter((c) => !c.open);
  if (f.cards.length) {
    L.push('', 'CARDS (' + open.length + ' open, ' + done.length + ' answered or closed)');
    const line = (c: BriefCard) => had?.cards.includes(cardFp(c)) ? '  - [' + (c.open ? 'open' : c.answer ? 'answered' : 'closed') + '] ' + c.id + ': ' + clipText(c.title, 110) + (c.answer ? ' - Eric: "' + clipText(c.answer.label, 80) + '"' : '') + ' (unchanged since your handoff)' : '  - [' + (c.open ? (c.parked ? 'open, note parked with bot' : 'open') : c.answer ? 'answered' : 'closed') + '] ' + c.id + ': ' + clipText(c.title, 110) + (c.raised_by ? ' (' + c.raised_by + ')' : '') +
      (c.answer ? '\n    Eric: "' + clipText(c.answer.label, 160) + '" at ' + etStamp(c.answer.at) + (c.answer.words ? '\n    his words: "' + clipText(c.answer.words, 300, 'ab context --bot ' + botArg(f.bot) + ' --card ' + c.id) + '"' : '') : c.open && c.question ? '\n    asks: ' + clipText(c.question, 200) : '');
    for (const c of open.slice(0, 8)) L.push(line(c));
    if (open.length > 8) L.push('  (' + (open.length - 8) + ' more open)');
    for (const c of done.slice(0, 6)) L.push(line(c));
    if (done.length > 6) L.push('  (' + (done.length - 6) + ' older closed: ab decisions --pr ' + (pr?.number ?? '') + ')');
  }
  if (f.ledger.length) {
    L.push('', 'WORK LEDGER');
    for (const w of f.ledger.slice(0, 8)) L.push('  - ' + w.id + ': ' + w.kind + ', ' + w.state + (w.waiting_on ? ' (' + w.waiting_on + ')' : '') + ', owner ' + (w.owner ?? '-') + ', attempts ' + w.attempts + (w.proof ? ', proof key ' + w.proof : ''));
  }
  if (f.status_note) L.push('', 'STATUS NOTE (' + f.status_note.bot + ', ' + etStamp(f.status_note.set_at) + (f.status_note.head_sha ? ', at ' + short(f.status_note.head_sha) : '') + '): ' + clipText(f.status_note.note, 400));
  L.push('', 'HANDOFF NOTES (newest first)');
  if (!f.notes.length) L.push('  none yet');
  for (const n of f.notes) L.push('  - ' + etStamp(n.at) + ' ' + n.bot + (n.head_sha ? ' at ' + short(n.head_sha) : '') + (n.item !== briefKey(f.item) ? ' (on ' + n.item + ')' : '') + ':', ...n.note.split('\n').map((x) => '    ' + x));
  const skills = skillsFor(f);
  if (skills.length) L.push('', 'SKILLS (load these; any other only when the work turns out to need it): ' + skills.join(', '));
  const commands = commandsFor(f);
  L.push('', 'COMMANDS', ...commands.map((c) => '  ' + c));
  const usage = usageLines(commands, o.usage);
  if (usage.length) L.push('', ...usage);
  L.push('', ...cardContract());
  if (pr) {
    const head = 'FILES CHANGED (' + (pr.files_count ?? f.files?.length ?? '?') + (pr.additions != null ? ', +' + pr.additions + '/-' + (pr.deletions ?? 0) : '') + ')';
    L.push('', head);
    if (f.files) { for (const p of f.files.slice(0, 40)) L.push('  ' + p); if (f.files.length > 40) L.push('  (' + (f.files.length - 40) + ' more: gh pr diff ' + pr.number + ' --name-only)'); }
    else L.push('  (list: gh pr diff ' + pr.number + ' --repo ' + (pr.repo_full ?? pr.repo) + ' --name-only)');
  }
  const text = L.join('\n');
  if (text.length <= BRIEF_MAX_CHARS) return text;
  const tail = '\n… (brief cut at ' + BRIEF_MAX_CHARS + ' characters; the rest: ab work --pr, ab decisions, gh pr view)';
  const cut = text.slice(0, BRIEF_MAX_CHARS - tail.length);
  return cut.slice(0, cut.lastIndexOf('\n')) + tail;
}
