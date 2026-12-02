// Pure model for My tickets, My PRs and Others' PRs. The rows come from the server's own GitHub / Linear fetch
// (board.feed), never from a bot. Grouping and counts live here so the view and the tests agree.

import type { PrStatus } from "../../src/pr-status";
import { waitRank, type MyPrStatus } from "../../src/my-pr-status";
import type { ReviewGate } from "../../src/review-gate";
import type { Ticket, TicketEvent } from "./data/types";
import { elapsed } from "./elapsed";
import { weekdayTimeET } from "./stamp";

export { elapsed };

export type FeedLabel = { name: string; color?: string };
/** A comment thread someone else started on one of Eric's PRs; reply is our last comment in it (src/feed.ts threadsOf). */
export type FeedThread = { id: string; author: string; path: string; url: string; at: string; gist: string; resolved: boolean; reply: { gist: string; at: string; url: string } | null };
export type FeedChangeRequest = { by: string; gist: string; url?: string; at?: string };
export type FeedPr = {
  repo: string;
  number: number;
  title: string;
  link: string;
  author: string;
  who: string;
  state: "draft" | "ready" | "approved" | "changes requested";
  ci: "passing" | "failing" | "pending" | "none";
  checks?: { passed: number; failed: number; pending: number; failing: string[] };
  reviews?: number;
  labels?: FeedLabel[];
  comments?: number;
  additions?: number;
  deletions?: number;
  files?: number;
  unresolved_count?: number;
  /** Compact review facts for My PRs. Absent on rows from an older cached feed. */
  approved_by?: string[];
  change_requests?: FeedChangeRequest[];
  threads?: FeedThread[];
  /** GitHub's merge state: "CONFLICTING" means merge conflicts. */
  mergeable?: string | null;
  /** The viewer's own latest review. stale: the branch moved after it. Absent on rows from an older server. */
  my_review?: { state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | null; submitted_at?: string | null; commit_oid?: string | null; stale?: boolean };
  /** What we did and what it waits on, worked out by the server (src/pr-status.ts). Others' PRs only. */
  pr_status?: PrStatus;
  /** What one of Eric's own PRs is waiting on, worked out on each board read (src/my-pr-status.ts). My PRs only. */
  my_status?: MyPrStatus;
  /** The Planner ticket this PR names: id, Linear link and its Planner stage (src/ticket-pr-link.ts). My PRs only. */
  ticket?: { id: string; link: string; stage?: string };
  /** The rows-backend "Review gate" comment, parsed (src/review-gate.ts). My PRs only; absent when the PR has no gate comment yet (a draft). */
  gate?: ReviewGate;
  /** Other pending requested reviewers (user logins and team names). */
  other_requested?: string[];
  unresolved?: { author: string; path: string; body: string; url: string }[];
  branch?: string;
  base?: string;
  body?: string;
  updated_at?: string;
  created_at?: string;
  /** Set by the server for a PR it added only because QA stored review drafts for it. */
  qa_drafted?: boolean;
  /** The board left out body and unresolved; the row loads them from /__ab/pr-detail when it opens. */
  detail_deferred?: boolean;
};
export type FeedTicket = {
  id: string;
  title: string;
  link?: string;
  status: string;
  status_type?: string;
  status_color?: string | null;
  priority?: number;
  priority_label?: string;
  project?: string;
  due?: string | null;
  labels?: FeedLabel[];
  prs?: string[];
  updated_at?: string;
};
export type FeedMeta = {
  fetched_at?: string;
  /** When the PR watcher last finished a pass (ISO), null before the first. */
  watch_synced_at?: string | null;
  github?: { ok: boolean; login?: string | null; error?: string | null };
  linear?: { ok: boolean; configured: boolean; error?: string | null };
};
export type Group<T> = { key: string; title: string; items: T[] };

export const isReviewRequested = (p: Pick<FeedPr, "who">) => /review requested/i.test(p.who);
/** A PR on the list only because QA drafted a review for it; GitHub does not ask for Eric's review. */
export const isQaDrafted = (p: Pick<FeedPr, "who" | "qa_drafted">) => p.qa_drafted === true || /QA drafted/i.test(p.who);

/** My PR that has work still open on GitHub (not a board "needs you" signal). */
export const mineHasOpenItems = (p: FeedPr) => !isDraft(p) && (p.state === "changes requested" || p.ci === "failing" || (p.unresolved_count ?? 0) > 0);

const isDraft = (p: FeedPr) => p.state === "draft";

/** Checks passed, nothing open, not a draft: safe to approve (the old Reviews "Ready to approve" signal). */
export const readyToApprove = (p: FeedPr) => !isDraft(p) && p.ci === "passing" && (p.unresolved_count ?? 0) === 0 && p.state !== "changes requested";

const keep = <T,>(key: string, title: string, items: T[]): Group<T>[] => (items.length ? [{ key, title, items }] : []);

/** 0 waiting on you, 1 needs someone (CI, Engineer, QA, product, a base PR), 2 only waiting on reviewers. A row without the server's status (an old feed) falls back to the open-items test. */
export const mineRank = (p: FeedPr): 0 | 1 | 2 => (p.my_status ? waitRank(p.my_status) : mineHasOpenItems(p) ? 1 : 2);

/** My PRs: waiting on you first, then everything that needs someone else, then the ones only reviewers hold. */
export function groupMine(items: FeedPr[]): Group<FeedPr>[] {
  const at = (r: number) => items.filter((p) => mineRank(p) === r);
  return [
    ...keep("eric", "Waiting on you", at(0)),
    ...keep("needs", "Needs someone", at(1)),
    ...keep("reviewers", "Waiting on reviewers", at(2)),
  ];
}

export function groupOthers(items: FeedPr[]): Group<FeedPr>[] {
  const asked = items.filter(isReviewRequested);
  const drafted = items.filter((p) => !isReviewRequested(p) && isQaDrafted(p));
  const rest = items.filter((p) => !isReviewRequested(p) && !isQaDrafted(p));
  return [
    ...keep("asked", "Your review requested", asked),
    ...keep("qa", "Not requested, QA drafted", drafted),
    ...keep("involved", "You're involved", rest.filter((p) => !isDraft(p))),
    ...keep("draft", "Drafts", rest.filter(isDraft)),
  ];
}

export function groupTickets(items: FeedTicket[]): Group<FeedTicket>[] {
  const out: Group<FeedTicket>[] = [];
  for (const t of items) {
    const g = out.find((x) => x.key === t.status);
    if (g) g.items.push(t);
    else out.push({ key: t.status, title: t.status, items: [t] });
  }
  return out;
}

const OTHERS = ["Waiting on product", "Waiting on QA", "Waiting on Linear info"];

/** The Planner view: each ticket in exactly one group, the one Eric most needs to act on first. */
export function groupPlanner(items: Ticket[]): Group<Ticket>[] {
  const has = (t: Ticket, b: string) => (t.blockers ?? []).includes(b);
  const rules: [string, string, (t: Ticket) => boolean][] = [
    ["you", "Waiting on you", (t) => has(t, "Waiting on you")],
    ["stalled", "Stalled", (t) => !!t.stalled],
    ["unsent", "Not sent to Planner", (t) => !!t.blockers?.includes("Not sent to Planner")],
    ["others", "Waiting on others", (t) => OTHERS.some((b) => has(t, b))],
  ];
  let left = items;
  const out = rules.flatMap(([key, title, test]) => {
    const mine = left.filter(test);
    left = left.filter((t) => !test(t));
    return keep(key, title, mine);
  });
  return [...out, ...keep("moving", "Moving", left)];
}

/** The Planner tab badge, read off the same groups the view shows: waiting on you, stalled and not sent to Planner are outstanding. */
const OUTSTANDING = new Set(["you", "stalled", "unsent"]);
export function plannerCount(items: Ticket[]) {
  const groups = groupPlanner(items);
  const size = (keys: (k: string) => boolean) => groups.filter((g) => keys(g.key)).reduce((n, g) => n + g.items.length, 0);
  return { you: size((k) => k === "you"), needs: size((k) => OUTSTANDING.has(k)) };
}

export const counts = (feed: { tickets: unknown[]; mine: FeedPr[]; others: FeedPr[] }) => ({
  tickets: feed.tickets.length,
  mine: feed.mine.length,
  /** The My PRs tab count: waiting on you plus everything that needs someone (not the reviewers-only ones). */
  mineNeeds: feed.mine.filter((p) => mineRank(p) < 2).length,
  mineEric: feed.mine.filter((p) => mineRank(p) === 0).length,
  others: feed.others.length,
  othersAsked: feed.others.filter(isReviewRequested).length,
});

/** The Planner row's plan -> PR -> merge line, e.g. "Plan → #2124 open, CI passing → not merged"; null when the ticket has no open PR. */
export function ticketPrLine(t: Pick<Ticket, "pr" | "progress">): { text: string; link: string; number: number; before: string; after: string } | null {
  if (!t.pr) return null;
  const ci = t.pr.ci === "none" ? "no CI" : `CI ${t.pr.ci ?? "unknown"}`;
  const merged = t.progress?.steps.find((s) => s.key === "merged")?.state === "done";
  const before = "Plan \u2192 ";
  const after = ` ${t.pr.state === "draft" ? "draft" : "open"}, ${ci} \u2192 ${merged ? "merged" : "not merged"}`;
  return { text: `${before}#${t.pr.number}${after}`, link: t.pr.link, number: t.pr.number, before, after };
}

/** "+927 −75" */
export const linesChanged = (p: Pick<FeedPr, "additions" | "deletions">) => `+${p.additions ?? 0} \u2212${p.deletions ?? 0}`;

const PRIORITY_NAME = ["", "Urgent", "High", "Medium", "Low"];
export const priorityName = (n?: number) => PRIORITY_NAME[n ?? 0] ?? "";

/** "5m ago", "3h ago", "2d ago" */
export function ago(iso: string | undefined, now: Date = new Date()): string {
  const t = Date.parse(iso ?? "");
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.round((now.getTime() - t) / 60000));
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

/** Whether the Planner row shows a Nudge control: not when its blockers are only Waiting on you / product / Linear info (the server sends no nudge then either, and refuses unless a bot is picked). */
export const showNudge = (t: Pick<Ticket, "nudge" | "received" | "blockers" | "stalled">): boolean => {
  if (t.nudge) return true;
  const b = t.blockers ?? [];
  return !!t.received && !(b.length > 0 && !t.stalled && b.every((x) => ["Waiting on you", "Waiting on product", "Waiting on Linear info"].includes(x)));
};

/** The Nudge button's label: "Send to Planner" for a ticket Planner never got and Planner picked, else "Nudge". The picker beside it says whom. */
export const nudgeLabel = (n: Ticket["nudge"], bot: string) => (n?.kind === "start" && bot === "Planner" ? "Send to Planner" : "Nudge");

/** When `bot` was last nudged on the row: the ledger's, or one sent from this tab (`at`) if newer. */
const nudgedAt = (t: Pick<Ticket, "nudged" | "nudged_at" | "nudge">, bot: string, at?: string) =>
  [t.nudged?.[bot], t.nudge?.bot === bot ? t.nudged_at : undefined, at].filter((x): x is string => !!x).sort().pop();

/** The line under a nudged row: "Last nudged QA Mon 11:52 PM ET · 2m ago", or in the warn style "Last nudged QA Mon 11:52 PM ET, no reply from QA" (a nudge the server saw ignored). `at` is a nudge sent in this tab. */
export function nudgeNote(t: Pick<Ticket, "nudge" | "nudged" | "nudged_at" | "nudge_unanswered">, bot: string, now: Date, at?: string): { text: string; warn: boolean } | null {
  const when = nudgedAt(t, bot, at);
  if (!when) return null;
  const abs = `Last nudged ${bot} ${weekdayTimeET(when)}`;
  return t.nudge_unanswered && t.nudge?.bot === bot && when !== at ? { text: `${abs}, no reply from ${bot}`, warn: true } : { text: `${abs} · ${ago(when, now)}`, warn: false };
}

/** When the button unlocks for `bot`: 10 minutes after its newest nudge; null when it is ready. */
export function nudgeReadyAt(t: Pick<Ticket, "nudge" | "nudged" | "nudged_at">, bot: string, now: Date, at?: string): string | null {
  const when = nudgedAt(t, bot, at);
  const ready = when ? new Date(Date.parse(when) + NUDGE_COOLDOWN_MS).toISOString() : null;
  return ready && Date.parse(ready) > now.getTime() ? ready : null;
}
export const NUDGE_COOLDOWN_MS = 10 * 60_000;

/** Who did an event: its bot, else GitHub for pr.* and checks.* and Board for anything else with no known bot. */
export const eventBot = (e: Pick<TicketEvent, "bot" | "kind">): string => e.bot ?? (/^(pr|checks)\./.test(e.kind) ? "GitHub" : "Board");

/** One ledger event as a plain sentence for the timeline. */
export function eventText(e: TicketEvent): string {
  const d = e.detail;
  const who = eventBot(e);
  const said = (t: unknown) => (t ? `: ${t}` : "");
  switch (e.kind) {
    case "card.raised": return `${who} raised a card${said(d.title ?? d.card)}`;
    case "card.cleared": return `${who} cleared card ${d.card ?? ""}`.trim();
    case "card.superseded": return `Card ${d.card ?? ""} replaced${d.by ? ` by ${d.by}` : ""}`.trim();
    case "eric.answered": return d.event === "item.message" ? `Eric sent Planner a note${said(d.text)}` : `Eric answered${said(d.text)}`;
    case "answer.delivered": return `Delivered to ${who}${d.http ? ` (HTTP ${d.http})` : ""}`;
    case "bot.reply": return `${who} replied${said(d.text)}`;
    case "bot.notify": return `${who} notified${said(d.text)}`;
    case "bot.acted": return `${who} acted on the wake`;
    case "wake.sent": return d.ok === false ? `Woke ${who}, webhook refused` : `Woke ${who}${d.task ? ` (${d.task})` : ""}`;
    case "wake.acked": return `${who} checked in`;
    case "nudge.requested": return `Eric nudged ${who}${d.ok === false ? ", webhook refused" : ""}`;
    case "plan.written": return `${who} wrote the plan`;
    case "ticket.written": return `${who} filed the ticket`;
    case "detail.updated": return `${who} updated the details`;
    case "slack.drafted": return `${who} drafted a Slack message`;
    case "slack.posted": return `Slack message posted`;
    case "pr.opened": return `PR opened${said(d.pr)}`;
    case "pr.commit": return `New commit on ${d.pr ?? "the PR"}`;
    case "checks.failed": return `Checks failed${(d.failing ?? []).length ? `: ${d.failing.join(", ")}` : ""}`;
    case "checks.passed": return "Checks passed";
    case "pr.merged": return `PR merged${said(d.pr)}`;
    default: return e.kind;
  }
}
export { prIdentity } from "./others";
