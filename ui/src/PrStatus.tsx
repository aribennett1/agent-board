import { didBadge, waitingOn, type PrStatus } from "./prStatus";

export function ReviewStatusBadge({ status }: { status: PrStatus }) {
  const b = didBadge(status);
  return (
    <span className={`review-status review-${b.tone}`} data-testid="review-status">
      {b.label}
      {b.tag && <small>{b.tag}</small>}
    </span>
  );
}

export function WaitingOn({ status }: { status: PrStatus }) {
  const { main, rest } = waitingOn(status);
  return (
    <div className="waiting-on">
      <span className="waiting-label">Waiting on:</span> <span className="waiting-main">{main}</span>
      {rest.length > 0 && <small className="waiting-rest"> · {rest.join(" · ")}</small>}
    </div>
  );
}
