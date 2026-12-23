import type { DatabaseSync } from 'node:sqlite';
import { gateOf, needsMoreReviewers, withStale } from './review-gate.ts';
import { DEFAULT_BRANCHES, PR_STALLED_AFTER_MS, readyChoice } from './my-pr-status.ts';
import { tiedCardsOf } from './my-pr-inputs.ts';

// Merge blockers on one of Eric's open PRs (or one he took over from Zach), worked out from the PR data pr-watch already reads
// (bin/gh-enrich.mjs prDataAsync) plus the board's cards. Pure except stuckDraftOf, which reads the board's tied cards.
// Each blocker is one pr-watch event (kind = the blocker), keyed per head SHA, so it wakes Engineer once per head and is cleared
// when the blocker is gone (src/pr-watch.ts).
//   conflict           GitHub says the PR conflicts with its base (mergeable CONFLICTING): the same test as the My PRs chip
//                      "Merge conflicts with the base branch" (src/my-pr-status.ts) and the review-gate matrix (ui/src/gateItems.ts).
//   base_behind        the head is behind its own base branch (baseRef.compare behindBy > 0). FYI only: nobody merges the base in just because a PR is behind (Eric, Dec 18 2026 9:20 AM ET);
//                      dev goes in only with a commit pushed for another reason, so it rides a wake and never wakes alone.
//   missing_approvals  the rows-backend Review gate comment still lists human approvals as missing (src/review-gate.ts parse) AND no human reviewer
//                      is on the PR (none requested, none with a standing review), or an unmet required approver is not on it. With enough assigned the PR waits on its reviewers: no blocker, so
//                      no wake, no reminders (its wake target is closed as gone), and it returns, with a fresh wake, if the assigned drop below the need.
//   resolved_unfixed   a resolved review thread opened by someone else, whose commented lines did not change (not outdated) and that has
//                      no reply: resolved without a fix or a reason (lesson resolved-bugbot-needs-a-fix).
//   stuck_draft        a draft with no GitHub activity for a day, not kept a draft by Eric's own choice on a card, and not stacked on
//                      another open PR (those wait on their base PR, not on Engineer).

type Json = Record<string, any>;

/** Appended to a missing_approvals snippet when the gate comment predates the head; not part of the blocker's state (src/pr-watch.ts wake items). */
export const GATE_STALE_NOTE = ' (the gate has not re-run since the last push)';
export const BLOCKER_KINDS = ['conflict', 'base_behind', 'missing_approvals', 'resolved_unfixed', 'stuck_draft'] as const;
export type BlockerKind = (typeof BLOCKER_KINDS)[number];
export const isBlockerKind = (k: unknown): k is BlockerKind => (BLOCKER_KINDS as readonly unknown[]).includes(k);
/** Blockers that never wake Engineer on their own: they ride an act wake as FYI. */
export const FYI_BLOCKERS = new Set<BlockerKind>(['base_behind']);

export const DEV_MERGE_SCRIPT = '/workspace/eric-skills/ops/dev-merge-loop.sh';

export type Blocker = {
  kind: BlockerKind;
  /** `${head sha}:<kind>`; resolved_unfixed is `resolved_unfixed:<sorted thread comment ids>`, the same across pushes. */
  ext_id: string;
  snippet: string;
  url: string;
  path: string | null;
  line: number | null;
};

const short = (sha: string) => sha.slice(0, 7);

/**
 * A real merge conflict: GitHub's mergeable is CONFLICTING and the head does not already contain its base's tip. A head with
 * behindBy 0 merges as a fast-forward, so CONFLICTING there is GitHub's stale or failed check (#2014 at 8c3206b, which contains
 * base 75ed240, flipped CONFLICTING/UNKNOWN all day and re-woke Engineer). UNKNOWN means not computed yet and is never a conflict.
 */
export const isConflicting = (data: Json): boolean => data?.mergeable === 'CONFLICTING' && data?.baseRef?.compare?.behindBy !== 0;
/** "<base> (tip 75ed240)": the PR's base branch and its real tip, for conflict text (the blocker key carries the head SHA, not the base). */
export const baseWithTip = (data: Json): string => `${data?.baseRefName ?? 'its base'}${data?.baseRefOid ? ` (tip ${short(String(data.baseRefOid))})` : ''}`;
const prUrl = (data: Json, repo: string, n: number) => String(data?.url ?? `https://github.com/ROWSHR/${repo}/pull/${n}`);

/** The blockers of one PR that can be read from GitHub data alone (everything but stuck_draft). */
export function githubBlockers(data: Json, repo: string, n: number): Blocker[] {
  const out: Blocker[] = [];
  const sha = String(data?.headRefOid ?? '');
  const link = prUrl(data, repo, n);
  const base = String(data?.baseRefName ?? 'the base branch');

  if (isConflicting(data)) {
    out.push({ kind: 'conflict', ext_id: `${sha}:conflict`, snippet: `merge conflicts with ${baseWithTip(data)} at head ${short(sha)}: fix them through ${DEV_MERGE_SCRIPT} --resolve ${data?.headRefName ?? '<branch>'}, never a hand merge`, url: link, path: null, line: null });
  }

  const behind = Number(data?.baseRef?.compare?.behindBy ?? 0);
  if (behind > 0) {
    out.push({ kind: 'base_behind', ext_id: `${sha}:base_behind`, snippet: `${behind} commit${behind === 1 ? '' : 's'} behind ${base}; FYI only, nobody merges the base in just because a PR is behind (it goes in with the next commit pushed for another reason). Never merge the base by hand`, url: link, path: null, line: null });
  }

  if (!data?.isDraft) {
    const g0 = gateOf(data?.comments?.nodes ?? []);
    const g = g0 ? withStale(g0, sha) : null;
    // A stale gate comment describes the previous head: it says nothing about this one (#2648 at d69141d, Dec 22 2026, right after a dev merge).
    // Once the gate re-runs at this head it is judged as usual.
    if (g && !g.met && !g.stale) {
      const missing = g.items.filter((i) => !i.ok && (i.kind === 'approvals' || i.kind === 'required'));
      if (missing.length && needsMoreReviewers(g, data)) {
        out.push({ kind: 'missing_approvals', ext_id: `${sha}:missing_approvals`, snippet: `review gate (Tier ${g.tier}): ${missing.map((i) => i.text.replace(/`/g, '')).join('; ')}`, url: link, path: null, line: null });
      }
    }
  }

  // One item per PR, not per thread: a PR can have dozens of old resolved threads (20 on #1838), and one item keeps the wake readable.
  const unfixed: { author: string; url: string; path: string | null; line: number | null; id: string }[] = [];
  for (const t of data?.reviewThreads?.nodes ?? []) {
    if (!t?.isResolved || t?.isOutdated) continue;
    const cs: Json[] = t?.comments?.nodes ?? [];
    const first = cs[0];
    if (!first?.url || cs.length > 1) continue;
    const author = String(first.author?.login ?? 'unknown');
    if (author.toLowerCase() === 'aribennett1') continue; // Eric's own thread is not a review to answer
    const cid = /(?:discussion_r|[?&]comment=)(\d+)/.exec(String(first.url))?.[1] ?? String(first.url);
    unfixed.push({ author, url: String(first.url), path: t.path ?? null, line: t.line ?? t.originalLine ?? null, id: cid });
  }
  if (unfixed.length) {
    const shown = unfixed.slice(0, 3).map((u) => `${u.author}${u.path ? ` ${u.path}${u.line ? `:${u.line}` : ''}` : ''}`).join(', ');
    const more = unfixed.length > 3 ? ` and ${unfixed.length - 3} more` : '';
    // Keyed by the threads, not the head: the same vetted threads on a new push are the same blocker (#2519, Dec 23 2026: Bugbot comment
    // 4969936665 woke Engineer again at 594f327 and 92d8931 after it was verified fixed). A different set of threads is a new blocker.
    const threads = [...new Set(unfixed.map((u) => u.id))].sort().join(',');
    out.push({ kind: 'resolved_unfixed', ext_id: `resolved_unfixed:${threads}`, snippet: `${unfixed.length} resolved review thread${unfixed.length === 1 ? '' : 's'} with no change to the commented lines and no reply (${shown}${more}): check for a fix or reply with the reason`, url: unfixed[0].url, path: null, line: null });
  }
  return out;
}

/** Eric's latest ready choice on a card tied to this PR is "keep it a draft". */
export function draftHeld(db: DatabaseSync, data: Json, repo: string, n: number): boolean {
  if (!data?.isDraft) return false;
  const cards = tiedCardsOf(db, { repo, number: n, title: data?.title, branch: data?.headRefName });
  const choice = cards.filter((c) => readyChoice(c)).sort((x, y) => Date.parse(y.answer!.at) - Date.parse(x.answer!.at))[0];
  return !!choice && readyChoice(choice) === 'hold';
}

/** A draft stuck with nobody moving it. Reads the board's cards tied to the PR for Eric's "keep as draft" choice. */
export function stuckDraftOf(db: DatabaseSync, data: Json, repo: string, n: number, now: Date): Blocker | null {
  if (!data?.isDraft) return null;
  const updated = Date.parse(String(data?.updatedAt ?? ''));
  if (!Number.isFinite(updated) || now.getTime() - updated <= PR_STALLED_AFTER_MS) return null;
  const base = String(data?.baseRefName ?? '');
  if (base && !DEFAULT_BRANCHES.has(base)) return null; // stacked: it waits on its base PR
  if (draftHeld(db, data, repo, n)) return null;
  const sha = String(data?.headRefOid ?? '');
  const days = Math.floor((now.getTime() - updated) / 86_400_000);
  return { kind: 'stuck_draft', ext_id: `${sha}:stuck_draft`, snippet: `draft with no GitHub activity for ${days} day${days === 1 ? '' : 's'}: push it toward ready for review, or raise a card if it needs Eric's call`, url: prUrl(data, repo, n), path: null, line: null };
}

/**
 * The board's ready steps (work item `ready:<repo>/<n>`, kind ready_setup) are marking the PR ready and requesting its reviewers, or finished
 * within READY_SETUP_GRACE_MS: the reviewers it assigns are not on GitHub yet, so a missing_approvals read now is transient (#2678 at 9d48f9c,
 * Dec 22 2026: fired in the same second ready:rows-backend/2678 resolved, and cleared on the next pass).
 */
export const READY_SETUP_GRACE_MS = 10 * 60_000;
export function readySetupRecent(db: DatabaseSync, repo: string, n: number, now: Date): boolean {
  let row: { state: string; resolved_at: string | null; updated_at: string } | undefined;
  try {
    row = db.prepare("SELECT state, resolved_at, updated_at FROM work_items WHERE id = ? AND kind = 'ready_setup'").get(`ready:${repo}/${n}`) as typeof row;
  } catch { return false; } // no work_items table yet
  if (!row) return false;
  if (['unassigned', 'assigned', 'working', 'waiting'].includes(row.state)) return true; // still setting up; a blocked or escalated one is not
  if (row.state !== 'resolved' || !row.resolved_at) return false;
  const done = Date.parse(row.resolved_at);
  return Number.isFinite(done) && now.getTime() - done < READY_SETUP_GRACE_MS;
}
