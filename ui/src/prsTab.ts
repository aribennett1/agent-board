// The PRs tab: one sidebar entry for My PRs and Others' PRs, with a toggle in the main panel.
// The route still names which list is showing ("mine" or "others"); the URL hash for both is #prs,
// and the last toggle choice is remembered so #prs and the sidebar entry reopen it.

export type PrsSide = "mine" | "others";

export const PRS_TOGGLE_KEY = "action-board:prs-toggle";

export function loadPrsToggle(): PrsSide {
  try {
    return window.localStorage.getItem(PRS_TOGGLE_KEY) === "others" ? "others" : "mine";
  } catch {
    return "mine";
  }
}

export function savePrsToggle(side: PrsSide): void {
  try {
    window.localStorage.setItem(PRS_TOGGLE_KEY, side);
  } catch {
    // Private mode or full storage: the toggle still works, it just isn't remembered.
  }
}

// Old links keep working: #mine and #my-prs open My PRs; #others, #others-prs and #reviews open Others' PRs.
const OLD_MINE = ["mine", "my-prs"];
const OLD_OTHERS = ["others", "others-prs", "reviews"];

/** The list a hash opens on the PRs tab, or null when the hash is not a PRs link. Saves an explicit choice. */
export function prsSideOfHash(h: string): PrsSide | null {
  if (h === "prs") return loadPrsToggle();
  if (OLD_MINE.includes(h)) return "mine";
  if (OLD_OTHERS.includes(h)) return "others";
  return null;
}

/** True when the hash is an old My PRs / Others' PRs link that should be rewritten to #prs. */
export const isOldPrsHash = (h: string) => OLD_MINE.includes(h) || OLD_OTHERS.includes(h);
