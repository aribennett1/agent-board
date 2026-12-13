import { clockET, handedPart, phpCheckPhrase, shortElapsed, type HandedItem, type LiveRunInfo } from "./liveWork";
import type { PhpCheckJob } from "./phpCheck";

// The Engineer box at the top of In flight (Eric, Dec 12 2026, t1281u-t1283u: "really they should be combined", "DRY pills", "can I see how
// long things are taking?"). One box, grouped by stage; each PR or ticket appears once, in its highest stage:
//   fixing     a live Claude run is on it; its php-check job (running or queued) is folded into the same item
//   php_check  a running or queued php-check job on something nobody is fixing right now
//   handed     woken or dispatched to the bot (bot_status.handed), with no run and no php-check job yet; stalled ones stand out
// Every time ticks with the page's clock. Empty stages are left out.

export type StageKind = "fixing" | "php_check" | "handed";
export type StageItem = { key: string; text: string; title: string; link: string | null; stalled?: boolean };
export type Stage = { stage: StageKind; label: string; items: StageItem[]; running?: boolean; stalled?: boolean };
type BotLike = { bot: string; live?: readonly LiveRunInfo[]; handed?: readonly HandedItem[] };

/** The php-check job on a live run: by PR number, else branch, else (a run with no PR) ticket key. Jobs come running first. */
export const jobOnRun = (jobs: readonly PhpCheckJob[], r: LiveRunInfo): PhpCheckJob | undefined =>
  jobs.find((j) => (r.pr !== null && j.pr === r.pr) || (!!r.branch && j.branch === r.branch) || (r.pr === null && !!r.ticket && j.ticket === r.ticket));

export function workStages(bots: readonly BotLike[], jobs: readonly PhpCheckJob[], now: number): Stage[] {
  const who = (bot: string) => (bot === "Engineer" ? "" : `${bot}: `);
  const folded = new Set<number>();
  const fixingPrs = new Set<number>();
  const fixing: StageItem[] = bots.flatMap((b) => (b.live ?? []).map((r) => {
    const name = r.pr !== null ? `#${r.pr}` : r.ticket ?? "a run";
    if (r.pr !== null) fixingPrs.add(r.pr);
    const e = shortElapsed(now - Date.parse(r.since));
    const j = jobOnRun(jobs, r);
    if (j) folded.add(j.id);
    const inner = [r.pr !== null ? e : `no PR, ${e}`, ...(j ? [`php-check: ${phpCheckPhrase(j, now)}`] : [])].join(" · ");
    return { key: `run:${r.launch_id}`, text: `${who(b.bot)}${name} (${inner})`, title: `${b.bot} fixing ${name}${r.title ? ` ${r.title}` : ""} since ${clockET(r.since, now)}`, link: r.link };
  }));
  const seen = new Set<string>();
  const phpJobs = jobs.filter((j) => !folded.has(j.id) && !(j.pr !== null && fixingPrs.has(j.pr)) && !seen.has(j.key) && !!seen.add(j.key));
  const phpPrs = new Set(phpJobs.flatMap((j) => (j.pr !== null ? [j.pr] : [])));
  const php: StageItem[] = phpJobs.map((j) => ({
    key: `php:${j.id}`, text: `${j.key} (${phpCheckPhrase(j, now)})`, link: null,
    title: j.status === "running" ? `php-check running ${j.key} since ${j.since ? clockET(j.since, now) : "?"}` : `php-check: ${j.key} #${j.position ?? 1} in queue, waiting since ${j.since ? clockET(j.since, now) : "?"}`,
  }));
  const handed: StageItem[] = bots.flatMap((b) => (b.handed ?? []).filter((h) => !fixingPrs.has(h.pr) && !phpPrs.has(h.pr)).map((h) => ({
    key: `handed:${b.bot}:${h.repo}#${h.pr}`, text: `${who(b.bot)}${handedPart(h, now)}`, link: h.link, stalled: h.stalled,
    title: `${h.label}${h.title ? ` ${h.title}` : ""}: handed to ${b.bot} ${clockET(h.woken_at, now)}${h.stalled ? ", not picked up after 30m" : ""}`,
  })));
  const out: Stage[] = [];
  if (fixing.length) out.push({ stage: "fixing", label: "Fixing", items: fixing });
  if (php.length) out.push({ stage: "php_check", label: "php-check", items: php, running: phpJobs.some((j) => j.status === "running") });
  if (handed.length) out.push({ stage: "handed", label: "Handed off", items: handed, stalled: handed.some((h) => h.stalled) });
  return out;
}
