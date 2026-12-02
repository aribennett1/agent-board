import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { clampCol, COLUMNS, defaultWidths, gridColumns, loadColumns, minTableWidth, saveColumns, type ColId, type Widths } from "./columns";

const dragOn = (on: boolean) => {
  document.body.style.userSelect = on ? "none" : "";
  document.body.style.cursor = on ? "col-resize" : "";
};
const STEP = 12;

export type ResizeProps = {
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
  onDoubleClick: () => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
};

/** Drag-to-resize widths for the My PRs columns, remembered across loads. Double-click a handle to reset that column; arrow keys nudge it. */
export function useColumnWidths() {
  const [widths, setWidths] = useState<Widths>(() => loadColumns(window.localStorage));
  const [dragging, setDragging] = useState(false);
  const ref = useRef(widths);
  const drag = useRef<{ id: ColId; pointerId: number; startX: number; startWidth: number } | null>(null);

  const apply = useCallback((id: ColId, width: number, persist: boolean) => {
    const next = { ...ref.current, [id]: clampCol(id, width) };
    ref.current = next;
    setWidths(next);
    if (persist) saveColumns(next, window.localStorage);
  }, []);

  useEffect(() => () => dragOn(false), []);

  const resizeProps = useCallback((id: ColId): ResizeProps => ({
    onPointerDown: (e) => {
      if (e.button > 0) return;
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      drag.current = { id, pointerId: e.pointerId, startX: e.clientX, startWidth: ref.current[id] };
      setDragging(true);
      dragOn(true);
    },
    onPointerMove: (e) => {
      const d = drag.current;
      if (d && d.id === id && e.pointerId === d.pointerId) apply(id, d.startWidth + (e.clientX - d.startX), false);
    },
    onPointerUp: (e) => {
      const d = drag.current;
      if (!d || d.id !== id || e.pointerId !== d.pointerId) return;
      drag.current = null;
      setDragging(false);
      dragOn(false);
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
      saveColumns(ref.current, window.localStorage);
    },
    onPointerCancel: (e) => {
      const d = drag.current;
      if (!d || d.id !== id || e.pointerId !== d.pointerId) return;
      drag.current = null;
      setDragging(false);
      dragOn(false);
      saveColumns(ref.current, window.localStorage);
    },
    onDoubleClick: () => apply(id, defaultWidths()[id], true),
    onKeyDown: (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      apply(id, ref.current[id] + (e.key === "ArrowRight" ? STEP : -STEP), true);
    },
  }), [apply]);

  const style = { "--ghpr-cols": gridColumns(widths), "--ghpr-main": `${widths.pr}px`, "--ghpr-min": `${minTableWidth(widths)}px` } as CSSProperties;
  return { widths, dragging, style, resizeProps, columns: COLUMNS };
}

export type ColumnWidths = ReturnType<typeof useColumnWidths>;
