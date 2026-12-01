import type { PrsSide } from "./prsTab";

type Props = {
  side: PrsSide;
  /** Open PRs in each list (the counts on the toggle). */
  mine: number;
  others: number;
  /** My PRs waiting on you, and Others' PRs with your review requested (the line under the toggle). */
  mineYou: number;
  othersAsked: number;
  onPick: (side: PrsSide) => void;
};

// The wide My PRs (n) | Others' PRs (n) switch at the top of the PRs tab.
export function PrsToggle({ side, mine, others, mineYou, othersAsked, onPick }: Props) {
  const seg = (s: PrsSide, label: string, n: number) => (
    <button
      type="button"
      role="tab"
      className={side === s ? "prs-seg on" : "prs-seg"}
      aria-selected={side === s}
      data-prs-side={s}
      onClick={() => side !== s && onPick(s)}
    >
      {label} <span className="n">{n}</span>
    </button>
  );
  const needs = side === "mine" ? mineYou : othersAsked;
  return (
    <>
      <div className="prs-toggle" role="tablist" aria-label="Which PRs">
        {seg("mine", "My PRs", mine)}
        {seg("others", "Others' PRs", others)}
      </div>
      <p className="prs-sub">
        {needs > 0 && <strong>{needs} {side === "mine" ? "waiting on you" : "review requested"}</strong>}
        {needs > 0 && " · "}
        {side === "mine" ? mine : others} open
      </p>
    </>
  );
}
