// Is a wake's originating condition still true, and is there anything the bot can do about it now? (Eric, Dec 22 2026: no redundant inference.)
// Deterministic reads of what the board already stores, no state of its own. Both answers fail open: anything unknown counts as actionable, so a
// missing row or an unreadable table never loses a wake. Eric's own words (ask targets) are never judged here: they are always delivered.
import type { DatabaseSync } from 'node:sqlite';
import { claudeItemDone, CLAUDE_KEY_RE } from './claude-item.ts';
import { feedPrs, findFeedPr } from './feed-prs.ts';
import { emit } from './telemetry.ts';

export type ActionItem = { key: string; pr?: string | null; state?: string | null };

/** work_items.waiting_on values where someone or something else has to move first. Script work the board does itself counts: no bot can act on it. */
const EXTERNAL_WAITS = new Set(['review_tier', 'eric', 'eric_card', 'ci_running', 'infra_rerun', 'infra_escalation', 'quiet_hours', 'github_ready_pending',
  'merge_queued', 'merge_attempt', 'merge_pushed', 'merge_no_conflict', 'pint_queued', 'pint_fix', 'pint_fix_pushed', 'php_check']);
/** Keys whose condition dies with the PR (a comment on a merged PR may still want an answer, so comment keys are not here). */
const PR_STATE_KEY = /^(chk|blk):/;

type WorkRow = { state: string; waiting_on: string | null; resolved_at: string | null };
const workRows = (db: DatabaseSync, key: string): WorkRow[] => {
  try { return db.prepare('SELECT state, waiting_on, resolved_at FROM work_items WHERE wake_key = ?').all(key) as WorkRow[]; } catch { return []; }
};

/**
 * Why this item needs no wake any more, or null when it still does. since: when the wake was first decided (a queued or retried wake) or now.
 */
export function handledReason(db: DatabaseSync, bot: string, i: ActionItem, since: string): string | null {
  try {
    // A failed or stuck Claude run is news whatever happened on the PR; only a finished one is done once its work is pushed or handed off.
    if (CLAUDE_KEY_RE.test(i.key)) {
      if (i.state !== 'finished') return null;
      const done = claudeItemDone(db, { bot, item_key: i.key, pr: i.pr ?? null, woken_at: since });
      return done ? 'claude_run_' + done : null;
    }
    const rows = workRows(db, i.key);
    if (rows.length && rows.every((r) => r.state === 'resolved' && !!r.resolved_at && r.resolved_at >= since)) return 'work_resolved';
    if (i.pr && PR_STATE_KEY.test(i.key)) {
      const merged = db.prepare("SELECT 1 FROM ticket_events WHERE kind = 'pr.merged' AND json_extract(detail, '$.pr') = ? AND at >= ? LIMIT 1").get(i.pr, since);
      if (merged) return 'pr_merged';
    }
    return null;
  } catch { return null; }
}

/**
 * Why a REMINDER about this target would be noise: it waits on someone else and nothing changed. null = the bot can still do something.
 * Local implementation or verification work is never held back just because the board looks the same: only a recorded external wait counts.
 * A product-reply wait needs nothing here: the bot's own --status waiting:product reply already ends the target.
 */
export function externalWait(db: DatabaseSync, t: { item_key: string }): string | null {
  try {
    const open = workRows(db, t.item_key).filter((r) => r.state !== 'resolved');
    if (open.length && open.every((r) => (r.state === 'waiting' || r.state === 'blocked') && !!r.waiting_on && (EXTERNAL_WAITS.has(r.waiting_on) || r.waiting_on.startsWith('prereq:'))))
      return 'work_waiting:' + open[0].waiting_on;
    const missing = /^blk:([\w.-]+)\/(\d+):missing_approvals:/.exec(t.item_key);
    if (missing) {
      const pr = findFeedPr(feedPrs(db).prs, missing[1], Number(missing[2]));
      if (pr && Array.isArray(pr.requested) && pr.requested.length && !(pr.unresolved_count > 0) && !(pr.changes_requested_by?.length > 0)) return 'waiting_on_reviewers';
    }
    return null;
  } catch { return null; }
}

/** One row per suppression episode (uid), so a check that runs every tick is counted once. */
export function noteSuppressed(bot: string, key: string, reason: string, episode: string, at: string, pr?: string | null): void {
  emit({ source: 'wake', kind: 'wake.suppressed', event_uid: 'wake.suppressed:' + bot.toLowerCase() + ':' + key + ':' + reason + ':' + episode, occurred_at: at, bot, outcome: reason, pr: pr ?? null, meta: { item: key } });
}
