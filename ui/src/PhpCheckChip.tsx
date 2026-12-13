import { phpCheckChipClass, phpCheckStripText } from "./liveWork";
import type { PhpCheckChip as Chip, PhpCheckQueue } from "./phpCheck";

// The php-check queue on the board. The server decides the words for a row's chip (src/php-check-queue.ts); the strip's words come from the
// jobs with the page's clock, so "(3m)" keeps counting between polls.

/** A row's chip: amber pulsing dot while its job runs, a quiet grey one while it waits. Sits beside the live-work chip, never instead of it. */
export function PhpCheckChip({ c }: { c?: Chip | null }) {
  if (!c) return null;
  return (
    <span className={phpCheckChipClass(c.status)} data-php-check={c.status} role="status" title={c.label}>
      <span className="pc-dot" aria-hidden="true" />{c.label}
    </span>
  );
}

/** One line under the In flight pills while any php-check job is running or queued: "php-check: #2315 running (3m) · queued: #2025, ROWS-6810". */
export function PhpCheckStrip({ queue, now = Date.now() }: { queue?: PhpCheckQueue | null; now?: number }) {
  const jobs = queue?.jobs ?? [];
  const text = phpCheckStripText(jobs, now);
  if (!text) return null;
  const running = jobs.some((j) => j.status === "running");
  return (
    <div className={`php-check-strip ${running ? "pc-running" : "pc-queued"}`} role="status" aria-label="php-check queue" data-php-check-strip={running ? "running" : "queued"} title={text}>
      <span className="pc-dot" aria-hidden="true" />{text}
    </div>
  );
}
