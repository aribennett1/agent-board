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
  /** started_at for a running job, created_at for a queued one: what its time counts from. */
  since: string | null;
  created_at: string | null;
  started_at: string | null;
  /** A running job's step from its log ("pint", "phpstan", "tests 4/8 files, 210 passed"); null when queued or unknown. */
  step: string | null;
  /** 1-based place among the queued jobs; null for a running job. */
  position: number | null;
};
export type PhpCheckQueue = { jobs: PhpCheckJob[] };
/** The chip on one PR or ticket row. */
/** label is the server's words at read time; the page redraws them from status, position, since and step so the time ticks. */
export type PhpCheckChip = { status: PhpCheckStatus; label: string; position: number | null; since: string | null; step?: string | null };
