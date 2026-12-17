import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_BRANCHES } from './my-pr-status.ts';

// Eric's label for a PR that another PR blocks (a draft, or a stack not based on dev), Dec 16 2026 11:18 AM ET: "Do not work on any PR with that label.
// Make no pushes to it ... I'm trying to not make churn for the CI for any PRs that are not actually ready to go." GitHub's name is "Not Ready For Tests" plus an
// emoji, so it is matched by its words. pr-watch reads the label from each PR's data (bin/gh-enrich.mjs) and keeps the labeled PRs in pr_watch_meta, which the
// work ledger, pr-watch's sends and wakeBot (src/bot-wake.ts) all read, so one place decides. Eric's own answers and nudges are never held.

type Json = Record<string, any>;
export const NOT_READY_LABEL = /^not ready for tests\b/i;

/** The label's name on a PR (GraphQL { nodes } or a plain list), or null. */
export const notReadyLabelOf = (data: Json): string | null =>
  ((data?.labels?.nodes ?? data?.labels ?? []) as Json[]).map((l) => String(l?.name ?? '')).find((n) => NOT_READY_LABEL.test(n)) ?? null;

/** GitHub's exact label name in rows-backend (the label's description there: "Adding this label will cause the CI to exit 1 early"). */
export const NOT_READY_LABEL_NAME = 'Not Ready For Tests 🚧';

/**
 * Which of Eric's PRs are hands-off (no push, merge, rerun, Pint fix, ready step, dispatch or wake; denied to the hooks even with GitHub writes on). Eric,
 * Dec 17 2026 3:24 PM ET: "I want to focus on only PRs that are important that can be merged today, in other words that are not on a stack ... in that case
 * ignore the label." So the base decides whenever it is known: not in DEFAULT_BRANCHES (stacked, draft or not) = hands-off, and the board adds the label;
 * based on dev (draft or not) = worked, whatever the label says, and the board lifts the label. Only data with no base falls back to the label.
 */
export type HandsOff = 'not_dev' | 'labeled';
export const handsOffReason = (data: Json | null | undefined): HandsOff | null =>
  data?.baseRefName ? (DEFAULT_BRANCHES.has(String(data.baseRefName)) ? null : 'not_dev') : notReadyLabelOf(data ?? {}) ? 'labeled' : null;

/** For a PR list row (a watch): its base decides when the row has one, else what pr-watch last recorded for the PR. */
export const handsOffNow = (db: DatabaseSync | null | undefined, pr: string, data: Json): boolean =>
  data?.baseRefName ? !!handsOffReason(data) : isNotReady(db, pr);

const metaKey = (pr: string) => 'not_ready:' + pr.replace(/^.*\//, '');

/** Remember (or forget) that a PR ("repo#n") carries the label. */
export function noteNotReady(db: DatabaseSync, pr: string, labeled: boolean, branch?: string | null): void {
  const bKey = 'not_ready_branch:' + pr.replace(/^.*#/, '');
  if (labeled) {
    db.prepare('INSERT INTO pr_watch_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING').run(metaKey(pr), new Date().toISOString());
    if (branch) db.prepare('INSERT INTO pr_watch_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(bKey, branch);
  } else db.prepare('DELETE FROM pr_watch_meta WHERE key IN (?, ?)').run(metaKey(pr), bKey);
}

/** Every labeled PR number and head branch the board knows (the deny list the GitHub writes switch subtracts from its exceptions). */
export function notReadyEntries(db: DatabaseSync): string[] {
  try {
    return (db.prepare("SELECT key, value FROM pr_watch_meta WHERE key LIKE 'not_ready:%' OR key LIKE 'not_ready_branch:%'").all() as { key: string; value: string }[])
      .map((r) => (r.key.startsWith('not_ready_branch:') ? r.value : r.key.slice('not_ready:'.length).replace(/^.*#/, '')));
  } catch { return []; }
}

/** True while the PR ("repo#n", with or without the owner) carries the label. */
export function isNotReady(db: DatabaseSync | null | undefined, pr: string | null | undefined): boolean {
  try { return !!db && !!pr && !!db.prepare('SELECT 1 FROM pr_watch_meta WHERE key = ?').get(metaKey(pr)); } catch { return false; } // no pr-watch tables: nothing is labeled
}
