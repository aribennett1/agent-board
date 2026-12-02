// The My PRs table's columns: one list for the header, the grid and the saved widths. The PR column takes the rest of the width;
// every other column has a width the user drags. Widths are remembered in localStorage as { <id>: px }, like the sidebar and In flight sizes.

export type ColId = "comments" | "tier" | "approvals" | "required" | "changes" | "qa" | "bugbot" | "security" | "other" | "ci" | "conflict" | "waiting" | "updated";
export type Col = { id: ColId; label: string; title?: string; width: number; min: number };

export const COLUMNS: Col[] = [
  { id: "comments", label: "Comments", width: 76, min: 52 },
  { id: "tier", label: "Tier", title: "The review gate tier: how many approvals the PR needs", width: 84, min: 56 },
  { id: "approvals", label: "Approvals", width: 66, min: 52 },
  { id: "required", label: "Named", title: "A person the tier says must approve", width: 70, min: 52 },
  { id: "changes", label: "Changes", title: "Changes requested", width: 62, min: 52 },
  { id: "qa", label: "Cally", title: "Cally's review of the current commit", width: 50, min: 48 },
  { id: "bugbot", label: "Bugbot", title: "Cursor Bugbot", width: 58, min: 48 },
  { id: "security", label: "Security", title: "Cursor Security Agent", width: 60, min: 48 },
  { id: "other", label: "Other", title: "Any other line the review gate lists", width: 44, min: 44 },
  { id: "ci", label: "CI", title: "Checks", width: 66, min: 44 },
  { id: "conflict", label: "Merge", title: "Merge conflicts", width: 58, min: 44 },
  { id: "waiting", label: "Waiting on", width: 110, min: 70 },
  { id: "updated", label: "Updated", width: 56, min: 48 },
];

export const COLUMNS_KEY = "action-board:my-prs-columns";
export const COL_MAX = 480;
/** The PR (title) column never shrinks below this; past it the table scrolls sideways instead. */
export const MAIN_COL_MIN = 240;
const FIXED = 28 + 20; // chevron and state icon columns
const GAP = 6;
const PAD = 16;

export type Widths = Record<ColId, number>;
const byId = (id: ColId) => COLUMNS.find((c) => c.id === id)!;
export const defaultWidths = (): Widths => Object.fromEntries(COLUMNS.map((c) => [c.id, c.width])) as Widths;

export function clampCol(id: ColId, width: number): number {
  const c = byId(id);
  const n = Number.isFinite(width) ? Math.round(width) : c.width;
  return Math.min(COL_MAX, Math.max(c.min, n));
}

export function loadColumns(storage: Pick<Storage, "getItem">): Widths {
  const out = defaultWidths();
  try {
    const raw = JSON.parse(storage.getItem(COLUMNS_KEY) ?? "null");
    if (raw && typeof raw === "object") for (const c of COLUMNS) if (typeof raw[c.id] === "number") out[c.id] = clampCol(c.id, raw[c.id]);
  } catch {
    // Unreadable value: fall back to the defaults.
  }
  return out;
}

export function saveColumns(widths: Widths, storage: Pick<Storage, "setItem">): void {
  try {
    storage.setItem(COLUMNS_KEY, JSON.stringify(widths));
  } catch {
    // Private mode or full storage: the widths still apply, they just are not remembered.
  }
}

/** CSS for the columns after the PR column: "88px 120px ...". */
export const gridColumns = (w: Widths) => COLUMNS.map((c) => `${w[c.id]}px`).join(" ");
/** Narrowest the table may be: below this it scrolls sideways. */
export const minTableWidth = (w: Widths) => FIXED + MAIN_COL_MIN + COLUMNS.reduce((n, c) => n + w[c.id], 0) + GAP * (COLUMNS.length + 2) + PAD;
