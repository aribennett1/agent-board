// Pure model for My tickets, My PRs and Others' PRs. The rows come from the server's own GitHub / Linear fetch
// (board.feed), never from a bot. Grouping and counts live here so the view and the tests agree.

import type { PrStatus } from "../../src/pr-status";
import type { Ticket } from "./data/types";

export type FeedLabel = { name: string; color?: string };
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
  /** GitHub's merge state: "CONFLICTING" means merge conflicts. */
  mergeable?: string | null;
  /** The viewer's own latest review. stale: the branch moved after it. Absent on rows from an older server. */
  my_review?: { state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | null; submitted_at?: string | null; commit_oid?: string | null; stale?: boolean };
  /** What we did and what it waits on, worked out by the server (src/pr-status.ts). Others' PRs only. */
  pr_status?: PrStatus;
  /** Other pending requested reviewers (user logins and team names). */
  other_requested?: string[];
  unresolved?: { author: string; path: string; body: string; url: string }[];
  branch?: string;
  base?: string;
  body?: string;
  updated_at?: string;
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
  github?: { ok: boolean; login?: string | null; error?: string | null };
  linear?: { ok: boolean; configured: boolean; error?: string | null };
};
export type Group<T> = { key: string; title: string; items: T[] };

export const isReviewRequested = (p: Pick<FeedPr, "who">) => /review requested/i.test(p.who);
/** A PR on the list only because QA drafted a review for it; GitHub does not ask for Eric's review. */
export const isQaDrafted = (p: Pick<FeedPr, "who" | "qa_drafted">) => p.qa_drafted === true || /QA drafted/i.test(p.who);

/** My PR that has work still open on GitHub (not a board "needs you" signal). */
export const mineHasOpenItems = (p: FeedPr) => !isDraft(p) && (p.state === "changes requested" || p.ci === "failing" || (p.unresolved_count ?? 0) > 0);
/** @deprecated alias kept for tests that still import the old name */
export const mineNeedsAttention = mineHasOpenItems;

/** Plain-words chips that say why a My PR sits in "Has open items". */
export function mineOpenReasons(p: FeedPr): string[] {
  const out: string[] = [];
  if (p.state === "changes requested") out.push("changes requested");
  const failed = p.checks?.failed ?? (p.ci === "failing" ? 1 : 0);
  if (p.ci === "failing" || failed > 0) out.push(failed === 1 ? "1 failing check" : `${failed} failing checks`);
  const n = p.unresolved_count ?? 0;
  if (n > 0) out.push(n === 1 ? "1 unresolved comment" : `${n} unresolved comments`);
  return out;
}
const isDraft = (p: FeedPr) => p.state === "draft";

/** Checks passed, nothing open, not a draft: safe to approve (the old Reviews "Ready to approve" signal). */
export const readyToApprove = (p: FeedPr) => !isDraft(p) && p.ci === "passing" && (p.unresolved_count ?? 0) === 0 && p.state !== "changes requested";

const keep = <T,>(key: string, title: string, items: T[]): Group<T>[] => (items.length ? [{ key, title, items }] : []);

export function groupMine(items: FeedPr[]): Group<FeedPr>[] {
  const needs = items.filter(mineHasOpenItems);
  const rest = items.filter((p) => !mineHasOpenItems(p));
  return [
    ...keep("open", "Has open items", needs),
    ...keep("review", "In review", rest.filter((p) => !isDraft(p))),
    ...keep("draft", "Drafts", rest.filter(isDraft)),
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

export const plannerCount = (items: Ticket[]) => ({
  you: items.filter((t) => t.blockers?.includes("Waiting on you")).length,
  needs: items.filter((t) => t.blockers?.includes("Waiting on you") || t.stalled).length,
});

export const counts = (feed: { tickets: unknown[]; mine: FeedPr[]; others: FeedPr[] }) => ({
  tickets: feed.tickets.length,
  mine: feed.mine.length,
  mineNeeds: feed.mine.filter(mineHasOpenItems).length,
  others: feed.others.length,
  othersAsked: feed.others.filter(isReviewRequested).length,
});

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

/** The Nudge button's label: "Send to Planner" for a ticket Planner never got, else "Nudge <bot>". */
export const nudgeLabel = (n: NonNullable<Ticket["nudge"]>) => (n.kind === "start" ? "Send to Planner" : `Nudge ${n.bot}`);

/** The line under a nudged row: "Nudged 2m ago", or in the warn style "Nudged 40m ago, no reply from QA". `at` is a nudge sent in this tab, newer than the row's. */
export function nudgeNote(t: Pick<Ticket, "nudge" | "nudged_at" | "nudge_unanswered">, now: Date, at?: string): { text: string; warn: boolean } | null {
  const when = [t.nudged_at, at].filter((x): x is string => !!x).sort().pop();
  if (!when || !t.nudge) return null;
  return t.nudge_unanswered && when === t.nudged_at ? { text: `Nudged ${ago(when, now)}, no reply from ${t.nudge.bot}`, warn: true } : { text: `Nudged ${ago(when, now)}`, warn: false };
}

/** When the button unlocks: 10 minutes after the newest nudge, from the server's row or one sent from this tab; null when it is ready. */
export function nudgeReadyAt(t: Pick<Ticket, "nudge_ready_at">, now: Date, at?: string): string | null {
  const local = at ? new Date(Date.parse(at) + NUDGE_COOLDOWN_MS).toISOString() : null;
  const ready = [t.nudge_ready_at, local].filter((x): x is string => !!x).sort().pop();
  return ready && Date.parse(ready) > now.getTime() ? ready : null;
}
export const NUDGE_COOLDOWN_MS = 10 * 60_000;

/** "rows-backend/2019" from a GitHub URL, repo#2019 group, or pr:rows-backend/2019. */
export function prIdentity(s?: string | null): string | null {
  if (!s) return null;
  const url = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/i.exec(s);
  if (url) return `${url[1]}/${url[2]}`.toLowerCase();
  const hash = /^([A-Za-z0-9._-]+)#(\d+)$/.exec(s.trim());
  if (hash) return `${hash[1]}/${hash[2]}`.toLowerCase();
  const slash = /^(?:pr:)?([A-Za-z0-9._-]+)[/:#](\d+)$/i.exec(s.trim());
  if (slash) return `${slash[1]}/${slash[2]}`.toLowerCase();
  return null;
}
