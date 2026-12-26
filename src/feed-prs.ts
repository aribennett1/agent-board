// The PRs in the board's stored feed. A leaf module (no board imports) so bot-wake's checks can read it without an import cycle.
import type { DatabaseSync } from 'node:sqlite';

type Json = Record<string, any>;

/**
 * The PRs in the stored feed (ui_feed key "feed"): Eric's (mine) then others', plus when the feed was stored. {prs: [], at: null} when
 * there is no feed or it cannot be read. Read only.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { feedPrs } from './feed-prs.ts'
 * const db = new DatabaseSync(':memory:')
 * assert.deepEqual(feedPrs(db), { prs: [], at: null })
 * db.exec('CREATE TABLE ui_feed (key TEXT, json TEXT, updated_at TEXT)')
 * db.prepare("INSERT INTO ui_feed VALUES ('feed', ?, 't1')").run(JSON.stringify({ mine: [{ number: 1 }], others: [{ number: 2 }] }))
 * assert.deepEqual(feedPrs(db), { prs: [{ number: 1 }, { number: 2 }], at: 't1' })
 * ```
 */
export function feedPrs(db: DatabaseSync): { prs: Json[]; at: string | null } {
  try {
    const row = db.prepare("SELECT json, updated_at FROM ui_feed WHERE key = 'feed'").get() as { json: string; updated_at: string } | undefined;
    const f = row ? JSON.parse(row.json) : {};
    return { prs: [...(Array.isArray(f.mine) ? f.mine : []), ...(Array.isArray(f.others) ? f.others : [])], at: row?.updated_at ?? null };
  } catch { return { prs: [], at: null }; }
}

const repoOf = (p: Json): string => String(p.repo ?? String(p.repo_full ?? '').split('/').pop() ?? '').toLowerCase();
/**
 * The feed PR with number n, in repo when given (matched case-insensitively on repo, else the name part of repo_full).
 *
 * @example
 * ```ts
 * import { findFeedPr } from './feed-prs.ts'
 * const prs = [{ number: 12, repo: 'api' }, { number: 12, repo_full: 'ROWSHR/rows-backend' }]
 * assert.equal(findFeedPr(prs, 'rows-backend', 12), prs[1])
 * assert.equal(findFeedPr(prs, null, 12), prs[0])
 * assert.equal(findFeedPr(prs, 'api', 13), undefined)
 * ```
 */
export const findFeedPr = (prs: Json[], repo: string | null, n: number): Json | undefined => prs.find((p) => p?.number === n && (!repo || repoOf(p) === repo.toLowerCase()));
