import { Fragment } from "react";
import type { BotStatus } from "./data/types";
import type { PhpCheckQueue } from "./phpCheck";
import { workStages, type StageItem } from "./workStages";

// The one Engineer box at the top of In flight: what is being fixed, what is in php-check, and what was handed off but not started, each PR
// once (workStages.ts). Fixing and php-check read as a train, cars in queue order joined by arrows; a car's colour is its state (CSS .wb-car-*).

function Car({ it }: { it: StageItem }) {
  const inner = (
    <>
      <span className="wb-car-dot" aria-hidden="true" />
      <span className="wb-car-name">{it.name}</span>
      {it.badge && <span className="wb-badge">{it.badge}</span>}
      <span className="wb-car-detail">{it.detail}</span>
      {it.fails && <span className="wb-fails">{it.fails}</span>}
    </>
  );
  const cls = `wb-car wb-car-${it.tone}`;
  return it.link && /^https?:\/\//.test(it.link)
    ? <a className={cls} href={it.link} target="_blank" rel="noopener noreferrer" title={it.title} data-tone={it.tone} data-stalled={it.stalled || undefined}>{inner}</a>
    : <span className={cls} title={it.title} data-tone={it.tone} data-stalled={it.stalled || undefined}>{inner}</span>;
}

export function WorkBox({ bots = [], queue, now }: { bots?: readonly BotStatus[]; queue?: PhpCheckQueue | null; now: number }) {
  const stages = workStages(bots, queue?.jobs ?? [], now, queue?.history ?? []);
  if (!stages.length) return null;
  return (
    <div className="work-box" role="status" aria-label="Engineer right now">
      {stages.map((s) => (
        <div key={s.stage} className={["wb-row", `wb-${s.stage.replace("_", "-")}`, s.running ? "wb-running" : "", s.stalled ? "wb-stalled" : ""].filter(Boolean).join(" ")} data-stage={s.stage}>
          <span className="wb-head"><span className="wb-dot" aria-hidden="true" />{s.label} <span className="wb-n">{s.items.length}</span></span>
          <span className="wb-items">
            {s.items.map((it, i) => (
              <Fragment key={it.key}>
                {i > 0 && s.train && <span className="wb-arrow" aria-hidden="true">→</span>}
                <Car it={it} />
              </Fragment>
            ))}
          </span>
        </div>
      ))}
    </div>
  );
}
