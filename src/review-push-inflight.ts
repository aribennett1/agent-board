// Is QA still working a review of this PR? (Eric, Dec 24 2026: a deterministic gate in front of QA that looks at active jobs and coalesces bursts.)
// src/review-push-watch.ts asks before it wakes QA for a new head; a PR QA is still on is held (review_push_held) and woken once the job ends.
// In flight means, strongest first:
// - wake_queued:  a review-push wake naming this PR sits in the outbox, held for the burst window or being sent (src/bot-wake.ts holdWake).
// - qa_working:   QA made an ab call naming this PR in the last BUSY_WINDOW_MS, after its latest wake about the PR (telemetry bot_turns events).
// - qa_not_acted: QA's latest wake about this PR (any QA watcher: review push, review work) is still waiting for proof and is under IN_FLIGHT_MS old.
// Anything unreadable is not in flight: QA is woken. Never throws.
import type { DatabaseSync } from 'node:sqlite';
import { BUSY_WINDOW_MS, lastAbCallForPr } from './bot-activity.ts';

export type InFlightReason = 'wake_queued' | 'qa_working' | 'qa_not_acted';
export type InFlight = { reason: InFlightReason; since: string };
/** QA's latest ab call naming repoName#pr after `after` (ISO); null when none; undefined when telemetry is unreadable. */
export type LastQaCall = (repoName: string, pr: number, after: string) => string | null | undefined;

/** A waiting wake older than this is the re-wake backstop's (src/rewake.ts ACT_RETRY_MS, 30 minutes; not imported to keep this module light), not a running job. */
export const IN_FLIGHT_MS = 30 * 60_000;
/** A head is never held longer than this from its first deferral, whatever QA looks like. */
export const HOLD_MAX_MS = 60 * 60_000;

export const defaultLastQaCall: LastQaCall = (repoName, pr, after) => lastAbCallForPr('qa', repoName, pr, after);

export function qaReviewInFlight(db: DatabaseSync, repoName: string, pr: number, now: Date, lastCall: LastQaCall | null = defaultLastQaCall): InFlight | null {
  try {
    const queued = db.prepare("SELECT created_at, refs FROM wake_outbox WHERE task = 'review-push-watch' AND lower(bot) = 'qa' AND state IN ('held', 'sending', 'acked') AND completed_at IS NULL ORDER BY id DESC")
      .all() as { created_at: string; refs: string }[];
    const tag = `#${pr}@`;
    const q = queued.find((r) => { try { return (JSON.parse(r.refs) as string[]).some((x) => x.startsWith(tag)); } catch { return false; } });
    if (q) return { reason: 'wake_queued', since: q.created_at };

    const t = db.prepare("SELECT state, woken_at FROM wake_targets WHERE kind = 'pr' AND lower(bot) = 'qa' AND lower(pr) = lower(?) ORDER BY woken_at DESC LIMIT 1")
      .get(`${repoName}#${pr}`) as { state: string; woken_at: string } | undefined;
    if (!t?.woken_at || Number.isNaN(Date.parse(t.woken_at))) return null;
    const last = lastCall ? lastCall(repoName, pr, t.woken_at) : undefined;
    if (last && now.getTime() - Date.parse(last) < BUSY_WINDOW_MS) return { reason: 'qa_working', since: t.woken_at };
    if (t.state === 'waiting' && now.getTime() - Date.parse(t.woken_at) < IN_FLIGHT_MS) return { reason: 'qa_not_acted', since: t.woken_at };
    return null;
  } catch {
    return null;
  }
}
