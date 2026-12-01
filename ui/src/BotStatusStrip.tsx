import type { BotStatus } from "./data/types";
import { elapsed } from "./elapsed";
import { botPillClass, isBoardBot } from "./raisedBy";
import { weekdayTimeET } from "./stamp";

// A quiet line per bot at the top of the page: what it is on, since when, its last wake and last write (src/bot-status.ts).
// Times are relative; the tooltip has the exact ET time.

const valid = (iso?: string | null): iso is string => !!iso && !Number.isNaN(Date.parse(iso));
const ago = (iso: string | null | undefined, now: number) => (valid(iso) ? elapsed(now - Date.parse(iso)) : null);
const when = (iso: string | null | undefined, now: number) => {
  const t = ago(iso, now);
  return t === null ? "—" : t === "just now" ? t : `${t} ago`;
};
const tip = (iso?: string | null) => (valid(iso) ? weekdayTimeET(iso) : undefined);
const linkable = (l?: string | null) => (l && /^(#|https?:\/\/)/.test(l) ? l : undefined);

export function BotStatusStrip({ items, now = Date.now() }: { items?: readonly BotStatus[]; now?: number }) {
  if (!items?.length) return null;
  return (
    <ul className="bot-status" aria-label="Bot status">
      {items.map((b) => {
        const href = linkable(b.current?.link);
        return (
          <li key={b.bot} data-state={b.state}>
            <span className={isBoardBot(b.bot) ? botPillClass(b.bot) : undefined}>{b.bot}</span>
            {b.current ? (
              <>
                <span className="bot-status-on" title={b.current.title}>
                  on{" "}
                  {href ? <a href={href}>{b.current.title}</a> : b.current.title}
                </span>
                <span title={tip(b.current.since)}>for {ago(b.current.since, now) ?? "—"}</span>
              </>
            ) : (
              <span>idle</span>
            )}
            <span title={tip(b.last_wake)}>woke {when(b.last_wake, now)}</span>
            <span title={tip(b.last_write?.at)}>wrote {when(b.last_write?.at, now)}</span>
          </li>
        );
      })}
    </ul>
  );
}
