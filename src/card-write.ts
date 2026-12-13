import type { DatabaseSync } from 'node:sqlite';
import { lintRaise, sqlBoardIO, writeLog, writeRaise } from './raise-core.ts';
import type { BoardBot } from '../ui/src/raisedBy.ts';
import type { SlackDraftFields } from './slack-draft.ts';

// The cards the SCRIPT writes (the stuck-item card to Eric from Grok Bot in src/rewake.ts, the placeholder card for a new PR comment in
// src/pr-comment-card.ts). Nothing is re-implemented here: the field rules, the lifecycle and the atomic board write are `ab raise`'s own
// (src/raise-core.ts). Only the script-specific parts live here: the log row says `by: 'script'` (so a bot-write check never mistakes it for a
// bot's own card), a card that already exists is left alone unless `replace` is set, and refusals come back as a result, never a throw.

type Json = Record<string, any>;

export type NewCard = {
  id: string;
  raised_by: BoardBot;
  title: string;
  context: string;
  question: string;
  what_happens_after: string;
  priority: 'high' | 'medium' | 'low';
  options?: { id: string; label: string }[];
  allowCustom?: boolean;
  card_ref?: string | null;
  /** A PR (`repo#1234`) or ticket group: a re-raise that leaves it out keeps it, which a ticket or PR link needs. */
  group?: string;
  /** Head commit the card is about (7-40 hex): a card for an older head is stale. */
  sha?: string;
  /** 'statement': a card that needs no answer and is never on Eric's turn. A bot's re-raise of the id (no kind) turns it into a normal card. */
  kind?: 'statement' | 'slack_draft';
  /** With kind slack_draft: the message, channel and thread its Send to Slack posts (src/slack-send.ts). */
  slack?: SlackDraftFields;
  /** 'quick': a card whose answer is a simple go / no-go (no diagram rule); left out, a decision. */
  tier?: 'quick' | 'decision';
};

export type WriteResult = { ok: true; created: boolean } | { ok: false; reason: 'invalid' | 'cleared' | 'archived' | 'exists'; detail?: string };

/** True when the card id was ever on the board: live, cleared (tombstone) or answered and archived. */
export function cardEverExisted(db: DatabaseSync, id: string): boolean {
  const io = sqlBoardIO(db);
  const b = io.load();
  return ('b' in b && b.b.decisions?.some((x: Json) => x.id === id)) || io.isCleared(id) || io.archived(id) || !!db.prepare('SELECT 1 FROM ui_tombstones WHERE card_id = ?').get(id);
}

/** Writes the card exactly like `ab raise` would. A new id creates it; an id already on the board is `exists` unless `replace` re-raises it. */
export function writeCard(db: DatabaseSync, card: NewCard, now: Date, opts: { replace?: boolean } = {}): WriteResult {
  const d: Json = { ...card, title: card.title.trim(), options: card.options ?? [], card_ref: card.card_ref ?? null };
  if (d.kind !== 'statement' && d.kind !== 'slack_draft') delete d.kind;
  const bad = lintRaise(d, 'raise', { statement: d.kind === 'statement' });
  if (bad) return { ok: false, reason: 'invalid', detail: bad.msg };
  const io = sqlBoardIO(db, { now: () => now });
  if (!opts.replace && cardEverExisted(db, card.id)) {
    return { ok: false, reason: io.isCleared(card.id) ? 'cleared' : io.archived(card.id) ? 'archived' : 'exists' };
  }
  const r = writeRaise(io, d, { cmd: 'raise', now, statement: true });
  if (!r.ok) return { ok: false, reason: r.rule === 'cleared' ? 'cleared' : r.rule === 'archived' ? 'archived' : 'invalid', detail: r.msg };
  writeLog(db, { at: now.toISOString(), op: 'raise', id: card.id, by: 'script', live: true });
  return { ok: true, created: r.created };
}

/** The card when it is on the board and still open (no answer, not superseded), else undefined. */
export function openCard(db: DatabaseSync, id: string): Json | undefined {
  const b = sqlBoardIO(db).load();
  return 'b' in b ? (b.b.decisions ?? []).find((d: Json) => d.id === id && !d.answer && !d.superseded_by) : undefined;
}

/** Ids of open cards (no answer, not superseded) whose id starts with `prefix`. */
export function openCardIds(db: DatabaseSync, prefix: string): string[] {
  const b = sqlBoardIO(db).load();
  return 'b' in b ? (b.b.decisions ?? []).filter((d: Json) => String(d.id).startsWith(prefix) && !d.answer && !d.superseded_by).map((d: Json) => String(d.id)) : [];
}

/**
 * Settles open cards without Eric: `answer` closes the card with a short script answer (it leaves his turn; a later writeCard with `replace` reopens it),
 * `by` folds it into another card (superseded_by). One atomic board write, logged `by: 'script'` (ops script-close / script-supersede) so it never reads as a bot write. Returns the ids changed.
 */
export function settleCards(db: DatabaseSync, ids: string[], how: { answer: string } | { by: string }, now: Date): string[] {
  const io = sqlBoardIO(db, { now: () => now });
  const done: string[] = [];
  io.tx(() => {
    const l = io.load();
    if (!('b' in l)) return { ok: false };
    const at = now.toISOString();
    for (const d of l.b.decisions ?? []) {
      if (!ids.includes(d.id) || d.answer || d.superseded_by) continue;
      if ('by' in how) { d.superseded_by = how.by; if (!d.stale_reason) d.stale_reason = `Replaced by ${how.by}`; }
      else d.answer = { answer: 'script', answer_label: how.answer, answered_by: 'script', answered_at: at };
      d.updated_at = at;
      done.push(d.id);
    }
    if (done.length) io.save(l.b);
    return { ok: true };
  });
  const at = now.toISOString();
  for (const id of done) {
    if ('by' in how) writeLog(db, { at, op: 'script-supersede', id, into: how.by, by: 'script' });
    else writeLog(db, { at, op: 'script-close', id, by: 'script' });
  }
  return done;
}

/**
 * Removes a card that is no longer open (answered or superseded) from the board and the archive, so the same id can be raised fresh: the board never restores an
 * answered card. Only for script-owned ids such as grok-unresponsive-<bot>; a card Eric cleared (tombstone) stays cleared. An open card is never touched.
 */
export function forgetClosedCard(db: DatabaseSync, id: string, now: Date): void {
  const io = sqlBoardIO(db, { now: () => now });
  io.tx(() => {
    const l = io.load();
    if (!('b' in l)) return { ok: false };
    const keep = (l.b.decisions ?? []).filter((d: Json) => d.id !== id || (!d.answer && !d.superseded_by));
    if (keep.length !== (l.b.decisions ?? []).length) { l.b.decisions = keep; io.save(l.b); }
    return { ok: true };
  });
  if (!openCard(db, id)) db.prepare('DELETE FROM archive_cards WHERE card_id = ?').run(id);
}
