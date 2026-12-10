// Log-only lost-Post detector. Eric tapped Post, nothing was posted and nothing says why: the board logs it, nothing more.
// Two telemetry events (source board_mutation, outcome observed, ids and numbers only, deduped by event_uid):
//  - review.post_unconfirmed: a row answered Post more than 5 minutes ago that is not posted/skipped, has no failed auto_post (QA owns those)
//    and no `attempted` review_auto_posts row at or after answered.at.
//  - review.answer_swallowed: a review.answer client_write that was turned into a note on a closed card (client_writes.closed = 1; the #2112 signature).
// It never writes the board document, never calls GitHub, never wakes a bot and never raises a card. It never throws.

import type { DatabaseSync } from 'node:sqlite';
import { emit, withTelemetryDb } from './telemetry.ts';
import { hydrateRows, postedAnswers } from './review-rows.ts';

const MIN_AGE_MS = 5 * 60_000;

/** One pass. Returns how many events it offered (already-stored ones included). */
export function reconcilePosts(db: DatabaseSync, now: Date = new Date()): number {
  try {
    const doc = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    const board = doc ? hydrateRows(JSON.parse(doc.json)) : null;
    const attempted = (repo: string, pr: number, rowId: string, at: string): boolean =>
      !!withTelemetryDb((t) => t.prepare("SELECT 1 FROM review_auto_posts WHERE repo = ? AND pr = ? AND row_id = ? AND outcome = 'attempted' AND ts >= ? LIMIT 1").get(repo, pr, rowId, at));
    let n = 0;
    for (const t of board ? postedAnswers(board) : []) {
      const at: string = t.c.answered.at;
      const age = now.getTime() - Date.parse(at);
      if (!(age > MIN_AGE_MS) || t.c.auto_post?.state === 'failed' || t.c.auto_post?.state === 'holding' || attempted(t.repo, t.pr, t.rowId, at)) continue;
      emit({
        source: 'board_mutation', kind: 'review.post_unconfirmed', outcome: 'observed', bot: 'QA', repo: t.repo, pr: String(t.pr),
        event_uid: `postlost:${t.repo}#${t.pr}:${t.rowId}:${at}`,
        meta: { row_id: t.rowId, card_id: t.cardId, answered_at: at, age_s: Math.round(age / 1000), would_block: 1 },
      });
      n++;
    }
    const swallowed = db.prepare("SELECT client_id, decision_id, created_at FROM client_writes WHERE event = 'review.answer' AND closed = 1").all() as { client_id: string; decision_id: string | null; created_at: string }[];
    for (const w of swallowed) {
      emit({
        source: 'board_mutation', kind: 'review.answer_swallowed', outcome: 'observed', bot: 'QA', occurred_at: w.created_at,
        event_uid: `swallowed:${w.client_id}`, meta: { decision_id: w.decision_id, created_at: w.created_at },
      });
      n++;
    }
    return n;
  } catch (e) {
    console.error(`post-reconcile failed: ${String((e as any)?.message ?? e).slice(0, 200)}`);
    return 0;
  }
}
