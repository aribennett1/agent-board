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

/** What a handed-off PR is waiting on, in words, worked out by the server (src/handed-reason.ts). since: when it started waiting on that reason; null when the board has no start time for it. */
export type WaitingOn = { text: string; source: string; since: string | null };

/** A PR handed to a bot (woken or dispatched) that no live run is on yet, as bot_status lists it (src/live-work.ts handedItems). woken_at is the newest wake; waiting_on.since is the clock the panel shows. */
export type HandedItem = { label: string; repo: string; pr: number; title: string | null; link: string | null; woken_at: string; stalled: boolean; waiting_on: WaitingOn };

/**
 * Work that stopped and is waiting on something other than a bot (eric-skills claude-launch, t1298u): a Claude run that ended with changes
 * left uncommitted in its worktree, or a launch the environment preflight refused. The work stays in the worktree; ticket-only work (no PR) too.
 */
export type BlockedItem = { key: string; bot: string; pr: number | null; ticket: string | null; branch: string | null; worktree: string;
  reason: "uncommitted_changes" | "infra_failure" | "env_preflight"; detail: string; since: string; uncommitted: number | null };

/** What a handed PR waits on and for how long: "needs 1 human approval, waiting 2h 5m". No time when the board does not know when the wait began. */
export const waitingPhrase = (w: WaitingOn, now: number): string => (w.since && !Number.isNaN(Date.parse(w.since)) ? `${w.text}, waiting ${shortElapsed(now - Date.parse(w.since))}` : w.text);

/** One handed PR with its own ticking time: "#2328 needs 1 human approval, waiting 19m". */
export const handedPart = (h: Pick<HandedItem, "label" | "waiting_on">, now: number): string => `${h.label} ${waitingPhrase(h.waiting_on, now)}`;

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

// The php-check words (types in phpCheck.ts, server side in src/php-check-queue.ts). Shaped like PhpCheckJob, spelled out so this file imports nothing.
// A running job counts from started_at and shows its step when the log names one (pint, phpstan, tests 4/8 files, 210 passed); a queued job
// counts its wait from created_at. Both tick with the page's clock.
type PhpCheckStatus = "running" | "queued";
type PhpCheckTiming = { status: PhpCheckStatus; since: string | null; position: number | null; step?: string | null };
const pcElapsed = (j: PhpCheckTiming, now: number): string => { const t = j.since ? Date.parse(j.since) : NaN; return Number.isNaN(t) ? "" : shortElapsed(now - t); };

/** The short phrase the Engineer box uses: "phpstan · 1m", "running 3m", "#2, waiting 6m". */
export function phpCheckPhrase(j: PhpCheckTiming, now: number = Date.now()): string {
  const e = pcElapsed(j, now);
  if (j.status === "running") return j.step ? (e ? `${j.step} · ${e}` : j.step) : (e ? `running ${e}` : "running");
  return `#${j.position ?? 1}, waiting${e ? ` ${e}` : ""}`;
}

/** A row chip's words: "php-check: tests 4/8 files, 210 passed (2m)", "php-check: running 3m", "php-check: #2 in queue (6m)". */
export function phpCheckChipLabel(j: PhpCheckTiming, now: number = Date.now()): string {
  const e = pcElapsed(j, now);
  if (j.status === "running") return j.step ? `php-check: ${j.step}${e ? ` (${e})` : ""}` : `php-check: running${e ? ` ${e}` : ""}`;
  return `php-check: #${j.position ?? 1} in queue${e ? ` (${e})` : ""}`;
}

export const phpCheckChipClass = (s: PhpCheckStatus): string => `php-check-chip pc-${s}`;
