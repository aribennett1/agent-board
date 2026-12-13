// What the bot is doing on a PR right now, worked out by the server on each board read (src/live-work.ts) and only drawn here.
// One chip per PR on My PRs and In flight; each kind has its own colour so the state reads at a glance:
//   fixing         green, pulsing  a live Claude run is on the PR right now
//   unpushed       blue            commits in the PR's worktree that are not on the branch yet
//   working        teal            woken, and the bot has said or done something on the PR since
//   assigned       grey            woken less than 30 minutes ago, nothing yet
//   not_picked_up  red             woken more than 30 minutes ago and nothing has happened on the PR
// No chip means nobody is on it.

export type LiveWorkKind = "fixing" | "unpushed" | "working" | "assigned" | "not_picked_up";
export type LiveWork = { kind: LiveWorkKind; bot: string; label: string; since?: string | null; commits?: number };

/** The CSS class each kind gets (styles.css .live-work.lw-*). */
export const liveWorkClass = (k: LiveWorkKind): string => `live-work lw-${k.replaceAll("_", "-")}`;

/** How long one run has been going, in the short form the green pill uses: "<1m", "2m", "35m", "1h", "1h 5m", "2d 3h". */
export function shortElapsed(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
}

/** A live run, as bot_status lists it. */
export type LiveRunInfo = { launch_id: string; bot: string; pr: number | null; ticket: string | null; title: string | null; link: string | null; branch: string | null; since: string };

/**
 * The green pill's words for a bot's live runs, each with its own time beside it (not one "since" for all of them):
 * "Fixing #2328 Pay period start time (35m)" for one run, "Fixing 4 PRs: #2095 (2m), #2328 (35m), ROWS-6810 (no PR, 1h)" for several.
 * A run with no PR says so ("no PR") and is named by its ticket.
 */
export function liveTitle(live: readonly LiveRunInfo[], now: number): string {
  const name = (r: LiveRunInfo) => (r.pr !== null ? `#${r.pr}` : r.ticket ?? "a run");
  const age = (r: LiveRunInfo) => { const e = shortElapsed(now - Date.parse(r.since)); return r.pr !== null ? e : `no PR, ${e}`; };
  if (live.length === 1) return `Fixing ${name(live[0])}${live[0].title ? ` ${live[0].title}` : ""} (${age(live[0])})`;
  return `Fixing ${live.length} PRs: ${live.map((r) => `${name(r)} (${age(r)})`).join(", ")}`;
}

/** "9:40 PM" in New York; with the weekday when it is not today (`now` is passed so tests are stable). */
export function clockET(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...o }).format(t);
  const day = (x: number) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "numeric", day: "numeric" }).format(x);
  const time = f({ hour: "numeric", minute: "2-digit" });
  return day(t) === day(now) ? time : `${f({ weekday: "short" })} ${time}`;
}

/** "1h 20m", "35m": how long ago, coarse. */
export function sinceWords(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

// The php-check queue strip and chip words (types in phpCheck.ts, server side in src/php-check-queue.ts). Shaped like PhpCheckJob, spelled out so this file imports nothing.
type PhpCheckStatus = "running" | "queued";
type PhpCheckJob = { status: PhpCheckStatus; key: string; since: string | null; position: number | null };
/** The strip: "php-check: #2315 running (3m) · queued: #2025, ROWS-6810". Empty when nothing is running or queued. */
export function phpCheckStripText(jobs: readonly PhpCheckJob[], now: number = Date.now()): string {
  const running = jobs.filter((j) => j.status === "running").map((j) => {
    const t = j.since ? Date.parse(j.since) : NaN;
    return `${j.key} running${Number.isNaN(t) ? "" : ` (${shortElapsed(now - t)})`}`;
  });
  const queued = jobs.filter((j) => j.status === "queued").sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).map((j) => j.key);
  const parts = [...(running.length ? [running.join(", ")] : []), ...(queued.length ? [`queued: ${queued.join(", ")}`] : [])];
  return parts.length ? `php-check: ${parts.join(" · ")}` : "";
}

/** The chip's words: "php-check: running since 10:37 PM" or "php-check: #2 in queue". */
export function phpCheckChipLabel(j: Pick<PhpCheckJob, "status" | "since" | "position">, now: number = Date.now()): string {
  if (j.status === "running") {
    const at = j.since ? clockET(j.since, now) : "";
    return at ? `php-check: running since ${at}` : "php-check: running";
  }
  return `php-check: #${j.position ?? 1} in queue`;
}

export const phpCheckChipClass = (s: PhpCheckStatus): string => `php-check-chip pc-${s}`;
