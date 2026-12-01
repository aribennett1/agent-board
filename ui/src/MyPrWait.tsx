import { ago } from "./liveLists";
import type { Blocker, MyPrStatus, Stage, Who } from "../../src/my-pr-status";

// One of Eric's PRs: where it is (Draft, Ready, Approved) and who it is waiting on. The server works it out (src/my-pr-status.ts);
// this only draws it. Waiting on Eric stands out, waiting only on reviewers is quiet.

const STEPS: { key: Stage; label: string }[] = [{ key: "draft", label: "Draft" }, { key: "ready", label: "Ready" }, { key: "approved", label: "Approved" }];
const WHO: Record<Who, string> = { eric: "You", product: "Product", qa: "QA", ci: "Checks", base: "Base PR", engineer: "Engineer", reviewers: "Reviewers" };

const Chip = ({ b, lead = false }: { b: Blocker; lead?: boolean }) => {
  const text = b.link ? <a href={b.link} {...(b.link.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" })}>{b.label}</a> : b.label;
  return <span className={`wait-chip who-${b.who}${lead ? " lead" : ""}`}>{text}{b.since && b.who === "engineer" ? <small> · {ago(b.since)}</small> : null}</span>;
};

export function MyPrWait({ status: s }: { status: MyPrStatus }) {
  const [lead, ...rest] = s.blockers;
  const at = STEPS.findIndex((x) => x.key === s.stage);
  const n = s.note;
  return (
    <div className={`my-wait wait-${s.waiting_on}`} data-testid="my-wait">
      <div className="wait-line">
        <ol className="stage-strip" aria-label="Stage">
          {STEPS.map((x, i) => (
            <li key={x.key} className={i < at ? "done" : i === at ? "current" : undefined} aria-current={i === at ? "step" : undefined}>{x.label}</li>
          ))}
        </ol>
        <span className={`wait-lead who-${s.waiting_on}`}>
          <b>Waiting on: {WHO[s.waiting_on]}</b>
          <Chip b={lead} lead />
        </span>
        {rest.map((b, i) => <Chip key={i} b={b} />)}
        {s.stalled && <span className="wait-stalled">Stalled: nothing for {ago(s.stalled.since).replace(" ago", "")}</span>}
      </div>
      {n && (
        <small className="wait-note">
          {n.bot}: {n.text} · {ago(n.set_at)}
          {n.stale && " · note may be out of date"}
          {n.disagrees && " · the board sees something else"}
        </small>
      )}
    </div>
  );
}
