// One review status per Others' PR row: what the viewer did (approved or not) and what still blocks the PR.
import { isReviewRequested, type FeedPr } from "./liveLists";

export type ReviewTone = "approved" | "changes" | "commented" | "none";
export type ReviewStatus = { tone: ReviewTone; label: string; note?: string; blockers: string[] };

const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

export function othersStatus(p: FeedPr): ReviewStatus {
  const mine = p.my_review;
  const state = mine?.state ?? null;
  const stale = !!mine?.stale && state !== null;
  const tone: ReviewTone = state === "APPROVED" ? "approved" : state === "CHANGES_REQUESTED" ? "changes" : state === "COMMENTED" ? "commented" : "none";
  const label = { approved: "Approved by you", changes: "You requested changes", commented: "Commented, not approved", none: "Not reviewed yet" }[tone];

  const blockers: string[] = [];
  if (p.state === "draft") blockers.push("Draft PR");
  if (p.mergeable === "CONFLICTING") blockers.push("Merge conflicts");
  if (p.ci === "failing") blockers.push(plural(p.checks?.failed || 1, "failing check", "failing checks"));
  else if (p.ci === "pending") blockers.push("Checks running");
  const open = p.unresolved_count ?? 0;
  if (open > 0) blockers.push(plural(open, "unresolved comment", "unresolved comments"));
  const authorsTurn = tone === "changes" && !stale;
  if (authorsTurn) blockers.push("Author's turn");
  else if ((tone !== "approved" || stale) && (isReviewRequested(p) || state !== null)) blockers.push("Needs your approval");
  const others = p.other_requested ?? [];
  if (others.length) blockers.push(`Waiting on ${others.join(", ")}`);

  return { tone, label, note: stale ? "new commits since" : undefined, blockers };
}

/** Text of the small QA chip, or null when there is nothing to say (no draft, Done, Nothing new). */
export function qaChipLabel(sum?: { done: boolean; pending: number; waiting: number }): string | null {
  if (!sum || sum.done) return null;
  if (sum.pending > 0) return "QA draft ready";
  return sum.waiting > 0 ? "With QA" : null;
}
