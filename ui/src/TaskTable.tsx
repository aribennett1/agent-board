import { useEffect, useId, useState } from "react";
import { elapsed } from "./elapsed";
import type { BoardBot } from "./raisedBy";
import { botPillClass } from "./raisedBy";
import { weekdayTimeET } from "./stamp";
import type { TaskRow, TaskState } from "./data/types";
import { STATE_LABEL, STATE_ORDER, TaskStateIcon } from "./TaskStateIcon";

// The pinned bot task table at the top of Home: one row per task, worked out by the server (src/task-table.ts). Times are
// relative; the tooltip has the exact ET time. A key pop-up explains the six state icons; it opens on every load.

const valid = (iso?: string | null): iso is string => !!iso && !Number.isNaN(Date.parse(iso));
const linkable = (l?: string | null) => (l && /^(#|https?:\/\/)/.test(l) ? l : undefined);
const COLS: [string, string][] = [["icon", "State"], ["bot", "Bot"], ["task", "Task"], ["", "Where it's up to"], ["blocked", "Next / blocked on"], ["upd", "Updated"]];
const NEXT_CLASS: Partial<Record<TaskState, string>> = { you: "blocked-you", ci: "blocked-ci", stuck: "blocked-stuck", done: "blocked-ok" };

function Key({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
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
  const [keyOpen, setKeyOpen] = useState(true); // open on every load; deliberately not persisted
  const h = useId();
  const active = rows.filter((r) => r.state !== "done").length;
  return (
    <section className="inflight" aria-labelledby={h}>
      <div className="inflight-top">
        <h2 id={h} className="inflight-h">In flight</h2>
        <button type="button" className="task-key-btn" aria-label="What do the state icons mean?" aria-expanded={keyOpen} aria-controls="task-key" onClick={() => setKeyOpen((o) => !o)}>?</button>
        <span className="inflight-sub">{rows.length ? `${active} active · ${rows.length - active} just finished` : "Nothing in flight"}</span>
      </div>
      {keyOpen && <Key onClose={() => setKeyOpen(false)} />}
      {rows.length > 0 && (
        <div className="tasks-scroll">
          <table className="tasks">
            <thead>
              <tr>{COLS.map(([c, t]) => <th key={t} className={c} scope="col">{c === "icon" ? <span className="visually">{t}</span> : t}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const href = linkable(r.link);
                const title = href ? <a href={href} {...(href.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" })}>{r.title}</a> : r.title;
                return (
                  <tr key={r.id} className={r.state === "stuck" || r.state === "done" ? r.state : undefined} data-state={r.state}>
                    <td className="icon"><TaskStateIcon state={r.state} /></td>
                    <td className="bot"><span className={botPillClass(r.bot)}>{r.bot}</span></td>
                    <td className="task" title={r.title}>{r.ref && <span className="num">{r.ref}</span>}{title}{r.draft && <span className="draft">draft</span>}</td>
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
      {idle.length > 0 && (
        <div className="idle-line">
          <span className="label">Idle</span>
          {idle.map((b) => <span key={b} className={botPillClass(b)}>{b}</span>)}
        </div>
      )}
    </section>
  );
}
