import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { refitPopOutFields } from "./GrowingTextarea";

// Pop-out reply box (Eric, Dec 21 2026): any card input box (own-answer field, thread reply, note box, draft editor,
// composer) can be popped out into one floating panel that he can drag anywhere on the screen, over the sidebar too,
// and resize. Pure UI: the box itself is the same React subtree, moved (not copied) into the panel, so its text, mic,
// send button and send handler are exactly the ones on the card.
//
// How the move survives re-renders: each PopOutBox renders its children through a portal into a holder <div> that
// React does not own the position of. Docked, the holder sits in the box's slot on the card; popped out, the holder is
// moved into the floating panel. React keeps updating the children inside the holder wherever it is, and never moves
// it back, so live board refreshes cannot reset, close or jump the popped-out box.

export const POPOUT_MIN_W = 280;
export const POPOUT_MIN_H = 150;
const MARGIN = 8;
const HEADER_KEEP = 120; // px of the header that must stay on screen horizontally

export type Point = { x: number; y: number };
export type Size = { w: number; h: number };

// Keep the panel's header reachable: never above the top, never fully past the left/right/bottom edges.
export function clampPosition(p: Point, panel: Size, view: Size): Point {
  const maxX = Math.max(0, view.w - Math.min(HEADER_KEEP, panel.w));
  const minX = Math.min(0, view.w - panel.w);
  const maxY = Math.max(0, view.h - 36);
  return {
    x: Math.round(Math.min(Math.max(p.x, minX), maxX)),
    y: Math.round(Math.min(Math.max(p.y, 0), maxY)),
  };
}

// Where a freshly popped-out panel opens: near the box's old place, nudged into view.
export function initialPosition(anchor: { left: number; top: number } | null, panel: Size, view: Size): Point {
  if (!anchor) return clampPosition({ x: view.w - panel.w - 24, y: 80 }, panel, view);
  // Open over the box's old place, but shifted up or left when the panel would run past the bottom or right edge.
  const y = Math.min(anchor.top, view.h - panel.h - MARGIN);
  const x = Math.min(anchor.left, view.w - panel.w - MARGIN);
  return clampPosition({ x, y }, panel, view);
}

type Entry = {
  holder: HTMLDivElement;
  slot: HTMLElement;
  placeholder: HTMLElement | null;
  title: string;
};

let current: Entry | null = null;
let panel: HTMLDivElement | null = null;
let body: HTMLDivElement | null = null;
let titleEl: HTMLElement | null = null;
let savedPos: Point | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const l of listeners) l();
}

export function onPopOutChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function poppedHolder(): HTMLElement | null {
  return current?.holder ?? null;
}

/** The slot on the card where the popped-out box normally sits (the holder itself is in the panel). */
export function poppedSlot(): HTMLElement | null {
  return current?.slot ?? null;
}

const viewSize = (): Size => ({ w: window.innerWidth, h: window.innerHeight });

// After the panel grows (text grew, window resized), shift it up or left so it stays fully on screen when it fits.
function keepOnScreen() {
  if (!panel || !current) return;
  const r = panel.getBoundingClientRect();
  const view = viewSize();
  const x = r.left + r.width > view.w - 4 ? Math.max(4, view.w - r.width - 4) : r.left;
  const y = r.top + r.height > view.h - 4 ? Math.max(0, view.h - r.height - 4) : r.top;
  if (Math.round(x) !== Math.round(r.left) || Math.round(y) !== Math.round(r.top)) place({ x, y });
}

function place(p: Point) {
  if (!panel) return;
  const r = panel.getBoundingClientRect();
  const c = clampPosition(p, { w: r.width || 380, h: r.height || 200 }, viewSize());
  panel.style.left = `${c.x}px`;
  panel.style.top = `${c.y}px`;
  savedPos = c;
}

function ensurePanel(): HTMLDivElement {
  if (panel) return panel;
  const el = document.createElement("div");
  el.className = "popout-panel";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", "Popped-out reply box");
  el.dataset.testid = "popout-panel";
  const head = document.createElement("div");
  head.className = "popout-head";
  const grip = document.createElement("span");
  grip.className = "popout-grip";
  grip.setAttribute("aria-hidden", "true");
  grip.textContent = "⋮⋮";
  const t = document.createElement("span");
  t.className = "popout-title";
  const dockBtn = document.createElement("button");
  dockBtn.type = "button";
  dockBtn.className = "btn ghost small popout-dock";
  dockBtn.textContent = "Dock";
  dockBtn.title = "Put this reply box back on its card";
  dockBtn.addEventListener("click", () => dockPopOut());
  head.append(grip, t, dockBtn);
  const b = document.createElement("div");
  b.className = "popout-body";
  el.append(head, b);

  // Drag by the header (not by the Dock button), with pointer events so mouse, pen and touch all work.
  let drag: { id: number; dx: number; dy: number } | null = null;
  head.addEventListener("pointerdown", (e) => {
    if ((e.target as HTMLElement).closest("button")) return;
    const r = el.getBoundingClientRect();
    drag = { id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top };
    try { head.setPointerCapture(e.pointerId); } catch { /* jsdom */ }
    el.classList.add("is-dragging");
    e.preventDefault();
  });
  head.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    place({ x: e.clientX - drag.dx, y: e.clientY - drag.dy });
  });
  const end = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    el.classList.remove("is-dragging");
  };
  head.addEventListener("pointerup", end);
  head.addEventListener("pointercancel", end);
  window.addEventListener("resize", () => {
    if (current && savedPos) place(savedPos);
  });

  // A successful send clears (or replaces) the box: dock it then. A failed send keeps the text, so it stays popped out.
  // Sending can take a moment (the request goes out, then the box clears), so watch for up to 20 s.
  const checkSent = () => {
    const entry = current;
    if (!entry) return;
    const started = Date.now();
    const tick = () => {
      if (current !== entry) return;
      const fields = [...entry.holder.querySelectorAll<HTMLTextAreaElement>("textarea")];
      if (fields.length === 0 || fields.every((f) => !f.value.trim())) {
        dockPopOut();
        return;
      }
      if (Date.now() - started < 20000) window.setTimeout(tick, 150);
    };
    window.setTimeout(tick, 0);
  };
  b.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest("button");
    if (!btn || btn.disabled) return;
    if (btn.closest(".mic-btn, .popout-btn, .recipient-picker, .send-to")) return;
    if (btn.getAttribute("aria-pressed") !== null) return; // toggles, not sends
    if (/cancel|decline|don't|close|edit/i.test(btn.textContent ?? "")) return;
    checkSent();
  });
  b.addEventListener("submit", () => checkSent());
  b.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) checkSent();
  });

  if (typeof ResizeObserver !== "undefined") {
    let last = "";
    new ResizeObserver(() => {
      const size = `${el.style.width}|${el.style.height}|${el.offsetWidth}|${el.offsetHeight}`;
      if (size === last) return;
      last = size;
      if (current) {
        refitPopOutFields(current.holder);
        keepOnScreen();
      }
    }).observe(el);
  }
  document.body.appendChild(el);
  panel = el;
  body = b;
  titleEl = t;
  return el;
}

function cardTitleFor(slot: HTMLElement, holder: HTMLElement): string {
  // The outermost card around the box: a decision nested in a Home topic card is named by its topic's title.
  let card: Element | null = slot.closest("article, li.tq, li.row, tr, [data-topic], section");
  for (let up = card?.parentElement?.closest("article, [data-topic]"); up; up = card?.parentElement?.closest("article, [data-topic]")) card = up;
  const pick =
    card?.querySelector(".topic-title, .card-title") ??
    card?.querySelector(".card-head-question, .tq-text, h3, .title") ??
    card?.querySelector("h4:not(.glance-kicker)");
  const text = (pick?.textContent ?? "").replace(/\s+/g, " ").trim();
  const label = holder.querySelector("textarea")?.getAttribute("aria-label")?.trim() ?? "";
  const out = text || label || "Reply";
  return out.length > 70 ? `${out.slice(0, 69).trimEnd()}…` : out;
}

function focusField(holder: HTMLElement, start: number | null, end: number | null) {
  const ta = holder.querySelector<HTMLTextAreaElement>("textarea");
  if (!ta) return;
  try {
    ta.focus({ preventScroll: true });
    if (start !== null && end !== null) ta.setSelectionRange(start, end);
  } catch { /* ignore */ }
}

function selectionOf(holder: HTMLElement): [number | null, number | null, boolean] {
  const ta = holder.querySelector<HTMLTextAreaElement>("textarea");
  const focused = !!ta && document.activeElement === ta;
  return [ta?.selectionStart ?? null, ta?.selectionEnd ?? null, focused];
}

/** Put the popped-out box back on its card. Its typed or dictated text is the same field, so nothing is lost. */
export function dockPopOut(): void {
  const entry = current;
  if (!entry) return;
  const [s, e, focused] = selectionOf(entry.holder);
  current = null;
  entry.holder.classList.remove("is-popped");
  if (entry.slot.isConnected) entry.slot.appendChild(entry.holder);
  entry.placeholder?.remove();
  entry.slot.classList.remove("is-popped-slot");
  panel?.classList.remove("is-open");
  if (focused) focusField(entry.holder, s, e);
  refitPopOutFields(entry.holder);
  notify();
}

/** Float this box in the panel. A box already popped out is docked first (its draft stays in it). */
export function popOut(holder: HTMLDivElement, slot: HTMLElement): void {
  if (current?.holder === holder) return;
  if (current) dockPopOut();
  const p = ensurePanel();
  // The slot is display: contents (no box of its own), so measure the input box inside the holder.
  const anchorRect = (holder.firstElementChild ?? holder).getBoundingClientRect();
  const [s, e, focused] = selectionOf(holder);
  const placeholder = document.createElement("div");
  placeholder.className = "popout-placeholder";
  const note = document.createElement("span");
  note.textContent = "Reply box popped out. ";
  const back = document.createElement("button");
  back.type = "button";
  back.className = "btn ghost small";
  back.textContent = "Dock";
  back.addEventListener("click", () => dockPopOut());
  placeholder.append(note, back);
  slot.appendChild(placeholder);
  slot.classList.add("is-popped-slot");
  const entry: Entry = { holder, slot, placeholder, title: cardTitleFor(slot, holder) };
  current = entry;
  holder.classList.add("is-popped");
  body!.appendChild(holder);
  if (titleEl) {
    titleEl.textContent = entry.title;
    titleEl.title = entry.title;
  }
  p.classList.add("is-open");
  const r = p.getBoundingClientRect();
  const size = { w: r.width || Math.min(420, window.innerWidth - 2 * MARGIN), h: r.height || 220 };
  place(savedPos ?? initialPosition({ left: anchorRect.left, top: anchorRect.top }, size, viewSize()));
  focusField(holder, focused ? s : null, focused ? e : null);
  refitPopOutFields(holder);
  keepOnScreen();
  notify();
}

export function isPoppedOut(holder: HTMLElement | null): boolean {
  return !!holder && current?.holder === holder;
}

/** Wraps one input box. Renders it in place through a movable holder, plus nothing else. */
export function PopOutBox({ children }: { children: ReactNode }) {
  const slotRef = useRef<HTMLDivElement>(null);
  const holderRef = useRef<HTMLDivElement | null>(null);
  if (!holderRef.current && typeof document !== "undefined") {
    const h = document.createElement("div");
    h.className = "popout-holder";
    holderRef.current = h;
  }
  const holder = holderRef.current;
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot || !holder) return;
    if (!isPoppedOut(holder) && holder.parentNode !== slot) slot.appendChild(holder);
    notify(); // a reply box came onto a card: the icon beside its video can show
    return () => {
      if (isPoppedOut(holder)) dockPopOut();
      holder.remove();
      notify();
    };
  }, [holder]);
  return (
    <div ref={slotRef} className="popout-slot">
      {holder ? createPortal(children, holder) : null}
    </div>
  );
}

function PopOutIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M7 3.5H4A1.5 1.5 0 0 0 2.5 5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9" />
      <path d="M9.5 2.5h4v4" />
      <path d="M13.5 2.5 7.5 8.5" />
    </svg>
  );
}

// The card a video sits on, for finding its reply box: a Home question (li.tq) before the topic card around it, then a
// board card, a list row, or the focus view. Not a plain <section>: thread replies sit in one, with the card's reply box
// after it.
const VIDEO_CARD = "li.tq, article, li.row, tr, [data-topic], .view.focus";

/** The main reply box of the card around `from`: the last reply box on that card (the one at the bottom). */
export function cardReplyBox(from: Element): { holder: HTMLDivElement; slot: HTMLElement } | null {
  const card = from.closest(VIDEO_CARD);
  if (!card) return null;
  const slots = card.querySelectorAll<HTMLElement>(".popout-slot");
  for (let i = slots.length - 1; i >= 0; i--) {
    const slot = slots[i];
    const holder = current?.slot === slot ? current.holder : slot.querySelector<HTMLDivElement>(":scope > .popout-holder");
    if (holder) return { holder, slot };
  }
  return null;
}

/**
 * The same pop-out icon, beside a video on a card (Eric, Dec 25 2026: no scrolling down to the reply box and back up).
 * Pops out that card's main reply box into the one shared panel. Hidden when the card has no reply box, and hidden while
 * that box is popped out, like the icon by the mic.
 */
export function VideoPopOutButton() {
  const ref = useRef<HTMLButtonElement>(null);
  const [state, setState] = useState<"none" | "docked" | "popped">("none");
  useLayoutEffect(() => {
    const btn = ref.current;
    if (!btn) return;
    const update = () => {
      const box = cardReplyBox(btn);
      setState(!box ? "none" : isPoppedOut(box.holder) ? "popped" : "docked");
    };
    update();
    // Fires on pop out / dock, and whenever a reply box mounts or unmounts anywhere (answered, loaded later).
    return onPopOutChange(update);
  }, []);
  return (
    <button
      ref={ref}
      type="button"
      className="popout-btn video-popout-btn"
      aria-label="Pop out reply box"
      title="Pop out reply box"
      hidden={state !== "docked"}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation(); // not the video, not the card's collapse toggle
        const btn = ref.current;
        const box = btn && cardReplyBox(btn);
        if (!box) return;
        if (isPoppedOut(box.holder)) dockPopOut();
        else popOut(box.holder, box.slot);
      }}
    >
      <PopOutIcon />
    </button>
  );
}

/** The "Pop out" button, rendered inside every text field's wrapper. Hidden while its box is popped out. */
export function PopOutButton() {
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <button
      ref={ref}
      type="button"
      className="popout-btn"
      aria-label="Pop out"
      title="Pop out"
      onMouseDown={(e) => e.preventDefault() /* keep focus and caret in the field */}
      onClick={() => {
        const btn = ref.current;
        const holder = btn?.closest<HTMLDivElement>(".popout-holder");
        const slot = holder?.parentElement;
        if (!holder || !slot) return;
        if (isPoppedOut(holder)) dockPopOut();
        else popOut(holder, slot);
      }}
    >
      <PopOutIcon />
    </button>
  );
}
