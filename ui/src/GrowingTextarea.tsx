import {
  forwardRef,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type TextareaHTMLAttributes,
  useEffect,
} from "react";
import { MicButton } from "./MicButton";
import { PopOutButton } from "./popout";

// The board's one text field: every text box on the board renders through this (ui/test/one-text-field.test.ts fails on
// a raw <textarea> or text <input> anywhere else). A wrapping textarea that grows with its text up to 12 lines, then
// scrolls, with the voice-typing mic in its corner (MicButton; no button when the browser has no speech recognition).
// Enter inserts a newline. Cmd+Enter or Ctrl+Enter calls onSubmit when given (IME composing never submits). Dictated
// text lands in the box and is never sent.

export const COMPOSER_MAX_LINES = 12;

export type TextareaMetrics = {
  lineHeight: number;
  paddingY: number;
  borderY: number;
  boxSizing: string;
};

export function textareaMaxHeight(metrics: TextareaMetrics, maxLines = COMPOSER_MAX_LINES): number {
  const box = metrics.boxSizing === "border-box" ? metrics.borderY : 0;
  return metrics.lineHeight * maxLines + metrics.paddingY + box;
}

export function metricsOf(el: HTMLTextAreaElement): TextareaMetrics {
  const cs = getComputedStyle(el);
  const font = parseFloat(cs.fontSize) || 16;
  const lh = parseFloat(cs.lineHeight);
  return {
    lineHeight: Number.isFinite(lh) && cs.lineHeight !== "normal" ? lh : font * 1.5,
    paddingY: (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0),
    borderY: (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0),
    boxSizing: cs.boxSizing,
  };
}

// Popped out (inside .popout-panel): the box grows with its text (typed or dictated) from its normal height up to
// about 55% of the viewport, and the panel grows with it; past that the text scrolls inside the box (overflow-y: auto).
// When Eric drags the panel's resize corner, the panel gets a fixed height and the box fills the room inside it.
// Returns false when the field is not popped out.
export const POPOUT_MAX_VIEWPORT_SHARE = 0.55;

function isStacked(el: HTMLElement): boolean {
  const cs = getComputedStyle(el);
  return cs.display.includes("flex") ? cs.flexDirection.startsWith("column") : cs.display !== "inline";
}

// Height the panel body gives this textarea when the panel has a fixed (user-resized) height.
function roomInPanel(el: HTMLTextAreaElement, body: HTMLElement): number {
  const bs = getComputedStyle(body);
  let room = body.clientHeight - (parseFloat(bs.paddingTop) || 0) - (parseFloat(bs.paddingBottom) || 0);
  for (let node: HTMLElement = el; node !== body; ) {
    const parent = node.parentElement;
    if (!parent) break;
    const ps = getComputedStyle(parent);
    room -= (parseFloat(ps.paddingTop) || 0) + (parseFloat(ps.paddingBottom) || 0) + (parseFloat(ps.borderTopWidth) || 0) + (parseFloat(ps.borderBottomWidth) || 0);
    if (isStacked(parent)) {
      const gap = parseFloat(ps.rowGap) || 0;
      for (const sib of [...parent.children] as HTMLElement[]) {
        if (sib === node || getComputedStyle(sib).position === "absolute" || sib.offsetHeight === 0) continue;
        room -= sib.offsetHeight + gap;
      }
    }
    node = parent;
  }
  return room;
}

export function fitPoppedTextarea(el: HTMLTextAreaElement): boolean {
  const holder = el.closest<HTMLElement>(".popout-holder.is-popped");
  const body = holder?.closest<HTMLElement>(".popout-body");
  const panel = holder?.closest<HTMLElement>(".popout-panel");
  if (!holder || !body || !panel) return false;
  const m = metricsOf(el);
  const border = m.boxSizing === "border-box" ? 0 : -m.borderY;
  el.style.maxHeight = "none";
  el.style.overflowY = "hidden";
  el.style.height = "auto";
  const content = el.scrollHeight + border;
  const resized = panel.style.height !== "";
  let want: number;
  if (resized) {
    want = Math.max(roomInPanel(el, body), textareaMaxHeight(m, 2));
  } else {
    const cap = Math.max(textareaMaxHeight(m, 3), Math.round(window.innerHeight * POPOUT_MAX_VIEWPORT_SHARE));
    want = Math.min(content, cap);
  }
  el.style.height = `${Math.round(want)}px`;
  el.style.overflowY = content > want + 0.5 ? "auto" : "hidden";
  return true;
}

/** Re-fit every text field inside a popped-out box (after pop out, dock, panel resize, window resize). */
export function refitPopOutFields(root: ParentNode | null): void {
  if (!root) return;
  for (const el of [...root.querySelectorAll<HTMLTextAreaElement>("textarea")]) {
    if (!fitPoppedTextarea(el) && el.isConnected) fitTextareaHeight(el);
  }
}

export function fitTextareaHeight(
  el: HTMLTextAreaElement,
  maxLines = COMPOSER_MAX_LINES,
  metrics?: TextareaMetrics,
) {
  const max = textareaMaxHeight(metrics ?? metricsOf(el), maxLines);
  el.style.maxHeight = `${max}px`;
  // Hide the scrollbar while measuring so it doesn't steal a few pixels and then stick around.
  el.style.overflowY = "hidden";
  el.style.height = "auto";
  const next = Math.min(el.scrollHeight, max);
  el.style.height = `${next}px`;
  el.style.overflowY = next >= max - 0.5 ? "auto" : "hidden";
}

export function isComposerSendKey(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
  if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return false;
  return e.metaKey || e.ctrlKey;
}

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "onChange" | "value"> & {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  // Voice typing button in the field's corner (default on); micDisabled greys it out, e.g. while the field is locked.
  mic?: boolean;
  micDisabled?: boolean;
  // Extra classes for the wrapper around the field and its mic (e.g. "inline" in a row of buttons).
  wrapClassName?: string;
};

export const GrowingTextarea = forwardRef<HTMLTextAreaElement, Props>(function GrowingTextarea(
  { value, onChange, onSubmit, className, onKeyDown, rows = 1, mic = true, micDisabled, wrapClassName, ...rest },
  ref,
) {
  const inner = useRef<HTMLTextAreaElement | null>(null);
  const setRef = (el: HTMLTextAreaElement | null) => {
    inner.current = el;
    if (typeof ref === "function") ref(el);
    else if (ref) ref.current = el;
  };
  // Popped out: re-fit when the panel is resized (drag corner) or the window changes size.
  useEffect(() => {
    const el = inner.current;
    const panel = el?.closest<HTMLElement>(".popout-panel");
    if (!el || !panel || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (inner.current?.closest(".popout-holder.is-popped")) fitPoppedTextarea(inner.current);
    });
    ro.observe(panel);
    return () => ro.disconnect();
  });
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    if (!fitPoppedTextarea(el)) fitTextareaHeight(el);
    const fonts = document.fonts;
    if (!fonts?.ready) return;
    let gone = false;
    void fonts.ready.then(() => {
      if (!gone && inner.current && !fitPoppedTextarea(inner.current)) fitTextareaHeight(inner.current);
    });
    return () => {
      gone = true;
    };
  }, [value]);

  const field = (
    <textarea
      {...rest}
      ref={setRef}
      className={["growing-input", className].filter(Boolean).join(" ")}
      value={value}
      rows={rows}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.defaultPrevented || !onSubmit) return;
        if (!isComposerSendKey(e)) return;
        e.preventDefault();
        onSubmit();
      }}
    />
  );
  if (!mic) return field;
  return (
    <span className={["mic-wrap", wrapClassName].filter(Boolean).join(" ")}>
      {field}
      <MicButton field={inner} value={value} onChange={onChange} disabled={micDisabled} />
      <PopOutButton />
    </span>
  );
});
