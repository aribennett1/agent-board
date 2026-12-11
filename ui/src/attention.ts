// Human-attention telemetry from the browser (spec sec. 15 A): when a card is shown and opened, which notifications were on screen,
// and active interaction time. Active time counts only while the page is visible AND Eric used the keyboard, mouse or touch in the last
// 60 s, so an idle open tab adds nothing. Ids and timestamps only; batched to POST /__ab/attention. Never affects the board.
export const ATTENTION_PATH = "/__ab/attention";
export type AttentionEvent = { kind: "card.displayed" | "card.opened" | "notice.displayed" | "attention.active"; id?: string; ids?: number[]; section?: string; at: string; ms?: number };

const IDLE_MS = 60_000;
const TICK_MS = 15_000;
const queue: AttentionEvent[] = [];
const seen = new Set<string>();
let lastInput = Date.now();
let activeMs = 0;
let started = false;

function flush(): void {
  if (!queue.length) return;
  const body = JSON.stringify({ events: queue.splice(0, queue.length) });
  try {
    if (typeof navigator !== "undefined" && navigator.sendBeacon && navigator.sendBeacon(ATTENTION_PATH, new Blob([body], { type: "application/json" }))) return;
    void fetch(ATTENTION_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => undefined);
  } catch { /* telemetry only */ }
}

function start(): void {
  if (started || typeof window === "undefined" || typeof document === "undefined") return;
  started = true;
  for (const e of ["pointerdown", "keydown", "wheel", "touchstart", "mousemove"]) window.addEventListener(e, () => { lastInput = Date.now(); }, { passive: true });
  window.setInterval(() => {
    if (document.visibilityState === "visible" && Date.now() - lastInput < IDLE_MS) activeMs += TICK_MS;
    if (activeMs >= 60_000) { queue.push({ kind: "attention.active", at: new Date().toISOString(), ms: activeMs }); activeMs = 0; }
    flush();
  }, TICK_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") { if (activeMs) queue.push({ kind: "attention.active", at: new Date().toISOString(), ms: activeMs }); activeMs = 0; flush(); }
  });
}

/** Records one attention event; display events are sent once per page load per id. */
export function track(e: Omit<AttentionEvent, "at">): void {
  start();
  const key = e.kind === "card.opened" ? "" : `${e.kind}:${e.id ?? (e.ids ?? []).join(",")}`;
  if (key && seen.has(key)) return;
  if (key) seen.add(key);
  queue.push({ ...e, at: new Date().toISOString() });
}
