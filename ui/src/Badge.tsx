// A small rounded count pill (the sidebar nav counts, the Notifications heading). Renders nothing when count is 0.
export function Badge({ count, urgent = false, className, label }: { count: number; urgent?: boolean; className?: string; label?: string }) {
  if (!(count > 0)) return null;
  const cls = ["badge", urgent ? "urgent" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <span className={cls} aria-label={label}>
      {count}
    </span>
  );
}
