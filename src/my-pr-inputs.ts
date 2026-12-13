import type { DatabaseSync } from 'node:sqlite';
import { isStatement, noteOf } from './card-lifecycle.ts';
import { ericsTurn } from './board-view.ts';
import { isSlackDraft } from './slack-draft.ts';
import { qaRecordsIfKnown, qaRecordsOf } from './feed.ts';
import { classifyAllMine, PR_STALLED_AFTER_MS, type MyPrCard, type MyPrCtx, type MyPrRow, type MyPrStatus, type NoteExpiry, type SayView } from './my-pr-status.ts';
import { defaultEnv, liveRuns, liveWorkFor, type LiveWorkEnv } from './live-work.ts';
import { readPrNotes, prKey } from './pr-note.ts';
import { shaCovers } from './pr-status.ts';
import { ticketIn } from './ticket-pr-link.ts';
import { prIdentity } from './ui-modules.ts';
import { hydrateRows } from './review-rows.ts';

// Reads what the board knows about each of Eric's open PRs (cards, Planner glance, Engineer's notes and wakes, the QA ledger) and
// hands it to the pure model (src/my-pr-status.ts). Runs on every board read; nothing it works out is stored.

type Json = Record<string, any>;

const newest = (xs: (string | null | undefined)[]) => xs.filter((x): x is string => !!x && Number.isFinite(Date.parse(x))).sort().pop() ?? null;
const isEngineer = (d: Json) => d.raised_by === 'Engineer' || /^engineer-/i.test(String(d.id));

/** A Slack draft Eric answered Send counts as posted even when the bot never ran `ab slack-posted`. */
const sentWithoutRecord = (d: Json) => isSlackDraft(d) && !d.slack_posted?.at && (d.answer?.action === 'send' || d.answer?.answer === 'send') && !!d.answer?.answered_at;

/** Cards (open or not) tied to the PR: their card_ref, group or glance names it, or their group or id names its ticket (ROWS-n in the PR title or branch). */
function tiedCards(pr: Json, board: Json, decisions: Json[], cleared: Set<string>, replyTs: (id: string) => string | undefined, handled: (id: string) => boolean): MyPrCard[] {
  const me = `${pr.repo}/${pr.number}`.toLowerCase();
  const ticket = ticketIn(pr.title, pr.branch);
  const tied = decisions.filter((d) => {
    if (isStatement(d)) return false; // a statement waits on nobody: it is never a card tied to the PR
    const ids = [d.card_ref, d.group, d.glance?.pr?.link, d.glance?.pr?.number ? `${d.glance.pr.repo ?? ''}#${d.glance.pr.number}` : null].map((s) => prIdentity(s));
    return ids.includes(me) || (!!ticket && ticketIn(d.group, d.id) === ticket);
  });
  // The nudge in the question's thread: another tied Slack card in the same channel with a thread_ts (and maybe a permalink).
  const followUpOf = (d: Json) => tied.find((x) => x !== d && isSlackDraft(x) && x.slack?.thread_ts && x.slack?.channel_id === d.slack?.channel_id);
  return tied.map((d) => {
    const sent = sentWithoutRecord(d);
    const follow = sent ? followUpOf(d) : undefined;
    const postedAt = d.slack_posted?.at ? String(d.slack_posted.at) : sent ? String(d.answer.answered_at) : undefined;
    const link = d.slack_posted?.permalink ?? (sent ? follow?.slack?.permalink : undefined);
    const ts = d.slack_posted?.ts ?? (sent ? follow?.slack?.thread_ts : undefined);
    // Open: the one rule Home uses (ericsTurn, src/board-view.ts). His note parked with the bot (held) is still open work, the bot's.
    const turn = ericsTurn(d, board);
    const live = !cleared.has(d.id) && (turn.open || turn.held);
    const parked = turn.open ? undefined : noteOf(d);
    const chosen = d.answer && typeof d.answer.answer === 'string' && !['custom', 'send', 'decline'].includes(d.answer.answer) && d.answer.answered_at;
    return {
      id: String(d.id), title: String(d.title ?? d.id), raised_by: d.raised_by,
      open: live,
      ...(live && parked ? { parked: { at: parked.at }, ...(handled(String(d.id)) ? { deferred: true } : {}) } : {}),
      at: newest([d.created_at, d.updated_at, d.answer?.answered_at, d.slack_posted?.at]) ?? '',
      ...(isSlackDraft(d) ? { draft: true } : {}),
      ...(typeof d.question === 'string' ? { question: d.question } : {}),
      ...(chosen ? { answer: { id: d.answer.answer, label: String(d.answer.answer_label ?? d.answer.answer), at: String(d.answer.answered_at) } } : {}),
      // slack_reply_seen holds the newest human reply handed to the posting bot (src/slack-replies.ts): one after the post means someone answered.
      ...(postedAt ? { posted: { at: postedAt, link, replied: Number(replyTs(d.id) ?? 0) > Number(ts ?? Infinity) } } : {}),
    };
  });
}

/** A scheduled bot follow-up for the PR: a future notification naming it or its ticket, a pending wake, a pending re-wake on a tied card. */
function followUpOf(db: DatabaseSync, row: Json, cards: MyPrCard[], now: Date): MyPrCtx['followUp'] {
  const ref = `${row.repo}#${row.number}`.toLowerCase();
  const full = `${row.repo_full}#${row.number}`.toLowerCase();
  const ticket = ticketIn(row.title, row.branch);
  const names = (...xs: unknown[]) => xs.some((x) => {
    const t = String(x ?? '').toLowerCase();
    return [ref, full, String(row.link ?? '').toLowerCase()].some((k) => k && t.includes(k)) || (!!ticket && new RegExp(`\\b${ticket}\\b`, 'i').test(t));
  });
  const nowIso = now.toISOString();
  // A bot's "next update" lives on a notification or, for a statement that answered no question of his, on its activity row (src/notices.ts).
  const pending = [
    ...db.prepare('SELECT bot, text, link, next_update FROM ui_notifications WHERE cleared_at IS NULL AND next_update IS NOT NULL').all() as Json[],
    ...db.prepare("SELECT bot, text, json_extract(data, '$.link') AS link, json_extract(data, '$.next_update') AS next_update FROM activity_log WHERE source = 'bot' AND json_extract(data, '$.next_update') IS NOT NULL AND at > ?").all(new Date(now.getTime() - 2 * 86400_000).toISOString()) as Json[],
  ];
  for (const n of pending) {
    if (Date.parse(n.next_update) > now.getTime() && names(n.link, n.text)) return { at: n.next_update, by: n.bot };
  }
  const since = new Date(now.getTime() - PR_STALLED_AFTER_MS).toISOString();
  const wake = db.prepare("SELECT bot, woken_at FROM wake_targets WHERE kind = 'pr' AND lower(pr) IN (?, ?) AND state IN ('waiting', 'pending', 'woken') AND woken_at > ? AND woken_at <= ? ORDER BY woken_at DESC").get(ref, full, since, nowIso) as Json | undefined;
  if (wake) return { at: wake.woken_at, by: wake.bot };
  const ask = db.prepare("SELECT bot, woken_at, updated_at FROM ask_rewakes WHERE item_key IN (?, 'decision:' || ?) AND state IN ('pending', 'woken')");
  for (const c of cards) {
    const r = ask.get(c.id, c.id) as Json | undefined;
    if (r) return { at: r.woken_at ?? r.updated_at, by: r.bot };
  }
  return null;
}

/** The board's cards and the board-side lookups tiedCards needs (cleared cards, Slack replies, handled re-wakes). */
function boardCardLookups(db: DatabaseSync, board: Json) {
  const decisions: Json[] = (Array.isArray(board?.decisions) ? board.decisions : []).filter((d: Json) => d && typeof d === 'object');
  const cleared = new Set((db.prepare('SELECT decision_id FROM ui_derived_state WHERE cleared_at IS NOT NULL').all() as { decision_id: string }[]).map((r) => r.decision_id));
  const replyOf = db.prepare('SELECT last_ts FROM slack_reply_seen WHERE card_id = ?');
  const replyTs = (id: string) => (replyOf.get(id) as { last_ts: string } | undefined)?.last_ts;
  // A parked revise whose re-wake the bot already handled (and none is pending or woken): the bot deferred the card.
  const rewakeStates = db.prepare("SELECT state FROM ask_rewakes WHERE item_key IN (?, 'decision:' || ?)");  // the rewake ledger keys cards as decision:<id>
  const handled = (id: string) => { const st = (rewakeStates.all(id, id) as { state: string }[]).map((r) => r.state); return st.includes('handled') && !st.some((x) => x === 'pending' || x === 'woken'); };
  return { board: board ?? {}, decisions, cleared, replyTs, handled };
}

/** The board cards tied to one PR (its card_ref, group or ticket), the same ones withMyStatus gives classifyMine. pr: {repo, number, title?, branch?}. */
export function tiedCardsOf(db: DatabaseSync, pr: Json): MyPrCard[] {
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  let board: Json = {};
  try { board = row ? hydrateRows(JSON.parse(row.json)) : {}; } catch { /* an unreadable board ties nothing */ }
  const { decisions, cleared, replyTs, handled } = boardCardLookups(db, board);
  return tiedCards(pr, board, decisions, cleared, replyTs, handled);
}

/** "<repo_full>#<n>" of every PR the ready watch (src/pr-ready-watch.ts) saw merged. A board DB without the table has none. */
function mergedSet(db: DatabaseSync): Set<string> {
  try { return new Set((db.prepare('SELECT repo, pr FROM pr_merged_seen').all() as { repo: string; pr: number }[]).map((r) => `${r.repo}#${r.pr}`)); } catch { return new Set(); }
}

/** The bots whose `ab say` lines describe work on a PR (dr eggbot and Grok Bot only talk about the board itself). */
const SAY_BOTS = ['Engineer', 'QA', 'Planner'];

/** A say line as one plain line: links keep their text, markdown marks go, only the first line stays. */
export const sayLine = (t: unknown): string => String(t ?? '').split('\n').map((l) => l.trim()).find(Boolean)?.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim() ?? '';

/** The newest `ab say` about a PR from a working bot: an activity-log row (a statement that answered nothing) or a notification, by the PR's refs or link. */
export function newestSay(db: DatabaseSync, row: Json): SayView | null {
  const refs = [`${row.repo}#${row.number}`, `${row.repo_full ?? row.repo}#${row.number}`].map((s) => s.toLowerCase());
  const marks = SAY_BOTS.map(() => '?').join(',');
  const a = db.prepare(`SELECT at, bot, text FROM activity_log WHERE source = 'bot' AND text IS NOT NULL AND lower(pr) IN (?, ?) AND bot IN (${marks}) ORDER BY at DESC LIMIT 1`).get(refs[0], refs[1], ...SAY_BOTS) as { at: string; bot: string; text: string } | undefined;
  const n = row.link ? db.prepare(`SELECT created_at AS at, bot, text FROM ui_notifications WHERE link = ? AND bot IN (${marks}) ORDER BY created_at DESC LIMIT 1`).get(row.link, ...SAY_BOTS) as { at: string; bot: string; text: string } | undefined : undefined;
  const pick = [a, n].filter((x): x is { at: string; bot: string; text: string } => !!x && !!sayLine(x.text)).sort((x, y) => (x.at < y.at ? 1 : -1))[0];
  return pick ? { bot: pick.bot, text: sayLine(pick.text), at: pick.at } : null;
}

/**
 * Whether Engineer's `ab pr-status` note has been overtaken: the PR head is not the one the note was written against (head), or a
 * newer say exists (say). A note from before heads were recorded uses the QA push ledger: it saw this head after the note was written.
 * A note with no recorded head also expires when a push or a failed check landed after it (`since`: the head commit's date, and when a failed
 * check was first seen), so a stale "Waiting on you" never sits over a failing test (rows-backend#2095, a Dec 9 note).
 */
export function noteExpiry(note: { set_at: string; head_sha?: string | null } | undefined, head: string, say: SayView | null, ledger?: { last_sha: string; updated_at: string }, since?: { committedAt?: string | null; failedAt?: string | null }): NoteExpiry | null {
  if (!note) return null;
  const set = Date.parse(note.set_at);
  if (head && note.head_sha && note.head_sha !== head) return 'head';
  if (head && !note.head_sha && ledger && ledger.last_sha === head && Date.parse(ledger.updated_at) > set) return 'head';
  if (!note.head_sha && since?.committedAt && Date.parse(since.committedAt) > set) return 'head';
  if (!note.head_sha && since?.failedAt && Date.parse(since.failedAt) > set) return 'check';
  if (say && Date.parse(say.at) > Date.parse(note.set_at)) return 'say';
  return null;
}

/** Every open PR of Eric's with `my_status` (src/my-pr-status.ts). `stages` are the Planner glance rows, `others` the rest of the feed (for stacked PRs). */
/** `qaRecords` is a test hook: QA's recorded reviews of a PR, or undefined when they are unknown (the QA line and blocker are then left out). */
export function withMyStatus(db: DatabaseSync, b: Json, mine: Json[], others: Json[], stages: Json[], now: Date, qaRecords: (repoFull: string, pr: number) => MyPrCtx['qa'] = qaRecordsIfKnown, liveEnv: LiveWorkEnv = defaultEnv(now)): Json[] {
  if (!mine.length) return mine;
  const { board, decisions, cleared, replyTs, handled } = boardCardLookups(db, b);
  const notes = readPrNotes(db);
  const wakes = new Map((db.prepare("SELECT pr, woken_at FROM wake_targets WHERE kind = 'pr' AND bot = 'Engineer'").all() as { pr: string; woken_at: string }[]).map((r) => [r.pr.toLowerCase(), r.woken_at]));
  const ledgerOf = db.prepare('SELECT last_sha, skipped FROM review_push_seen WHERE repo = ? AND pr = ?');
  const pushLedger = db.prepare('SELECT last_sha, updated_at FROM review_push_seen WHERE repo = ? AND pr = ?');
  // When a check of this PR last failed (first seen by pr-watch, not a seeded backlog row, or the ledger's item).
  const failedAtOf = (row: Json): string | null => {
    const at: string[] = [];
    for (const sql of ["SELECT MAX(first_seen) AS at FROM pr_watch_seen WHERE pr = ? AND kind = 'failed_check' AND coalesce(delivery, '') <> 'seeded'",
      "SELECT MAX(first_seen_at) AS at FROM work_items WHERE pr = ? AND kind IN ('failed_check', 'infra_check')"]) {
      try { const r = db.prepare(sql).get(`${row.repo}#${row.number}`) as { at: string | null } | undefined; if (r?.at) at.push(r.at); } catch { /* table not there: no evidence */ }
    }
    return at.sort().pop() ?? null;
  };
  const mergedPrs = mergedSet(db);
  const runs = liveRuns(liveEnv);
  const ctxOf = (p: MyPrRow): MyPrCtx => {
    const row = p as Json;
    const cards = tiedCards(row, board, decisions, cleared, replyTs, handled);
    const stage = stages.find((s) => s.id === ticketIn(row.title, row.branch));
    const ledger = ledgerOf.get(row.repo_full, row.number) as { last_sha: string; skipped: number } | undefined;
    const head = String(row.head_sha ?? '');
    const note = notes.get(prKey(row.repo_full, row.number));
    const say = newestSay(db, row);
    const qaOwed = !!ledger && !ledger.skipped && ledger.last_sha === head && !qaRecordsOf(row.repo_full, row.number).some((r) => shaCovers(r.sha, head));
    return {
      cards, qaOwed,
      productStage: stage?.stage === 'Waiting on product' ? { link: stage.product_link } : null,
      touch: newest([...cards.filter(isEngineer).map((c) => c.at), stage?.last_bot_touch, wakes.get(`${row.repo}#${row.number}`.toLowerCase())]),
      note,
      noteExpired: noteExpiry(note, head, say, pushLedger.get(row.repo_full, row.number) as { last_sha: string; updated_at: string } | undefined, note && !note.head_sha ? { committedAt: typeof row.head_committed_at === 'string' ? row.head_committed_at : null, failedAt: failedAtOf(row) } : undefined),
      say,
      followUp: followUpOf(db, row, cards, now),
      qa: qaRecords(row.repo_full, row.number),
      merged: (n) => mergedPrs.has(`${row.repo_full}#${n}`),
    };
  };
  const status: Map<Json, MyPrStatus> = classifyAllMine(mine as MyPrRow[] as Json[] & MyPrRow[], others as MyPrRow[], ctxOf, now);
  return mine.map((p) => {
    const live_work = liveWorkFor(db, p as { repo: string; repo_full?: string; number: number; branch?: string }, liveEnv, runs);
    return { ...p, my_status: status.get(p), ...(live_work ? { live_work } : {}) };
  });
}
