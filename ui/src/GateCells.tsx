import type { FeedPr } from "./liveLists";
import { staleNote, tierLabel, type Req, type ReqState } from "./gateItems";

// The small pieces of the My PRs gate columns, shared by the row, the header key and the expanded detail.

const MARK: Record<ReqState, string> = { ok: "✓", missing: "✕", wait: "…" };
export const GateIcon = ({ s }: { s: ReqState }) => <span className={`gm-ico ${s}`} aria-hidden="true">{MARK[s]}</span>;

/** One column's cell: a ✓ / ✕ / … with the short value under a problem (and under Approvals, which is always a count). No requirement: a dot. */
export function GateCell({ r, stale }: { r?: Req; stale?: string }) {
  if (!r) return <span className="gm-dash">·</span>;
  const note = r.stale && stale ? `${r.text}. ${stale}` : r.text;
  return (
    <span className={`gm-cell ${r.state}${r.stale ? " stale" : ""}`} title={note} data-state={r.state}>
      <GateIcon s={r.state} />
      {r.state !== "ok" || r.key === "approvals" ? r.short : ""}
    </span>
  );
}

/** Tier 1 / 2 / 3 as a pill; a stale gate says so. */
export function TierPill({ p }: { p: FeedPr }) {
  const tone = p.gate ? `t${p.gate.tier}` : "none";
  return (
    <span className={`gm-tier ${tone}${p.gate?.stale ? " stale" : ""}`} title={[tierLabel(p), staleNote(p)].filter(Boolean).join(". ")}>
      {p.gate ? `Tier ${p.gate.tier}` : tierLabel(p)}{p.gate?.stale ? " · old" : ""}
    </span>
  );
}
