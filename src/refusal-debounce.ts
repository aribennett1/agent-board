import type { DatabaseSync } from 'node:sqlite';
import { reportFailure, type Failure } from './failure-hook.ts';

// Refusal triage wakes wait REFUSAL_DEBOUNCE_MS (Eric, Dec 21 2026 1:28 PM ET, card eggbot-bots-board-bugs-2026-12-21-plain: "Yes, fix both").
// A bot that fixes its card seconds after the refusal (6 s on #2487 and #2095, Dec 18 2026) used to wake Grok Bot anyway. The refusal is parked
// in the board DB by the CLI; the board server sends the wake once the window has passed unless the same card id succeeded meanwhile.
// No CLI timer: a setTimeout would keep ab.mjs alive for the whole window.
export const REFUSAL_DEBOUNCE_MS = 2 * 60_000;
// An ab handoff refused for a note over HANDOFF_MAX (EGG-DEC24-2) parks for 45 s under handoff:<bot>:<item>: QA saves a shorter note 5-15 s later,
// and wake_outbox #3028, #3061, #3090, #3093 woke Grok Bot for nothing. A successful handoff by that bot on that item clears it.
export const HANDOFF_REFUSAL_DEBOUNCE_MS = 45_000;

export function migrateRefusalDebounce(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS refusal_debounce (card_id TEXT PRIMARY KEY, failure TEXT NOT NULL, due_at TEXT NOT NULL, created_at TEXT NOT NULL)');
}

/**
 * Park a refusal wake for this card (or a handoff:<bot>:<item> key) for delayMs in refusal_debounce (created when missing); the
 * server's flushRefusalWakes sends it once due. A second refusal of the same key while one waits keeps the first due time but
 * replaces the stored failure.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { deferRefusalWake, clearRefusalWake } from './refusal-debounce.ts'
 * const db = new DatabaseSync(':memory:')
 * deferRefusalWake(db, 'qa-x', { kind: 'refusal' } as any, new Date('2026-12-01T00:00:00Z'))
 * assert.equal((db.prepare('SELECT due_at FROM refusal_debounce').get() as any).due_at, '2026-12-01T00:02:00.000Z')
 * assert.equal(clearRefusalWake(db, ['qa-x', null]), 1)
 * ```
 */
export function deferRefusalWake(db: DatabaseSync, cardId: string, f: Omit<Failure, 'now'>, now = new Date(), delayMs = REFUSAL_DEBOUNCE_MS): void {
  migrateRefusalDebounce(db);
  db.prepare('INSERT INTO refusal_debounce (card_id, failure, due_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(card_id) DO UPDATE SET failure = excluded.failure')
    .run(cardId, JSON.stringify(f), new Date(now.getTime() + delayMs).toISOString(), now.toISOString());
}

/**
 * The same card succeeded (ab raise / ab build passed): its waiting refusal wake is dropped. Deletes from refusal_debounce (created
 * when missing); blank ids are skipped. Returns how many parked wakes were dropped.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { clearRefusalWake } from './refusal-debounce.ts'
 * assert.equal(clearRefusalWake(new DatabaseSync(':memory:'), ['qa-none', undefined]), 0)
 * ```
 */
export function clearRefusalWake(db: DatabaseSync, cardIds: (string | null | undefined)[]): number {
  migrateRefusalDebounce(db);
  let n = 0;
  for (const id of new Set(cardIds.filter((x): x is string => !!x))) n += Number(db.prepare('DELETE FROM refusal_debounce WHERE card_id = ?').run(id).changes);
  return n;
}

/** Server pass: send every parked refusal wake whose window has passed, then forget it. Returns the card ids woken for. */
export async function flushRefusalWakes(db: DatabaseSync, now = new Date()): Promise<string[]> {
  migrateRefusalDebounce(db);
  const due = db.prepare('SELECT card_id, failure FROM refusal_debounce WHERE due_at <= ?').all(now.toISOString()) as { card_id: string; failure: string }[];
  const out: string[] = [];
  for (const r of due) {
    db.prepare('DELETE FROM refusal_debounce WHERE card_id = ?').run(r.card_id);
    try { await reportFailure(db, { ...JSON.parse(r.failure), now }); } catch (e) { console.error('refusal-debounce: could not send a parked refusal wake: ' + String(e)); }
    out.push(r.card_id);
  }
  return out;
}
