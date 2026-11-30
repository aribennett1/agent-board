// How QA's PR review questions are ordered: by PR number, or grouped under each PR author. Read-only, display only.
// One pure helper for both places they appear (the Reviews table and QA's cards on Home).

export type ReviewSortMode = "pr" | "dev";
export const REVIEW_SORT_KEY = "action-board:review-sort";
export const REVIEW_SORT_DEFAULT: ReviewSortMode = "pr";
export const UNKNOWN_AUTHOR = "Unknown";

export function loadReviewSort(): ReviewSortMode {
  try {
    return window.localStorage.getItem(REVIEW_SORT_KEY) === "dev" ? "dev" : REVIEW_SORT_DEFAULT;
  } catch {
    return REVIEW_SORT_DEFAULT;
  }
}

export function saveReviewSort(mode: ReviewSortMode): void {
  try {
    window.localStorage.setItem(REVIEW_SORT_KEY, mode);
  } catch {
    // storage unavailable: the choice still applies until reload
  }
}

export type ReviewKey = { author?: string; number?: number };
export type ReviewGroup<T> = { heading?: string; items: T[] };

const num = (n?: number) => (typeof n === "number" && Number.isFinite(n) ? n : Infinity);
const authorOf = (k: ReviewKey) => k.author?.trim() || UNKNOWN_AUTHOR;

// "pr": one flat list ascending by PR number. "dev": a group per author (A-Z, ignoring case), PRs ascending inside.
// Stable: items that tie keep their order.
export function sortReviews<T>(items: T[], mode: ReviewSortMode, key: (t: T) => ReviewKey): ReviewGroup<T>[] {
  const byNumber = [...items].sort((a, b) => num(key(a).number) - num(key(b).number));
  if (mode === "pr") return byNumber.length ? [{ items: byNumber }] : [];
  const groups = new Map<string, ReviewGroup<T>>();
  for (const t of byNumber) {
    const a = authorOf(key(t));
    const id = a.toLowerCase();
    const g = groups.get(id);
    if (g) g.items.push(t);
    else groups.set(id, { heading: a, items: [t] });
  }
  return [...groups.values()].sort((a, b) => a.heading!.localeCompare(b.heading!, undefined, { sensitivity: "base" }));
}
