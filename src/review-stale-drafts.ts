// When the board sees a new head SHA on a PR (review-push-watch), every open drafted comment whose file or lines changed since the SHA it
// was drafted on (row.head) is hidden from Eric: `ab review-status ... --code-changed <sha>` stores row.code_changed {head, at}.
// The rule is the one review-auto-post uses before it posts (relocateOn: anything but `same`, or a file missing at either commit).
// A hidden comment is QA's to recheck (re-raise, or `addressed`); it is never deleted or skipped by this. See hiddenFromEric in card-lifecycle.ts.

import type { DatabaseSync } from 'node:sqlite';
import { findingOnEricsTurn } from './card-lifecycle.ts';
import { errText } from './gh.ts';
import { settled } from './review-rows.ts';
import { anchorOf, fileAtVia, realGh, relocateOn, sameCommit, type GhRunner } from './review-auto-post.ts';

type Json = Record<string, any>;

export type HideDeps = { db: DatabaseSync; runAb: (args: string[], stdin?: string) => Promise<{ code: number | null }>; gh?: GhRunner };

const reviews = (db: DatabaseSync): Json[] => {
  try {
    const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    const r = row ? JSON.parse(row.json).reviews : [];
    return Array.isArray(r) ? r : [];
  } catch { return []; }
};

/** Comments on this repo's PRs that are on Eric's turn: the ones a new head can hide. Keyed by PR number. */
export function openDraftPrs(db: DatabaseSync, repo: string): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const r of reviews(db)) {
    const ids = (Array.isArray(r?.comments) ? r.comments : []).filter((c: Json) => c?.head && findingOnEricsTurn(c)).map((c: Json) => String(c.id));
    if (r?.repo === repo && Number.isInteger(r.pr) && ids.length) out.set(r.pr, ids);
  }
  return out;
}

/** PRs on this repo whose drafted review is not closed yet and still has a card or an open comment: the ones a merge or close retires. */
export function liveReviewPrs(db: DatabaseSync, repo: string): number[] {
  return reviews(db)
    .filter((r) => r?.repo === repo && Number.isInteger(r.pr) && !r.closed && (r.card || (Array.isArray(r.comments) ? r.comments : []).some((c: Json) => c?.id && !settled(c.status))))
    .map((r) => r.pr);
}

/** Its PR merged or closed: `ab review-close` settles the open comments and clears the review's cards. True when ab took it. Never throws. */
export const retireClosedDrafts = (deps: Pick<HideDeps, 'runAb'>, repo: string, pr: number, state: 'merged' | 'closed'): Promise<boolean> =>
  deps.runAb(['review-close', `${repo}#${pr}`, '--state', state]).then((r) => r.code === 0, () => false);

/** Hides the open comments of repo#pr whose code changed between their head and `sha`. Returns the ids hidden. Never throws. */
export async function hideChangedDrafts(deps: HideDeps, repo: string, pr: number, sha: string): Promise<string[]> {
  const fileAt = fileAtVia(deps.gh ?? realGh);
  const hidden: string[] = [];
  const draft = reviews(deps.db).find((r) => r?.repo === repo && r.pr === pr);
  for (const c of draft?.comments ?? []) {
    if (!c?.head || !findingOnEricsTurn(c) || sameCommit(c.head, sha)) continue;
    const a = anchorOf(c);
    if (!a) continue;
    try {
      if ((await relocateOn(fileAt, repo, a, c.head, sha)).kind === 'same') continue;
      if ((await deps.runAb(['review-status', `${repo}#${pr}`, c.id, '--code-changed', sha])).code === 0) hidden.push(String(c.id));
    } catch (e) {
      console.error(`review-stale-drafts: ${repo}#${pr} ${c.id}: ${errText(e)}`);
    }
  }
  return hidden;
}
