import { useSyncExternalStore } from "react";
import { loadReviewSort, REVIEW_SORT_DEFAULT, saveReviewSort, type ReviewSort, type SortKey } from "./reviewSort";

// The remembered choice, shared by every place review questions are listed (one localStorage key).
// Several lists can be on screen at once, so they follow the one stored value and re-render together.
let current = REVIEW_SORT_DEFAULT;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));
// Re-read storage so a remount (or a cleared store) never shows a stale choice; keep the object stable between reads.
const snapshot = () => {
  const s = loadReviewSort();
  if (s.key !== current.key || s.dir !== current.dir) current = s;
  return current;
};
export function useReviewSort(): [ReviewSort, (key: SortKey) => void] {
  const sort = useSyncExternalStore(subscribe, snapshot);
  // The active key flips direction; a new key starts ascending.
  const pick = (key: SortKey) => {
    saveReviewSort({ key, dir: sort.key === key && sort.dir === "asc" ? "desc" : "asc" });
    listeners.forEach((fn) => fn());
  };
  return [sort, pick];
}

const LABELS: { key: SortKey; label: string; long: string }[] = [
  { key: "dev", label: "Developer", long: "developer" },
  { key: "pr", label: "PR", long: "PR number" },
];

// One column-heading style sort label. A sibling of whatever it sits beside, never nested in another button.
export function SortLabel({ k, sort, onPick }: { k: SortKey; sort: ReviewSort; onPick: (key: SortKey) => void }) {
  const o = LABELS.find((l) => l.key === k)!;
  const active = sort.key === k;
  return (
    <button
      type="button"
      className="sort-label"
      aria-pressed={active}
      aria-label={`Sort by ${o.long}${active ? `, ${sort.dir === "asc" ? "ascending" : "descending"}` : ""}`}
      onClick={() => onPick(k)}
    >
      {o.label}
      {active && <span className="sort-arrow" aria-hidden="true">{sort.dir === "asc" ? "▲" : "▼"}</span>}
    </button>
  );
}

export function ReviewSortLabels({ sort, onPick }: { sort: ReviewSort; onPick: (key: SortKey) => void }) {
  return (
    <span className="review-sort" role="group" aria-label="Sort review questions">
      {LABELS.map((o) => <SortLabel key={o.key} k={o.key} sort={sort} onPick={onPick} />)}
    </span>
  );
}
