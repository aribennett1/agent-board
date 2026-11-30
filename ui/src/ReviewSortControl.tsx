import { useSyncExternalStore } from "react";
import { loadReviewSort, saveReviewSort, type ReviewSortMode } from "./reviewSort";

// The remembered choice, shared by every place review questions are listed (one localStorage key).
// Both lists can be on screen at once, so they follow the one stored value and re-render together.
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));
export function useReviewSort(): [ReviewSortMode, (m: ReviewSortMode) => void] {
  const mode = useSyncExternalStore(subscribe, loadReviewSort);
  return [mode, (m) => { saveReviewSort(m); listeners.forEach((fn) => fn()); }];
}

const OPTIONS: { value: ReviewSortMode; label: string }[] = [
  { value: "pr", label: "By PR number" },
  { value: "dev", label: "By developer" },
];

export function ReviewSortControl({ mode, onChange }: { mode: ReviewSortMode; onChange: (m: ReviewSortMode) => void }) {
  return (
    <div className="review-sort" role="group" aria-label="Sort review questions">
      {OPTIONS.map((o) => (
        <button key={o.value} type="button" className="btn ghost small" aria-pressed={mode === o.value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// A developer heading between groups; list items use the li form, card lists the div form.
export const AuthorHead = ({ name, as: Tag = "div" }: { name: string; as?: "li" | "div" }) => (
  <Tag className={Tag === "li" ? "group-head author-head" : "author-head"}>{name}</Tag>
);
