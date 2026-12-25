import { clockET, shortElapsed } from "./liveWork";
import type { Stage, StageItem } from "./workStages";
import type { BoxqQueue } from "./boxqTypes";
export type { BoxqJob, BoxqPool, BoxqQueue, BoxqStatus } from "./boxqTypes";

// The boxq queue (eric-skills ops/boxq: the box's async priority queue for heavy host-side jobs such as test suites, Eric t1465u, Dec 21 2026),
// as the board shows it: one train row in the Engineer box under php-check, running jobs first, then queued ones in run order (priority, then
// age). Only running and queued jobs; an idle queue sends nothing and shows nothing. The server reads it on each board read (src/boxq-queue.ts).

const shortLabel = (s: string) => (s.length > 40 ? s.slice(0, 39) + "…" : s);

/**
 * The boxq row of the Engineer box; null when nothing runs or waits. The head is "boxq" with both pools as stats on their own line under it
 * (["claude 1/5", "weight 2/4", "cpu 76%"]), so the long head wraps in its column instead of painting over the cars;
 * a claude job's car and title say "claude" instead of a weight, since its weight does not count against the heavy budget.
 * @no-example the UI's extensionless imports do not load under plain node --test; covered by ui/test/boxq-stage.test.tsx
 */
export function boxqStage(q: BoxqQueue | null | undefined, now: number): Stage | null {
  if (!q?.jobs.length) return null;
  const items: StageItem[] = q.jobs.map((j) => {
    const t = j.since ? Date.parse(j.since) : NaN;
    const age = Number.isNaN(t) ? "" : shortElapsed(now - t);
    const at = Number.isNaN(t) ? "?" : clockET(j.since!, now);
    const claude = j.pool === "claude";
    return {
      key: "boxq:" + j.id,
      name: shortLabel(j.label || j.cmd),
      badge: j.status === "running" ? "running" : "#" + (j.position ?? 1),
      detail: [j.bot, "p" + j.priority + (claude ? " claude" : " w" + j.weight), j.status === "running" ? age : age ? "waiting " + age : ""].filter(Boolean).join(" · "),
      fails: null,
      tone: j.status === "running" ? "running" : "queued",
      link: null,
      title: (j.status === "running" ? "boxq job " + j.id + " running since " + at : "boxq job " + j.id + " #" + (j.position ?? 1) + " in queue, waiting since " + at) +
        " (" + j.bot + ", priority " + j.priority + ", " + (claude ? "claude pool" : "weight " + j.weight) + "): " + j.cmd + (j.wait_reason ? ". Waiting: " + j.wait_reason : ""),
    };
  });
  const stats = ["claude " + q.claude_used + "/" + q.claude_slots, "weight " + q.weight_used + "/" + q.weight_max];
  if (q.cpu_some_avg10 !== null) stats.push("cpu " + Math.round(q.cpu_some_avg10) + "%");
  return { stage: "boxq", label: "boxq", stats, items, train: true, running: q.jobs.some((j) => j.status === "running") };
}
