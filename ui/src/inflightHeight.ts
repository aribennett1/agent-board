// Height cap of the pinned "In flight" drawer body (.tasks-scroll), remembered in localStorage as {height, last}.
// null = the default, half the viewport (never more than the content needs; double-click resets to it); 0 = collapsed to the header line; `last` is the last non-collapsed height.

export const INFLIGHT_KEY = "action-board:inflight-height";
export const INFLIGHT_DEFAULT = 9 * 32 + 26; // fallback for an unusable number

/** Default drawer height: half the viewport, so the cards below keep the other half. */
export const defaultInflight = (viewport: number): number => Math.round(viewport / 2);
export const INFLIGHT_RESERVE = 80; // viewport left for cards below the band
export const INFLIGHT_HANDLE = 8;

export type InflightSaved = { height: number | null; last: number | null };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** Largest usable height: all rows, but never so tall the band (chrome = everything else in it) overruns the viewport. */
export function maxInflight(content: number, viewport: number, chrome: number): number {
  const room = Math.max(0, viewport - chrome - INFLIGHT_HANDLE - INFLIGHT_RESERVE);
  return content > 0 ? Math.min(content, room) : room; // content 0 = not measured (collapsed / no table)
}

export const clampInflight = (h: number, max: number): number => Math.min(Math.max(0, max), Math.max(0, Number.isFinite(h) ? Math.round(h) : INFLIGHT_DEFAULT));

export function loadInflight(storage: Pick<Storage, "getItem">): InflightSaved {
  try {
    const raw = storage.getItem(INFLIGHT_KEY);
    if (raw == null || raw === "") return { height: null, last: null };
    const v: unknown = JSON.parse(raw);
    if (typeof v === "number") return { height: num(v), last: num(v) };
    if (v && typeof v === "object") return { height: num((v as InflightSaved).height), last: num((v as InflightSaved).last) };
  } catch { /* unreadable storage or JSON: fall through to defaults */ }
  return { height: null, last: null };
}

export function saveInflight(s: InflightSaved, storage: Pick<Storage, "setItem">): void {
  try { storage.setItem(INFLIGHT_KEY, JSON.stringify(s)); } catch { /* storage full or blocked */ }
}
