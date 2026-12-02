import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { elapsed } from "./elapsed";
import type { BoardBot } from "./raisedBy";
import { botPillClass } from "./raisedBy";
import { weekdayTimeET } from "./stamp";
import type { TaskRow, TaskState } from "./data/types";
import { useInflightHeight } from "./useInflightHeight";
import { STATE_LABEL, STATE_ORDER, TaskStateIcon } from "./TaskStateIcon";

// The pinned bot task table at the top of Home: one row per task, worked out by the server (src/task-table.ts). Times are
// relative; the tooltip has the exact ET time. A key pop-up explains the six state icons; it starts closed on every load.

const valid = (iso?: string | null): iso is string => !!iso && !Number.isNaN(Date.parse(iso));
const linkable = (l?: string | null) => (l && /^(#|https?:\/\/)/.test(l) ? l : undefined);
const COLS: [string, string][] = [["icon", "State"], ["bot", "Bot"], ["task", "Task"], ["", "Where it's up to"], ["blocked", "Next / blocked on"], ["upd", "Updated"]];
const NEXT_CLASS: Partial<Record<TaskState, string>> = { you: "blocked-you", ci: "blocked-ci", stuck: "blocked-stuck", done: "blocked-ok" };

// The row's ref is shown as its own .num, so drop it from the front of a title that already starts with it.
export function titleAfterRef(title: string, ref?: string | null): string {
  if (!ref || !title.toLowerCase().startsWith(ref.toLowerCase())) return title;
  const rest = title.slice(ref.length);
  return /^[\s:]|^$/.test(rest) ? rest.replace(/^[\s:]+/, "") : title;
}

function Key({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // Outside click closes; the popover and the ? button are exempt so the button's own toggle isn't undone.
    const away = (e: MouseEvent) => { if (!(e.target as Element).closest(".task-key, .task-key-btn")) onClose(); };
    document.addEventListener("keydown", esc);
    document.addEventListener("mousedown", away);
    return () => { document.removeEventListener("keydown", esc); document.removeEventListener("mousedown", away); };
  }, [onClose]);
  return (
    <div className="task-key" role="dialog" aria-label="What the state icons mean" id="task-key">
      <ul>
        {STATE_ORDER.map((s) => <li key={s}><TaskStateIcon state={s} label={STATE_LABEL[s]} /> {STATE_LABEL[s]}</li>)}
      </ul>
      <button type="button" className="task-key-ok" onClick={onClose}>Got it</button>
    </div>
  );
}

export function TaskTable({ rows = [], idle = [], now = Date.now() }: { rows?: readonly TaskRow[]; idle?: readonly BoardBot[]; now?: number }) {
  const [keyOpen, setKeyOpen] = useState(false); // closed on every load; deliberately not persisted
  const h = useId();
  const section = useRef<HTMLElement>(null);
  const rz = useInflightHeight(section);
  const active = rows.filter((r) => r.state !== "done").length;
  return (
    <section ref={section} className={rz.dragging ? "inflight is-resizing" : "inflight"} aria-labelledby={h}>
      <div className="inflight-top">
        <h2 id={h} className="inflight-h">In flight</h2>
        <button type="button" className="task-key-btn" aria-label="What do the state icons mean?" aria-expanded={keyOpen} aria-controls="task-key" onClick={() => setKeyOpen((o) => !o)}>?</button>
        <span className="inflight-sub">{rows.length ? `${active} active · ${rows.length - active} just finished` : "Nothing in flight"}</span>
      </div>
      {keyOpen && <Key onClose={() => setKeyOpen(false)} />}
      {rows.length > 0 && rz.height > 0 && (
        <div className="tasks-scroll" style={{ height: rz.height }}>
          <table className="tasks">
            <thead>
              <tr>{COLS.map(([c, t]) => <th key={t} className={c} scope="col">{c === "icon" ? <span className="visually">{t}</span> : t}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const href = linkable(r.link);
                const text = titleAfterRef(r.title, r.ref);
                const num = r.ref ? <span className="num">{r.ref}</span> : null;
                const linked = (node: ReactNode) => href ? <a href={href} {...(href.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" })}>{node}</a> : node;
                return (
                  <tr key={r.id} className={r.state === "stuck" || r.state === "done" ? r.state : undefined} data-state={r.state}>
                    <td className="icon"><TaskStateIcon state={r.state} /></td>
                    <td className="bot"><span className={botPillClass(r.bot)}>{r.bot}</span></td>
                    <td className="task" title={r.title}>{text ? <>{num}{linked(text)}</> : linked(num)}{r.draft && <span className="draft">draft</span>}</td>
                    <td className="up" title={r.progress ?? undefined}>{r.progress ?? "—"}</td>
                    <td className={`blocked ${NEXT_CLASS[r.state] ?? "blocked-wait"}`}>{r.next ? [r.next.who, r.next.label].filter(Boolean).join(" — ") : "—"}</td>
                    <td className="upd" title={valid(r.at) ? weekdayTimeET(r.at) : undefined}>{valid(r.at) ? elapsed(now - Date.parse(r.at)).replace("just now", "now") : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {idle.length > 0 && rz.height > 0 && (
        <div className="idle-line">
          <span className="label">Idle</span>
          {idle.map((b) => <span key={b} className={botPillClass(b)}>{b}</span>)}
        </div>
      )}
      <div
        className="inflight-resize"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize In flight table"
        onPointerDown={rz.onPointerDown}
        onPointerMove={rz.onPointerMove}
        onPointerUp={rz.onPointerUp}
        onPointerCancel={rz.onPointerCancel}
        onDoubleClick={rz.onDoubleClick}
      />
    </section>
  );
}
