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
  /** Consecutive failed php-check jobs on this branch since its last pass (within the last 4 hours): "6 fails". 0 when none. */
  recent_failures?: number;
  /** Live progress the runner writes (eric-skills php-check jobs.progress): stage, selected and reused files per stage, tests done. */
  progress?: PhpCheckProgress | null;
  /** One line from the latest failed job ("pint: 0 files fixed | phpstan: 1 error (12 files) | tests: failed (8 files, exit 1)"); null when unknown. */
  last_failure?: string | null;
};
/**
 * A branch with recent failures, whether or not it has a job in the queue right now: a Claude run that just failed php-check and is coding its
 * next fix has no job, yet its car still shows "6 fails" and the last failure. Matched to a run by PR number, branch or ticket key.
 */
export type PhpCheckHistory = { branch: string; pr: number | null; ticket: string | null; recent_failures: number; last_failure: string | null };
export type PhpCheckQueue = { jobs: PhpCheckJob[]; history?: PhpCheckHistory[]; slots?: PhpCheckSlots };
/** Validation slots: how many the runner has and how many run a job now. */
export type PhpCheckSlots = { configured: number; occupied: number };
export type PhpCheckStage = "pint" | "phpstan" | "tests" | "done";
export type PhpCheckProgress = {
  mode?: "initial" | "incremental" | "failed_retry";
  stage: PhpCheckStage | null;
  stage_started_at: string | null;
  selected?: Partial<Record<"pint" | "phpstan" | "tests", number>>;
  reused?: Partial<Record<"pint" | "phpstan" | "tests", number>>;
  tests_done?: number;
  tests_total?: number;
  retry_failed?: number;
};
const STAGE_NAME: Record<Exclude<PhpCheckStage, "done">, string> = { pint: "Pint", phpstan: "PHPStan", tests: "Pest" };
const files = (n: number) => n + " file" + (n === 1 ? "" : "s");
const secs = (ms: number) => (ms < 60_000 ? Math.max(0, Math.round(ms / 1000)) + "s" : Math.floor(ms / 60_000) + "m " + Math.round((ms % 60_000) / 1000) + "s");
/**
 * The step words from a running job's progress, the one place they are spelled (the car detail and the row chip both show job.step):
 * "Pint 3 files 4s", "PHPStan 2 files 12s", "Pest 2/4 files 18s · retrying 1 file failed · 5 reused". null when there is no stage yet.
 */
export function phpCheckProgressStep(p: PhpCheckProgress | null | undefined, now: number = Date.now()): string | null {
  if (!p || !p.stage || p.stage === "done") return null;
  const t = p.stage_started_at ? Date.parse(p.stage_started_at) : NaN;
  const el = Number.isNaN(t) ? "" : " " + secs(now - t);
  const sel = p.selected?.[p.stage] ?? 0;
  const head = p.stage === "tests" ? STAGE_NAME.tests + " " + (p.tests_done ?? 0) + "/" + files(p.tests_total ?? sel) : STAGE_NAME[p.stage] + " " + files(sel);
  const reused = Object.values(p.reused ?? {}).reduce((a, b) => a + (b ?? 0), 0);
  return [head + el, ...(p.retry_failed ? ["retrying " + files(p.retry_failed) + " failed"] : []), ...(reused ? [reused + " reused"] : [])].join(" · ");
}
/** The chip on one PR or ticket row. */
/** label is the server's words at read time; the page redraws them from status, position, since and step so the time ticks. */
export type PhpCheckChip = { status: PhpCheckStatus; label: string; position: number | null; since: string | null; step?: string | null };
