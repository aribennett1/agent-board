import { Fragment, useId, useRef, useState, type ReactNode } from "react";
import { elapsed } from "./elapsed";
import { GrowingTextarea } from "./GrowingTextarea";
import type { BoardBot } from "./raisedBy";
import { botPillClass } from "./raisedBy";
import { weekdayTimeET } from "./stamp";
import type { TaskRow, TaskState } from "./data/types";
import { useInflightHeight } from "./useInflightHeight";
import { HelpKey } from "./HelpKey";
import { STATE_LABEL, STATE_ORDER, TaskStateIcon } from "./TaskStateIcon";
import { LiveWorkChip } from "./LiveWorkChip";
import { PhpCheckChip, PhpCheckStrip } from "./PhpCheckChip";
import type { PhpCheckQueue } from "./phpCheck";
import { clockET, liveTitle } from "./liveWork";
import type { BotStatus } from "./data/types";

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

const NUDGE_PATH = "/__ab/tasks/nudge";
const NUDGE_COOLDOWN_MS = 10 * 60_000; // one nudge per row per 10 minutes (src/board-nudge.ts)
const ago = (iso: string, now: number) => { const e = elapsed(Math.max(0, now - Date.parse(iso))); return e === "just now" ? e : `${e} ago`; };

/** A wake follow-through row whose bot can be woken from here (stuck, or still in automatic re-wakes). Not a failed webhook delivery. */
export const canNudge = (r: TaskRow) => !r.id.startsWith("outbox:") && !r.id.startsWith("watcher:") && (r.state === "stuck" || r.id.startsWith("wake:"));

/** One line per bot with a live run, each run with its own elapsed time (it ticks with `now`): "Engineer: Fixing 3 PRs: #2095 (2m), #2328 (35m), ROWS-6810 (no PR, 1h)". Without run details it falls back to the bot's current title and one "since". */
export const liveLine = (b: Pick<BotStatus, "bot" | "current"> & { live?: BotStatus["live"] }, now: number): string =>
  b.live?.length ? `${b.bot}: ${liveTitle(b.live, now)}` : `${b.bot}: ${b.current?.title ?? "working"}${b.current?.since ? ` since ${clockET(b.current.since, now)}` : ""}`;

/** Next / blocked on text. A You row never shows an auto-nudge line. */
export function nextText(r: Pick<TaskRow, "state" | "next">): string {
  if (!r.next) return "—";
  if (r.state === "you" && r.next.label.startsWith("auto-nudged")) return r.next.who || "You";
  return [r.next.who, r.next.label].filter(Boolean).join(" — ") || "—";
}

/** The Nudge box's starting text: the bot, the PR or ticket, what is stuck and when the last wake was. */
export function nudgePrompt(r: TaskRow, now: number): string {
  const rest = titleAfterRef(r.title, r.ref);
  const task = [r.ref, rest].filter(Boolean).join(" ") || r.title;
  const ago = valid(r.at) ? elapsed(now - Date.parse(r.at)) : null;
  const when = ago ? (ago === "just now" ? ", just now" : `, ${ago} ago`) : "";
  const what = r.progress === "No reply since the wake" || !r.next?.label || r.next.label === "Nudge or check" || r.next.label.startsWith("auto-nudged")
    ? `has had no reply since the wake${when}`
    : `is stuck (${r.next.label}), last update${when ? when.slice(1) : " unknown"}`;
  return `${r.bot}: ${task} ${what}. Continue from where you left off, or post an update on the board.`;
}

// The box under a stuck row: prefilled, editable; Send wakes the row's bot with exactly this text (src/board-nudge.ts nudgeTask).
function NudgeBox({ r, now, onClose, onSent }: { r: TaskRow; now: number; onClose: () => void; onSent: (at: string) => void }) {
  const [text, setText] = useState(() => nudgePrompt(r, now));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(NUDGE_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: r.id, text }), signal: AbortSignal.timeout(20000) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || `Nudge failed (${res.status})`);
      onSent(j.nudged_at ?? new Date().toISOString());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Nudge failed");
      setBusy(false);
    }
  };
  return (
    <tr className="nudge-row">
      <td colSpan={COLS.length}>
        <div className="nudge-box">
          <label htmlFor={`nudge-${r.id}`}>Prompt to {r.bot}</label>
          <GrowingTextarea id={`nudge-${r.id}`} className="composer-input" value={text} onChange={setText} onSubmit={send} rows={3} autoFocus disabled={busy} />
          <div className="composer-actions">
            <button type="button" className="btn" onClick={send} disabled={busy || !text.trim()}>{busy ? "Sending…" : `Send to ${r.bot}`}</button>
            <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
            {error && <span className="nudge-note warn" role="alert">{error}</span>}
          </div>
        </div>
      </td>
    </tr>
  );
}

export function TaskTable({ rows = [], idle = [], live = [], phpCheck, now = Date.now() }: { rows?: readonly TaskRow[]; idle?: readonly BoardBot[]; live?: readonly BotStatus[]; phpCheck?: PhpCheckQueue | null; now?: number }) {
  const h = useId();
  const section = useRef<HTMLElement>(null);
  const rz = useInflightHeight(section);
  const [open, setOpen] = useState<string | null>(null);
  const [sent, setSent] = useState<Record<string, string>>({});
  const active = rows.filter((r) => r.state !== "done").length;
  return (
    <section ref={section} className={rz.dragging ? "inflight is-resizing" : "inflight"} aria-labelledby={h}>
      <div className="inflight-top">
        <h2 id={h} className="inflight-h">In flight</h2>
        <HelpKey label="What do the state icons mean?">
          <ul>
            {STATE_ORDER.map((s) => <li key={s}><TaskStateIcon state={s} label={STATE_LABEL[s]} /> {STATE_LABEL[s]}</li>)}
          </ul>
        </HelpKey>
        <span className="inflight-sub">{rows.length ? `${active} active · ${rows.length - active} just finished` : "Nothing in flight"}</span>
      </div>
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
                const nudgedAt = [r.nudged_at, sent[r.id]].filter(valid).sort().pop();
                // Inside the 10-minute cooldown the row shows when it was nudged instead of the button.
                const recent = nudgedAt && now - Date.parse(nudgedAt) < NUDGE_COOLDOWN_MS ? nudgedAt : null;
                return (
                  <Fragment key={r.id}>
                  <tr className={[r.state === "stuck" || r.state === "done" ? r.state : "", open === r.id ? "nudge-open" : ""].filter(Boolean).join(" ") || undefined} data-state={r.state}>
                    <td className="icon"><TaskStateIcon state={r.state} /></td>
                    <td className="bot"><span className={botPillClass(r.bot)}>{r.bot}</span></td>
                    <td className="task" title={r.title}>{text ? <>{num}{linked(text)}</> : linked(num)}{r.draft && <span className="draft">draft</span>}</td>
                    <td className="up" title={r.progress ?? undefined}><LiveWorkChip w={r.live_work} /><PhpCheckChip c={r.php_check} />{r.progress ?? (r.live_work || r.php_check ? "" : "—")}</td>
                    <td className={`blocked ${NEXT_CLASS[r.state] ?? "blocked-wait"}`} title={nudgedAt ? `Last nudged ${weekdayTimeET(nudgedAt)}` : undefined}>
                      {recent ? <span className="task-nudged">Nudged {ago(recent, now)}</span>
                        : canNudge(r) && open !== r.id && <button type="button" className="btn small task-nudge" onClick={() => setOpen(r.id)}>Nudge</button>}
                      {nextText(r)}
                    </td>
                    <td className="upd" title={valid(r.at) ? weekdayTimeET(r.at) : undefined}>{valid(r.at) ? elapsed(now - Date.parse(r.at)).replace("just now", "now") : "—"}</td>
                  </tr>
                  {open === r.id && <NudgeBox r={r} now={now} onClose={() => setOpen(null)} onSent={(at) => { setSent((m) => ({ ...m, [r.id]: at })); setOpen(null); }} />}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {live.length > 0 && (
        <div className="live-line" aria-label="Bots working right now">
          {live.map((b) => <span key={b.bot} className="live-work lw-fixing" data-live-bot={b.bot} title={liveLine(b, now)}><span className="lw-dot" aria-hidden="true" />{liveLine(b, now)}</span>)}
        </div>
      )}
      <PhpCheckStrip queue={phpCheck} now={now} />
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
