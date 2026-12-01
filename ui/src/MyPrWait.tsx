import { ago } from "./liveLists";
import { weekdayTimeET } from "./stamp";
import type { Blocker, MyPrStatus, Stage } from "../../src/my-pr-status";

// One of Eric's PRs: where it is (Draft, Ready, Approved) and who it is waiting on. The server works it out (src/my-pr-status.ts);
// this only draws it. Anything waiting on Eric stands out, waiting only on reviewers is quiet.

const STEPS: { key: Stage; label: string }[] = [{ key: "draft", label: "Draft" }, { key: "ready", label: "Ready" }, { key: "approved", label: "Approved" }];

// Every blocker is its own chip: Eric's are strongest and come first (the server sorts them), the rest follow, and anything the
// bot note says that the board contradicts is small. A chip that only Engineer's note supports says so.
// Product, held (kept as a draft by choice) and reviewers chips say when the wait began, in the board's ET time.
const showsSinceET = (b: Blocker) => b.who === "product" || b.who === "reviewers" || !!b.held;

const Chip = ({ b }: { b: Blocker }) => {
  const text = b.link ? <a href={b.link} {...(b.link.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" })}>{b.label}</a> : b.label;
  const cls = `wait-chip who-${b.who}${b.from_note ? " from-note" : ""}${b.contradicted ? " contradicted" : ""}${b.held ? " held" : ""}${b.deferred ? " deferred" : ""}`;
  return (
    <span className={cls}>
      {text}
      {b.who === "engineer" && b.since && !b.from_note ? <small> · {ago(b.since)}</small> : null}
      {showsSinceET(b) && b.since && !b.from_note ? <small> · since {weekdayTimeET(b.since)}</small> : null}
      {b.from_note && !b.contradicted ? <small> · from the bot's note</small> : null}
      {b.contradicted ? <small> · the board sees something else</small> : null}
    </span>
  );
};

export function MyPrWait({ status: s }: { status: MyPrStatus }) {
  const at = STEPS.findIndex((x) => x.key === s.stage);
  const n = s.note;
  return (
    <div className="my-wait" data-testid="my-wait">
      <div className="wait-line">
        <ol className="stage-strip" aria-label="Stage">
          {STEPS.map((x, i) => (
            <li key={x.key} className={i < at ? "done" : i === at ? "current" : undefined} aria-current={i === at ? "step" : undefined}>{x.label}</li>
          ))}
        </ol>
        {s.blockers.map((b, i) => <Chip key={i} b={b} />)}
        {s.unattended && <span className="wait-stalled">Nothing will move this. {s.unattended.reason}</span>}
        {s.stalled && <span className="wait-stalled">Stalled: nothing for {ago(s.stalled.since).replace(" ago", "")}</span>}
      </div>
      {n && (
        <small className="wait-note">
          {n.bot}: {n.text} · {ago(n.set_at)}
          {n.stale && " · note may be out of date"}
        </small>
      )}
    </div>
  );
}
