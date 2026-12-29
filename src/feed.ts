import { randomUUID } from 'node:crypto';
import { withCycle } from './telemetry-exec.ts';
import type { DatabaseSync } from 'node:sqlite';
import { findingOnEricsTurn } from './card-lifecycle.ts';
import { gateOf, withStale } from './review-gate.ts';
import { hydrateRows } from './review-rows.ts';
import { feedTransitions } from './telemetry-board.ts';
import { recordEvent, ticketsIn } from './ticket-events.ts';
import { withTelemetryDb } from './telemetry.ts';
import { gist } from './gist.ts';
import { classifyPr, type PrFacts, type PrStatus } from './pr-status.ts';
import { reportFailure } from './failure-hook.ts';
import { ghRun } from './gh.ts';

// The data behind My tickets, My PRs and Others' PRs. The board server fetches it itself on a timer: GitHub through
// the gh CLI (GraphQL) and Linear through its GraphQL API with LINEAR_API_KEY. No bot, no AI call and no `ab` command
// is involved, and nothing here writes to GitHub or Linear.

type Json = Record<string, any>;

export type Gh = (args: string[]) => Promise<string>;
export type LinearFetch = (query: string, key: string) => Promise<Json>;
export type FeedDeps = { gh?: Gh; linear?: LinearFetch; linearKey?: string | null; now?: () => Date; /** Test hook: override LINEAR_FEED_ENABLED. */ linearEnabled?: boolean; /** QA's recorded reviews of one PR (default: telemetry.db qa_reviews). */ qaRecords?: (repoFull: string, pr: number) => { sha: string; at: string }[] };

export const FEED_INTERVAL_MS = 120_000;
/** How often the timer checks the stored QA drafts (a local read, no GitHub call) for a PR it has not fetched yet. */
export const DRAFT_CHECK_MS = 10_000;
// My tickets is hidden for now. Set this to true (and put "tickets" back in the sidebar and BOARD_VIEWS) to fetch Linear again.
export const LINEAR_FEED_ENABLED = false;
const BODY_MAX = 6000;
const THREAD_BODY_MAX = 400;

// Shared gh runner: a silent exit or 60 s kill is named as a timeout so it is retried (feed pr-status failures on rows-backend#2012, #1782, #1942, #1796, Dec 3 7:11 AM ET).
export const ghExec: Gh = (args) => ghRun(args, 'feed', args.slice(0, 2).join(' '), 32 << 20);

const linearExec: LinearFetch = async (query, key) => {
  const res = await fetch('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: key },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Linear answered HTTP ${res.status}`);
  const j = (await res.json()) as Json;
  if (j.errors?.length) throw new Error(`Linear: ${String(j.errors[0]?.message ?? 'error').slice(0, 160)}`);
  return j.data;
};

const PR_FIELDS = `
  number title url isDraft body additions deletions changedFiles reviewDecision mergeable createdAt updatedAt headRefName baseRefName headRefOid
  repository { nameWithOwner name }
  author { login }
  labels(first: 12) { nodes { name color } }
  comments { totalCount }
  reviews { totalCount }
  reviewThreads(first: 40) { nodes { id isResolved isOutdated comments(first: 1) { totalCount nodes { author { login } path body url createdAt } } last: comments(last: 1) { nodes { author { login } body url createdAt } } } }
  reviewRequests(first: 10) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } } }
  latestReviews(first: 20) { nodes { state submittedAt body url commit { oid } author { login } } }
  commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { state contexts(first: 60) { nodes { __typename ... on CheckRun { name conclusion status startedAt detailsUrl } ... on StatusContext { context state } } } } } } }
`;

// One search per request: a combined query for both lists is heavy enough for GitHub to answer 504.
// Pages of 30 with a cursor: a list longer than one page (Eric is on 35 open PRs) used to drop the oldest rows.
const GH_QUERY = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 30, after: $after) { pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { ${PR_FIELDS} } } }
}`;
const MAX_PAGES = 5;

const CANCELLED_LIKE = new Set(['CANCELLED', 'STALE']);
const FAILURE_ORDER = ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'ERROR'];
/** Lower is shown first: FAILURE, TIMED_OUT, STARTUP_FAILURE, ACTION_REQUIRED, ERROR, anything else, then CANCELLED / STALE. */
export const failureRank = (conclusion: string): number => (CANCELLED_LIKE.has(conclusion) ? 99 : FAILURE_ORDER.includes(conclusion) ? FAILURE_ORDER.indexOf(conclusion) : FAILURE_ORDER.length);

export function checksOf(pr: Json) {
  const roll = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const failing: string[] = [];
  let passed = 0, failed = 0, pending = 0, queued = 0;
  let queuedSince: string | null = null; // the oldest start time among the check runs GitHub still has queued (not yet picked up by a runner)
  const bad: { name: string; conclusion: string }[] = [];
  for (const n of roll?.contexts?.nodes ?? []) {
    if (n.__typename === 'CheckRun') {
      if (n.status !== 'COMPLETED') {
        pending++;
        if (n.status === 'QUEUED' || n.status === 'WAITING' || n.status === 'PENDING') { queued++; if (n.startedAt && (!queuedSince || n.startedAt < queuedSince)) queuedSince = String(n.startedAt); }
      }
      else if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(n.conclusion)) passed++;
      else { failed++; bad.push({ name: String(n.name), conclusion: String(n.conclusion ?? '') }); }
    } else if (n.__typename === 'StatusContext') {
      if (n.state === 'SUCCESS') passed++;
      else if (n.state === 'PENDING' || n.state === 'EXPECTED') pending++;
      else { failed++; bad.push({ name: String(n.context), conclusion: String(n.state ?? 'FAILURE') }); }
    }
  }
  // Real failures first. A fail-fast CANCELLED sibling is not a failure once a real one exists: it is left out of the list and the count
  // (rows-backend#2025 showed "Flaky Test Check (Run 1) failing" for a cancelled run while Run 5 had actually failed). Cancelled alone still shows.
  const real = bad.filter((b) => !CANCELLED_LIKE.has(b.conclusion));
  const shown = real.length ? real : bad;
  if (real.length) failed -= bad.length - real.length;
  failing.push(...shown.sort((a, b) => failureRank(a.conclusion) - failureRank(b.conclusion)).map((b) => b.name));
  const s = roll?.state as string | undefined;
  const ci = !roll ? 'none' : s === 'SUCCESS' ? 'passing' : s === 'FAILURE' || s === 'ERROR' ? 'failing' : 'pending';
  return { ci, checks: { passed, failed, pending, queued, queued_since: queuedSince, failing: failing.slice(0, 8) } };
}

/** Review threads still open, with their first comment: what someone left for the PR author to address. */
function unresolvedOf(pr: Json) {
  const open = (pr.reviewThreads?.nodes ?? []).filter((t: Json) => !t.isResolved);
  const list = open.slice(0, 10).map((t: Json) => {
    const c = t.comments?.nodes?.[0] ?? {};
    return { id: t.id ?? '', author: c.author?.login ?? 'unknown', path: c.path ?? '', body: String(c.body ?? '').slice(0, THREAD_BODY_MAX), url: c.url ?? '' };
  });
  return { count: open.length, list };
}

const MAX_THREADS = 40;

/** The comment threads other people started (Eric's own are skipped): who, the gist, and our reply when the last comment is by `me` (bots post as him). */
function threadsOf(pr: Json, me: string) {
  const out: Json[] = [];
  for (const t of pr.reviewThreads?.nodes ?? []) {
    const first = t.comments?.nodes?.[0];
    if (!first || first.author?.login === me) continue;
    const last = t.last?.nodes?.[0];
    const replied = last && last.author?.login === me && (t.comments?.totalCount ?? 1) > 1;
    out.push({
      id: t.id ?? '', author: first.author?.login ?? 'unknown', path: first.path ?? '', url: first.url ?? '', at: first.createdAt ?? '', gist: gist(first.body), resolved: !!t.isResolved,
      reply: replied ? { gist: gist(last.body), at: last.createdAt ?? '', url: last.url ?? '' } : null,
    });
    if (out.length >= MAX_THREADS) break;
  }
  return out;
}

/** Who asked for changes and what (the review text, else their first open comment). */
function changeRequestsOf(pr: Json) {
  return (pr.latestReviews?.nodes ?? []).filter((r: Json) => r.state === 'CHANGES_REQUESTED' && r.author?.login).map((r: Json) => {
    const open = (pr.reviewThreads?.nodes ?? []).find((t: Json) => !t.isResolved && t.comments?.nodes?.[0]?.author?.login === r.author.login)?.comments?.nodes?.[0];
    const text = gist(r.body) || gist(open?.body);
    return { by: r.author.login, gist: text, url: (gist(r.body) ? r.url : open?.url) || r.url || undefined, at: r.submittedAt ?? undefined };
  });
}

export function normalizePr(pr: Json, me: string): Json {
  const { ci, checks } = checksOf(pr);
  const threads = pr.reviewThreads?.nodes ?? [];
  const threadComments = threads.reduce((n: number, t: Json) => n + (t.comments?.totalCount ?? 0), 0);
  const unresolved = unresolvedOf(pr);
  const state = pr.isDraft ? 'draft' : pr.reviewDecision === 'CHANGES_REQUESTED' ? 'changes requested' : pr.reviewDecision === 'APPROVED' ? 'approved' : 'ready';
  const requested = (pr.reviewRequests?.nodes ?? []).some((r: Json) => r.requestedReviewer?.login === me);
  const mineReview = (pr.latestReviews?.nodes ?? []).find((r: Json) => r.author?.login === me);
  const who = requested ? 'Your review requested' : mineReview ? `You ${String(mineReview.state).toLowerCase().replace(/_/g, ' ')}` : 'Involves you';
  const mine = mineReview && mineReview.state !== 'DISMISSED' ? mineReview : null;
  const headOid = pr.headRefOid ?? pr.commits?.nodes?.[0]?.commit?.oid ?? null;
  const my_review = mine
    ? { state: mine.state ?? null, submitted_at: mine.submittedAt ?? null, commit_oid: mine.commit?.oid ?? null, stale: !!(headOid && mine.commit?.oid && headOid !== mine.commit.oid) }
    : { state: null, submitted_at: null, commit_oid: null, stale: false };
  const other_requested = (pr.reviewRequests?.nodes ?? [])
    .map((r: Json) => r.requestedReviewer?.login ?? r.requestedReviewer?.name)
    .filter((n: unknown): n is string => !!n && n !== me);
  return {
    repo: pr.repository?.name ?? '', repo_full: pr.repository?.nameWithOwner ?? '', number: pr.number, title: pr.title, link: pr.url,
    author: pr.author?.login ?? 'unknown', who, state, ci, checks, my_review, other_requested,
    reviews: pr.reviews?.totalCount ?? 0,
    review_decision: pr.reviewDecision ?? null,
    labels: (pr.labels?.nodes ?? []).map((l: Json) => ({ name: l.name, color: l.color })),
    comments: (pr.comments?.totalCount ?? 0) + threadComments,
    additions: pr.additions ?? 0, deletions: pr.deletions ?? 0, files: pr.changedFiles ?? 0,
    unresolved_count: unresolved.count, unresolved: unresolved.list,
    head_sha: pr.headRefOid ?? null,
    /** When the head commit was made (GitHub's committedDate of the last commit): a push after a note was written. */
    head_committed_at: pr.commits?.nodes?.[0]?.commit?.committedDate ?? null,
    approved_by: (pr.latestReviews?.nodes ?? []).filter((r: Json) => r.state === 'APPROVED' && r.author?.login).map((r: Json) => r.author.login),
    change_requests: changeRequestsOf(pr),
    threads: threadsOf(pr, me),
    changes_requested_by: (pr.latestReviews?.nodes ?? []).filter((r: Json) => r.state === 'CHANGES_REQUESTED' && r.author?.login).map((r: Json) => r.author.login),
    branch: pr.headRefName ?? '', base: pr.baseRefName ?? '', mergeable: pr.mergeable ?? null,
    body: String(pr.body ?? '').slice(0, BODY_MAX),
    created_at: pr.createdAt, updated_at: pr.updatedAt,
  };
}

const byUpdated = (a: Json, b: Json) => String(b.updated_at).localeCompare(String(a.updated_at));

async function searchPage(gh: Gh, q: string, after: string | null): Promise<Json> {
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return JSON.parse(await gh(['api', 'graphql', '-f', `query=${GH_QUERY}`, '-f', `q=${q}`, ...(after ? ['-f', `after=${after}`] : [])])).data?.search ?? {};
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

async function searchPrs(gh: Gh, q: string, me: string): Promise<Json[]> {
  const nodes: Json[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const s = await searchPage(gh, q, after);
    nodes.push(...(s.nodes ?? []));
    if (!s.pageInfo?.hasNextPage || !s.pageInfo.endCursor) break;
    after = String(s.pageInfo.endCursor);
  }
  const seen = new Set<number>();
  return nodes.filter((n: Json) => n?.number && !seen.has(n.number) && seen.add(n.number)).map((n: Json) => normalizePr(n, me)).sort(byUpdated);
}

// A PR QA drafted a review for gets a row on Others' PRs even when GitHub does not ask for Eric's review and he is
// not otherwise involved. Membership comes from the stored drafts (board.reviews), never from a card.
export const QA_DRAFTED_WHO = 'Not requested, QA drafted';

const PR_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { state ${PR_FIELDS} } }
}`;

const MERGED_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { state mergedAt } }
}`;

/** PR signals for the ticket ledger, for each of Eric's PRs that names a ticket in its title or branch. Every event has a key, so reading the
 *  same state again writes nothing: pr.opened (GitHub's created_at), pr.commit (a new head sha since the last read), checks.failed / checks.passed
 *  (the first time a head sha is seen in that state) and pr.merged (a PR that left the open list and GitHub says merged). */
async function prEvents(db: DatabaseSync, gh: Gh, prev: Json[], mine: Json[], at: string): Promise<void> {
  const before = new Map(prev.map((p) => [p.link, p]));
  for (const p of mine) {
    const ticket = ticketsIn(p.title, p.branch);
    const detail = { pr: `${p.repo}#${p.number}`, link: p.link, sha: p.head_sha };
    const was = before.get(p.link)?.head_sha;
    recordEvent(db, { ticket, kind: 'pr.opened', at: p.created_at ?? at, detail, source_key: `pr:${p.link}:opened` });
    if (was && p.head_sha && was !== p.head_sha) recordEvent(db, { ticket, kind: 'pr.commit', at, detail, source_key: `pr:${p.link}:commit:${p.head_sha}` });
    if (p.ci === 'failing' || p.ci === 'passing') recordEvent(db, { ticket, kind: p.ci === 'failing' ? 'checks.failed' : 'checks.passed', at, detail: { ...detail, failing: (p.checks?.failing ?? []).slice(0, 5) }, source_key: `pr:${p.link}:checks:${p.head_sha}:${p.ci}` });
  }
  const open = new Set(mine.map((p) => p.link));
  for (const p of prev.filter((x) => !open.has(x.link) && ticketsIn(x.title, x.branch).length)) {
    try {
      const pr = JSON.parse(await gh(['api', 'graphql', '-f', `query=${MERGED_QUERY}`, '-f', `owner=${String(p.repo_full ?? '').split('/')[0] || 'ROWSHR'}`, '-f', `name=${p.repo}`, '-F', `number=${p.number}`])).data?.repository?.pullRequest;
      if (pr?.state === 'MERGED') recordEvent(db, { ticket: ticketsIn(p.title, p.branch), kind: 'pr.merged', at: pr.mergedAt ?? at, detail: { pr: `${p.repo}#${p.number}`, link: p.link }, source_key: `pr:${p.link}:merged` });
    } catch (e) {
      console.error(`merged check ${p.repo}#${p.number}: ${errText(e)}`);
      void reportFailure(db, { kind: 'feed', ref: `merged-check ${p.repo}#${p.number}`, error: e });
    }
  }
}

const repoName = (r: unknown) => String(r ?? '').replace(/^ROWSHR\//i, '');
const comments = (d: Json): Json[] => (Array.isArray(d.comments) ? d.comments : []);
/** A finding is still open (not posted or skipped): the PR stays listed while QA works. */
const hasOpen = (d: Json) => comments(d).some((c) => c?.status !== 'posted' && c?.status !== 'skipped');
/** A finding is truly on Eric's turn: the one rule (src/card-lifecycle.ts). */
const hasTurn = (d: Json) => comments(d).some(findingOnEricsTurn);

/** The stored QA drafts (board.reviews), [] when there are none. */
export function boardReviews(db: DatabaseSync): Json[] {
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  let reviews: unknown = [];
  try { reviews = row ? hydrateRows(JSON.parse(row.json))?.reviews : []; } catch { reviews = []; }
  return Array.isArray(reviews) ? (reviews as Json[]).filter((d) => d && typeof d === 'object') : [];
}

/** "rows-backend/2004" for every ROWSHR draft with a finding still pending and the review not marked done. */
export function draftedPrKeys(db: DatabaseSync): { repo: string; number: number }[] {
  const out: { repo: string; number: number }[] = [];
  for (const d of boardReviews(db)) {
    const repo = repoName(d.repo);
    if (d.done === true || !/^[\w.-]+$/.test(repo) || !Number.isInteger(d.pr) || d.pr < 1 || !hasOpen(d)) continue;
    if (!out.some((k) => k.repo === repo && k.number === d.pr)) out.push({ repo, number: d.pr });
  }
  return out;
}

/** One ROWSHR PR by number, normalized like the search rows; null when it is closed, merged, gone or by Eric. */
async function fetchPr(gh: Gh, repo: string, number: number, me: string): Promise<Json | null> {
  const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=${PR_QUERY}`, '-f', 'owner=ROWSHR', '-f', `name=${repo}`, '-F', `number=${number}`]));
  const pr = out.data?.repository?.pullRequest;
  if (!pr?.number || pr.state !== 'OPEN' || pr.author?.login === me) return null;
  const row = normalizePr(pr, me);
  // Keep what GitHub says when it asks for Eric's review or he reviewed; label it only when nothing else ties him to it.
  return row.who === 'Involves you' ? { ...row, who: QA_DRAFTED_WHO, qa_drafted: true } : row;
}

// What the status model needs beyond the search row: Eric's full review history, every comment and thread, the commit
// timeline (with parent counts, to tell a base merge from real work) and the review requests. One query per Others' PR.
const STATUS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { state mergeStateStatus reviewDecision headRefOid
    reviews(last: 60) { nodes { state submittedAt author { login } commit { oid } } }
    comments(last: 40) { nodes { author { login } createdAt } }
    reviewThreads(first: 60) { nodes { isResolved comments(last: 20) { nodes { author { login } createdAt } } } }
    timelineItems(last: 80, itemTypes: [REVIEW_REQUESTED_EVENT, PULL_REQUEST_COMMIT]) { nodes { __typename
      ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } }
      ... on PullRequestCommit { commit { oid committedDate parents(first: 3) { totalCount } messageHeadline } } } }
  } }
}`;
const STATUS_CONCURRENCY = 6;
const QA_REPOS = new Set(['rows-backend']);

/** QA's recorded reviews of a PR, one per head sha (newest recorded_at, with its verdict); undefined when the telemetry store is off or unreadable. */
export const qaRecordsIfKnown = (repoFull: string, pr: number) => withTelemetryDb((t) =>
  t.prepare('SELECT sha, verdict, MAX(recorded_at) AS at FROM qa_reviews WHERE repo = ? AND pr = ? GROUP BY sha').all(repoFull, pr) as { sha: string; verdict: string | null; at: string }[]);
export const qaRecordsOf = (repoFull: string, pr: number) => qaRecordsIfKnown(repoFull, pr) ?? [];

/** The inputs of classifyPr for one Others' PR: the row, GitHub's detail and what the board knows of QA. */
export function statusFacts(row: Json, pr: Json, me: string, qa: { drafts: Json[]; ledger: { last_sha: string; skipped: number } | undefined; records: { sha: string; at: string }[] }): PrFacts {
  const at = (n: Json) => ({ author: n.author?.login as string | undefined, createdAt: String(n.createdAt ?? '') });
  const head = String(pr.headRefOid ?? row.head_sha ?? '');
  const drafts = qa.drafts.filter((d) => repoName(d.repo) === row.repo && d.pr === row.number);
  return {
    me, author: row.author, qaCovers: QA_REPOS.has(row.repo),
    state: pr.state ?? 'OPEN', isDraft: row.state === 'draft', mergeable: row.mergeable, mergeState: pr.mergeStateStatus ?? null,
    reviewDecision: pr.reviewDecision ?? row.review_decision ?? null, ci: row.ci,
    otherRequested: row.other_requested ?? [], changesRequestedBy: row.changes_requested_by ?? [], head,
    reviews: (pr.reviews?.nodes ?? []).map((r: Json) => ({ state: r.state, submittedAt: String(r.submittedAt ?? ''), author: r.author?.login, commitOid: r.commit?.oid })),
    comments: (pr.comments?.nodes ?? []).map(at),
    threads: (pr.reviewThreads?.nodes ?? []).map((t: Json) => ({ isResolved: !!t.isResolved, comments: (t.comments?.nodes ?? []).map(at) })),
    commits: (pr.timelineItems?.nodes ?? []).filter((n: Json) => n.__typename === 'PullRequestCommit').map((n: Json) => ({
      oid: n.commit.oid, committedDate: String(n.commit.committedDate ?? ''), parents: n.commit.parents?.totalCount ?? 1, headline: String(n.commit.messageHeadline ?? ''),
    })),
    requests: (pr.timelineItems?.nodes ?? []).filter((n: Json) => n.__typename === 'ReviewRequestedEvent').map((n: Json) => ({ createdAt: String(n.createdAt ?? ''), reviewer: n.requestedReviewer?.login })),
    qa: {
      draftPending: drafts.some((d) => d.done !== true && hasTurn(d)),
      handed: !!qa.ledger && qa.ledger.last_sha === head && !qa.ledger.skipped,
      records: qa.records,
      draftVerdicts: drafts.map((d) => String(d.verdict ?? '')),
    },
  };
}

/** Add pr_status to each Others' row. A PR whose detail fails to load keeps the status from the last good feed. */
async function withStatus(gh: Gh, db: DatabaseSync, deps: FeedDeps, rows: Json[], me: string, prev: Json[]): Promise<Json[]> {
  const drafts = boardReviews(db);
  const ledgerOf = db.prepare('SELECT last_sha, skipped FROM review_push_seen WHERE repo = ? AND pr = ?');
  const out: Json[] = [];
  for (let i = 0; i < rows.length; i += STATUS_CONCURRENCY) {
    out.push(...await Promise.all(rows.slice(i, i + STATUS_CONCURRENCY).map(async (row): Promise<Json> => {
      try {
        const res = JSON.parse(await gh(['api', 'graphql', '-f', `query=${STATUS_QUERY}`, '-f', `owner=${String(row.repo_full).split('/')[0] || 'ROWSHR'}`, '-f', `name=${row.repo}`, '-F', `number=${row.number}`]));
        const pr = res.data?.repository?.pullRequest;
        if (!pr) throw new Error('no pull request in the answer');
        const ledger = ledgerOf.get(row.repo_full, row.number) as { last_sha: string; skipped: number } | undefined;
        const records = (deps.qaRecords ?? qaRecordsOf)(row.repo_full, row.number);
        return { ...row, pr_status: classifyPr(statusFacts(row, pr, me, { drafts, ledger, records })) satisfies PrStatus };
      } catch (e) {
        console.error(`PR status ${row.repo}#${row.number}: ${errText(e)}`);
        void reportFailure(db, { kind: 'feed', ref: `pr-status ${row.repo}#${row.number}`, error: e });
        const old = prev.find((p) => p.repo === row.repo && p.number === row.number)?.pr_status;
        return old ? { ...row, pr_status: old } : row;
      }
    })));
  }
  return out;
}

// The rows-backend "Review gate" comment (github-actions, edited in place) of each of Eric's open PRs, parsed by src/review-gate.ts.
// The gate is one of the first issue comments on a PR (it is created by the first push), so the first 50 are enough.
const GATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { comments(first: 50) { nodes { author { login } body } } } }
}`;
const GATE_CONCURRENCY = 6;

/** Add `gate` to each of Eric's rows. A draft has no gate (shown as dashes). A PR whose comments fail to load keeps the gate from the last good feed. */
async function withGate(gh: Gh, db: DatabaseSync, rows: Json[], prev: Json[]): Promise<Json[]> {
  const out: Json[] = [];
  for (let i = 0; i < rows.length; i += GATE_CONCURRENCY) {
    out.push(...await Promise.all(rows.slice(i, i + GATE_CONCURRENCY).map(async (row): Promise<Json> => {
      if (row.state === 'draft') return row;
      try {
        const res = JSON.parse(await gh(['api', 'graphql', '-f', `query=${GATE_QUERY}`, '-f', `owner=${String(row.repo_full).split('/')[0] || 'ROWSHR'}`, '-f', `name=${row.repo}`, '-F', `number=${row.number}`]));
        const gate = gateOf(res.data?.repository?.pullRequest?.comments?.nodes ?? []);
        return gate ? { ...row, gate: withStale(gate, row.head_sha) } : row;
      } catch (e) {
        console.error(`review gate ${row.repo}#${row.number}: ${errText(e)}`);
        void reportFailure(db, { kind: 'feed', ref: `review-gate ${row.repo}#${row.number}`, error: e });
        const old = prev.find((p) => p.link === row.link)?.gate;
        return old ? { ...row, gate: withStale(old, row.head_sha) } : row;
      }
    })));
  }
  return out;
}

async function fetchGithub(gh: Gh, db: DatabaseSync, deps: FeedDeps, prev: Json[], prevMine: Json[], drafted: { repo: string; number: number }[] = []) {
  const me = (await gh(['api', 'user', '--jq', '.login'])).trim();
  if (!me) throw new Error('gh is not signed in');
  const [mine, others] = await Promise.all([
    searchPrs(gh, `org:ROWSHR is:pr is:open archived:false author:${me}`, me),
    searchPrs(gh, `org:ROWSHR is:pr is:open archived:false involves:${me} -author:${me}`, me),
  ]);
  const have = new Set([...mine, ...others].map((p) => `${p.repo}/${p.number}`));
  const missing = drafted.filter((k) => !have.has(`${k.repo}/${k.number}`));
  // One PR failing to load drops only that row; the rest of the feed stays good.
  const extra = await Promise.all(missing.map((k) => fetchPr(gh, k.repo, k.number, me).catch((e) => (console.error(`drafted PR ${k.repo}#${k.number}: ${errText(e)}`), null))));
  return { login: me, mine: await withGate(gh, db, mine, prevMine), others: await withStatus(gh, db, deps, [...others, ...extra.filter((p): p is Json => p !== null)], me, prev) };
}

const LINEAR_QUERY = `{
  issues(first: 100, orderBy: updatedAt, filter: { assignee: { isMe: { eq: true } }, state: { type: { nin: ["completed", "canceled"] } } }) {
    nodes { identifier title url priority priorityLabel dueDate updatedAt estimate
      state { name type color } project { name } team { key }
      labels(first: 8) { nodes { name color } }
      attachments(first: 8) { nodes { url sourceType } } }
  }
}`;

// Work in progress first, then review, then not started, then backlog.
const STATE_ORDER: Record<string, number> = { started: 0, unstarted: 1, triage: 2, backlog: 3 };

export function normalizeTicket(i: Json): Json {
  return {
    id: i.identifier, title: i.title, link: i.url, status: i.state?.name ?? 'Unknown', status_type: i.state?.type ?? '',
    status_color: i.state?.color ?? null,
    priority: i.priority ?? 0, priority_label: i.priority ? i.priorityLabel : '',
    project: i.project?.name ?? '', due: i.dueDate ?? null, estimate: i.estimate ?? null,
    labels: (i.labels?.nodes ?? []).map((l: Json) => ({ name: l.name, color: l.color })),
    prs: (i.attachments?.nodes ?? []).filter((a: Json) => /github\.com\/.+\/pull\/\d+/.test(String(a.url))).map((a: Json) => String(a.url)),
    updated_at: i.updatedAt,
  };
}

async function fetchLinear(linear: LinearFetch, key: string) {
  const data = await linear(LINEAR_QUERY, key);
  const tickets = (data?.issues?.nodes ?? []).map(normalizeTicket);
  const rank = (t: Json) => (/review/i.test(t.status) ? 0.5 : STATE_ORDER[t.status_type] ?? 4);
  return tickets.sort((a: Json, b: Json) => rank(a) - rank(b) || (a.priority || 5) - (b.priority || 5) || byUpdated(a, b));
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/** Fetch both sources and store the result. A source that fails keeps its last good items and records the error. */
export async function refreshFeed(db: DatabaseSync, deps: FeedDeps = {}): Promise<Json> {
  const startedAt = Date.now();
  const now = (deps.now ?? (() => new Date()))();
  const prev = readFeed(db) ?? {};
  const feed: Json = {
    tickets: prev.tickets ?? [], mine: prev.mine ?? [], others: prev.others ?? [],
    github: { ok: false, login: prev.github?.login ?? null, error: null, last_ok: prev.github?.last_ok ?? null },
    linear: { ok: false, configured: false, error: null, last_ok: prev.linear?.last_ok ?? null },
  };
  const iso = now.toISOString();
  try {
    const g = await fetchGithub(deps.gh ?? ghExec, db, deps, prev.others ?? [], prev.mine ?? [], draftedPrKeys(db));
    feed.mine = g.mine; feed.others = g.others;
    await prEvents(db, deps.gh ?? ghExec, prev.mine ?? [], g.mine, now.toISOString());
    feed.github = { ok: true, login: g.login, error: null, last_ok: iso };
  } catch (e) {
    feed.github.error = errText(e);
    void reportFailure(db, { kind: 'feed', ref: 'github', error: e });
  }
  // Linear is off while My tickets is hidden. The fetch, normalizeTicket and LINEAR_QUERY stay so this is one flag to turn back on.
  if (!(deps.linearEnabled ?? LINEAR_FEED_ENABLED)) {
    feed.tickets = [];
    feed.linear = { ok: false, configured: false, enabled: false, error: null, last_ok: null };
  } else {
    const key = deps.linearKey ?? process.env.LINEAR_API_KEY?.trim() ?? '';
    if (!key) {
      feed.linear = { ok: false, configured: false, enabled: true, error: 'LINEAR_API_KEY is not set in the board .env', last_ok: null };
      feed.tickets = [];
    } else {
      feed.linear.configured = true;
      feed.linear.enabled = true;
      try {
        feed.tickets = await fetchLinear(deps.linear ?? linearExec, key);
        feed.linear = { ok: true, configured: true, enabled: true, error: null, last_ok: iso };
      } catch (e) {
        feed.linear.error = errText(e);
        void reportFailure(db, { kind: 'feed', ref: 'linear', error: e });
      }
    }
  }
  db.prepare('INSERT INTO ui_feed (key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
    .run('feed', JSON.stringify(feed), iso);
  feedTransitions(prev, feed, iso, Date.now() - startedAt, feed.github.ok);
  // Cards hidden only because merge-only commits moved their stamp come back (stored carry, src/merge-only-carry.ts). Imported lazily: that
  // module writes through src/raise-core.ts, and the feed module stays out of raise-core's static import graph (no cycle).
  try { (await import('./merge-only-carry.ts')).carryMergeOnlyCards(db, { now, source: 'feed' }); }
  catch (e) { void reportFailure(db, { kind: 'feed', ref: 'merge-only-carry', error: e }); }
  return feed;
}

export function readFeed(db: DatabaseSync): Json | null {
  const row = db.prepare("SELECT json, updated_at FROM ui_feed WHERE key = 'feed'").get() as { json: string; updated_at: string } | undefined;
  if (!row) return null;
  try {
    return { ...JSON.parse(row.json), fetched_at: row.updated_at };
  } catch {
    return null;
  }
}

/** Start the timer. Overlapping runs are skipped; the first run starts at once. Returns a stop function. */
export function startFeedTimer(db: DatabaseSync, deps: FeedDeps = {}, everyMs = FEED_INTERVAL_MS, draftCheckMs = DRAFT_CHECK_MS): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await withCycle('feed', `feed:${randomUUID()}`, () => refreshFeed(db, deps));
    } catch (e) {
      console.error(`feed refresh failed: ${errText(e)}`);
      void reportFailure(db, { kind: 'feed', ref: 'refresh', error: e });
    } finally {
      running = false;
    }
  };
  void tick();
  const t = setInterval(tick, everyMs);
  t.unref?.();
  // A new QA draft on a PR the last fetch did not cover gets its row within seconds, not at the next two-minute run.
  let seen = draftSig(db);
  const w = setInterval(() => {
    const sig = draftSig(db);
    if (sig === seen) return;
    seen = sig;
    void tick();
  }, draftCheckMs);
  w.unref?.();
  return () => { clearInterval(t); clearInterval(w); };
}

const draftSig = (db: DatabaseSync) => draftedPrKeys(db).map((k) => `${k.repo}/${k.number}`).sort().join(',');
