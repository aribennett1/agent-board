import { clockET, shortElapsed, waitingPhrase, type BlockedItem, type HandedItem, type LiveRunInfo } from "./liveWork";
import type { PhpCheckHistory, PhpCheckJob, PhpCheckSlots } from "./phpCheck";

// The Engineer box at the top of In flight (Eric, Dec 12 2026, t1281u-t1283u: "really they should be combined", "DRY pills", "can I see how
// long things are taking?"; t1286u: "make it like a train or chain - clear what the order is. Use colors"). One box, grouped by stage; each PR
// or ticket appears once, in its highest stage:
//   fixing     a live Claude run is on it; its php-check job (running or queued) is folded into the same car
//   php_check  a running or queued php-check job on something nobody is fixing right now
//   handed     woken or dispatched to the bot (bot_status.handed), with no run and no php-check job yet; stalled ones come first. Each says what it
//              waits on ("needs 1 human approval, waiting 2h 5m"): the server picks the reason (src/handed-reason.ts), the time is how long it has waited on that reason, not the newest wake
// Fixing and php-check are trains: the running php-check car at the front, then the queued ones as #1, #2, #3, then runs not in php-check
// (longest running first). A car with failed php-checks says so ("6 fails") and carries the last failure in its tooltip (t1287u).
// Every time ticks with the page's clock. Empty stages are left out.

export type StageKind = "fixing" | "php_check" | "boxq" | "blocked" | "handed";
/** running: the php-check job running now; queued: waiting in php-check; coding: a live run not in php-check; handed / stalled: woken, no run yet. */
export type CarTone = "running" | "queued" | "coding" | "blocked" | "handed" | "stalled";
/** Each tone's colour and meaning, in the order the legend lists them: the one place the box's colours are named (CSS .wb-car-<tone> paints them). */
export const CAR_TONES: readonly { tone: CarTone; color: string; meaning: string }[] = [
  { tone: "running", color: "Amber (pulsing dot)", meaning: "Running php-check" },
  { tone: "queued", color: "Blue (#N)", meaning: "Queued for php-check, in order" },
  { tone: "coding", color: "Green", meaning: "Active coding run" },
  { tone: "blocked", color: "Purple", meaning: "Blocked: run ended with work uncommitted, or the environment is broken (work kept in its worktree)" },
  { tone: "stalled", color: "Red", meaning: "Stalled pickup (over 30m)" },
  { tone: "handed", color: "Slate", meaning: "Handed off: says what it waits on and how long it has waited on that" },
];
/** The left-to-right order of a train, in words. */
export const TRAIN_ORDER = "Left to right: running php-check → queued #1, #2, #3 → active coding runs.";
export type StageItem = {
  key: string;
  /** "#2441", "ROWS-6810". */
  name: string;
  /** "running" for the php-check job running now, "#1" / "#2" for its place in the queue; null when the car is not in php-check. */
  badge: string | null;
  /** The car's times and step: "no PR, 1h 29m · php-check phpstan (1m)". */
  detail: string;
  /** "6 fails" when php-check keeps failing on it; null otherwise. */
  fails: string | null;
  tone: CarTone;
  title: string;
  link: string | null;
  stalled?: boolean;
};
// stats: extra head facts (boxq's pools and cpu), drawn as their own wrapping line under the label so a long head never spills onto the cars.
export type Stage = { stage: StageKind; label: string; stats?: string[]; items: StageItem[]; train: boolean; running?: boolean; stalled?: boolean };
type BotLike = { bot: string; live?: readonly LiveRunInfo[]; handed?: readonly HandedItem[]; blocked?: readonly BlockedItem[] };

/** Two failures in a row is a loop; one counts once the run has been going this long. */
const SLOW_RUN_MS = 30 * 60_000;

type Target = { pr: number | null; branch: string | null; ticket: string | null };
const sameTarget = (r: Target, x: Target): boolean => (r.pr !== null && x.pr === r.pr) || (!!r.branch && x.branch === r.branch) || (r.pr === null && !!r.ticket && x.ticket === r.ticket);

/** The php-check job on a live run: by PR number, else branch, else (a run with no PR) ticket key. Jobs come running first. */
export const jobOnRun = (jobs: readonly PhpCheckJob[], r: LiveRunInfo): PhpCheckJob | undefined => jobs.find((j) => sameTarget(r, j));

/** A run's php-check failures: those on its queued job, else its branch's history (a run that failed php-check and is coding the next fix has no job). */
const failuresOf = (r: LiveRunInfo, j: PhpCheckJob | undefined, history: readonly PhpCheckHistory[]): { n: number; last: string | null } => {
  const h = history.find((x) => sameTarget(r, x));
  return { n: j?.recent_failures ?? h?.recent_failures ?? 0, last: j?.last_failure ?? h?.last_failure ?? null };
};

/** "1 fail", "6 fails": the words on a car's fails badge. */
export const failsText = (n: number): string => `${n} fail${n === 1 ? "" : "s"}`;
const failsBadge = (n: number, elapsedMs: number): string | null => (n >= 2 || (n >= 1 && elapsedMs > SLOW_RUN_MS) ? failsText(n) : null);
const withLast = (title: string, last: string | null): string => (last ? `${title}\nLast php-check failure: ${last}` : title);

const jobDetail = (j: PhpCheckJob, now: number): string => {
  const t = j.since ? Date.parse(j.since) : NaN;
  const e = Number.isNaN(t) ? "" : shortElapsed(now - t);
  if (j.status === "running") return `php-check ${j.step ?? "running"}${e ? ` (${e})` : ""}`;
  return `waiting${e ? ` ${e}` : ""}`;
};
/** Queue wait vs run time for a car tooltip: "; waited 3m, running 1m". */
const jobTimes = (j: PhpCheckJob, now: number): string => {
  const c = j.created_at ? Date.parse(j.created_at) : NaN, s = j.started_at ? Date.parse(j.started_at) : NaN;
  if (Number.isNaN(c)) return "";
  return Number.isNaN(s) ? "; waiting " + shortElapsed(now - c) : "; waited " + shortElapsed(s - c) + ", running " + shortElapsed(now - s);
};
const jobBadge = (j: PhpCheckJob): string => (j.status === "running" ? "running" : `#${j.position ?? 1}`);
const jobTone = (j: PhpCheckJob): CarTone => (j.status === "running" ? "running" : "queued");

/** Train order: the running job, then the queue by place, then the rest (rank by elapsed, longest first). Stable. */
const trainRank = (j: PhpCheckJob | undefined, elapsed: number): number => (!j ? 1e6 - elapsed / 60_000 : j.status === "running" ? 0 : j.position ?? 1);

export function workStages(bots: readonly BotLike[], jobs: readonly PhpCheckJob[], now: number, history: readonly PhpCheckHistory[] = [], slots?: PhpCheckSlots | null): Stage[] {
  const who = (bot: string) => (bot === "Engineer" ? "" : `${bot}: `);
  const folded = new Set<number>();
  const fixingPrs = new Set<number>();
  const fixing = bots.flatMap((b) => (b.live ?? []).map((r) => {
    const name = r.pr !== null ? `#${r.pr}` : r.ticket ?? "a run";
    if (r.pr !== null) fixingPrs.add(r.pr);
    const ms = now - Date.parse(r.since);
    const age = r.pr !== null ? shortElapsed(ms) : `no PR, ${shortElapsed(ms)}`;
    const j = jobOnRun(jobs, r);
    if (j) folded.add(j.id);
    const f = failuresOf(r, j, history);
    const item: StageItem = {
      key: `run:${r.launch_id}`, name: `${who(b.bot)}${name}`, badge: j ? jobBadge(j) : null, detail: [age, ...(j ? [jobDetail(j, now)] : [])].join(" · "),
      fails: failsBadge(f.n, ms), tone: j ? jobTone(j) : "coding", link: r.link,
      title: withLast(`${b.bot} fixing ${name}${r.title ? ` ${r.title}` : ""} since ${clockET(r.since, now)}${j ? `; php-check ${j.status === "running" ? "running" : `#${j.position ?? 1} in queue`}${jobTimes(j, now)}` : ""}`, f.last),
    };
    return { item, rank: trainRank(j, ms) };
  })).sort((a, b) => a.rank - b.rank).map((x) => x.item);
  const seen = new Set<string>();
  const phpJobs = [...jobs].sort((a, b) => trainRank(a, 0) - trainRank(b, 0)).filter((j) => !folded.has(j.id) && !(j.pr !== null && fixingPrs.has(j.pr)) && !seen.has(j.key) && !!seen.add(j.key));
  const phpPrs = new Set(phpJobs.flatMap((j) => (j.pr !== null ? [j.pr] : [])));
  const php: StageItem[] = phpJobs.map((j) => {
    const ms = j.since ? now - Date.parse(j.since) : 0;
    return {
      key: `php:${j.id}`, name: j.key, badge: jobBadge(j), detail: jobDetail(j, now), fails: failsBadge(j.recent_failures ?? 0, ms), tone: jobTone(j), link: null,
      title: withLast((j.status === "running" ? `php-check running ${j.key} since ${j.since ? clockET(j.since, now) : "?"}` : `php-check: ${j.key} #${j.position ?? 1} in queue, waiting since ${j.since ? clockET(j.since, now) : "?"}`) + jobTimes(j, now), j.last_failure ?? null),
    };
  });
  // Blocked (t1298u): stopped runs with uncommitted work or a refused launch; a PR or ticket already fixing or in php-check is shown there instead.
  const phpTickets = new Set(phpJobs.flatMap((j) => (j.ticket ? [j.ticket] : [])));
  const blockedList = bots.flatMap((b) => (b.blocked ?? []).filter((x) => !(x.pr !== null && (fixingPrs.has(x.pr) || phpPrs.has(x.pr))) && !(x.pr === null && x.ticket && phpTickets.has(x.ticket))).map((x) => ({ b, x })));
  const blockedPrs = new Set(blockedList.flatMap(({ x }) => (x.pr !== null ? [x.pr] : [])));
  const blocked: StageItem[] = blockedList.map(({ b, x }) => {
    const name = x.pr !== null ? `#${x.pr}` : x.ticket ?? x.branch ?? "a run";
    return { key: x.key, name: `${who(b.bot)}${name}`, badge: null, detail: [x.pr === null ? "no PR" : null, x.detail, shortElapsed(now - Date.parse(x.since))].filter(Boolean).join(" · "), fails: null, tone: "blocked" as const, link: null,
      title: `${name} blocked since ${clockET(x.since, now)}: ${x.detail}. Work is kept in ${x.worktree}.` };
  });
  const handed: StageItem[] = bots.flatMap((b) => (b.handed ?? []).filter((h) => !fixingPrs.has(h.pr) && !phpPrs.has(h.pr) && !blockedPrs.has(h.pr)).map((h) => ({
    key: `handed:${b.bot}:${h.repo}#${h.pr}`, name: `${who(b.bot)}${h.label}`, badge: null, detail: waitingPhrase(h.waiting_on, now), fails: null,
    tone: h.stalled ? "stalled" as const : "handed" as const, link: h.link, stalled: h.stalled,
    title: `${h.label}${h.title ? ` ${h.title}` : ""}: waiting on ${h.waiting_on.text}${h.waiting_on.since ? ` since ${clockET(h.waiting_on.since, now)}` : ""}; handed to ${b.bot} ${clockET(h.woken_at, now)}${h.stalled ? ", not picked up after 30m" : ""}`,
  }))).sort((a, b) => Number(!!b.stalled) - Number(!!a.stalled));
  const out: Stage[] = [];
  if (fixing.length) out.push({ stage: "fixing", label: "Fixing", items: fixing, train: true });
  if (php.length) out.push({ stage: "php_check", label: slots ? "php-check " + slots.occupied + "/" + slots.configured + " slots" : "php-check", items: php, train: true, running: phpJobs.some((j) => j.status === "running") });
  if (blocked.length) out.push({ stage: "blocked", label: "Blocked", items: blocked, train: false });
  if (handed.length) out.push({ stage: "handed", label: "Handed off", items: handed, train: false, stalled: handed.some((h) => h.stalled) });
  return out;
}
