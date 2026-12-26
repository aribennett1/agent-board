// The activity log (spec sec. 4): everything that is neither a decision for Eric (a card) nor an answer to a question he asked
// (a notification). Routine QA reviews, Engineer pushes, CI progress, merge work, monitoring, bot-to-bot traffic, retries and
// recoveries. Rows carry a templated one-line text plus the source text (kept for later qualitative review), never notify him,
// never count toward a badge, and are read with `ab activity` or GET /api/activity.
import type { DatabaseSync } from 'node:sqlite';
import { recordEvent } from './ticket-events.ts';
import { attentionEvent } from './attention-telemetry.ts';

export const ACTIVITY_CATEGORIES = ['qa_review', 'engineer_work', 'ci', 'merge', 'monitoring', 'internal', 'completion', 'recovery', 'card_announce', 'refusal', 'other'] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

export type ActivityIn = {
  kind: string;
  category?: ActivityCategory;
  bot?: string | null;
  itemKey?: string | null;
  pr?: string | null;
  ticket?: string | null;
  text?: string | null;
  data?: Record<string, unknown>;
  source?: 'bot' | 'script';
  at?: string;
  /** Why this did not become a notification (telemetry notice.suppressed reason). */
  suppressed?: string;
};

const SCRIPT_TAIL = /\(This action was performed via scheduled script, not a bot\.\)\s*$/;

/** "repo#N" from an item key, a PR link or a "#N" mention. */
export function prOfRef(...xs: unknown[]): string | null {
  for (const x of xs) {
    if (typeof x !== 'string') continue;
    const k = /^(?:pr|mypr|prc|chk|blk|ci|rev):([\w.-]+)\/(\d+)/.exec(x);
    if (k) return `${k[1]}#${k[2]}`;
    const u = /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/.exec(x);
    if (u) return `${u[1]}#${u[2]}`;
  }
  return null;
}
const ticketOf = (...xs: unknown[]): string | null => {
  for (const x of xs) { const m = typeof x === 'string' ? /\b(ROWS-\d+)\b/i.exec(x) : null; if (m) return m[1].toUpperCase(); }
  return null;
};

/**
 * The category of a statement no one asked for, from its words. Deterministic and coarse: it only picks the activity-log bucket,
 * it never decides whether something reaches Eric (nothing here does).
 */
export function categoryOf(bot: string | null | undefined, text: string): ActivityCategory {
  const t = text.toLowerCase();
  if (/\b(raise|raising|put up|putting up|will raise|about to raise|going to raise)\b[^.]{0,40}\bcard\b/.test(t)) return 'card_announce';
  if (/\b(ci|check|checks|test job|workflow|pipeline|queued|runner)\b/.test(t) && /\b(fail|failed|pass|passed|green|red|queued|running|pending|rerun)\b/.test(t)) return 'ci';
  if (/\b(merge conflict|conflicts?|merged? (dev|the base)|base merge|rebase)\b/.test(t)) return 'merge';
  if (/\b(refused|linter|lint)\b/.test(t)) return 'refusal';
  if (/\b(retried|retry|re-?woke|reminder|recovered|restarted)\b/.test(t)) return 'recovery';
  if (bot === 'QA' || /\b(review(ed)?|passed my review|qa)\b/.test(t)) return 'qa_review';
  if (bot === 'Engineer' || /\b(pushed|fixed|commit)\b/.test(t)) return 'engineer_work';
  return 'other';
}

/** The templated one-liner for an activity row: who, what kind, which item. */
export function activityText(a: { kind: string; category: string; bot?: string | null; pr?: string | null; ticket?: string | null; itemKey?: string | null }): string {
  const who = a.bot ?? 'script';
  const on = a.pr ?? a.ticket ?? a.itemKey ?? null;
  return `${who}: ${a.category.replace(/_/g, ' ')} (${a.kind})${on ? ` on ${on}` : ''}`;
}

/**
 * Writes one activity row (and its ticket-ledger event). Never throws; returns the row id or null. Fills what is left out: at (now), source
 * ("script" when the text ends with the scheduled-script line), category (categoryOf), pr and ticket (from the item key, data.link or
 * text), and the templated one-liner. a.suppressed also emits a notice.suppressed telemetry event.
 *
 * @no-example writes activity_log, a ticket event and telemetry
 */
export function recordActivity(db: DatabaseSync, a: ActivityIn): number | null {
  try {
    const at = a.at ?? new Date().toISOString();
    const text = a.text ?? null;
    const source = a.source ?? (text && SCRIPT_TAIL.test(text) ? 'script' : 'bot');
    const category = a.category ?? categoryOf(a.bot, text ?? '');
    const link = typeof a.data?.link === 'string' ? a.data.link : null;
    const pr = a.pr ?? prOfRef(a.itemKey, link, text);
    const ticket = a.ticket ?? ticketOf(a.itemKey, link, text);
    const template = activityText({ kind: a.kind, category, bot: a.bot, pr, ticket, itemKey: a.itemKey });
    const id = Number(db.prepare('INSERT INTO activity_log (at, bot, kind, category, item_key, pr, ticket, text, template, data, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(at, a.bot ?? null, a.kind, category, a.itemKey ?? null, pr, ticket, text, template, a.data ? JSON.stringify(a.data) : null, source).lastInsertRowid);
    if (ticket) recordEvent(db, { ticket: [ticket], bot: source === 'script' ? 'script' : a.bot ?? 'script', kind: 'bot.activity', at, detail: { category, kind: a.kind, text: template, ...(link ? { link } : {}) }, source_key: `activity:${id}` });
    if (a.suppressed) attentionEvent('notice.suppressed', { bot: a.bot, refs: [a.itemKey, pr], at, outcome: a.suppressed, uid: `activity:${id}:suppressed`, meta: { activity_id: id, category, kind: a.kind, source, reason: a.suppressed }, metrics: { text_chars: text?.length ?? 0 } });
    return id;
  } catch { return null; }
}

export type ActivityQuery = { bot?: string; pr?: string; since?: string; limit?: number };
/**
 * Activity rows, newest first, filtered by bot (case-insensitive), pr ("repo#N") and since (ISO), up to limit (default 50, max 500).
 * data is parsed from JSON. Read only.
 *
 * @no-example reads activity_log from the board database
 */
export function listActivity(db: DatabaseSync, q: ActivityQuery = {}): Record<string, unknown>[] {
  const where: string[] = [], params: (string | number)[] = [];
  if (q.bot) { where.push('lower(bot) = ?'); params.push(q.bot.toLowerCase()); }
  if (q.pr) { where.push('pr = ?'); params.push(q.pr); }
  if (q.since) { where.push('at >= ?'); params.push(q.since); }
  const limit = Math.min(Math.max(1, q.limit ?? 50), 500);
  return (db.prepare(`SELECT id, at, bot, kind, category, item_key, pr, ticket, template, text, data, source FROM activity_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY at DESC, id DESC LIMIT ${limit}`).all(...params) as Record<string, unknown>[])
    .map((r) => ({ ...r, data: typeof r.data === 'string' ? JSON.parse(r.data) : null }));
}
