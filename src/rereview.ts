// Re-request review from whoever asked for changes on one of Eric's own PRs, once their feedback is handled (Eric, Dec 12 2026 8:37-8:38 PM ET:
// "What about also re-requesting review from anyone who requested changes on my own PRs?", "I want it to be programmatic", "the CI means flaky tests
// and regular tests, not the review gate"). Run by src/pr-watch.ts on each read of an own PR; no bot is involved.
// A reviewer is re-requested when ALL hold:
// - the PR is open, not a draft, and authored by Eric (OWN_LOGINS);
// - the reviewer's latest review that is not a plain comment is CHANGES_REQUESTED (bots and Eric himself are skipped);
// - every review thread that reviewer started is resolved (none counts as all resolved), read through src/review-threads.ts;
// - CI is green: every check that is not a human gate (AB_HUMAN_GATES, review-gate by default) passed and at least one did (ciState, src/ci-checks.ts);
// - they are not already requested, and this review id was never handled before (table pr_rerequests: one row per review id, so a reviewer
//   who declines or removes themselves is never asked again for the same review; a NEW changes-requested review starts over).
// Each request is one activity-log line, never a notification to Eric.

import type { DatabaseSync } from 'node:sqlite';
import { ciState } from './ci-checks.ts';
import { errText } from './gh.ts';
import { recordActivity } from './activity.ts';
import { NOTICE_TAIL } from './notices.ts';
import { isOwnLogin, listReviewThreads, type ThreadGh } from './review-threads.ts';

type Json = Record<string, any>;
const OWNER = 'ROWSHR';

export type Candidate = { reviewer: string; reviewId: string; url: string };
export type RerequestResult = { requested: string[]; waiting: { reviewer: string; why: 'unresolved_threads' }[]; skipped?: string };

const isBotAuthor = (a: Json | null | undefined): boolean => a?.__typename === 'Bot' || /\[bot\]$/i.test(String(a?.login ?? ''));
const reviewIdOf = (r: Json): string | null => (r?.databaseId ? String(r.databaseId) : /#pullrequestreview-(\d+)/.exec(String(r?.url ?? ''))?.[1] ?? null);

/** From the PR read (bin/gh-enrich.mjs reviews): each human reviewer whose latest non-comment review asks for changes. Pure. */
export function changesRequested(data: Json): Candidate[] {
  const latest = new Map<string, Json>();
  const reviews = [...(data?.reviews?.nodes ?? [])].sort((a: Json, b: Json) => String(a?.submittedAt ?? '').localeCompare(String(b?.submittedAt ?? '')));
  for (const r of reviews) {
    const login = String(r?.author?.login ?? '');
    if (!login || isBotAuthor(r.author) || isOwnLogin(login)) continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(String(r.state))) continue; // COMMENTED and PENDING never change the ask
    latest.set(login.toLowerCase(), r);
  }
  const out: Candidate[] = [];
  for (const r of latest.values()) {
    const id = reviewIdOf(r);
    if (r.state === 'CHANGES_REQUESTED' && id) out.push({ reviewer: String(r.author.login), reviewId: id, url: String(r.url ?? '') });
  }
  return out;
}

const handled = (db: DatabaseSync, repo: string, pr: number, c: Candidate) =>
  !!db.prepare('SELECT 1 FROM pr_rerequests WHERE repo = ? AND pr = ? AND lower(reviewer) = lower(?) AND review_id = ?').get(repo, pr, c.reviewer, c.reviewId);
const record = (db: DatabaseSync, repo: string, pr: number, c: Candidate, outcome: string, at: string) =>
  db.prepare('INSERT OR IGNORE INTO pr_rerequests (repo, pr, reviewer, review_id, outcome, at) VALUES (?, ?, ?, ?, ?, ?)').run(repo, pr, c.reviewer, c.reviewId, outcome, at).changes > 0;

/** Re-requests every reviewer on repo#pr that qualifies (see the header). Throws only on a gh read error; a refused request frees its claim for the next pass. */
export async function rerequestChangesReviewers(db: DatabaseSync, o: { repo: string; pr: number; data: Json; now: Date; gh: ThreadGh }): Promise<RerequestResult> {
  const { repo, pr, data } = o;
  const at = o.now.toISOString();
  if (data?.isDraft) return { requested: [], waiting: [], skipped: 'draft' };
  if (!ciState(data).green) return { requested: [], waiting: [], skipped: 'ci_not_green' };
  const todo = changesRequested(data).filter((c) => !handled(db, repo, pr, c));
  if (!todo.length) return { requested: [], waiting: [], skipped: 'nobody' };
  const name = repo.replace(/^[^/]+\//, '');
  const pull: Json = JSON.parse(await o.gh(['api', `repos/${OWNER}/${name}/pulls/${pr}`]));
  if (!isOwnLogin(pull?.user?.login)) return { requested: [], waiting: [], skipped: 'not_own_pr' };
  if (pull.draft || pull.state !== 'open') return { requested: [], waiting: [], skipped: pull.draft ? 'draft' : 'not_open' };
  const already = new Set<string>((pull.requested_reviewers ?? []).map((u: Json) => String(u?.login ?? '').toLowerCase()));
  const { threads } = await listReviewThreads(o.gh, repo, pr);
  const res: RerequestResult = { requested: [], waiting: [] };
  for (const c of todo) {
    if (already.has(c.reviewer.toLowerCase())) { record(db, repo, pr, c, 'already_requested', at); continue; }
    const open = threads.some((t) => !t.isResolved && t.comments[0]?.author.toLowerCase() === c.reviewer.toLowerCase());
    if (open) { res.waiting.push({ reviewer: c.reviewer, why: 'unresolved_threads' }); continue; }
    if (!record(db, repo, pr, c, 'requesting', at)) continue; // another pass claimed it
    try {
      await o.gh(['api', '--method', 'POST', `repos/${OWNER}/${name}/pulls/${pr}/requested_reviewers`, '--input', '-'], JSON.stringify({ reviewers: [c.reviewer] }));
    } catch (e) {
      db.prepare("DELETE FROM pr_rerequests WHERE repo = ? AND pr = ? AND reviewer = ? AND review_id = ? AND outcome = 'requesting'").run(repo, pr, c.reviewer, c.reviewId);
      console.error(`rereview: could not re-request ${c.reviewer} on ${repo}#${pr}: ${errText(e)}`);
      continue;
    }
    db.prepare("UPDATE pr_rerequests SET outcome = 'requested' WHERE repo = ? AND pr = ? AND reviewer = ? AND review_id = ?").run(repo, pr, c.reviewer, c.reviewId);
    const link = String(data.url ?? `https://github.com/${OWNER}/${name}/pull/${pr}`);
    recordActivity(db, { kind: 'review_rerequest', category: 'internal', bot: 'Grok Bot', source: 'script', at, data: { link },
      text: `Re-requested review from ${c.reviewer} on ${name}#${pr}: their requested changes have every thread resolved and CI is green. ${link} ${NOTICE_TAIL}` });
    res.requested.push(c.reviewer);
  }
  return res;
}
