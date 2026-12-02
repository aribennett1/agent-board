import { useState, type ReactNode } from "react";
import { GhPrHead, GhPrRow, Face, Icon, ReviewerFace, OPEN_ICON, DRAFT_ICON, waitPhrase } from "../src/GhPrRow";
import { HelpKey } from "../src/HelpKey";
import { ago, groupMine, type FeedPr } from "../src/liveLists";
import { reviewerFaces } from "../src/reviewerRings";
import { gateReqs, missing, tierLabel, type Req, type ReqOwner, type ReqState } from "../src/gateItems";
import { waitRank } from "../../src/my-pr-status";
import { PRS } from "./data";

const MARK: Record<ReqState, string> = { ok: "✓", missing: "✕", wait: "…" };
const Ico = ({ s }: { s: ReqState }) => <span className={`gm-ico ${s}`} aria-hidden="true">{MARK[s]}</span>;
const Tier = ({ p }: { p: FeedPr }) => <span className={`gm-tier ${p.gate ? `t${p.gate.tier}` : "none"}`}>{tierLabel(p)}</span>;
const OWNER: Record<ReqOwner, { label: string; cls: string }> = {
  you: { label: "You / Engineer", cls: "w-engineer" },
  reviewers: { label: "Reviewers", cls: "w-other" },
  bot: { label: "Bots", cls: "w-qa" },
  ci: { label: "CI", cls: "w-ci" },
};

/** The one key every option shares (the same HelpKey the Approved column uses). */
const GateKey = () => (
  <HelpKey label="What is the review gate?" align="end">
    <p style={{ margin: "0 0 6px" }}><b>Review gate</b> is the GitHub comment on each PR. It says the tier and how many people must approve.</p>
    <ul>
      <li><Ico s="ok" /> Met</li>
      <li><Ico s="missing" /> Missing: someone has to act</li>
      <li><Ico s="wait" /> In progress (checks running)</li>
      <li><span className="gm-tier">Tier 1</span> 1 approval · <span className="gm-tier t2">Tier 2</span> 2 · <span className="gm-tier t3">Tier 3</span> 3, one of them named</li>
      <li>Cally, Bugbot and Security are the review bots; CI and merge conflicts are added by the board.</li>
    </ul>
  </HelpKey>
);

function Page({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  return (
    <div className="mock-page">
      <header className="view-head">
        <h1>{title}</h1>
        <p>Your open pull requests, and what each one still needs before it can merge. <GateKey /></p>
        <p className="live-note">Updated 3:12 PM ET · refreshes every 2 minutes · PR watch checked 3:14 PM ET</p>
      </header>
      <p className="mock-note">{note}</p>
      {children}
    </div>
  );
}

// ---------- Option A: requirement chips under each PR ----------
function ChipLine({ p }: { p: FeedPr }) {
  const rs = gateReqs(p);
  const miss = missing(rs);
  return (
    <div className="gmA-l3">
      <Tier p={p} />
      {p.state === "draft" && <span className="muted" style={{ fontSize: 11 }}>The gate runs when it is ready for review</span>}
      {miss.length === 0 && p.state !== "draft" && <span className="gmA-allok">Everything the gate needs is met</span>}
      {miss.map((r) => <Chip key={r.key + r.text} r={r} />)}
      {rs.filter((r) => r.state === "ok" && r.key !== "changes" && r.key !== "conflict").map((r) => <Chip key={r.key + r.text} r={r} compact />)}
    </div>
  );
}
const Chip = ({ r, compact }: { r: Req; compact?: boolean }) => (
  <span className={`gmA-chip ${r.state}`} title={r.text}>
    <Ico s={r.state} />
    {compact ? r.short : r.state === "ok" ? r.short : r.text.length > 58 ? r.short : r.text}
  </span>
);

export function OptionA() {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Page title="My PRs" note="Option A: chips under each row. Same list, same columns; a third line says the tier and shows what is missing in red/amber first, then what is met in small green ticks.">
      {groupMine(PRS).map((g) => (
        <section key={g.key} className="live-group">
          <h3>{g.title} <span className="n">{g.items.length}</span></h3>
          <ul className="live-list ghpr-list">
            <GhPrHead />
            {g.items.map((p) => <GhPrRow key={p.number} p={p} mine open={open === String(p.number)} onToggle={() => setOpen(open === String(p.number) ? null : String(p.number))} gate={<ChipLine p={p} />} />)}
          </ul>
        </section>
      ))}
    </Page>
  );
}

// ---------- Option B: a matrix, one column per requirement ----------
const COLS: { key: Req["key"]; head: string }[] = [
  { key: "approvals", head: "Approvals" }, { key: "required", head: "Named approver" }, { key: "changes", head: "Changes" },
  { key: "qa", head: "Cally" }, { key: "bugbot", head: "Bugbot" }, { key: "security", head: "Security" },
  { key: "ci", head: "CI" }, { key: "conflict", head: "Merge" },
];
function Cell({ r }: { r?: Req }) {
  if (!r) return <span className="gmB-dash">·</span>;
  return <span className={`gmB-cell ${r.state}`} title={r.text}><Ico s={r.state} />{r.state === "ok" && r.key !== "approvals" ? "" : r.short}</span>;
}
export function OptionB() {
  const groups = groupMine(PRS);
  return (
    <Page title="My PRs" note="Option B: a matrix. One row per PR, one column per thing the gate (plus CI and merge) wants. Scan down a column to see what is holding everything up; red cells are the work.">
      <table className="gmB-table">
        <thead>
          <tr><th>PR</th><th>Tier</th>{COLS.map((c) => <th key={c.key}>{c.head}</th>)}<th style={{ textAlign: "left" }}>Waiting on</th><th>Updated</th></tr>
        </thead>
        {groups.map((g) => (
          <tbody key={g.key}>
            <tr className="gmB-group"><td colSpan={COLS.length + 4}>{g.title} · {g.items.length}</td></tr>
            {g.items.map((p) => {
              const rs = gateReqs(p);
              const first = (p.my_status?.blockers ?? [])[0];
              const draft = p.state === "draft";
              const allOk = !draft && missing(rs).length === 0;
              const faces = reviewerFaces(p);
              return (
                <tr key={p.number} className={`${p.my_status ? `wait-row-${["eric", "other", "calm"][waitRank(p.my_status)]}` : ""}${allOk ? " ready" : ""}`}>
                  <td>
                    <a className="gmB-title" href={p.link}>{p.title}</a>
                    <span className="gmB-sub">
                      <Icon d={draft ? DRAFT_ICON : OPEN_ICON} cls={`ghpr-state ${draft ? "draft" : "open"}`} />
                      <span>#{p.number}</span>{p.ticket && <span>{p.ticket.id}</span>}
                      {faces.length > 0 && <span className="rev-stack">{faces.slice(0, 3).map((f) => <ReviewerFace key={f.login} face={f} />)}</span>}
                    </span>
                  </td>
                  <td><Tier p={p} /></td>
                  {COLS.map((c) => <td key={c.key}>{draft ? <span className="gmB-dash">·</span> : <Cell r={rs.find((r) => r.key === c.key)} />}</td>)}
                  <td className="gmB-next">{allOk ? <b className="ghpr-pill w-eric">You: merge it</b> : first ? <b className={`ghpr-pill w-${first.who}`}>{waitPhrase(first, p.other_requested)}</b> : "—"}</td>
                  <td className="muted" style={{ fontSize: 11 }}>{ago(p.updated_at)}</td>
                </tr>
              );
            })}
          </tbody>
        ))}
      </table>
    </Page>
  );
}

// ---------- Option C: cards with a progress bar and a plain "still missing" list ----------
function Card({ p }: { p: FeedPr }) {
  const rs = gateReqs(p);
  const miss = missing(rs);
  const done = rs.filter((r) => r.state === "ok");
  const draft = p.state === "draft";
  const allOk = !draft && miss.length === 0;
  const faces = reviewerFaces(p);
  return (
    <article className={`gmC-card${allOk ? " ready" : ""}${p.my_status && waitRank(p.my_status) === 0 && !allOk ? " eric" : ""}`}>
      <div className="gmC-top">
        <Icon d={draft ? DRAFT_ICON : OPEN_ICON} cls={`ghpr-state ${draft ? "draft" : "open"}`} />
        <a className="gmC-title" href={p.link}>{p.title}</a>
        <Tier p={p} />
      </div>
      <div className="gmC-sub">
        <span>#{p.number}</span>{p.ticket && <span>{p.ticket.id}</span>}<span>updated {ago(p.updated_at)}</span>
        {faces.length > 0 && <span className="gmC-faces rev-stack">{faces.slice(0, 3).map((f) => <ReviewerFace key={f.login} face={f} />)}</span>}
      </div>
      {draft ? <p className="muted" style={{ margin: 0, fontSize: 12 }}>Draft: the gate does not run until it is ready for review.</p> : (
        <>
          <div className="gmC-bar" aria-label={`${done.length} of ${rs.length} done`}>
            {rs.map((r, i) => <i key={i} className={r.state} title={r.text} />)}
            <span className="gmC-count">{done.length}/{rs.length}</span>
          </div>
          {allOk ? <div className="gmC-ready">Ready to merge: every requirement is met.</div> : (
            <ul className="gmC-miss">
              {miss.map((r) => (
                <li key={r.key + r.text}>
                  <Ico s={r.state} /><span>{r.text}</span>
                  <b className={`ghpr-pill gmC-owner ${OWNER[r.owner].cls}`}>{OWNER[r.owner].label}</b>
                </li>
              ))}
            </ul>
          )}
          {!allOk && done.length > 0 && <div className="gmC-done"><b>Met:</b>{done.map((r) => <span key={r.key + r.text}>✓ {r.short === "None" || r.short === "Pass" || r.short === "Clean" ? r.text.replace(/^No /, "no ").replace(/^Checks passed/, "CI passed") : r.short}</span>)}</div>}
        </>
      )}
    </article>
  );
}
export function OptionC() {
  const ready = PRS.filter((p) => p.state !== "draft" && missing(gateReqs(p)).length === 0);
  const rest = PRS.filter((p) => !ready.includes(p));
  const groups = [{ title: "Ready to merge", items: ready }, ...groupMine(rest).map((g) => ({ title: g.title, items: g.items }))].filter((g) => g.items.length);
  return (
    <Page title="My PRs" note="Option C: one card per PR. A segmented bar (one segment per requirement) shows how close it is; below it, only what is missing, in plain words, with who has to act. What is already met is one quiet line.">
      {groups.map((g) => (
        <section key={g.title} className="live-group">
          <h3>{g.title} <span className="n">{g.items.length}</span></h3>
          <div className="gmC-grid">{g.items.map((p) => <Card key={p.number} p={p} />)}</div>
        </section>
      ))}
    </Page>
  );
}
