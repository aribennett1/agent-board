// Parses the rows-backend "Review gate" comment (github-actions, marker `<!-- review-gate -->`, edited in place on every push or
// review) into facts the board can draw. Pure: no I/O. The board reads the comment body from the PR it already fetches
// (see docs: GraphQL `comments(last: N)` or one REST read per open PR of Eric's); this only turns the markdown into data.
//
// Observed shapes (rows-backend, Dec 2 2026):
//   ### Review gate: Tier 1 — 1 human approval            ("Tier 3 — 3 human approvals, including `zedatrix`")
//   **Waiting on:**  or  **Requirements met.**
//   - [ ] Changes requested by `abucurows`, `alexmglover`
//   - [ ] 0/1 human approvals on the current commit  (`vladutdb`)
//   - [ ] Approval from `zedatrix`
//   - [ ] Cally review of the current commit (the last one was for an older commit)   /   - [x] Cally approved the current commit
//   - [x] Bot review `Cursor Bugbot` passed
//   - ⏳ 2/3 human approvals on the current commit (`vladutdb`, `alexmglover`)   /   - ✅ Bot review `Cursor Bugbot` passed   (emoji shape since Dec 7 2026)
// Any other checklist line is kept as kind "other" with its text, so a new rule shows up instead of vanishing.

export type GateItemKind = 'changes' | 'approvals' | 'required' | 'qa' | 'bot' | 'other';
export type GateItem = {
  ok: boolean;
  kind: GateItemKind;
  /** The line as the gate wrote it (backticks and all stripped of the checkbox). */
  text: string;
  /** changes: who asked; approvals: who approved; required: the person; qa: the reviewer (Cally); bot: the check name. */
  who?: string[];
  have?: number;
  need?: number;
};
export type ReviewGate = {
  tier: number;
  /** Human approvals the tier needs. */
  need: number;
  /** A person who must be among the approvers ("including `zedatrix`"). */
  including?: string;
  /** Shadow mode: the gate only reports. */
  shadow: boolean;
  /** True when the gate says "Requirements met." */
  met: boolean;
  items: GateItem[];
  /** The short commit the gate was evaluated at; compare with the PR head to tell a stale comment. */
  sha?: string;
  /** Set by the feed: the PR head is not the commit the gate was evaluated at, so the gate has not re-run since the last push. */
  stale?: boolean;
};

export const GATE_MARKER = '<!-- review-gate -->';
const ticks = (s: string) => [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

function itemOf(ok: boolean, text: string): GateItem {
  let m: RegExpExecArray | null;
  if ((m = /^Changes requested by (.+)$/.exec(text))) return { ok, kind: 'changes', text, who: ticks(m[1]) };
  if ((m = /^(\d+)\/(\d+) human approvals? on the current commit(?: \((.+)\))?$/.exec(text))) return { ok, kind: 'approvals', text, have: Number(m[1]), need: Number(m[2]), who: m[3] ? ticks(m[3]) : [] };
  if ((m = /^Approval from `([^`]+)`/.exec(text))) return { ok, kind: 'required', text, who: [m[1]] };
  if ((m = /^Bot review `([^`]+)`/.exec(text))) return { ok, kind: 'bot', text, who: [m[1]] };
  if ((m = /^(\w+) (?:approved the current commit|review of the current commit)/.exec(text))) return { ok, kind: 'qa', text, who: [m[1]] };
  return { ok, kind: 'other', text };
}

/** The gate in one comment body, or null when the body is not the gate comment. */
export function parseReviewGate(body: string | null | undefined): ReviewGate | null {
  const b = String(body ?? '');
  if (!b.includes(GATE_MARKER)) return null;
  const head = /Review gate: Tier (\d+) — (\d+) human approvals?(?:, including `([^`]+)`)?/.exec(b);
  if (!head) return null;
  const items: GateItem[] = [];
  for (const line of b.split('\n')) {
    // Two checklist shapes: GitHub task boxes (- [ ] / - [x]) and, since Dec 7 2026, emoji marks (- ⏳ waiting / - ✅ done).
    const m = /^- (?:\[( |x)\]|(⏳|✅))\s*(.+?)\s*$/.exec(line);
    if (m) items.push(itemOf(m[1] === 'x' || m[2] === '✅', m[3]));
    if (/^\*\*Why this tier\*\*/.test(line)) break; // the reasons use plain bullets, never checkboxes
  }
  return {
    tier: Number(head[1]),
    need: Number(head[2]),
    ...(head[3] ? { including: head[3] } : {}),
    shadow: /Shadow mode/.test(b),
    met: /\*\*Requirements met\.\*\*/.test(b),
    items,
    ...(/Evaluated at `([0-9a-f]{7,40})`/.exec(b) ? { sha: /Evaluated at `([0-9a-f]{7,40})`/.exec(b)![1] } : {}),
  };
}

/** The newest gate comment among a PR's comments (the one github-actions edits in place is the only one, but take the last to be safe). */
export function gateOf(comments: { author?: { login?: string } | null; body?: string }[]): ReviewGate | null {
  for (const c of [...comments].reverse()) {
    if (c.author?.login && !/^github-actions(\[bot\])?$/.test(c.author.login)) continue;
    const g = parseReviewGate(c.body);
    if (g) return g;
  }
  return null;
}

type Json = Record<string, any>;
const listOf = (x: unknown): Json[] => (Array.isArray(x) ? x : (x as Json | null | undefined)?.nodes ?? []);

/**
 * Who is assigned to a PR: asked (reviewRequests) plus approved (latestReviews APPROVED), never its author. Takes both shapes: gh pr view
 * gives arrays, the GraphQL read (bin/gh-enrich.mjs) gives { nodes } with the login under requestedReviewer / author.
 */
export function assignedReviewers(pr: Json): string[] {
  const author = String(pr?.author?.login ?? '');
  const asked = listOf(pr?.reviewRequests).map((r) => String(r?.login ?? r?.requestedReviewer?.login ?? '')).filter(Boolean);
  const approved = listOf(pr?.latestReviews).filter((r) => r?.state === 'APPROVED').map((r) => String(r?.author?.login ?? '')).filter(Boolean);
  return [...new Set([...asked, ...approved])].filter((l) => l !== author);
}

const REVIEW_BOTS = new Set(['cursor', 'cursor[bot]', 'github-actions', 'github-actions[bot]']);
const isReviewBot = (login: string) => REVIEW_BOTS.has(login.toLowerCase()) || login.toLowerCase().endsWith('[bot]');

/**
 * Human reviewers on the PR who are requested now or whose latest review still stands (approved, changes requested or commented; a later
 * COMMENTED review does not undo an approval, which latestReviews alone hides: #2661, zedatrix approved then commented 16 s later).
 */
export function engagedReviewers(pr: Json): string[] {
  const author = String(pr?.author?.login ?? '');
  const asked = listOf(pr?.reviewRequests).map((r) => String(r?.login ?? r?.requestedReviewer?.login ?? '')).filter(Boolean);
  const reviewed = listOf(pr?.latestReviews).filter((r) => r?.state !== 'DISMISSED').map((r) => String(r?.author?.login ?? '')).filter(Boolean);
  return [...new Set([...asked, ...reviewed].map((l) => l.toLowerCase()))].filter((l) => l !== author.toLowerCase() && !isReviewBot(l));
}

/**
 * True only when no human reviewer is on the PR at all: only then can Engineer fix a missing_approvals blocker (request reviewers).
 * Once a reviewer is requested or has reviewed, the PR waits on its reviewers and Engineer has nothing to do, even when fewer people are on
 * it than the gate needs (#3004, Dec 23 2026 12:29 PM ET: #2661, #2441, #2104 and #2024 woke Engineer, who logged "waiting on reviewers" on
 * each). An unmet required approver who is not on the PR still wakes Engineer. No reviewer data on the PR reads as true (wake, as before).
 */
export function needsMoreReviewers(g: ReviewGate, pr: Json): boolean {
  if (pr?.reviewRequests === undefined && pr?.latestReviews === undefined) return true;
  const engaged = engagedReviewers(pr);
  const unmetRequired = g.items.filter((i) => !i.ok && i.kind === 'required').flatMap((i) => i.who ?? []);
  return engaged.length === 0 || unmetRequired.some((l) => !engaged.includes(l.toLowerCase()));
}

/** The gate flagged stale when the PR head (full sha) is not the short commit it was evaluated at. No sha on the comment: not flagged. */
export const withStale = (g: ReviewGate, head: string | null | undefined): ReviewGate =>
  g.sha && head && !head.toLowerCase().startsWith(g.sha.toLowerCase()) ? { ...g, stale: true } : g;
