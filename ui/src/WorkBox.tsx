import { Fragment } from "react";
import type { BotStatus } from "./data/types";
import type { PhpCheckQueue } from "./phpCheck";
import { workStages } from "./workStages";

// The one Engineer box at the top of In flight: what is being fixed, what is in php-check, and what was handed off but not started, each PR
// once (workStages.ts). A quiet card the width of the table; only the stage dots carry colour.

export function WorkBox({ bots = [], queue, now }: { bots?: readonly BotStatus[]; queue?: PhpCheckQueue | null; now: number }) {
  const stages = workStages(bots, queue?.jobs ?? [], now);
  if (!stages.length) return null;
  return (
    <div className="work-box" role="status" aria-label="Engineer right now">
      {stages.map((s) => (
        <div key={s.stage} className={["wb-row", `wb-${s.stage.replace("_", "-")}`, s.running ? "wb-running" : "", s.stalled ? "wb-stalled" : ""].filter(Boolean).join(" ")} data-stage={s.stage}>
          <span className="wb-head"><span className="wb-dot" aria-hidden="true" />{s.label} <span className="wb-n">{s.items.length}</span></span>
          <span className="wb-items">
            {s.items.map((it, i) => {
              const cls = it.stalled ? "wb-item stalled" : "wb-item";
              return (
                <Fragment key={it.key}>
                  {i > 0 && <span className="wb-sep" aria-hidden="true"> · </span>}
                  {it.link && /^https?:\/\//.test(it.link)
                    ? <a className={cls} href={it.link} target="_blank" rel="noopener noreferrer" title={it.title} data-stalled={it.stalled || undefined}>{it.text}</a>
                    : <span className={cls} title={it.title} data-stalled={it.stalled || undefined}>{it.text}</span>}
                </Fragment>
              );
            })}
          </span>
        </div>
      ))}
    </div>
  );
}
