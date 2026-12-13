import { phpCheckChipClass, phpCheckChipLabel } from "./liveWork";
import type { PhpCheckChip as Chip } from "./phpCheck";
import { useNow } from "./useNow";

// A row's php-check chip on My PRs and In flight. The server sends the job's status, place, start and step (src/php-check-queue.ts); the words
// are redrawn here with the page's clock, so "running 3m" and "#2 in queue (6m)" keep counting between polls. The queue as a whole is shown
// once, in the Engineer box at the top of In flight (WorkBox.tsx).

/** Amber pulsing dot while its job runs, a quiet grey one while it waits. Sits beside the live-work chip, never instead of it. */
export function PhpCheckChip({ c, now }: { c?: Chip | null; now?: number }) {
  const tick = useNow();
  if (!c) return null;
  const label = c.since ? phpCheckChipLabel(c, now ?? tick.getTime()) : c.label;
  return (
    <span className={phpCheckChipClass(c.status)} data-php-check={c.status} role="status" title={label}>
      <span className="pc-dot" aria-hidden="true" />{label}
    </span>
  );
}
