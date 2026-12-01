import type { DatabaseSync } from 'node:sqlite';
import { isCleared } from './card-lifecycle.ts';
import { isSlackDraft } from './slack-draft.ts';
import { qaRecordsOf } from './feed.ts';
import { classifyAllMine, type MyPrCard, type MyPrCtx, type MyPrRow, type MyPrStatus } from './my-pr-status.ts';
import { readPrNotes, prKey } from './pr-note.ts';
import { shaCovers } from './pr-status.ts';
import { TICKET_RE } from './ticket-links.ts';
import { prIdentity } from './ui-modules.ts';

// Reads what the board knows about each of Eric's open PRs (cards, Planner glance, Engineer's notes and wakes, the QA ledger) and
// hands it to the pure model (src/my-pr-status.ts). Runs on every board read; nothing it works out is stored.

type Json = Record<string, any>;

const TICKET = new RegExp(TICKET_RE.source, 'i');
const ticketIn = (...xs: unknown[]) => xs.map((x) => (typeof x === 'string' ? TICKET.exec(x)?.[0].toUpperCase() : undefined)).find(Boolean);
const newest = (xs: (string | null | undefined)[]) => xs.filter((x): x is string => !!x && Number.isFinite(Date.parse(x))).sort().pop() ?? null;
const isEngineer = (d: Json) => d.raised_by === 'Engineer' || /^engineer-/i.test(String(d.id));

/** Cards (open or not) tied to the PR: their card_ref, group or glance names it, or their group or id names its ticket (ROWS-n in the PR title or branch). */
function tiedCards(pr: Json, decisions: Json[], cleared: Set<string>, replyTs: (id: string) => string | undefined): MyPrCard[] {
  const me = `${pr.repo}/${pr.number}`.toLowerCase();
  const ticket = ticketIn(pr.title, pr.branch);
  return decisions
    .filter((d) => {
      const ids = [d.card_ref, d.group, d.glance?.pr?.link, d.glance?.pr?.number ? `${d.glance.pr.repo ?? ''}#${d.glance.pr.number}` : null].map((s) => prIdentity(s));
      return ids.includes(me) || (!!ticket && ticketIn(d.group, d.id) === ticket);
    })
    .map((d) => ({
      id: String(d.id), title: String(d.title ?? d.id), raised_by: d.raised_by,
      open: !d.answer && !d.superseded_by && !isCleared(d) && !cleared.has(d.id),
      at: newest([d.created_at, d.updated_at, d.answer?.answered_at, d.slack_posted?.at]) ?? '',
      ...(isSlackDraft(d) ? { draft: true } : {}),
      // slack_reply_seen holds the newest human reply handed to the posting bot (src/slack-replies.ts): one after the post means someone answered.
      ...(d.slack_posted?.at ? { posted: { at: String(d.slack_posted.at), link: d.slack_posted.permalink, replied: Number(replyTs(d.id) ?? 0) > Number(d.slack_posted.ts ?? Infinity) } } : {}),
    }));
}

/** Every open PR of Eric's with `my_status` (src/my-pr-status.ts). `stages` are the Planner glance rows, `others` the rest of the feed (for stacked PRs). */
export function withMyStatus(db: DatabaseSync, b: Json, mine: Json[], others: Json[], stages: Json[], now: Date): Json[] {
  if (!mine.length) return mine;
  const decisions: Json[] = (Array.isArray(b.decisions) ? b.decisions : []).filter((d: Json) => d && typeof d === 'object');
  const cleared = new Set((db.prepare('SELECT decision_id FROM ui_derived_state WHERE cleared_at IS NOT NULL').all() as { decision_id: string }[]).map((r) => r.decision_id));
  const notes = readPrNotes(db);
  const wakes = new Map((db.prepare("SELECT pr, woken_at FROM wake_targets WHERE kind = 'pr' AND bot = 'Engineer'").all() as { pr: string; woken_at: string }[]).map((r) => [r.pr.toLowerCase(), r.woken_at]));
  const replyOf = db.prepare('SELECT last_ts FROM slack_reply_seen WHERE card_id = ?');
  const replyTs = (id: string) => (replyOf.get(id) as { last_ts: string } | undefined)?.last_ts;
  const ledgerOf = db.prepare('SELECT last_sha, skipped FROM review_push_seen WHERE repo = ? AND pr = ?');
  const ctxOf = (p: MyPrRow): MyPrCtx => {
    const row = p as Json;
    const cards = tiedCards(row, decisions, cleared, replyTs);
    const stage = stages.find((s) => s.id === ticketIn(row.title, row.branch));
    const ledger = ledgerOf.get(row.repo_full, row.number) as { last_sha: string; skipped: number } | undefined;
    const head = String(row.head_sha ?? '');
    const qaOwed = !!ledger && !ledger.skipped && ledger.last_sha === head && !qaRecordsOf(row.repo_full, row.number).some((r) => shaCovers(r.sha, head));
    return {
      cards, qaOwed,
      productStage: stage?.stage === 'Waiting on product' ? { link: stage.product_link } : null,
      touch: newest([...cards.filter(isEngineer).map((c) => c.at), stage?.last_bot_touch, wakes.get(`${row.repo}#${row.number}`.toLowerCase())]),
      note: notes.get(prKey(row.repo_full, row.number)),
    };
  };
  const status: Map<Json, MyPrStatus> = classifyAllMine(mine as MyPrRow[] as Json[] & MyPrRow[], others as MyPrRow[], ctxOf, now);
  return mine.map((p) => ({ ...p, my_status: status.get(p) }));
}
