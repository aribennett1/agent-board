import type { DatabaseSync } from 'node:sqlite';
import { lintRaise, sqlBoardIO, writeLog, writeRaise } from './raise-core.ts';
import type { BoardBot } from '../ui/src/raisedBy.ts';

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
  /** 'statement': a card that needs no answer and is never on Eric's turn. A bot's re-raise of the id (no kind) turns it into a normal card. */
  kind?: 'statement';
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
  if (d.kind !== 'statement') delete d.kind;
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
