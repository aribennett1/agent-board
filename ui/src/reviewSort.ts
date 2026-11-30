// How QA's PR review questions are ordered: by developer or by PR number, ascending or descending. Display only.
// One pure helper for every place they appear (QA's cards and the Reviews table on Home, the Others' PRs tab).

export type SortKey = "dev" | "pr";
export type ReviewSort = { key: SortKey; dir: "asc" | "desc" };
export const REVIEW_SORT_KEY = "action-board:review-sort";
export const REVIEW_SORT_DEFAULT: ReviewSort = { key: "pr", dir: "asc" };
export const UNKNOWN_AUTHOR = "Unknown";

// Old values ("dev", "pr") and anything else that is not {key, dir} fall back to the default.
export function loadReviewSort(): ReviewSort {
  try {
    const v = JSON.parse(window.localStorage.getItem(REVIEW_SORT_KEY) ?? "null");
    if ((v?.key === "dev" || v?.key === "pr") && (v.dir === "asc" || v.dir === "desc")) return { key: v.key, dir: v.dir };
  } catch {
    // unreadable or unavailable storage
  }
  return REVIEW_SORT_DEFAULT;
}

export function saveReviewSort(sort: ReviewSort): void {
  try {
    window.localStorage.setItem(REVIEW_SORT_KEY, JSON.stringify(sort));
  } catch {
    // storage unavailable: the choice still applies until reload
  }
}

export type ReviewKey = { author?: string; number?: number };

const num = (n?: number) => (typeof n === "number" && Number.isFinite(n) ? n : Infinity);
export const authorOf = (k: ReviewKey) => k.author?.trim() || UNKNOWN_AUTHOR;

// Developer: author A-Z ignoring case, ties by PR number ascending. PR: by number. Desc reverses the primary key only.
export function sortReviews<T>(items: T[], { key: by, dir }: ReviewSort, key: (t: T) => ReviewKey): T[] {
  const sign = dir === "desc" ? -1 : 1;
  const byNumber = (a: T, b: T) => num(key(a).number) - num(key(b).number);
  return [...items].sort((a, b) => {
    const dev = by === "dev" ? authorOf(key(a)).localeCompare(authorOf(key(b)), undefined, { sensitivity: "base" }) : 0;
    return dev ? sign * dev : by === "pr" ? sign * byNumber(a, b) : byNumber(a, b);
  });
}
