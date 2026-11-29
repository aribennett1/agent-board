import {
  forwardRef,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type TextareaHTMLAttributes,
} from "react";

// A wrapping textarea that grows with its text up to 12 lines, then scrolls.
// Enter inserts a newline. Cmd+Enter or Ctrl+Enter calls onSubmit (IME composing never submits).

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
};

export const GrowingTextarea = forwardRef<HTMLTextAreaElement, Props>(function GrowingTextarea(
  { value, onChange, onSubmit, className, onKeyDown, rows = 1, ...rest },
  ref,
) {
  const inner = useRef<HTMLTextAreaElement | null>(null);
  const setRef = (el: HTMLTextAreaElement | null) => {
    inner.current = el;
    if (typeof ref === "function") ref(el);
    else if (ref) ref.current = el;
  };
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    fitTextareaHeight(el);
    const fonts = document.fonts;
    if (!fonts?.ready) return;
    let gone = false;
    void fonts.ready.then(() => {
      if (!gone && inner.current) fitTextareaHeight(inner.current);
    });
    return () => {
      gone = true;
    };
  }, [value]);

  return (
    <textarea
      {...rest}
      ref={setRef}
      className={["growing-input", className].filter(Boolean).join(" ")}
      value={value}
      rows={rows}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.defaultPrevented) return;
        if (!isComposerSendKey(e)) return;
        e.preventDefault();
        onSubmit?.();
      }}
    />
  );
});
