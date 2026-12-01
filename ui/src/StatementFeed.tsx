import { useState } from "react";
import { CardShell } from "./CardShell";
import type { Decision } from "./data/types";
import { Markdown } from "./markdown";
import { isStatement } from "./cardLifecycle";

// A bot's statement cards (ab say) on Home, in that bot's section: a compact feed, newest first. A statement needs no
// answer and is never counted as waiting on him; he only reads it and dismisses it (cleared, like any card). Each one
// is the shared CardShell, so it folds and remembers its state like every other card.

const SHOWN = 5;

/** The statements of a board, newest first (ties keep board order). */
export function statementsOf(decisions: readonly Decision[]): Decision[] {
  return decisions
    .map((d, i) => ({ d, i }))
    .filter(({ d }) => isStatement(d))
    .sort((a, b) => (Date.parse(b.d.created_at) || 0) - (Date.parse(a.d.created_at) || 0) || a.i - b.i)
    .map(({ d }) => d);
}

const stamp = (iso: string) => {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  return t.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

function Statement({ d, onDismiss }: { d: Decision; onDismiss?: (d: Decision) => Promise<boolean> | void }) {
  const [state, setState] = useState<"idle" | "dismissing" | "failed" | "gone">("idle");
  const text = d.text ?? d.title ?? "";
  const ref = d.ref;
  const dismiss = async () => {
    if (!onDismiss || state === "dismissing") return;
    setState("dismissing");
    const ok = await onDismiss(d);
    setState(ok === false ? "failed" : "gone");
  };
  if (state === "gone") return null; // cleared on the board; the next refresh drops it for good
  return (
    <CardShell
      id={d.id}
      className="statement"
      data-statement-id={d.id}
      label={`update ${d.title ?? d.id}`}
      defaultCollapsed={text.length > 120 || text.includes("\n")}
      title={<span className="statement-title">{d.title ?? text}</span>}
      collapsedTitle={<span className="statement-title">{(d.title ?? text).slice(0, 100)}</span>}
      header={
        <>
          <span className="statement-at">{stamp(d.created_at)}</span>
          {onDismiss && (
            <button type="button" className="btn ghost statement-dismiss" disabled={state === "dismissing"} onClick={() => void dismiss()}>
              {state === "dismissing" ? "Dismissing..." : "Dismiss"}
            </button>
          )}
        </>
      }
    >
      {text !== (d.title ?? text) && <Markdown text={text} className="md statement-text" />}
      {ref && (
        <p className="statement-ref">
          {/^https?:\/\//.test(ref) ? <a href={ref} target="_blank" rel="noreferrer">{ref}</a> : <span>About card {ref}</span>}
        </p>
      )}
      {state === "failed" && <p className="review-flag bad" role="alert">Could not dismiss, try again</p>}
    </CardShell>
  );
}

export function StatementFeed({ statements, onDismiss }: { statements: Decision[]; onDismiss?: (d: Decision) => Promise<boolean> | void }) {
  const [all, setAll] = useState(false);
  if (statements.length === 0) return null;
  const shown = all ? statements : statements.slice(0, SHOWN);
  return (
    <div className="statement-feed" data-statement-feed>
      <h4 className="statement-feed-head">Updates ({statements.length})</h4>
      {shown.map((d) => (
        <Statement key={d.id} d={d} onDismiss={onDismiss} />
      ))}
      {statements.length > SHOWN && (
        <button type="button" className="link-btn" aria-expanded={all} onClick={() => setAll((x) => !x)}>
          {all ? "Show fewer" : `Show ${statements.length - SHOWN} more`}
        </button>
      )}
    </div>
  );
}
