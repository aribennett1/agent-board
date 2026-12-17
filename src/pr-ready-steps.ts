import { ghRun } from './gh.ts';
import { NOT_READY_LABEL_NAME } from './not-ready.ts';
import { assignedReviewers } from './review-gate.ts';

// What happens the moment the board marks one of Eric's drafts ready (src/work-ledger.ts), in code instead of QA's profile
// (Eric's spec t1254u, Track B gap 3, Dec 10 2026). QA's rule it replaces (Eric, Dec 2 2026): "turn on auto-merge in the same
// step, add the "Ready For Review! 🥳" label, and wait for the review gate to show how many approvals it needs, then request
// exactly that many reviewers picked at random from alexmglover, joelsaxton1, vladutdb, abucurows and zedatrix, plus Ethan when
// the gate requires him, never more."
//   1. right after `gh pr ready`: auto-merge (squash, the repo's only merge method) and the label;
//   2. once the review gate set its `review-tier:N` label: N = that tier's human_approvals in .github/review-gate/config.json on the
//      PR's base. Required approvers (Ethan is zedatrix) come first, the author swapped for author_fallback_approvers. People already
//      asked, or who already approved, count toward N; only the shortfall is requested, at random from the pool. Never more than N.

type Json = Record<string, any>;
export const READY_LABEL = 'Ready For Review! 🥳';
export const REVIEWER_POOL = ['alexmglover', 'joelsaxton1', 'vladutdb', 'abucurows', 'zedatrix'];
export const TIER_LABEL = /^review-tier:(\d+)$/;
const GATE_CONFIG = '.github/review-gate/config.json';

export type ReviewerPlan = { tier: number | null; need: number; have: string[]; add: string[]; reason: string };

/** Pure: who to request. pr = gh pr view --json author,labels,reviewRequests,latestReviews; config = the gate config on the base. */
export function planReviewers(pr: Json, config: Json | null, rand: () => number = Math.random): ReviewerPlan {
  const tierLabel = (pr?.labels ?? []).map((l: Json) => String(l?.name ?? '')).map((n: string) => TIER_LABEL.exec(n)).find(Boolean);
  if (!tierLabel) return { tier: null, need: 0, have: [], add: [], reason: 'no_tier_label' };
  const tier = Number(tierLabel[1]);
  const t = config?.tiers?.[String(tier)];
  if (!t) return { tier, need: 0, have: [], add: [], reason: 'tier_not_in_config' };
  const author = String(pr?.author?.login ?? '');
  const need = Number(t.human_approvals ?? 0);
  const have = assignedReviewers(pr);
  const fallback: Json = t.author_fallback_approvers ?? {};
  const required = (t.required_approvers ?? []).map((r: string) => (r === author ? fallback[r] : r)).filter((r: string | undefined): r is string => !!r && r !== author);
  const add: string[] = [];
  const taken = new Set(have);
  // A required approver is always asked (the gate cannot pass without them), even when others already make up N.
  for (const r of required) if (!taken.has(r)) { add.push(r); taken.add(r); }
  const pool = REVIEWER_POOL.filter((l) => l !== author && !taken.has(l));
  while (have.length + add.length < need && pool.length) add.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
  return { tier, need, have, add, reason: add.length ? 'requesting' : have.length >= need ? 'enough_reviewers' : 'pool_exhausted' };
}

export type ReadyGh = (args: string[], what: string) => Promise<string>;
const defaultGh: ReadyGh = (args, what) => ghRun(args, 'pr-ready-steps', what);

/** A labeled PR based on dev (its parent merged; a draft too, Eric Dec 17 2026 3:24 PM ET) loses the "Not Ready For Tests" label: the same ghRun path as the ready label. */
export const removeNotReadyLabel = (repo: string, n: number, label: string, gh: ReadyGh = defaultGh): Promise<boolean> =>
  gh(['pr', 'edit', String(n), '--repo', 'ROWSHR/' + repo, '--remove-label', label], 'unlabel').then(() => true, () => false);

/** A PR not based on dev, draft or not, gets the label (a PR based on dev loses it: removeNotReadyLabel) (Eric, Dec 17 2026 2:57 PM ET). The one gh write a hands-off PR still takes: gh-guard lets exactly this edit through. */
export const addNotReadyLabel = (repo: string, n: number, gh: ReadyGh = defaultGh): Promise<boolean> =>
  gh(['pr', 'edit', String(n), '--repo', 'ROWSHR/' + repo, '--add-label', NOT_READY_LABEL_NAME], 'label not ready').then(() => true, () => false);

/** Step 1: auto-merge and the label. Each part reported; a failure of one does not skip the other. */
export async function afterReady(repo: string, n: number, gh: ReadyGh = defaultGh): Promise<{ autoMerge: boolean; label: boolean }> {
  const full = `ROWSHR/${repo}`;
  const autoMerge = await gh(['pr', 'merge', String(n), '--repo', full, '--auto', '--squash'], 'auto-merge').then(() => true, () => false);
  const label = await gh(['pr', 'edit', String(n), '--repo', full, '--add-label', READY_LABEL], 'label').then(() => true, () => false);
  return { autoMerge, label };
}

/** Step 2: read the PR and the gate config on its base, request the shortfall. done = nothing more to do for this PR. */
export async function requestTierReviewers(repo: string, n: number, gh: ReadyGh = defaultGh, rand?: () => number): Promise<ReviewerPlan & { done: boolean; requested: boolean }> {
  const full = `ROWSHR/${repo}`;
  const pr = JSON.parse(await gh(['pr', 'view', String(n), '--repo', full, '--json', 'author,labels,reviewRequests,latestReviews,baseRefName,state,isDraft'], 'ready view'));
  if (pr.state !== 'OPEN' || pr.isDraft) return { tier: null, need: 0, have: [], add: [], reason: pr.isDraft ? 'draft_again' : 'not_open', done: true, requested: false };
  let config: Json | null = null;
  if ((pr.labels ?? []).some((l: Json) => TIER_LABEL.test(String(l?.name ?? '')))) {
    const raw = await gh(['api', `repos/${full}/contents/${GATE_CONFIG}?ref=${encodeURIComponent(String(pr.baseRefName ?? 'dev'))}`, '-H', 'Accept: application/vnd.github.raw'], 'gate config').catch(() => '');
    try { config = raw ? JSON.parse(raw) : null; } catch { config = null; }
  }
  const plan = planReviewers(pr, config, rand);
  if (plan.reason === 'no_tier_label') return { ...plan, done: false, requested: false };
  if (!plan.add.length) return { ...plan, done: true, requested: false };
  const ok = await gh(['pr', 'edit', String(n), '--repo', full, '--add-reviewer', plan.add.join(',')], 'add reviewers').then(() => true, () => false);
  return { ...plan, done: ok, requested: ok };
}
