import type { DatabaseSync } from 'node:sqlite';
import { ID_RE } from './raise-core.ts';
import { cardContract } from './card-builders.ts';
import { prIdentity } from './ui-modules.ts';
import { prOfRef } from './activity.ts';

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

/** "2095", "#2095", "rows-backend#2095", a PR link, a PR-scoped wake key, "decision:<id>" or a bare card id. defaultRepo names the repo of a bare number. */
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

/** The key notes are stored under: "<repo>#<n>" for a PR, "decision:<id>" for a card. */
export const briefKey = (i: BriefItem): string => (i.kind === 'pr' ? i.repo.toLowerCase() + '#' + i.number : 'decision:' + i.id);
/** How the item is written in a command. */
export const itemArg = (i: BriefItem): string => (i.kind === 'pr' ? i.repo.toLowerCase() + '#' + i.number : i.id);

const botArg = (bot: string): string => (/^[\w-]+$/.test(bot) ? bot : JSON.stringify(bot));
export const briefCommand = (item: string, bot: string): string => 'ab brief ' + item + ' --bot ' + botArg(bot);
export const handoffCommand = (item: string, bot: string): string => 'ab handoff ' + item + ' --bot ' + botArg(bot) + ' --note "what was done, what is left"';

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

/** Why a note is refused, or null. */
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

/** The note to store for a blank handoff: the reused message (marked, cut to the cap) or the placeholder. */
export function fallbackHandoffNote(m: { text: string } | null): string {
  if (!m) return HANDOFF_PLACEHOLDER;
  const t = HANDOFF_REUSED_MARK + m.text;
  return t.length <= HANDOFF_MAX ? t : t.slice(0, HANDOFF_MAX - 1).trimEnd() + '…';
}

export function saveHandoff(db: DatabaseSync, n: Omit<HandoffNote, 'id'>): HandoffNote {
  const r = db.prepare('INSERT INTO handoff_notes (item, bot, note, head_sha, at) VALUES (?, ?, ?, ?, ?)').run(n.item, n.bot, n.note.trim(), n.head_sha, n.at);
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
  ledger: { id: string; kind: string; state: string; owner: string | null; waiting_on: string | null; attempts: number; proof?: string | null }[];
  status_note: { bot: string; note: string; set_at: string; head_sha: string | null } | null;
  files: string[] | null;
  notes: HandoffNote[];
  feed_at: string | null;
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

/** The commands a bot most likely needs for this item. */
function commandsFor(f: BriefFacts): string[] {
  const arg = itemArg(f.item), b = botArg(f.bot), pr = f.pr;
  const out = [handoffCommand(arg, f.bot) + '   (when done; ' + HANDOFF_MAX + ' chars max)'];
  if (f.item.kind === 'card') out.push('ab context --bot ' + b + ' --card ' + f.item.id + '   (the card in full)', 'ab reply ' + f.item.id + ' "..." --status <working|done|waiting:eric>');
  if (pr) {
    out.push('ab work --pr ' + pr.repo + '#' + pr.number, 'ab decisions --pr ' + pr.number + '   (what Eric already decided)');
    if (f.cards.length) out.push('ab context --bot ' + b + ' --card <card id>   (one card with its whole thread)');
    out.push('gh pr view ' + pr.number + ' --repo ' + (pr.repo_full ?? pr.repo) + ' --comments   (full comment text)');
    if (f.bot === 'Engineer') {
      if (pr.branch) out.push('php-check ' + pr.branch + ' --bot Engineer');
      out.push('ab push-card --bot Engineer --pr ' + pr.number + ' --worktree <path>', 'ab build decision --bot Engineer --pr ' + pr.number + ' --raise < prose.json');
    }
    if (f.bot === 'QA' && pr.head_sha) out.push('ab qa-record --bot QA --pass|--fail ' + pr.repo + '#' + pr.number + ' ' + pr.head_sha + ' [--note "..."]');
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
export function skillsFor(f: BriefFacts): string[] {
  const out = [...(BASE_SKILLS[f.bot] ?? [])];
  const add = (s: string) => { if (!out.includes(s)) out.push(s); };
  const c = f.pr?.checks ?? {};
  const failing = (Array.isArray(c.failing) && c.failing.length > 0) || f.ledger.some((w) => w.kind === 'failed_check' && w.state !== 'resolved');
  if (f.bot === 'Engineer' && failing) add('ci-flake-triage');
  if ((f.bot === 'Engineer' || f.bot === 'Grok Bot') && (f.pr?.unresolved_count ?? 0) > 0) add('eric-writing');
  if (f.bot !== 'QA' && (f.item.kind === 'card' || f.cards.some((x) => x.open))) { add('eric-context-story'); add('bro'); }
  return out;
}

/** The brief as text: deterministic for the same facts, at most BRIEF_MAX_CHARS. */
export function renderBrief(f: BriefFacts): string {
  const arg = itemArg(f.item), L: string[] = [];
  L.push('BRIEF ' + arg + ' for ' + f.bot + (f.feed_at ? ' (PR facts as of ' + etStamp(f.feed_at) + ')' : ''));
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
    for (const t of pr.unresolved) L.push('  - ' + (t.path || '(PR)') + ' by ' + t.author + ': "' + clipText(t.body, COMMENT_CLIP, t.url) + '"', '    ' + t.url);
    if (pr.unresolved_count > pr.unresolved.length) L.push('  (' + (pr.unresolved_count - pr.unresolved.length) + ' more: gh pr view ' + pr.number + ' --comments)');
  }
  const open = f.cards.filter((c) => c.open), done = f.cards.filter((c) => !c.open);
  if (f.cards.length) {
    L.push('', 'CARDS (' + open.length + ' open, ' + done.length + ' answered or closed)');
    const line = (c: BriefCard) => '  - [' + (c.open ? (c.parked ? 'open, note parked with bot' : 'open') : c.answer ? 'answered' : 'closed') + '] ' + c.id + ': ' + clipText(c.title, 110) + (c.raised_by ? ' (' + c.raised_by + ')' : '') +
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
  L.push('', 'COMMANDS', ...commandsFor(f).map((c) => '  ' + c));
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
