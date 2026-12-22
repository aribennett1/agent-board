// The PRs in the board's stored feed. A leaf module (no board imports) so bot-wake's checks can read it without an import cycle.
import type { DatabaseSync } from 'node:sqlite';

type Json = Record<string, any>;

export function feedPrs(db: DatabaseSync): { prs: Json[]; at: string | null } {
  try {
    const row = db.prepare("SELECT json, updated_at FROM ui_feed WHERE key = 'feed'").get() as { json: string; updated_at: string } | undefined;
    const f = row ? JSON.parse(row.json) : {};
    return { prs: [...(Array.isArray(f.mine) ? f.mine : []), ...(Array.isArray(f.others) ? f.others : [])], at: row?.updated_at ?? null };
  } catch { return { prs: [], at: null }; }
}

const repoOf = (p: Json): string => String(p.repo ?? String(p.repo_full ?? '').split('/').pop() ?? '').toLowerCase();
export const findFeedPr = (prs: Json[], repo: string | null, n: number): Json | undefined => prs.find((p) => p?.number === n && (!repo || repoOf(p) === repo.toLowerCase()));
