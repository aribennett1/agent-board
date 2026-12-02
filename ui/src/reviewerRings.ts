import type { FeedChangeRequest, FeedThread } from "./liveLists";

/** Two-ring reviewer faces for the Approved column (Eric, Dec 2: blue = waiting on them, pulsing red = on him). */
export type ReviewerRing = "need" | "wait";
export type ReviewerReview = "approved" | "changes";
export type ReviewerFace = { login: string; ring: ReviewerRing | null; review: ReviewerReview | null };

const BOT = /(?:^cursor$|^claude$|^copilot$|^dependabot$|^renovate$|\[bot\]$|-bot$)/i;

export function isReviewerBot(login: string): boolean {
  return BOT.test(login.trim());
}

export type ReviewerSource = {
  approved_by?: string[];
  change_requests?: FeedChangeRequest[];
  threads?: FeedThread[];
};

/** People to show: anyone who approved, requested changes, or still has an open review thread. Bots are left out. */
export function reviewerFaces(p: ReviewerSource): ReviewerFace[] {
  const approved = new Set((p.approved_by ?? []).filter(Boolean));
  const changes = new Set((p.change_requests ?? []).map((c) => c.by).filter(Boolean));
  const threads = p.threads ?? [];
  const logins = new Set<string>([...approved, ...changes]);
  for (const t of threads) if (t.author) logins.add(t.author);

  const faces: ReviewerFace[] = [];
  for (const login of logins) {
    if (isReviewerBot(login)) continue;
    const theirs = threads.filter((t) => t.author === login);
    const unanswered = theirs.some((t) => !t.reply && !t.resolved);
    const unresolved = theirs.some((t) => !t.resolved);
    const review: ReviewerReview | null = changes.has(login) ? "changes" : approved.has(login) ? "approved" : null;
    const ring: ReviewerRing | null = unanswered ? "need" : review === "changes" || unresolved ? "wait" : null;
    if (!review && !ring) continue;
    faces.push({ login, ring, review });
  }

  const ringRank = { need: 0, wait: 1, none: 2 };
  const reviewRank = { changes: 0, approved: 1, none: 2 };
  faces.sort((a, b) => {
    const r = ringRank[a.ring ?? "none"] - ringRank[b.ring ?? "none"];
    if (r) return r;
    const v = reviewRank[a.review ?? "none"] - reviewRank[b.review ?? "none"];
    if (v) return v;
    return a.login.localeCompare(b.login);
  });
  return faces;
}

export function reviewerTitle(f: ReviewerFace): string {
  const bits = [f.login];
  if (f.review === "approved") bits.push("approved");
  if (f.review === "changes") bits.push("requested changes");
  if (f.ring === "need") bits.push("you need to address their comments");
  if (f.ring === "wait") bits.push("waiting on them to re-review");
  return bits.join(" · ");
}
