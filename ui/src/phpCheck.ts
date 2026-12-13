// The php-check queue (the box's shared PHP lint / test runner, <board dir>/php-check/queue.db), as the board shows it.
// The server reads it on each board read (src/php-check-queue.ts) and sends the jobs plus a chip for each PR / ticket row; this file holds
// the shared types and the words, so the strip at the top of In flight and the chips on My PRs and In flight cannot drift apart.
//   running  a job is running now
//   queued   a job is waiting; position is 1-based among the queued jobs (#1 in queue runs next)

export type PhpCheckStatus = "running" | "queued";
export type PhpCheckJob = {
  id: number;
  status: PhpCheckStatus;
  /** What the job is called on screen: "#2315" when the branch is an open PR, else its ticket key ("ROWS-6810"), else the branch. */
  key: string;
  pr: number | null;
  ticket: string | null;
  branch: string;
  bot: string;
  /** started_at for a running job, created_at for a queued one. */
  since: string | null;
  /** 1-based place among the queued jobs; null for a running job. */
  position: number | null;
};
export type PhpCheckQueue = { jobs: PhpCheckJob[] };
/** The chip on one PR or ticket row. */
export type PhpCheckChip = { status: PhpCheckStatus; label: string; position: number | null; since: string | null };
