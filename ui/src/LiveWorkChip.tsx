import { liveWorkClass, type LiveWork } from "./liveWork";

// The one-glance "who is on this PR right now" chip (My PRs and In flight). The server decides the kind and the words (src/live-work.ts);
// the colour comes from the kind: green pulsing = fixing now, blue = unpushed commits, teal = working, grey = assigned, red = not picked up.
export function LiveWorkChip({ w }: { w?: LiveWork | null }) {
  if (!w) return null;
  return (
    <span className={liveWorkClass(w.kind)} data-live-work={w.kind} role="status" title={w.label}>
      <span className="lw-dot" aria-hidden="true" />{w.label}
    </span>
  );
}
