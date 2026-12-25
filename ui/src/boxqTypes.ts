// The boxq queue as the server sends it (src/boxq-queue.ts) and the page draws it (boxq.ts). Types only, so the server can import them.

export type BoxqStatus = "running" | "queued";
/** boxq runs two pools: Claude Code sessions (counted against claude_slots) and heavy jobs such as test suites (counted by weight). */
export type BoxqPool = "claude" | "heavy";
export type BoxqJob = {
  id: number;
  status: BoxqStatus;
  bot: string;
  label: string;
  cmd: string;
  priority: number;
  /** The job's weight as stored; it only counts toward weight_used for a heavy job. */
  weight: number;
  pool: BoxqPool;
  /** started_at for a running job, created_at for a queued one: what its time counts from. */
  since: string | null;
  /** 1-based place among the queued jobs; null for a running job. */
  position: number | null;
  /** Why the head of the queue waits (the runner's words: "cpu pressure 76 >= 50 with 1 job(s) running"); null when it does not. */
  wait_reason: string | null;
};
export type BoxqQueue = {
  jobs: BoxqJob[];
  /** Weight of the running heavy jobs, of the heavy pool's budget. */
  weight_used: number;
  weight_max: number;
  /** Running Claude Code sessions, of the claude pool's slots. */
  claude_used: number;
  claude_slots: number;
  /** CPU pressure (PSI some avg10) and free memory when read; null when unknown. */
  cpu_some_avg10: number | null;
  mem_available_mib: number | null;
};
