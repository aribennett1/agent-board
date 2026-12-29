import type { DatabaseSync } from 'node:sqlite';
import { sqlBoardIO, writeLog } from './raise-core.ts';
import { applyMergeOnlyPlan, mergeOnlyPlan } from './merge-only-cards.ts';
import { DEFAULT_REPO_DIR } from './live-work.ts';

// The stored merge-only carry (GB-336; rules in src/merge-only-cards.ts) for callers that do not already hold the board: every feed refresh
// (src/feed.ts refreshFeed, which imports this lazily so it does not import src/raise-core.ts statically). ab stamp and
// ab gh-refresh carry on the board they already hold (carryMergeOnly in bin/ab.mjs).

type Json = Record<string, any>;

/** Duplicate skips last logged per DB, so a refresh every two minutes logs them once, not every time. */
const lastDuplicates = new Map<string, string>();

/**
 * Carries the open cards hidden only by merge-only moves (mergeOnlyPlan) to their group's stamp, in one board transaction: the plan is made on a
 * snapshot outside it (git can take a while; the answers are cached), then made again on the fresh load inside it and that plan applied, so a card
 * changed or raised in between is honoured and nothing is written when nothing changed. Logs {op: 'merge-only-carry', carried, duplicates} to ui_log when it carried a card or the duplicate skips changed. No wake-ups.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { carryMergeOnlyCards } from './merge-only-carry.ts'
 * const db = open(':memory:')
 * assert.deepEqual(carryMergeOnlyCards(db, { repo: '/nonexistent' }), { carried: [], duplicates: [] })
 * ```
 */
export function carryMergeOnlyCards(db: DatabaseSync, o: { repo?: string; now?: Date; source?: string } = {}): { carried: Json[]; duplicates: { id: string; by: string }[] } {
  const now = o.now ?? new Date();
  const io = sqlBoardIO(db, { now: () => now });
  const snap = io.load();
  if (!('b' in snap) || !snap.b) return { carried: [], duplicates: [] };
  const repo = o.repo ?? (process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR);
  let plan = mergeOnlyPlan(snap.b, db, repo);
  let carried: Json[] = [];
  if (plan.carry.length) {
    io.tx(() => {
      const l = io.load();
      if (!('b' in l) || !l.b) return { ok: false };
      // Re-plan on the fresh board (git answers are cached, so this is quick): a card raised since the snapshot can cover a planned one.
      plan = mergeOnlyPlan(l.b, db, repo);
      carried = applyMergeOnlyPlan(l.b, plan, now);
      if (!carried.length) return { ok: false };
      io.save(l.b);
      return { ok: true };
    });
  }
  const dupKey = plan.duplicates.map((x) => x.id + '<' + x.by).sort().join(',');
  const where = String(db.location() ?? ':memory:');
  if (carried.length || (lastDuplicates.get(where) ?? '') !== dupKey) {
    lastDuplicates.set(where, dupKey);
    writeLog(db, { at: now.toISOString(), op: 'merge-only-carry', by: 'script', source: o.source ?? 'refresh', carried: carried.map((c) => c.id), carried_to: carried.map((c) => `${c.id}@${String(c.to).slice(0, 9)}`), duplicates: plan.duplicates });
  }
  return { carried, duplicates: plan.duplicates };
}
