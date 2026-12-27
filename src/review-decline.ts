// Don't post on a QA review draft wakes nobody: the board settles the row as declined (review-rows.ts markAnswered)
// and QA reads the decision with `ab reviews --pr N`. A note sent with it is an answer QA must read, so it still wakes QA.
// review_decisions (telemetry.db) counts declines, the wakes they saved and re-raises of a declined draft that were suppressed.

import type { DatabaseSync } from 'node:sqlite';
import { answerTargets, hydrateRows, isDeclinedRow, type AnswerTarget } from './review-rows.ts';
import { withTelemetryDb } from './telemetry.ts';

type Json = Record<string, any>;

export type DecisionTelemetry = { repo: string; pr: number; row_id: string; card_id: string | null; decision: 'declined' | 'reraise_suppressed'; has_note: 0 | 1; bot_wake_avoided: 0 | 1 };

/**
 * One review_decisions row: ids, counts and flags only, never a comment body or note text. Never throws.
 * @no-example writes a row to the telemetry DB
 */
export function writeDecision(t: DecisionTelemetry, at: string = new Date().toISOString()): void {
  try {
    withTelemetryDb((db) => db.prepare('INSERT INTO review_decisions (ts, repo, pr, row_id, card_id, decision, has_note, bot_wake_avoided) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(at, t.repo, t.pr, t.row_id, t.card_id, t.decision, t.has_note, t.bot_wake_avoided));
  } catch { /* observational */ }
}

const boardOf = (db: DatabaseSync): Json | null => {
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  try { return row ? hydrateRows(JSON.parse(row.json)) : null; } catch { return null; }
};

/**
 * What to do with a review.answer Don't post just recorded. engaged: the decision is on the row(s) and nothing is sent
 * to a bot (a bare skip). Not engaged: forward as before (not a skip, a comment the board does not know, a skip with a note).
 */
export function handleDecline(db: DatabaseSync, p: Json, telemetry: (t: DecisionTelemetry) => void = writeDecision): { engaged: boolean } {
  if (p?.event !== 'review.answer' || p.action !== 'skip') return { engaged: false };
  const board = boardOf(db);
  if (!board) return { engaged: false };
  // A posted comment on a card's "all" is not part of the decision.
  const open = answerTargets(board, p).filter((t: AnswerTarget) => t.c.status !== 'posted');
  if (!open.length || !open.every((t) => isDeclinedRow(t.c))) return { engaged: false };
  const at = Number.isFinite(Date.parse(p.answered_at)) ? new Date(p.answered_at).toISOString() : '';
  const hasNote = typeof p.text === 'string' && p.text.trim() !== '' ? 1 : 0;
  for (const t of open) if (t.c.declined.at === at) telemetry({ repo: t.repo, pr: t.pr, row_id: t.rowId, card_id: t.cardId, decision: 'declined', has_note: hasNote, bot_wake_avoided: hasNote ? 0 : 1 });
  return { engaged: !hasNote };
}
