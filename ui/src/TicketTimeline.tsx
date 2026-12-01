import { useEffect, useState } from "react";
import { useNow } from "./useNow";
import { TICKET_EVENTS_PATH } from "./useLiveBoard";
import { formatPostedTime } from "./stamp";
import { elapsed, eventBot, eventText } from "./liveLists";
import type { ProgressStep, TicketEvent, TicketProgress } from "./data/types";

// The Planner tab's expanded row: a step strip from the ticket's recorded events (never guessed), then every event, newest first.

const STATE_TEXT: Record<ProgressStep["state"], string> = { done: "done", current: "in progress", pending: "not reached", unknown: "not recorded" };

export function ProgressStrip({ progress }: { progress: TicketProgress }) {
  const now = useNow();
  return (
    <ol className="progress-strip" aria-label="Progress">
      {progress.steps.map((s) => (
        <li key={s.key} className={`step step-${s.state}`} data-step={s.key} data-state={s.state}>
          <span className="step-dot" aria-hidden="true" />
          <span className="step-label">{s.state === "current" && s.at ? `${s.label} · ${elapsed(now.getTime() - Date.parse(s.at))}` : s.label}</span>
          <span className="step-when">{s.state === "done" ? formatPostedTime(s.at ?? undefined, now) : STATE_TEXT[s.state]}</span>
          {s.state !== "pending" && s.marks.length > 0 && (
            <ul className="step-marks">
              {s.marks.map((m) => (
                <li key={m.label}>{m.label} {formatPostedTime(m.at, now)}</li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ol>
  );
}

// A ticket's events, loaded the first time its row opens (like a PR's description).
const cache = new Map<string, TicketEvent[]>();
function useTicketEvents(id: string, open: boolean): { events?: TicketEvent[]; failed: boolean } {
  const [, setTick] = useState(0);
  const [failed, setFailed] = useState(false);
  const need = open && !cache.has(id);
  useEffect(() => {
    if (!need) return;
    let live = true;
    fetch(TICKET_EVENTS_PATH(id), { cache: "no-store", signal: AbortSignal.timeout(15000) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: { events: TicketEvent[] }) => {
        cache.set(id, d.events);
        if (live) setTick((n) => n + 1);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [need, id]);
  return { events: cache.get(id), failed };
}

export function TicketTimeline({ id, progress }: { id: string; progress?: TicketProgress }) {
  const { events, failed } = useTicketEvents(id, true);
  const now = useNow();
  return (
    <div className="live-body ticket-timeline">
      {progress && <ProgressStrip progress={progress} />}
      <h4>Everything that happened</h4>
      {!events ? (
        <p className="live-empty">{failed ? "Could not load the events." : "Loading…"}</p>
      ) : events.length === 0 ? (
        <p className="live-empty">Nothing recorded yet.</p>
      ) : (
        <ul className="event-list">
          {[...events].reverse().map((e) => {
            const link = e.detail.link ?? (e.detail.card ? `#decision/${e.detail.card}` : null);
            return (
              <li key={e.id}>
                <span className="event-at">{formatPostedTime(e.at, now)}</span>
                <span className="event-bot">{eventBot(e)}</span>
                <span className="event-text">{eventText(e)}</span>
                {link && <a href={link} className="pr-link" {...(/^https?:/.test(link) ? { target: "_blank", rel: "noopener noreferrer" } : {})}>link</a>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
