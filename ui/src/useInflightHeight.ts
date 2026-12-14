import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { clampInflight, defaultInflight, loadInflight, maxInflight, saveInflight, type InflightSaved } from "./inflightHeight";

const dragOn = (on: boolean) => {
  document.body.style.userSelect = on ? "none" : "";
  document.body.style.cursor = on ? "ns-resize" : "";
};

// Drag/resize state for the .inflight band. `section` is the band's element; the hook measures .inflight-body (table, work box, idle line).
// No saved height = the default (defaultInflight); double-click goes back to it.
export function useInflightHeight(section: RefObject<HTMLElement | null>) {
  const [saved, setSaved] = useState<InflightSaved>(() => loadInflight(window.localStorage));
  const [max, setMax] = useState(Infinity);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ pointerId: number; startY: number; startHeight: number } | null>(null);

  const height = clampInflight(saved.height ?? defaultInflight(window.innerHeight), max);
  const ref = useRef({ saved, height, max });
  ref.current = { saved, height, max };

  const measure = useCallback(() => {
    const el = section.current;
    if (!el) return;
    const scroll = el.querySelector<HTMLElement>(".tasks-scroll");
    const body = scroll?.querySelector<HTMLElement>(".inflight-body");
    setMax(maxInflight(body?.offsetHeight ?? 0, window.innerHeight, el.offsetHeight - (scroll?.offsetHeight ?? 0)));
  }, [section]);
  useLayoutEffect(measure); // after every render, so max tracks the row count
  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => { window.removeEventListener("resize", measure); dragOn(false); };
  }, [measure]);

  const apply = (next: number, persist: boolean) => {
    const h = clampInflight(next, ref.current.max);
    const s = { height: h, last: h > 0 ? h : ref.current.saved.last };
    ref.current = { ...ref.current, saved: s, height: h };
    setSaved(s);
    if (persist) saveInflight(s, window.localStorage);
  };

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.button > 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { pointerId: e.pointerId, startY: e.clientY, startHeight: ref.current.height };
    setDragging(true);
    dragOn(true);
  }, []);

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (d && e.pointerId === d.pointerId) apply(d.startHeight + (e.clientY - d.startY), false);
  }, []);

  const endDrag = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    drag.current = null;
    setDragging(false);
    dragOn(false);
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    saveInflight(ref.current.saved, window.localStorage);
  }, []);

  const onDoubleClick = useCallback(() => {
    const s = { height: null, last: ref.current.saved.last };
    setSaved(s);
    saveInflight(s, window.localStorage);
  }, []);

  return { height, dragging, onPointerDown, onPointerMove, onPointerUp: endDrag, onPointerCancel: endDrag, onDoubleClick };
}
