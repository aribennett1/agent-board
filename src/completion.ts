// Structured completion evidence (spec sec. 4 and 8): a bot or script records that it handled a wake item, instead of proving work by
// posting a notice to Eric. A record is a claim; objective GitHub state (a passing check, a later thread reply, a resolved thread)
// is what resolves an item, and the reconciler marks the record verified when it sees that.
import type { DatabaseSync } from 'node:sqlite';
import { attentionEvent } from './attention-telemetry.ts';

export const COMPLETION_OUTCOMES = ['done', 'fixed', 'replied', 'waiting', 'not_needed', 'escalated', 'failed'] as const;
export type CompletionOutcome = (typeof COMPLETION_OUTCOMES)[number];
export type CompletionIn = { itemKey: string; bot?: string | null; outcome: CompletionOutcome; sha?: string | null; evidence?: Record<string, unknown>; source?: 'bot' | 'script' | 'say'; at?: string };
export type CompletionRow = { id: number; item_key: string; bot: string | null; outcome: CompletionOutcome; sha: string | null; evidence: Record<string, unknown>; source: string; verified: number; verified_by: string | null; verified_at: string | null; created_at: string };

/**
 * True when v is one of COMPLETION_OUTCOMES.
 *
 * @example
 * ```ts
 * import { isOutcome } from './completion.ts'
 * assert.equal(isOutcome('replied'), true)
 * assert.equal(isOutcome('maybe'), false)
 * ```
 */
export const isOutcome = (v: unknown): v is CompletionOutcome => (COMPLETION_OUTCOMES as readonly string[]).includes(String(v));

/**
 * Stores one completion record (unverified) in completion_records and emits a completion.recorded telemetry event. Returns the new
 * row id. Throws when itemKey is empty or has whitespace, outcome is not a COMPLETION_OUTCOMES value, or evidence.until is set on an
 * outcome other than "waiting". A "waiting" record always stores evidence.until ("change" when not given; src/thread-wait.ts reads it).
 * source defaults to "bot", at to now.
 *
 * @no-example writes completion_records and a telemetry event
 */
export function recordCompletion(db: DatabaseSync, c: CompletionIn): number {
  if (!c.itemKey || /\s/.test(c.itemKey)) throw new Error('recordCompletion: itemKey must be a non-empty key without spaces');
  if (!isOutcome(c.outcome)) throw new Error(`recordCompletion: outcome must be one of ${COMPLETION_OUTCOMES.join(', ')}`);
  if (c.evidence?.until != null && c.outcome !== 'waiting') throw new Error('recordCompletion: evidence.until only goes with outcome "waiting"');
  const evidence = c.outcome === 'waiting' ? { ...c.evidence, until: c.evidence?.until ?? 'change' } : (c.evidence ?? {});
  const at = c.at ?? new Date().toISOString();
  const id = Number(db.prepare('INSERT INTO completion_records (item_key, bot, outcome, sha, evidence, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(c.itemKey, c.bot ?? null, c.outcome, c.sha ?? null, JSON.stringify(evidence), c.source ?? 'bot', at).lastInsertRowid);
  attentionEvent('completion.recorded', { bot: c.bot, refs: [c.itemKey], at, outcome: c.outcome, uid: `completion:${id}`, meta: { completion_id: id, item_key: c.itemKey, source: c.source ?? 'bot', sha: c.sha ?? null } });
  return id;
}

export function verifyCompletion(db: DatabaseSync, id: number, v: { by: string; at?: string }): void {
  const at = v.at ?? new Date().toISOString();
  const r = db.prepare('UPDATE completion_records SET verified = 1, verified_by = ?, verified_at = ? WHERE id = ? AND verified = 0').run(v.by, at, id);
  if (Number(r.changes)) attentionEvent('completion.verified', { at, uid: `completion:${id}:verified`, meta: { completion_id: id, by: v.by } });
}

const rowOf = (r: Record<string, unknown>): CompletionRow => ({ ...(r as unknown as CompletionRow), evidence: (() => { try { return JSON.parse(String(r.evidence ?? '{}')); } catch { return {}; } })() });

export function completionsFor(db: DatabaseSync, itemKey: string, o: { after?: string; verifiedOnly?: boolean; outcomes?: CompletionOutcome[] } = {}): CompletionRow[] {
  const outs = o.outcomes?.length ? o.outcomes : null;
  return (db.prepare(`SELECT * FROM completion_records WHERE item_key = ? AND created_at > ? ${o.verifiedOnly ? 'AND verified = 1' : ''} ${outs ? `AND outcome IN (${outs.map(() => '?').join(',')})` : ''} ORDER BY created_at DESC, id DESC`)
    .all(itemKey, o.after ?? '', ...(outs ?? [])) as Record<string, unknown>[]).map(rowOf);
}

export const hasCompletion = (db: DatabaseSync, itemKey: string, o: { after?: string; verifiedOnly?: boolean; outcomes?: CompletionOutcome[] } = {}): boolean => completionsFor(db, itemKey, o).length > 0;
