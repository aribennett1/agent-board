import type { ReviewStatus } from "./prStatus";

export function ReviewStatusBadge({ status }: { status: ReviewStatus }) {
  return (
    <span className={`review-status review-${status.tone}`} data-testid="review-status">
      {status.label}
      {status.note && <small>{status.note}</small>}
    </span>
  );
}

export function BlockedBy({ blockers }: { blockers: string[] }) {
  if (!blockers.length) return <div className="blocked-by clear">Nothing blocking</div>;
  return (
    <div className="blocked-by">
      <span className="blocked-label">Blocked by:</span> {blockers.join(" · ")}
    </div>
  );
}
