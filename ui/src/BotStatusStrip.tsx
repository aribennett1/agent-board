import type { BotStatus } from "./data/types";
import { elapsed } from "./elapsed";
import { botPillClass, isBoardBot } from "./raisedBy";
import { weekdayTimeET } from "./stamp";

// A compact table at the top of the page, one row per bot: state, what it is on, since when, last wake and last write (src/bot-status.ts).
// Times are relative; the tooltip has the exact ET time.

const valid = (iso?: string | null): iso is string => !!iso && !Number.isNaN(Date.parse(iso));
const when = (iso: string | null | undefined, now: number) => {
  if (!valid(iso)) return "—";
  const t = elapsed(now - Date.parse(iso));
  return t === "just now" ? t : `${t} ago`;
};
const tip = (iso?: string | null) => (valid(iso) ? weekdayTimeET(iso) : undefined);
const linkable = (l?: string | null) => (l && /^(#|https?:\/\/)/.test(l) ? l : undefined);

const COLS = ["Bot", "State", "Working on", "Since", "Last woke", "Last wrote"];

export function BotStatusStrip({ items, now = Date.now() }: { items?: readonly BotStatus[]; now?: number }) {
  if (!items?.length) return null;
  return (
    <section className="bot-status" aria-labelledby="bot-status-h">
      <h2 id="bot-status-h" className="bot-status-h">What each bot is doing</h2>
      <div className="bot-status-scroll">
        <table>
          <thead>
            <tr>{COLS.map((c) => <th key={c} scope="col">{c}</th>)}</tr>
          </thead>
          <tbody>
            {items.map((b) => {
              const cur = b.current;
              const href = linkable(cur?.link);
              return (
                <tr key={b.bot} data-state={b.state}>
                  <th scope="row"><span className={isBoardBot(b.bot) ? botPillClass(b.bot) : undefined}>{b.bot}</span></th>
                  <td>{cur ? "Working" : "Idle"}</td>
                  <td className="bot-status-on">{cur ? href ? <a href={href}>{cur.title}</a> : cur.title : "—"}</td>
                  <td title={tip(cur?.since)}>{cur ? when(cur.since, now) : "—"}</td>
                  <td title={tip(b.last_wake)}>{when(b.last_wake, now)}</td>
                  <td title={tip(b.last_write?.at)}>{when(b.last_write?.at, now)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
