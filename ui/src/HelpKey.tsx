import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

// The circled-? help button and its popover, shared by In flight and the PRs tab reviewer-rings key.
// Starts closed on every load and is not persisted. Escape, Got it, and a click outside close it.

export function HelpKey({ label, children, align = "start" }: { label: string; children: ReactNode; align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [pos, setPos] = useState({ top: 0, left: 0 });

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btn.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.min(320, window.innerWidth - 24);
      let left = align === "end" ? r.right - width : r.left;
      left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
      setPos({ top: r.bottom + 6, left });
    };
    place();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (wrap.current?.contains(t) || box.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener("keydown", esc);
    document.addEventListener("mousedown", away);
    window.addEventListener("resize", place);
    document.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("keydown", esc);
      document.removeEventListener("mousedown", away);
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", place, true);
    };
  }, [open, align]);

  return (
    <span className="help-key" ref={wrap}>
      <button type="button" ref={btn} className="task-key-btn" aria-label={label} aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>?</button>
      {open && createPortal(
        <div ref={box} className="task-key" role="dialog" aria-label={label} id={id} style={{ top: pos.top, left: pos.left }}>
          {children}
          <button type="button" className="task-key-ok" onClick={() => setOpen(false)}>Got it</button>
        </div>,
        document.body,
      )}
    </span>
  );
}
