import { Fragment, useEffect, useRef, useState } from "react";
import type { BotStatus } from "./data/types";
import type { PhpCheckQueue } from "./phpCheck";
import { boxqStage, type BoxqQueue } from "./boxq";
import { CAR_TONES, TRAIN_ORDER, failsText, workStages, type CarTone, type StageItem } from "./workStages";

// The one Engineer box at the top of In flight: what is being fixed, what is in php-check, and what was handed off but not started, each PR
// once (workStages.ts). Fixing and php-check read as a train, cars in queue order joined by arrows; a car's colour is its state (CSS .wb-car-*).

/** A car's colour classes, shared by the cars and the legend swatches. */
const toneClass = (tone: CarTone): string => `wb-car-${tone}`;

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
  const cls = `wb-car ${toneClass(it.tone)}`;
  return it.link && /^https?:\/\//.test(it.link)
    ? <a className={cls} href={it.link} target="_blank" rel="noopener noreferrer" title={it.title} data-tone={it.tone} data-stalled={it.stalled || undefined}>{inner}</a>
    : <span className={cls} title={it.title} data-tone={it.tone} data-stalled={it.stalled || undefined}>{inner}</span>;
}

/** The ? in the box's corner: a click toggles the legend; Escape or a click outside closes it. */
function Legend() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("keydown", key);
    document.addEventListener("mousedown", down);
    return () => { document.removeEventListener("keydown", key); document.removeEventListener("mousedown", down); };
  }, [open]);
  return (
    <span className="wb-legend" ref={ref}>
      <button type="button" className="wb-legend-btn" aria-label="Work box legend" title="Legend" aria-expanded={open} onClick={() => setOpen((o) => !o)}>?</button>
      {open && (
        <span className="wb-legend-pop" role="dialog" aria-label="Legend">
          <span className="wb-legend-h">Train order</span>
          <span className="wb-legend-p">{TRAIN_ORDER}</span>
          <span className="wb-legend-h">Colors</span>
          {CAR_TONES.map((t) => (
            <span key={t.tone} className={`wb-legend-row ${toneClass(t.tone)}`} data-tone={t.tone}><span className="wb-car-dot" aria-hidden="true" /><strong>{t.color}:</strong> {t.meaning}</span>
          ))}
          <span className="wb-legend-h">N fails</span>
          <span className="wb-legend-row"><span className="wb-fails">{failsText(2)}</span> Consecutive php-check failures. Hover any car for its last failure.</span>
        </span>
      )}
    </span>
  );
}

export function WorkBox({ bots = [], queue, boxq, now }: { bots?: readonly BotStatus[]; queue?: PhpCheckQueue | null; boxq?: BoxqQueue | null; now: number }) {
  const stages = workStages(bots, queue?.jobs ?? [], now, queue?.history ?? [], queue?.slots);
  // boxq (heavy host-side jobs) rides right under php-check, before Blocked and Handed off; absent when its queue is idle.
  const bq = boxqStage(boxq, now);
  if (bq) stages.splice(stages.findIndex((s) => s.stage === "blocked" || s.stage === "handed") === -1 ? stages.length : stages.findIndex((s) => s.stage === "blocked" || s.stage === "handed"), 0, bq);
  if (!stages.length) return null;
  return (
    <div className="work-box" role="status" aria-label="Engineer right now">
      <Legend />
      {stages.map((s) => (
        <div key={s.stage} className={["wb-row", `wb-${s.stage.replace("_", "-")}`, s.running ? "wb-running" : "", s.stalled ? "wb-stalled" : ""].filter(Boolean).join(" ")} data-stage={s.stage}>
          <span className={s.stats?.length ? "wb-head wb-head-stats" : "wb-head"}>
            <span className="wb-dot" aria-hidden="true" />{s.label} <span className="wb-n">{s.items.length}</span>
            {!!s.stats?.length && (
              <span className="wb-stats">{s.stats.map((x, i) => <Fragment key={x}>{i > 0 && " · "}<span className="wb-stat">{x}</span></Fragment>)}</span>
            )}
          </span>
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
