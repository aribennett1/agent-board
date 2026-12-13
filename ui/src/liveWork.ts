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

/** A live run, as bot_status lists it. */
export type LiveRunInfo = { launch_id: string; bot: string; pr: number | null; ticket: string | null; title: string | null; link: string | null; branch: string | null; since: string };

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
