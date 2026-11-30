import { useSyncExternalStore } from "react";

// Offline mode: whether the server answers, when it last did, and the saved copy of the board the page falls back to.
// useLiveBoard.ts reports every poll here; delivery.ts reports every send; OfflineBanner.tsx reads it.

export const SAVED_KEY = "agent-board:saved-feed";
export const LAST_GOOD_KEY = "agent-board:last-good-at";
// While the server stays down the board retries every 20 seconds (and at once on focus or the browser's online event).
export const RETRY_MS = 20_000;
export const backoffMs = (_failures?: number) => RETRY_MS;

type State = { offline: boolean; lastGood: string | null };
const read = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};
let state: State = { offline: false, lastGood: typeof window === "undefined" ? null : read(LAST_GOOD_KEY) };
const listeners = new Set<() => void>();
const reconnectListeners = new Set<() => void>();
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));

/** Record that the server did (true) or did not (false) answer. Going from down to up fires the reconnect listeners. */
export function markReachable(ok: boolean, now: Date = new Date()) {
  const wasOffline = state.offline;
  const lastGood = ok ? now.toISOString() : state.lastGood;
  if (ok) {
    try {
      window.localStorage.setItem(LAST_GOOD_KEY, lastGood!);
    } catch {
      // Storage full or blocked: the banner just shows no time.
    }
  }
  const changed = state.offline === ok; // up/down flipped
  state = { offline: !ok, lastGood };
  if (!changed) return; // still up or still down: nothing on screen depends on it
  for (const fn of listeners) fn();
  if (ok && wasOffline) for (const fn of reconnectListeners) fn();
}

export const isOffline = () => state.offline;
export const onReconnect = (fn: () => void) => (reconnectListeners.add(fn), () => void reconnectListeners.delete(fn));
export const useOffline = (): State => useSyncExternalStore(subscribe, () => state, () => state);

/** Test hook. */
export function resetOffline() {
  state = { offline: false, lastGood: null };
  reconnectListeners.clear();
  for (const fn of listeners) fn();
}

/** The last good board, saved after every refresh. A full or blocked store just means no saved copy. */
export function saveFeed<T>(feed: T, storage: Pick<Storage, "setItem"> = window.localStorage) {
  try {
    storage.setItem(SAVED_KEY, JSON.stringify(feed));
  } catch {
    // ignored
  }
}

export function loadSavedFeed<T>(isValid: (x: unknown) => x is T, storage: Pick<Storage, "getItem"> = window.localStorage): T | null {
  try {
    const x = JSON.parse(storage.getItem(SAVED_KEY) ?? "null");
    return isValid(x) ? x : null;
  } catch {
    return null;
  }
}

/** "4:12 PM ET": the time in New York, always written with the plain "ET". */
export const clockET = (iso: string) =>
  `${new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(new Date(iso)).replace(/[\u202f\u00a0]/g, " ")} ET`;

/** The offline banner's text. */
export const bannerText = (lastGood: string | null) => (lastGood ? `Board offline, last seen ${clockET(lastGood)}, retrying` : "Board offline, retrying");
