import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { lifecycle } from './telemetry-flow.ts';
import { fileURLToPath } from 'node:url';
import type { DeliverOpts } from './deliver.ts';
import { etTime, forgetWakeState, makeBotSend, NOTICE_TAIL, SHA_FREE_KINDS, wakeBot, wakeSubject, withWake, type WakeEntry } from './bot-wake.ts';
import { blockerCardFor, blockerCardLine, blockerPlaceholderId, closeBlockerPlaceholder, supersedeOlderBlockerPlaceholders, commentCovered, commentIdOf, commentKey, closeCommentPlaceholder, ensureBlockerPlaceholder, ensurePlaceholder, firstFindingCard, repeatFindingRef, namesComment, placeholderIdFor } from './pr-comment-card.ts';
import { commentHasProof, commentProofAfter, endTarget, type WakeTargetRow } from './rewake.ts';
import { recordCompletion } from './completion.ts';
import { tx } from './board.ts';
import { postNotice } from './notices.ts';
import { loadAttentionConfig, loadDbPath } from './config.ts';
import { migratePrWatch, open } from './db.ts';
import { prDataAsync } from '../bin/gh-enrich.mjs';
import { prWatchFound, wakeEvent, wakesAboutToClose } from './telemetry-board.ts';
import { errText, getLastRateRemaining, ghProbe, ghRun, ghWrite, retryTransientRead, startAdaptivePoller, startPoller, TRANSIENT_NET } from './gh.ts';
import { reportFailure } from './failure-hook.ts';
import { AUTHOR, TAKEN_OVER_AUTHORS, TAKEN_OVER_REPO } from './pr-authors.ts';
import { BLOCKER_KINDS, FYI_BLOCKERS, GATE_STALE_NOTE, githubBlockers, readySetupRecent, isBlockerKind, stuckDraftOf, type BlockerKind } from './pr-blockers.ts';
import { checkItemKey, checkNameFromKey, itemKey as makeItemKey, unprovableKeys } from './item-keys.ts';
import { checksRunning, CI_HOLD_CAP_MS, contextsOf, failedAtHead, isPassed } from './ci-checks.ts';
import { flushDeferredDispatches, openCiWake, reconcilePrWork, workDue, type Due, type PrWorkDeps } from './work-ledger.ts';
import { DEFAULT_BRANCHES } from './my-pr-status.ts';
import { qaRecordsOf } from './feed.ts';
import { autoPassMergeOnly } from './merge-pass.ts';
import { closeStaleReadyCards } from './ready-upkeep.ts';
import { draftHeld } from './pr-blockers.ts';
import { handsOffReason, isNotReady, noteNotReady } from './not-ready.ts';
import { cancelNotDevTests, withBoardCancels } from './not-dev-ci.ts';
import { rerequestChangesReviewers } from './rereview.ts';
import type { ThreadGh } from './review-threads.ts';
import { checkDiagnosisNote } from './ci-diagnosis.ts';
import { reviewerStateOf, suppressedByThreadWait, type ReviewLike } from './thread-wait.ts';
import { noteSuppressed } from './wake-actionable.ts';
import { reconcileThreads } from './thread-reconcile.ts';
export { checksRunning };

/** The PR's GraphQL reviews as reviewerStateOf reads them. */
const reviewsOf = (pr: Json): ReviewLike[] => (pr?.reviews?.nodes ?? []).map((r: Json) => ({ author: r?.author?.login ?? null, state: r?.state ?? null, at: r?.submittedAt ?? null }));

// The ONE detector-to-queue path for PR problems on Eric's open PRs (drafts included): changes requested, comments, failing checks. pr_watch_seen is the
// queue (identity = comment/review URL id, or `${headSha}:${checkName}`), and only this file's dispatch (wakeBot in runPrWatch) wakes Engineer about them
// (src/attention.ts was retired). A card gets raised without anyone asking.
// - Reads only: one gh search lists his open PRs, then bin/gh-enrich.mjs makes one read-only GraphQL call per PR (prDataAsync: the same query as prData, without blocking the server).
// - One write, on Eric's own PRs only: a reviewer who requested changes is re-requested once their threads are resolved and CI is green (src/rereview.ts).
//   Nothing here posts, labels, resolves or reruns anything on GitHub.
// - An event is a review comment (any thread comment), a review (with a body, or approved / changes requested) or a failed
//   or errored check on the latest commit (one per head SHA and check name). Events by Eric's own account (and AB_PRWATCH_IGNORE, comma list) are skipped.
// - PR issue comments (the conversation tab) count too, as kind issue_comment, unless an automation bot wrote them (isIssueBot; Bugbot's own review comments are not affected).
// - Bugbot (login cursor / cursor[bot]) is held to a stricter rule: the first comment of every unresolved thread it opened is sent once,
//   even when it was already there on the first pass. A Bugbot thread that was only marked seeded goes back to pending on any later pass
//   while it is still unresolved and nobody but Bugbot has replied in it; once sent it is never sent again.
// - Every event is stored once in pr_watch_seen. The first pass marks what is already there as seeded (not sent), so a brand-new board stays quiet,
//   except the Bugbot threads above. delivery says 'seeded' or 'sent'. On later passes a seeded or sent comment/review that still has no covering
//   card (and is not a no-action approval) is reopened, carded and woken: the first-pass seed buried real human comments, and a 'sent' row from
//   before placeholder cards existed never got one. A card that already names the comment (including one Engineer raised) is left alone.
// - One wake carries every pending PR, grouped per PR, with file:line, the comment link, or the check name and run link, as structured `prs`
//   and as plain `text` (one line per item). It goes to Engineer's own webhook (never Grok Bot's) and is logged in
//   `wakes` (task pr-watch) like dev-merge does. An event already carried by a still-open wake (sent in the last ABSORB_MS) is absorbed: it stays pending and rides
//   in the next wake (same pr:kind:ext_id; a comment or review also waits behind another of its kind on that PR). A failed check or merge blocker that wake did not carry is never absorbed, even on the same PR. Every other pending event goes out at once, in its own wake. When that window ends the old wake is closed, but only
//   after checking wake_targets: still-waiting act items get outcome 'pass_through' (rewake.ts keeps following them); proved items get 'real_work';
//   a wake with no act targets gets 'nothing'. A failed send leaves events pending for the next pass.
//   Every attempt, ok or not, is also a row in bot_wake_log. An accepted wake is also a wake target per PR: src/rewake.ts wakes Engineer again if nothing from it lands on the board.
// - It is an act wake (src/bot-wake.ts): each comment, review and failed check is its own item and wake target (`prc:<repo>/<pr>:<comment id>`, a review is `r<id>`),
//   with the PR head SHA at the wake. settleProof proves a comment only from a later thread reply by Eric's account (the bots post as aribennett1) or from board
//   proof for that comment; a failed check only when that same check is passing. A new commit is never itself completion (it only gives this pass fresh data).
//   src/rewake.ts sends an item still without proof after its wait to a card for Eric (no re-wakes); src/bot-wake.ts never re-sends an item with nothing new.
// - A comment or review that needs action (not an approval) and has a body also gets a placeholder card owned by Engineer, created in the same pass
//   (engineer-prc-<pr>-<comment id>, src/pr-comment-card.ts); the item line tells Engineer to re-raise that id. A review summary that needs nothing
//   (summaryNotNeeded: APPROVED, or an empty or header-only body such as Cally's "Changes requested at <sha>" or Bugbot's wrapper) is closed by the
//   board itself as not_needed (delivery 'summary_not_needed'): no wake, no FYI row, no placeholder (Eric, Dec 30 2026). Each pass also unions a paginated REST list of review comments, reviews and
//   issue comments (deps.listAllComments / ghAllComments) so a GraphQL page limit or a poller gap cannot drop a comment.
// - Uncovered human comments: a review comment or PR comment by a person (not Bugbot, not a review summary) that is stored as sent or seeded, is unresolved, has no later reply
//   by Eric's account or an ignored one and no `ab say` naming it, and has no OPEN Home card naming it (a handling placeholder, a closed, answered or archived card does not count)
//   goes back to pending, gets a placeholder (a new `-2`, `-3` id when the old one is dead) and wakes Engineer again, at most once an hour. One rule: commentCovered (src/pr-comment-card.ts).
//   A real card raised for the comment supersedes the leftover placeholder (src/raise-core.ts). Failed checks and approvals are never reopened.
// - Unresolved review threads (GB-327): each pass also compares the PR's unresolved threads whose last comment is a reviewer's (Bugbot included) with the
//   board's open cards (src/thread-reconcile.ts). An uncovered one, past the hour the wake path has it, goes on Eric's Home: its handling placeholder is
//   reopened as a question card, or a card is written when none is open. No wake. A Bugbot repeat is tied to its first card only while that card is open.
// - Each pass also reads the PR's review comments, reviews and issue comments through the paginated REST API (read-only) and adds what GraphQL's page limits dropped; a failed REST read is logged and skipped.
// - The first time a check is seen failing, Eric also gets a board notification (one per PR per poll, Grok Bot) in the same transaction as its pr_watch_seen row,
//   so it never repeats and does not depend on the wake being sent, absorbed or failing. Seeded backlog and --dry-run post nothing.
// - FYI rows (base-behind blockers; approvals no longer get here, summaryNotNeeded closes them) never wake alone: they ride an act wake as `fyi` groups plus an "FYI (no action required)" block in `text`, with no item, placeholder or tracking,
//   and are marked sent with it. With only FYI rows pending nothing is sent and they wait for the next act wake.
// - A cheap change gate (makePrGate) probes each PR's pulls / check-runs / status endpoints with ETags (a 304 costs no rate limit); a PR with no change
//   is not read at all, except for a full read every FULL_READ_EVERY_MS. The first (seeding) pass, an injected prData and any probe failure read in full.
// - Every pass stores pr_watch_meta 'last_sync' (shown on the board). The timer is adaptive (nextPrWatchDelay): about a minute with active work, 3 minutes idle, 5 when GitHub's rate limit is low.
// - Merge blockers (GB-175, Dec 7 2026): besides comments, reviews and failed checks, each pass turns the PR's merge blockers into events, one per blocker per head SHA
//   (src/pr-blockers.ts): merge conflicts, missing review-gate approvals, resolved review threads with no fix or reply, and a stuck draft. Each act blocker and each
//   failed check gets a placeholder card (engineer-prc-<pr>-blk-...), named in the item line. Being behind the base branch is FYI only: nobody merges the base in just because a PR is behind (Eric, Dec 18 2026),
//   so it rides an act wake and never wakes alone. When a blocker is gone on a PR read in full, its pending row is cancelled, its waiting wake
//   target is closed and its untouched placeholder is closed (clearGoneBlockers).
// - Taken-over PRs: open rows-backend PRs by zachflower are watched like Eric's. The first time one is read, its old comments and reviews are seeded as backlog,
//   but its current failed checks and merge blockers are sent.
// - `node --env-file-if-exists=.env src/pr-watch.ts --dry-run` prints what the next pass would send, on a throwaway copy of the DB, and the test runs
//   it would cancel on Eric's PRs not based on dev (src/not-dev-ci.ts: "not-dev-ci: ... would cancel run <id>"; GitHub reads only). `--once` runs one real pass.

type Json = Record<string, any>;

/** Blockers that get a placeholder card: every act blocker, plus a failed check (FYI base-behind gets none). */
const hasBlockerCard = (kind: Kind) => kind === 'failed_check' || (isBlockerKind(kind) && !FYI_BLOCKERS.has(kind));

const BLOCKER_WORDS: Record<string, string> = { conflict: 'merge conflicts', missing_approvals: 'review gate missing approvals', resolved_unfixed: 'resolved review thread with no fix', stuck_draft: 'stuck draft' };

function blockerRef(repo: string, number: number, prLink: string, f: { kind: Kind; ext_id: string; url: string; snippet: string; sha?: string; check?: string }) {
  const sha = f.sha ?? (/^([0-9a-f]{7,40}):/.exec(f.ext_id)?.[1] ?? '');
  return { repo, number, prLink, kind: f.kind, ext_id: f.kind === 'failed_check' ? `${sha}:failed_check:${f.check ?? ''}` : f.ext_id, sha, text: f.snippet, url: f.url };
}

/** The wake-target item key of a merge blocker row (failed checks keep their existing `chk:` key). */
const blockerItemKey = (pr: string, kind: string, extId: string) => makeItemKey('blk', `${pr.replace('#', '/')}:${kind}:${extId}`);

/**
 * A PR's head moved and a review-gate blocker (SHA_FREE_KINDS: its state is not the head) showed up at the new head: the same blocker's items
 * for older heads are closed, never woken. Their untouched placeholder cards are settled "superseded by <head>", their waiting wake targets are
 * closed with a not_needed completion, so only the current head's item can wake Engineer (Eric, Dec 14 2026: Engineer was closing these by hand).
 */
export function supersedeOlderHeads(db: DatabaseSync, pr: string, kind: string, headSha: string, now: Date): number {
  if (!SHA_FREE_KINDS.has(kind) || !headSha) return 0;
  const at = now.toISOString(), note = 'superseded by ' + headSha.slice(0, 7);
  const prefix = blockerItemKey(pr, kind, '');
  const targets = (db.prepare("SELECT key, kind, bot, item_key, label, link, ask_ids, notification_id FROM wake_targets WHERE state = 'waiting' AND substr(item_key, 1, ?) = ? AND instr(item_key, ?) = 0")
    .all(prefix.length, prefix, headSha) as Pick<WakeTargetRow, 'key' | 'kind' | 'bot' | 'item_key' | 'label' | 'link' | 'ask_ids' | 'notification_id'>[]);
  for (const t of targets) {
    endTarget(db, t, 'closed', at);
    recordCompletion(db, { itemKey: t.item_key, bot: t.bot, outcome: 'not_needed', sha: headSha, evidence: { note }, source: 'script', at });
  }
  const cards = supersedeOlderBlockerPlaceholders(db, Number(pr.split('#')[1]), kind, headSha, now);
  if (targets.length || cards.length) console.log('pr-watch: ' + pr + ' ' + kind + ' ' + note + ': closed ' + targets.length + ' older-head item(s) and ' + cards.length + ' card(s); nobody woken');
  return targets.length + cards.length;
}

export const PR_WATCH_ACTIVE_MS = 60_000;
export const PR_WATCH_IDLE_MS = 3 * 60_000;
export const PR_WATCH_SLOW_MS = 5 * 60_000;
export const PR_WATCH_EVERY_MS = PR_WATCH_IDLE_MS;
export const FULL_READ_EVERY_MS = 5 * 60_000;
const LOW_RATE = 500;
const RECENT_MS = 2 * 3_600_000;
export const ABSORB_MS = 15 * 60_000;
// Eric's login and the taken-over authors (Zach): one list in pr-authors.json, shared with dev-merge.
export { AUTHOR, TAKEN_OVER_AUTHORS } from './pr-authors.ts';
export const TASK = 'pr-watch';
const rereviewGh: ThreadGh = (args, input) => ghWrite(args, 'rereview', `${args[0]} ${input === undefined ? 'read' : 'write'}`, input);
export { NOTICE_TAIL };
/** Bugbot's login: `cursor` in GraphQL, `cursor[bot]` in REST. Lower case. */
export const BUGBOT_LOGINS = ['cursor', 'cursor[bot]'];
export const isBugbot = (login: unknown) => BUGBOT_LOGINS.includes(String(login ?? '').toLowerCase());
const SNIPPET = 200;
const PER_PR = 15;
const MAX_PRS = 100;

export type Kind = 'review_comment' | 'review' | 'issue_comment' | 'failed_check' | BlockerKind;
export type WatchEvent = {
  author: string; kind: Kind; url: string; snippet: string;
  /** Review comments: file, line (line ?? originalLine) and whether the diff moved on. Checks: name, head SHA and run link. */
  path: string | null; line: number | null; outdated: boolean;
  check?: string; sha?: string; run?: string;
};
export type WatchGroup = { pr: string; number: number; title?: string; draft?: boolean; link: string; events: WatchEvent[]; more: number };
export type PrWatchPayload = {
  event: 'pr.watch';
  to_bot: 'Engineer';
  agent_id: string;
  text: string;
  prs: WatchGroup[];
  /** Approvals riding this act wake: no action needed, no item. */
  fyi?: WatchGroup[];
  instruction: string;
  read_more: 'ab context --bot Engineer';
};
export type PrWatchSend = (payload: PrWatchPayload) => Promise<boolean>;
export type PrRef = { repo: string; number: number; takeover?: boolean };
export type PrWatchDeps = {
  listPrs?: () => Promise<PrRef[]>;
  prData?: (repo: string, number: number) => Json | null | Promise<Json | null>;
  /** Every review comment, review and issue comment of a PR, fully paginated, as the same events eventsOf makes. Defaults to the gh api reader (and to none when prData is injected). */
  listAllComments?: (repo: string, number: number) => Promise<Found[]>;
  /** True when a PR must be read in full. Default: the ETag gate, only when prData is not injected and not on the seeding pass. */
  changed?: (ref: PrRef) => Promise<boolean>;
  /** GitHub logins whose activity never wakes Engineer, on top of AUTHOR. */
  ignore?: string[];
  /** Engineer's agent id for the payload; defaults to loadAttentionConfig().engineerAgentId. */
  agentId?: string;
  /** The work ledger's side effects (src/work-ledger.ts). Default: live (gh logs, ops/ci-rerun, gh pr ready) unless prData is injected, then inert stubs; false skips the ledger. */
  work?: PrWorkDeps | false;
  /** Re-requests reviewers whose changes are handled (src/rereview.ts). Default: live unless prData is injected; false turns it off. */
  rereview?: typeof rerequestChangesReviewers | false;
  /** The gh runner rereview uses (tests inject a mock). */
  rereviewGh?: ThreadGh;
  /** Work out what would be sent and stop before sending (result.payload). Use on a throwaway DB: the pass still writes it. */
  dryRun?: boolean;
};
/** state: new, resent (a seeded Bugbot thread coming back), retry (pending from an earlier pass), sent, seeded (marked at the first pass, not sent). */
export type PlanItem = { pr: string; draft: boolean; kind: Kind; state: 'new' | 'resent' | 'retry' | 'sent' | 'seeded'; where: string; url: string };
export type PrWatchResult = { prs: number; failed: number; found: number; resent: number; pending: number; cancelled: number; woke: boolean; items: PlanItem[]; payload?: PrWatchPayload };


const clip = (s: unknown, n = SNIPPET) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

/** False for an APPROVED review: it is FYI only, even when the body has text. Failed checks and every other comment/review need action. */
export function isActEvent(f: { kind: Kind; state?: string; snippet?: string }): boolean {
  if (isBlockerKind(f.kind)) return !FYI_BLOCKERS.has(f.kind);
  if (f.kind !== 'review') return true;
  const state = f.state ?? /^(APPROVED|CHANGES_REQUESTED|COMMENTED|DISMISSED)\b/.exec(String(f.snippet ?? ''))?.[1];
  return state !== 'APPROVED';
}

const FYI_LINE = 'Approval(s) on Eric\'s open PRs are listed under "FYI (no action required)" in text and `fyi`: nothing is needed from you unless you disagree.';

export const INSTRUCTION = `New feedback on Eric's open PRs. Each comment or review above already has a placeholder card (the id after "->"). Pull every remote first. Handle every item: a fix of a standing-OK kind (a base merge, a conflict resolved with no behavior choice, a failing, flaky or missing-coverage test, PHPStan or Pint) you push yourself with hooks/bin/write-approval --standing <merge|conflict|test|flaky|coverage|phpstan|pint>, then record it with \`ab say --ref\` that id and the sha you pushed (a record for the board, never a notice to Eric). The board re-checks GitHub: the item stays yours until the check passes or the thread is answered, and it reruns infra failures (runner, network, timeouts) itself, so never rerun CI or poll it. On Eric's own PRs (author aribennett1) the board also runs the fix itself first: a head whose only failures are Pint (ops/pint-fix) and a conflict (a conflict probe, dev-merge-loop.sh --merge-one, which never pushes a clean merge). You get those only when its script failed or the conflict is real; the item line says why. Re-raise that SAME id with ab raise as a push-OK card only when the fix changes behavior, a conflict needs his choice of how to reconcile, or a failing test shows a real problem; re-raise it as a question card if the comment needs his call. One open push card per PR: when its SHA moves, re-raise or ab supersede the old card, never add -b / -v2 copies. An \`ab say --ref\` with that id, a reply on the thread, or a passing check for a failed check also counts. A new commit alone does not. A failed check is handled by pushing a fix (standing OK) or telling Eric on the board. Check Bugbot against the saved lesson before agreeing with it. Merge blockers (conflicts, missing gate approvals, resolved threads with no fix, stuck drafts) come with their own placeholder card: handle each or say why it waits. Being behind the base is FYI: do not merge the base in just because a PR is behind (Eric, Dec 18 2026: only when a commit is pushed for something else, like a merge conflict or requested changes); a real conflict comes to you to resolve with /workspace/eric-skills/ops/dev-merge-loop.sh --resolve <branch>, never a hand merge. For draft PRs, keep pushing each one toward ready for review, raising cards as you go. Never write to GitHub without his OK; the standing OK (Eric, Dec 9 2026 2:52 PM ET) is his OK for those fix kinds only. Whenever you act on a PR, record who it waits on: ab pr-status <pr> --waiting-on <eric|product|qa|ci|base|engineer|reviewers> --note "one line". ${NOTICE_TAIL}`;

/** Logins that never count: Eric's own account, plus AB_PRWATCH_IGNORE (the QA and Engineer logins if they post under their own). */
export function ignoreList(extra: string[] = [], env: string | undefined = process.env.AB_PRWATCH_IGNORE): string[] {
  return [AUTHOR, ...(env ?? '').split(','), ...extra].map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export type Found = {
  kind: Kind; ext_id: string; author: string; url: string; snippet: string;
  path: string | null; line: number | null; outdated: boolean;
  check?: string; sha?: string; run?: string;
  /** The comment or review has text of its own (an approval with no text does not get a placeholder card). */
  body: boolean;
  /** Review state (APPROVED / CHANGES_REQUESTED / COMMENTED / DISMISSED), when the event is a review. */
  state?: string;
  /** The first comment of a thread Bugbot opened. */
  bugbot: boolean;
  /** ...and the thread is unresolved with no reply from anyone but Bugbot: it must reach Engineer once, seeded or not. */
  open: boolean;
  /** GitHub createdAt / submittedAt, when known. */
  created_at?: string;
  /** A Bugbot finding repeated on unchanged lines: the card of its first report (repeatOfFinding); no new card. */
  repeat_of?: string;
  /** Review comments only: the comment ids (`5056998759` of `#discussion_r5056998759`) of every comment in the same review thread (src/thread-wait.ts). */
  thread_comment_ids?: string[];
  /** Reviews only: the whole body as GitHub returned it (snippet is clipped), for summaryNotNeeded. Not stored. */
  full_body?: string;
};

// ---------- review summaries that need nothing (card eggbot-bots-wasted-wakes-summaries-devmerge, Eric, Dec 30 2026 10:21 AM ET) ----------
// Over one day Engineer was woken ~20 times for review summaries and each ended "summary needs no card or post": Cally's header-only
// CHANGES_REQUESTED (#2754 r6554366657, #2027 r6554193066, ...), an empty-bodied CHANGES_REQUESTED (#2027 r6558259615, Alex Bucur), a Bugbot
// wrapper whose inline comments came through the REST backstop (#2027 r6561714794) and Cally's APPROVED (#2754 r6555027098). Their substance is the
// inline comments, which are items of their own. Such a summary is closed by the board itself: not_needed completion, no pending row, no placeholder.
// A summary with any text of its own beyond those headers (#2027 r6500477546 "- R15: email approve returns raw 422 JSON ...", #2027 r6560175128
// "Please address both of @abucurows's open comments ...") still wakes as before.

/** Text that carries nothing beyond "this is a review": Cally's header and signature, Bugbot's wrapper, fix buttons and footnotes. Order matters (sup blocks first). */
const SUMMARY_BOILERPLATE: RegExp[] = [
  /<!--[\s\S]*?-->/g, // <!-- BUGBOT_REVIEW -->, <!-- BUGBOT_FIX_ALL -->, footnote markers
  /<sup>(?:(?!<\/sup>)[\s\S])*?Bugbot(?:(?!<\/sup>)[\s\S])*?<\/sup>/gi, // "Bugbot Autofix is OFF ...", "Reviewed by [Cursor Bugbot](...) for commit ..."
  /<[^>]*>/g, // the fix buttons' <a><picture><img></a> (their alt text is an attribute)
  /&[a-z]+;|&#\d+;/gi,
  /\*\*Cally QA:\*\*\s*(?:Changes requested|Approved|Commented|Reviewed)\s+at\s+`?[0-9a-f]{7,40}`?\.?/gi,
  /[—–-]+\s*Cally,\s+Ethan['’]s QA bot\.?/gi,
  /Cursor Bugbot has reviewed your changes(?:\s+using\s+[\w-]+\s+effort)?\s+and\s+found\s+(?:\d+|no|one|two|three|four|five)\s+(?:new\s+)?potential\s+issues?\.?/gi,
  /Reviewed by \[Cursor Bugbot\]\([^)\s]*\)(?:\s+for commit\s+[0-9a-f]{7,40})?\.?(?:\s*Configure \[here\]\([^)\s]*\)\.?)?/gi,
  /Bugbot Autofix is (?:OFF|ON)\.[^\n<]*?(?:\[Cursor dashboard\]\([^)\s]*\)\.?)?/gi,
  /Stale Bugbot comment from a previous run\.?/gi,
];

/**
 * True when a review body says nothing of its own: empty, or only the headers, signatures, buttons and footnotes in SUMMARY_BOILERPLATE.
 * Works on the raw body and on a whitespace-collapsed copy (a stored snippet). Anything left that has a letter or digit is a point: false.
 *
 * @example
 * ```ts
 * import { headerOnlyReviewBody } from './pr-watch.ts'
 * assert.equal(headerOnlyReviewBody(''), true)
 * assert.equal(headerOnlyReviewBody("**Cally QA:** Changes requested at `187fc03`\n\n— Cally, Ethan's QA bot"), true)
 * assert.equal(headerOnlyReviewBody('<!-- BUGBOT_REVIEW -->\nCursor Bugbot has reviewed your changes using high effort and found 2 potential issues.'), true)
 * assert.equal(headerOnlyReviewBody("**Cally QA:** Changes requested at `a3968e4`\n\n- R15: email approve returns raw 422 JSON\n\n— Cally, Ethan's QA bot"), false)
 * assert.equal(headerOnlyReviewBody('Please address both open comments before this merges.'), false)
 * ```
 */
export function headerOnlyReviewBody(body: string | null | undefined): boolean {
  let t = String(body ?? '');
  for (const re of SUMMARY_BOILERPLATE) t = t.replace(re, ' ');
  return !/[\p{L}\p{N}]/u.test(t);
}

export type SummaryNotNeeded = 'approved' | 'empty_body' | 'header_only';

/**
 * Why a review summary needs nothing from Engineer, or null to wake as before (also whenever its body is unknown, e.g. a clipped snippet).
 * (b) APPROVED; (a) an empty or header-only body (headerOnlyReviewBody). Rule (c) of the card (every inline comment of the review has its own
 * item AND the body is header-only) is contained in (a), so it adds nothing and is not a separate check: a body with real text always wakes.
 *
 * @example
 * ```ts
 * import { summaryNotNeeded } from './pr-watch.ts'
 * assert.equal(summaryNotNeeded({ kind: 'review', state: 'APPROVED', full_body: 'Looks good, one nit.' }), 'approved')
 * assert.equal(summaryNotNeeded({ kind: 'review', state: 'CHANGES_REQUESTED', full_body: '' }), 'empty_body')
 * assert.equal(summaryNotNeeded({ kind: 'review', state: 'CHANGES_REQUESTED', full_body: "**Cally QA:** Changes requested at `5589ace`\n\n— Cally, Ethan's QA bot" }), 'header_only')
 * assert.equal(summaryNotNeeded({ kind: 'review', state: 'COMMENTED', full_body: 'Please address the open comments.' }), null)
 * assert.equal(summaryNotNeeded({ kind: 'review', state: 'CHANGES_REQUESTED' }), null) // body unknown: wake
 * assert.equal(summaryNotNeeded({ kind: 'review_comment', state: 'APPROVED', full_body: '' }), null)
 * ```
 */
export function summaryNotNeeded(f: { kind: string; state?: string | null; full_body?: string | null }): SummaryNotNeeded | null {
  if (f.kind !== 'review') return null;
  if (f.state === 'APPROVED') return 'approved';
  if (typeof f.full_body !== 'string') return null;
  if (!f.full_body.trim()) return 'empty_body';
  return headerOnlyReviewBody(f.full_body) ? 'header_only' : null;
}

/** The same decision for a stored pending row (an earlier pass): its body is the snippet after "STATE: ", known only when the snippet was not clipped. */
function storedSummaryNotNeeded(r: { kind: string; snippet: string; detail: string | null }): SummaryNotNeeded | null {
  if (r.kind !== 'review') return null;
  let d: Json = {};
  try { d = r.detail ? JSON.parse(r.detail) : {}; } catch { return null; }
  const state = typeof d.state === 'string' ? d.state : /^(APPROVED|CHANGES_REQUESTED|COMMENTED|DISMISSED)\b/.exec(r.snippet)?.[1];
  if (!state) return null;
  if (state === 'APPROVED') return 'approved';
  if (d.body === false) return 'empty_body';
  const prefix = `${state}: `;
  if (!r.snippet.startsWith(prefix) || r.snippet.endsWith('…') || r.snippet.length >= SNIPPET) return null;
  return summaryNotNeeded({ kind: 'review', state, full_body: r.snippet.slice(prefix.length) });
}

const SUMMARY_WHY: Record<SummaryNotNeeded, string> = {
  approved: 'an approval: nothing to act on',
  empty_body: 'no text of its own: its inline comments are items of their own',
  header_only: 'only the reviewer header, wrapper or footnotes: its inline comments are items of their own',
};

/**
 * Closes one review summary the board decided needs nothing: the pr_watch_seen row is marked sent with delivery 'summary_not_needed' (never sent,
 * resent or retried), a not_needed completion is recorded on prc:<repo>/<pr>:r<id> so reminders and re-wakes never fire, and an untouched
 * placeholder made for it before this rule is closed. Callers own the transaction.
 */
function closeSummary(db: DatabaseSync, row: { pr: string; kind: string; ext_id: string; url: string | null }, why: SummaryNotNeeded, at: string, now: Date, dryRun = false): void {
  db.prepare("UPDATE pr_watch_seen SET sent_at = ?, delivery = 'summary_not_needed' WHERE pr = ? AND kind = ? AND ext_id = ? AND (sent_at IS NULL OR delivery = 'summary_not_needed')").run(at, row.pr, row.kind, row.ext_id);
  if (dryRun) return;
  const [repo, num] = [row.pr.split('#')[0], Number(row.pr.split('#')[1])];
  const id = commentIdOf(row.url ?? row.ext_id);
  if (!id) return;
  const itemKey = commentKey(repo, num, id);
  recordCompletion(db, { itemKey, bot: 'Engineer', outcome: 'not_needed', source: 'script', evidence: { reason: `summary_not_needed: ${why}`, url: row.url ?? row.ext_id }, at });
  const t = db.prepare("SELECT key, kind, bot, item_key, label, link, ask_ids, notification_id FROM wake_targets WHERE item_key = ? AND state = 'waiting'").get(itemKey) as Pick<WakeTargetRow, 'key' | 'kind' | 'bot' | 'item_key' | 'label' | 'link' | 'ask_ids' | 'notification_id'> | undefined;
  if (t) endTarget(db, t, 'closed', at);
  closeCommentPlaceholder(db, num, id, `Not needed: this review summary is ${SUMMARY_WHY[why]}.`, now);
  console.log(`pr-watch: ${row.pr} review ${id} closed by the board (${why}); Engineer not woken`);
}

/** Everything on one PR that could be an event, before the ignore list and the seen check. */
export function eventsOf(pr: Json): Found[] {
  let out: Found[] = [];
  const base = { path: null, line: null, outdated: false, bugbot: false, open: false, body: true };
  for (const t of pr?.reviewThreads?.nodes ?? []) {
    const cs: Json[] = t?.comments?.nodes ?? [];
    const open = !t?.isResolved && !cs.slice(1).some((c) => !isBugbot(c?.author?.login ?? 'unknown'));
    const threadIds = cs.map((c) => commentIdOf(c?.url)).filter((id): id is string => !!id);
    cs.forEach((c, i) => {
      if (!c?.url) return;
      const author = c.author?.login ?? 'unknown';
      const bugbot = i === 0 && isBugbot(author);
      out.push({ ...base, kind: 'review_comment', ext_id: String(c.url), author, url: String(c.url), snippet: clip(c.body), path: t.path ?? null, line: t.line ?? t.originalLine ?? null, outdated: !!t.isOutdated, bugbot, open: bugbot && open, created_at: c.createdAt ? String(c.createdAt) : undefined, thread_comment_ids: threadIds });
    });
  }
  const reviewBodies = new Map<string, string>();
  for (const r of pr?.reviews?.nodes ?? []) {
    if (!r?.url) continue;
    reviewBodies.set(String(r.url), String(r.body ?? ''));
    const body = clip(r.body);
    // A plain COMMENTED review with no text only wraps its line comments, which count on their own.
    if (!body && !['APPROVED', 'CHANGES_REQUESTED'].includes(r.state)) continue;
    out.push({ ...base, kind: 'review', ext_id: String(r.url), author: r.author?.login ?? 'unknown', url: String(r.url), snippet: body ? `${r.state}: ${body}`.slice(0, SNIPPET) : String(r.state), body: !!body, full_body: String(r.body ?? ''), state: r.state ? String(r.state) : undefined, created_at: r.submittedAt ? String(r.submittedAt) : undefined });
  }
  for (const c of pr?.comments?.nodes ?? []) {
    if (!c?.url || isIssueBot(c.author?.login, c.author?.__typename)) continue;
    out.push({ ...base, kind: 'issue_comment', ext_id: String(c.url), author: c.author?.login ?? 'unknown', url: String(c.url), snippet: clip(c.body), created_at: c.createdAt ? String(c.createdAt) : undefined });
  }
  out = dropBugbotWrappers(out, reviewBodies);
  const sha = String(pr?.headRefOid ?? '');
  for (const c of failedAtHead(pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [])) {
    if (c?.__typename === 'CheckRun') {
      const url = String(c.detailsUrl ?? pr.url ?? '');
      out.push({ ...base, kind: 'failed_check', ext_id: `${sha}:${c.name}`, author: 'ci', url, snippet: `${c.name}: ${String(c.conclusion).toLowerCase()}`, check: String(c.name), sha, run: url });
    } else if (c?.__typename === 'StatusContext') {
      const url = String(c.targetUrl ?? pr.url ?? '');
      out.push({ ...base, kind: 'failed_check', ext_id: `${sha}:${c.context}`, author: 'ci', url, snippet: `${c.context}: ${String(c.state).toLowerCase()}`, check: String(c.context), sha, run: url });
    }
  }
  return out;
}

/**
 * A Bugbot review summary ("<!-- BUGBOT_REVIEW --> Cursor Bugbot has reviewed your changes ... found N potential issues" plus fix buttons) only
 * wraps the inline comments of that review, which are tracked on their own. Waking Engineer for both made it clear the wrapper separately
 * (#2682, Dec 23 2026 12:20 PM ET: prc ...:5036023245 and the wrapper r6483726050). Drop the summary when a Bugbot inline comment was posted
 * with it (within seconds); a Bugbot review with no inline comment of its own stays an event.
 */
const BUGBOT_REVIEW_MARK = '<!-- BUGBOT_REVIEW -->';
const WRAPPER_WINDOW_MS = 5_000;
function dropBugbotWrappers(out: Found[], bodies: Map<string, string>): Found[] {
  const inline = out.filter((f) => f.kind === 'review_comment' && isBugbot(f.author) && f.created_at).map((f) => Date.parse(f.created_at!));
  if (!inline.length) return out;
  return out.filter((f) => {
    if (f.kind !== 'review' || !isBugbot(f.author) || !(bodies.get(f.ext_id) ?? '').includes(BUGBOT_REVIEW_MARK) || !f.created_at) return true;
    const t = Date.parse(f.created_at);
    return !inline.some((c) => Math.abs(c - t) <= WRAPPER_WINDOW_MS);
  });
}

const BOT_LOGINS = new Set(['cursor', 'cursor[bot]', 'linear-code', 'linear-code[bot]', 'github-actions', 'github-actions[bot]', 'dependabot', 'renovate', 'dev-server-coolify-notfications', 'dev-server-coolify-notfications[bot]']);
/** Automation bots whose PR issue comments never wake Engineer. `type` is GraphQL's __typename or REST's user.type. */
export const isIssueBot = (login: unknown, type?: unknown) => { const l = String(login ?? '').toLowerCase(); return type === 'Bot' || l.endsWith('[bot]') || BOT_LOGINS.has(l); };

const where = (e: { path?: string | null; line?: number | null; check?: string }) => (e.check ? `check "${e.check}"` : e.path ? `${e.path}${e.line ? `:${e.line}` : ''}` : '');

/** One line per item: `#2036 (draft) Bugbot app/X.php:176 <link> – <snippet>` or `#2103 (draft) failed check "test" at c49c172 <run link>`. */
export function wakeText(groups: WatchGroup[]): string {
  const lines: string[] = [];
  for (const g of groups) {
    const head = `#${g.number}${g.draft ? ' (draft)' : ''}`;
    for (const e of g.events) {
      if (e.kind === 'failed_check') lines.push(`${head} failed check "${e.check ?? e.snippet}" at ${(e.sha ?? '').slice(0, 7)} ${e.url}`);
      else if (isBlockerKind(e.kind)) lines.push(`${head} ${BLOCKER_WORDS[e.kind] ?? e.kind}${e.path ? ` ${e.path}${e.line ? `:${e.line}` : ''}` : ''} at ${(e.sha ?? '').slice(0, 7)} ${e.url} – ${e.snippet}`.replace(/ {2,}/g, ' '));
      else if (e.kind === 'review') lines.push(`${head} review by ${e.author} ${e.url} – ${e.snippet}`);
      else lines.push(`${head} ${isBugbot(e.author) ? 'Bugbot' : `comment by ${e.author}`} ${[where(e), e.outdated ? '(outdated)' : ''].filter(Boolean).join(' ')} ${e.url} – ${e.snippet}`.replace(/ {2,}/g, ' '));
    }
    if (g.more) lines.push(`${head} and ${g.more} more`);
  }
  return lines.join('\n');
}

/** The same events as eventsOf, from the paginated REST lists (`--slurp` joins the pages into one array). Throws when a list cannot be read. */
async function ghAllComments(repo: string, n: number): Promise<Found[]> {
  // The PR was just listed as open, so a 404 here is a GitHub hiccup: try it again too (rows-backend#2024 reconcile 404, Dec 2 2026 10:19 AM ET).
  const list = async (what: string): Promise<Json[]> => (JSON.parse(await retryTransientRead(() => ghRun(['api', '--paginate', '--slurp', `repos/ROWSHR/${repo}/${what}`], 'pr-watch', `reconcile ${what.split('/')[0]}`), [3_000, 10_000], (t) => /HTTP 404\b/.test(t) || TRANSIENT_NET.test(t))) as Json[][]).flat();
  const base = { path: null, line: null, outdated: false, bugbot: false, open: false, body: true };
  const out: Found[] = [];
  for (const c of await list(`pulls/${n}/comments`)) {
    if (!c?.html_url) continue;
    const line = c.line ?? c.original_line ?? null;
    out.push({ ...base, kind: 'review_comment', ext_id: String(c.html_url), author: c.user?.login ?? 'unknown', url: String(c.html_url), snippet: clip(c.body), path: c.path ?? null, line, outdated: c.line == null && c.original_line != null, created_at: c.created_at ? String(c.created_at) : undefined });
  }
  const reviewBodies = new Map<string, string>();
  for (const r of await list(`pulls/${n}/reviews`)) {
    if (!r?.html_url) continue;
    reviewBodies.set(String(r.html_url), String(r.body ?? ''));
    const body = clip(r.body);
    if (!body && !['APPROVED', 'CHANGES_REQUESTED'].includes(r.state)) continue;
    out.push({ ...base, kind: 'review', ext_id: String(r.html_url), author: r.user?.login ?? 'unknown', url: String(r.html_url), snippet: body ? `${r.state}: ${body}`.slice(0, SNIPPET) : String(r.state), body: !!body, full_body: String(r.body ?? ''), state: r.state ? String(r.state) : undefined, created_at: (r.submitted_at ?? r.created_at) ? String(r.submitted_at ?? r.created_at) : undefined });
  }
  for (const c of await list(`issues/${n}/comments`)) {
    if (!c?.html_url || isIssueBot(c.user?.login, c.user?.type)) continue;
    out.push({ ...base, kind: 'issue_comment', ext_id: String(c.html_url), author: c.user?.login ?? 'unknown', url: String(c.html_url), snippet: clip(c.body), created_at: c.created_at ? String(c.created_at) : undefined });
  }
  return dropBugbotWrappers(out, reviewBodies);
}

const searchOpen = async (author: string): Promise<PrRef[]> => {
  const out = await ghRun(['search', 'prs', '--owner', 'ROWSHR', '--author', author, '--state', 'open', '--limit', String(MAX_PRS), '--json', 'number,repository'], 'pr-watch', 'search prs');
  try {
    return (JSON.parse(out) as Json[]).map((p) => ({ repo: String(p.repository?.name), number: Number(p.number) })).filter((p) => p.repo && p.number > 0);
  } catch {
    throw new Error('gh search returned unreadable output');
  }
};

/** Eric's own open PRs, plus the open rows-backend PRs he took over from Zach (author zachflower): every open one is his since Zach left (Nov 30 2026). */
const ghList = async (): Promise<PrRef[]> => {
  // A failed taken-over search only drops those PRs for this pass (logged); Eric's own list still decides what is open.
  let partial = false;
  const [mine, taken] = await Promise.all([searchOpen(AUTHOR), Promise.all(TAKEN_OVER_AUTHORS.map((a) => searchOpen(a).catch((e) => (partial = true, console.error(`pr-watch: could not list ${a}'s open PRs: ${errText(e)}`), [] as PrRef[])))).then((xs) => xs.flat())]);
  const have = new Set(mine.map((p) => `${p.repo}#${p.number}`));
  const refs = [...mine, ...taken.filter((p) => p.repo === TAKEN_OVER_REPO && !have.has(`${p.repo}#${p.number}`)).map((p) => ({ ...p, takeover: true }))];
  if (partial) partialLists.add(refs);
  return refs;
};
/** Lists missing the taken-over PRs because their search failed: they must not retire those PRs' pending events. */
const partialLists = new WeakSet<PrRef[]>();

const metaGet = (db: DatabaseSync, key: string) => (db.prepare('SELECT value FROM pr_watch_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;

/** What the wake shows besides author, link and snippet, kept with the row so a retry carries it too. */
const detailOf = (f: Found) => JSON.stringify({ path: f.path, line: f.line, outdated: f.outdated, check: f.check, sha: f.sha, run: f.run, body: f.body, state: f.state, created_at: f.created_at ?? null, ...(f.repeat_of ? { repeat_of: f.repeat_of } : {}) });

/** The card a Bugbot line comment repeats (card eggbot-bots-bugbot-repeat): an earlier Bugbot comment in `found` on the same file and line, both still current on GitHub. */
function repeatOfFinding(db: DatabaseSync, number: number, f: Found, found: Found[]): string | null {
  if (f.kind !== 'review_comment' || !isBugbot(f.author) || !f.path || f.line == null || f.outdated || !f.created_at) return null;
  const earlier = found.filter((e) => e.kind === 'review_comment' && isBugbot(e.author) && e.url !== f.url && !e.outdated && e.path === f.path && e.line === f.line && !!e.created_at && e.created_at < f.created_at!)
    .sort((a, b) => a.created_at!.localeCompare(b.created_at!));
  return earlier.length ? firstFindingCard(db, number, earlier.map((e) => e.url)) : null;
}

const MAX_NOTICE_CHECKS = 5;

/** The board notice for the checks that just failed on one PR: short, Markdown, under the 800 character limit. */
export function failNotice(link: string, number: number, checks: { name: string; run?: string }[], now: Date, engineerOnIt = true): string {
  const label = (c: { name: string; run?: string }) => { const n = c.name.replace(/[\[\]\r\n]+/g, ' ').trim(); return c.run ? `[${n.slice(0, 80)}](${c.run})` : n.slice(0, 80); };
  const shown = checks.slice(0, MAX_NOTICE_CHECKS).map(label).join(', ');
  const more = checks.length > MAX_NOTICE_CHECKS ? ` and ${checks.length - MAX_NOTICE_CHECKS} more` : '';
  return `[#${number}](${link}) ${shown}${more} failed at ${etTime(now)}.${engineerOnIt ? ' Engineer is on it.' : ''}\n\n${NOTICE_TAIL}`;
}


/** An unanswered, uncovered comment is re-woken at most this often (from its last send). */
const UNCOVERED_REWAKE_MS = 60 * 60 * 1000;

/**
 * An `ab say` (not a script's) after the comment that names it: its URL, fragment, wake key or placeholder id. The log row
 * only keeps the notice's id (ab.mjs), so the ref, link, text and title are read from that notice; a log row with no
 * live notice (pruned) still counts by any ref, link or text it carries.
 */
function commentSaid(db: DatabaseSync, url: string, createdAt: string | undefined): boolean {
  const id = commentIdOf(url);
  if (!id) return false;
  const n = Number(/\/pull\/(\d+)/.exec(url)?.[1]) || undefined;
  const rows = db.prepare(
    "SELECT l.json, n.link AS n_link, n.text AS n_text, n.title AS n_title FROM ui_log l LEFT JOIN ui_notifications n ON n.id = json_extract(l.json, '$.id') WHERE json_extract(l.json, '$.op') = 'say' AND json_extract(l.json, '$.at') > ?",
  ).all(createdAt ?? '') as { json: string; n_link: string | null; n_text: string | null; n_title: string | null }[];
  for (const r of rows) {
    try {
      const e = JSON.parse(r.json);
      if (e.by === 'script' || r.n_text?.endsWith(NOTICE_TAIL)) continue;
      if ([e.ref ?? e.link, e.text, r.n_link, r.n_text, r.n_title].some((t) => namesComment(t, url, id, n))) return true;
    } catch { /* skip a bad log row */ }
  }
  return false;
}

/**
 * Narrow proof that a human comment was dealt with, for the "uncovered" re-wake: its review thread is resolved, a later reply
 * (or, for a PR comment or review, a later PR comment or review) is by an ignored account, or an `ab say` after it names it.
 * A raise, clear or supersede alone is not proof here: only a card Eric can see covers it (commentCovered).
 */
function commentHandled(db: DatabaseSync, data: Json, f: Found, found: Found[], ignore: Set<string>): boolean {
  const since = Date.parse(f.created_at ?? '') || 0;
  const later = (t: unknown) => Date.parse(String(t ?? '')) > since;
  const mine = (login: unknown) => ignore.has(String(login ?? '').toLowerCase());
  let threaded = false;
  for (const th of data?.reviewThreads?.nodes ?? []) {
    const cs: Json[] = th?.comments?.nodes ?? [];
    if (!cs.some((c) => c?.url === f.url)) continue;
    threaded = true;
    if (th.isResolved || cs.some((c) => mine(c?.author?.login) && later(c.createdAt))) return true;
  }
  const kinds = f.kind === 'review_comment' ? ['review_comment'] : ['issue_comment', 'review'];
  if (!threaded && found.some((o) => kinds.includes(o.kind) && mine(o.author) && later(o.created_at) && (f.kind !== 'review_comment' || o.path === f.path))) return true;
  return commentSaid(db, f.url, f.created_at);
}

/** The check name stored in a failed-check wake target key (`chk:repo/n:name`, the name percent-encoded by checkItemKey). */
const checkNameOf = (t: { item_key: string; item_kind?: string | null }): string | null => (t.item_kind === 'check' ? checkNameFromKey(t.item_key) : null);

/** True while any check run or status at the PR head has not finished. */
/** True when this named check (or status context) is passing on the PR data we already have. */
function checkPassed(data: Json, name: string): boolean {
  const c = contextsOf(data).find((x) => (x?.__typename === 'StatusContext' ? x.context : x?.name) === name);
  return !!c && isPassed(c);
}

/**
 * Proof from this poll's own data (no extra GitHub call), judged per item.
 * A comment is handled only when its own thread has a later reply by Eric's account or an ignored account, or when the board
 * already has proof for that comment (a say, re-raise or reply naming it). A failed check is handled only when that same
 * check is passing. A new commit on the branch is never itself completion: it only gives this pass fresh data to verify.
 */
export function settleProof(db: DatabaseSync, pr: string, data: Json, at: string, ignore: Set<string> = new Set(ignoreList())): string[] {
  const rows = db.prepare("SELECT key, kind, bot, item_key, pr, label, link, ask_ids, woken_at, retries, notification_id, wake_kind, item_kind, item_ref, comment_id, branch_sha_at_wake FROM wake_targets WHERE state = 'waiting' AND kind = 'pr' AND pr = ? AND wake_kind = 'act'").all(pr) as WakeTargetRow[];
  const closed: string[] = [];
  let board: Json | undefined;
  const boardDoc = (): Json => {
    if (board) return board;
    const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    try { board = row ? JSON.parse(row.json) : { decisions: [] }; } catch { board = { decisions: [] }; }
    return board!;
  };
  for (const t of rows) {
    let proof = false;
    let resolved = false;
    const check = checkNameOf(t);
    if (check) proof = checkPassed(data, check);
    else if (t.comment_id && t.link) {
      const after = commentProofAfter(db, t.link, t.woken_at);
      const afterMs = Date.parse(after);
      for (const th of data?.reviewThreads?.nodes ?? []) {
        const cs: Json[] = th?.comments?.nodes ?? [];
        if (!cs.some((c) => c?.url === t.link)) continue;
        proof = cs.some((c) => ignore.has(String(c?.author?.login ?? '').toLowerCase()) && Date.parse(c.createdAt) > afterMs);
        resolved = !!th.isResolved;
      }
      if (!proof) proof = commentHasProof(db, boardDoc(), t);
    }
    // A thread resolved on GitHub (read in this same pass, no extra call) closes its item too; 'closed', not 'acted': nobody on the board said anything (Eric t1314u, Dec 13 2026).
    if (proof) { endTarget(db, t, 'acted', at); closed.push(t.item_key); }
    else if (resolved) { endTarget(db, t, 'closed', at); closed.push(t.item_key); }
  }
  return closed;
}

export type PrGate = ((ref: PrRef) => Promise<boolean>) & { note: (key: string, sha: string | null) => void; keep: (keys: Iterable<string>) => void };

/**
 * The change gate: true = this PR needs a full read. Probes the PR, and once note() gave its head sha also that commit's check-runs and status,
 * with the stored ETags every call (a 304 is free against the primary rate limit). Any 200 means changed; a probe failure fails open; a PR with
 * no full read yet, or none for FULL_READ_EVERY_MS, is read anyway as a reconcile.
 */
export function makePrGate(probe: typeof ghProbe = ghProbe, nowMs: () => number = Date.now): PrGate {
  type St = { etags: Map<string, string>; sha: string | null; lastFull: number | null };
  const state = new Map<string, St>();
  const gate = (async (ref: PrRef) => {
    const key = `${ref.repo}#${ref.number}`;
    const st = state.get(key) ?? { etags: new Map(), sha: null, lastFull: null };
    state.set(key, st);
    const base = `repos/ROWSHR/${ref.repo}`;
    const paths = [`${base}/pulls/${ref.number}`, ...(st.sha ? [`${base}/commits/${st.sha}/check-runs`, `${base}/commits/${st.sha}/status`] : [])];
    const res = await Promise.all(paths.map(async (path) => ({ path, p: await probe(path, st.etags.get(path)).catch(() => null) })));
    let changed = st.lastFull === null || nowMs() - st.lastFull >= FULL_READ_EVERY_MS;
    for (const { path, p } of res) {
      if (!p || p.status === 0 || (p.status >= 400 && p.status !== 304)) changed = true;
      else if (p.status !== 304) { changed = true; if (p.etag) st.etags.set(path, p.etag); }
    }
    if (changed) st.lastFull = null; // stays due until a full read is noted
    return changed;
  }) as PrGate;
  gate.note = (key, sha) => {
    const st = state.get(key) ?? { etags: new Map(), sha: null, lastFull: null };
    state.set(key, st);
    if (st.sha !== sha) for (const k of [...st.etags.keys()]) if (!k.includes('/pulls/')) st.etags.delete(k);
    st.sha = sha;
    st.lastFull = nowMs();
  };
  gate.keep = (keys) => { const k = new Set(keys); for (const x of [...state.keys()]) if (!k.has(x)) state.delete(x); };
  return gate;
}

let sharedGate: PrGate | undefined;
const RECONCILE_MISSES = 3;
const reconcileMisses = new Map<string, number>();
/** PR info (link, title, draft, sha) from the last full read, so a PR the gate skips can still be put in a payload. Per database. */
const infoCaches = new WeakMap<DatabaseSync, Map<string, { link: string; title?: string; draft: boolean; sha: string | null }>>();

/** The key of one event in a wake's event_ids (next to the PR keys): `<pr>:<kind>:<ext_id>`. A PR key never holds a colon. */
export const eventKeyOf = (r: { pr: string; kind: string; ext_id: string }): string => `${r.pr}:${r.kind}:${r.ext_id}`;
/** Comments and reviews are chatty: a new one on a PR whose open wake already carried one of the same kind waits for the next wake. Failed checks and merge blockers never do. */
const CHATTY = new Set<string>(['review_comment', 'issue_comment', 'review']);

/**
 * What the still-open sent pr-watch wakes already carry. An event is absorbed (stays pending for the next wake) only when it is one of them:
 * the same `pr:kind:ext_id`, or (comments and reviews only) another event of a kind that wake carried on that PR, or (failed checks) a check at a
 * head whose CI wake Engineer is still working (openCiWake). A new failed check, or any other kind, on a PR that was woken for something else
 * gets its own act wake (rows-backend#2095: a `missing_approvals` wake used to hold the failed `test` for 15 minutes). A wake recorded before event
 * keys existed names only PRs: it still absorbs comments of that PR, nothing else.
 */
function openWakeCover(db: DatabaseSync): (r: { pr: string; kind: string; ext_id: string }) => boolean {
  const prs = new Set<string>(), events = new Set<string>();
  for (const w of db.prepare("SELECT event_ids FROM wakes WHERE task_id = ? AND bot = 'engineer' AND done_at IS NULL AND send_ok = 1").all(TASK) as { event_ids: string }[]) {
    try { for (const x of JSON.parse(w.event_ids) as unknown[]) if (typeof x === 'string') (x.includes(':') ? events : prs).add(x); } catch { /* ignore */ }
  }
  const keys = [...events];
  // A failed check at a head whose CI wake Engineer is still working (openCiWake: a waiting chk: target woken at that sha) joins that wake: it stays
  // pending, and goes out in one follow-up wake once Engineer is done with the first (DE-72 follow-up, rows-backend#2446: Flaky Test Check runs failed
  // 10:39-10:42 AM ET, NCS Tests at 10:48 AM ET, same head). A failed check at a head with no open CI wake still gets its own act wake at once.
  const ciOpen = new Map<string, boolean>();
  const ciWakeOpen = (r: { pr: string; ext_id: string }) => {
    const sha = /^([0-9a-f]{7,40}):/.exec(r.ext_id)?.[1] ?? null;
    const k = `${r.pr}@${sha}`;
    if (!ciOpen.has(k)) ciOpen.set(k, openCiWake(db, r.pr, sha));
    return ciOpen.get(k)!;
  };
  return (r) => events.has(eventKeyOf(r))
    || (r.kind === 'failed_check' && ciWakeOpen(r))
    || (CHATTY.has(r.kind) && (keys.some((k) => k.startsWith(`${r.pr}:${r.kind}:`)) || (prs.has(r.pr) && !keys.some((k) => k.startsWith(`${r.pr}:`)))));
}

/** The ledger's "no fix path" line for a known failure the board could not rerun at this head (work item detail.no_fix_path_sha, DE-72 follow-up), else ''. Same words as the ledger's own dispatch. */
function noFixPathNote(db: DatabaseSync, pr: string, check: string, sha: string | null | undefined): string {
  try {
    const r = db.prepare("SELECT json_extract(detail, '$.no_fix_path_sha') AS s, json_extract(detail, '$.no_fix_path') AS why FROM work_items WHERE pr = ? AND kind = 'failed_check' AND state <> 'resolved' AND json_extract(detail, '$.check') = ?").get(pr, check) as { s: string | null; why: string | null } | undefined;
    if (!r?.s || !sha || !(r.s.startsWith(sha) || sha.startsWith(r.s))) return '';
    return ` No fix path yet: ${r.why}. The board keeps waking you on it, with backoff, until it is green or a fix path is recorded (a fix pushed, or its card re-raised as a question to Eric).`;
  } catch { return ''; }
}

/** When a new failed check was first held back for running CI (pr_watch_meta, per PR and check): the cap is counted from it, since a held failure has no pr_watch_seen row yet. */
const holdKey = (pr: string, extId: string) => `ci_hold\t${pr}\t${extId}`;

/** Seconds-to-next-pass policy: slow when the rate limit is low, fast while something is pending, waiting or recent, otherwise idle. */
export function nextPrWatchDelay(db: DatabaseSync, now: Date, rateRemaining: number | null = getLastRateRemaining()): number {
  if (typeof rateRemaining === 'number' && rateRemaining < LOW_RATE) return PR_WATCH_SLOW_MS;
  const recent = new Date(now.getTime() - RECENT_MS).toISOString();
  const active = db.prepare(`SELECT 1 FROM pr_watch_seen WHERE sent_at IS NULL OR first_seen >= ?
    UNION ALL SELECT 1 FROM wake_targets WHERE state = 'waiting' AND kind = 'pr' LIMIT 1`).get(recent);
  return active ? PR_WATCH_ACTIVE_MS : PR_WATCH_IDLE_MS;
}

/** One pass. Safe to run any number of times and after restarts. */
export async function runPrWatch(db: DatabaseSync, now: Date, send: PrWatchSend, deps: PrWatchDeps = {}): Promise<PrWatchResult> {
  const result: PrWatchResult = { prs: 0, failed: 0, found: 0, resent: 0, pending: 0, cancelled: 0, woke: false, items: [] };
  /** Per PR read this pass: the blockers present now (`kind\next_id`), to clear pending or tracked blockers that are gone. */
  const blockerKeys = new Map<string, Set<string>>();
  /** New failures announced this pass. Posted after the act wake went out: "Engineer is on it" is only true once Engineer's webhook accepted the wake (never before). */
  const failNotices: { pr: string; repo: string; number: number; link: string; checks: { name: string; run?: string }[]; extIds: string[] }[] = [];
  const at = now.toISOString();
  const ignore = new Set(ignoreList(deps.ignore));
  const read = deps.prData ?? ((repo: string, n: number) => retryTransientRead(() => prDataAsync(repo, n, 'ROWSHR') as Promise<Json>));
  const prs = await (deps.listPrs ?? ghList)();
  result.prs = prs.length;
  const firstRun = !metaGet(db, 'seeded');
  const info = infoCaches.get(db) ?? new Map<string, { link: string; title?: string; draft: boolean; sha: string | null }>();
  infoCaches.set(db, info);
  const keys = prs.map((p) => `${p.repo}#${p.number}`);
  for (const k of [...info.keys()]) if (!keys.includes(k)) info.delete(k);
  const changed = deps.changed ?? (deps.prData || firstRun ? undefined : (sharedGate ??= makePrGate()));
  (changed as Partial<PrGate> | undefined)?.keep?.(keys);

  const deferred: Due[] = [];
  for (const ref of prs) {
    const key = `${ref.repo}#${ref.number}`;
    if (changed && info.has(key) && !(await changed(ref)) && !workDue(db, key, now)) continue; // nothing changed on GitHub and no ledger item is due: no read, nothing to settle
    let data: Json | null;
    try {
      data = await read(ref.repo, ref.number);
    } catch (e) {
      result.failed++;
      console.error(`pr-watch: could not read ${key}: ${errText(e)}`);
      void reportFailure(db, { kind: 'pr-watch', ref: key, error: e });
      continue;
    }
    if (!data) { result.failed++; continue; }
    data = withBoardCancels(db, key, data); // test runs the board cancelled while the PR was not based on dev are no failed checks (src/not-dev-ci.ts)
    const draft = !!data.isDraft;
    if (!deps.dryRun) noteNotReady(db, key, !!handsOffReason(data), data.headRefName); // a hands-off PR (not based on dev) sends nothing (src/not-ready.ts); reconcilePrWork adds or lifts the label, and cancels its test runs
    else if (!deps.prData && handsOffReason(data) === 'not_dev') await cancelNotDevTests(db, ref, data, now, { dryRun: true }); // --dry-run: print the runs it would cancel (reads only)
    (changed as Partial<PrGate> | undefined)?.note?.(key, data.headRefOid ? String(data.headRefOid) : null);
    info.set(key, { link: String(data.url ?? `https://github.com/ROWSHR/${ref.repo}/pull/${ref.number}`), title: data.title ? String(data.title) : undefined, draft, sha: data.headRefOid ? String(data.headRefOid) : null });
    // What GraphQL's page limits may have dropped; GraphQL's own copy of an event wins.
    const found = eventsOf(data);
    const listAll = deps.listAllComments ?? (deps.prData ? undefined : ghAllComments);
    if (listAll) {
      try {
        const have = new Set(found.map((f) => `${f.kind}\n${f.ext_id}`));
        for (const f of await listAll(ref.repo, ref.number)) if (!have.has(`${f.kind}\n${f.ext_id}`)) found.push(f);
        reconcileMisses.delete(key);
      } catch (e) {
        // The full list is only a backstop behind the read that just worked: report it once it fails RECONCILE_MISSES passes in a row, not on one blip.
        const misses = (reconcileMisses.get(key) ?? 0) + 1;
        reconcileMisses.set(key, misses);
        console.error(`pr-watch: could not list all comments of ${key} (miss ${misses} of ${RECONCILE_MISSES}): ${errText(e)}`);
        if (misses >= RECONCILE_MISSES) { reconcileMisses.delete(key); void reportFailure(db, { kind: 'pr-watch', ref: key, error: e }); }
      }
    }
    // Merge blockers (conflict, base behind, missing gate approvals, resolved threads with no fix, stuck draft): one event each, keyed per head SHA.
    const sha = String(data.headRefOid ?? '');
    const blockers = [...githubBlockers(data, ref.repo, ref.number), stuckDraftOf(db, data, ref.repo, ref.number, now)].filter((b): b is NonNullable<typeof b> => !!b)
      .filter((b) => b.kind !== 'missing_approvals' || !readySetupRecent(db, ref.repo, ref.number, now));
    for (const b of blockers) found.push({ kind: b.kind, ext_id: b.ext_id, author: 'board', url: b.url, snippet: b.snippet, path: b.path, line: b.line, outdated: false, sha, bugbot: false, open: false, body: true });
    // A NEW failed check waits while other checks at this head still run (Eric, Dec 10 2026, card grok-ecost-q7: wake Engineer on the final result for the
    // current SHA), so one wake carries every failure of the run instead of one per check. A failure already recorded stays as it was.
    // Only checks that started count (a QUEUED one has no runner and never holds a failure), and never for more than CI_HOLD_CAP_MS from the first time the failure was held.
    // Not on a PR based on dev (Eric, Dec 31 2026 10:49 AM ET: "if there's a CI check, the board should be notifying engineer"): a failure there is recorded,
    // and wakes Engineer, in the pass that first sees it. A later failure at the same head joins that head's open CI wake (openWakeCover) instead of a new wake.
    // rows-backend#2446 at 6ec1b96: Flaky Test Check failed 10:39-10:42 AM ET while `test` ran; held, Engineer heard at 11:03.
    if (checksRunning(data) && !DEFAULT_BRANCHES.has(String(data.baseRefName ?? ''))) {
      const known = db.prepare("SELECT 1 FROM pr_watch_seen WHERE pr = ? AND kind = 'failed_check' AND ext_id = ?");
      for (let i = found.length - 1; i >= 0; i--) {
        if (found[i].kind !== 'failed_check' || known.get(key, found[i].ext_id)) continue;
        const hk = holdKey(key, found[i].ext_id);
        const since = metaGet(db, hk) ?? at;
        if (!deps.dryRun && !metaGet(db, hk)) db.prepare('INSERT OR IGNORE INTO pr_watch_meta (key, value) VALUES (?, ?)').run(hk, at);
        if (now.getTime() - Date.parse(since) < CI_HOLD_CAP_MS) found.splice(i, 1);
      }
    }
    for (const f of found) lifecycle('event_received', { pr: key, sha: f.sha ?? (sha || null), bot: 'Engineer' }, { uid: `flow:recv:${key}:${f.kind}:${f.ext_id}`, at, trigger: 'pr-watch', meta: { event_kind: f.kind, ext_id: String(f.ext_id).slice(0, 120) } });
    blockerKeys.set(key, new Set([...blockers.map((b) => `${b.kind}\n${b.ext_id}`), ...found.filter((f) => f.kind === 'failed_check').map((f) => `${f.kind}\n${f.ext_id}`)]));
    const rewakeBefore = new Date(now.getTime() - UNCOVERED_REWAKE_MS).toISOString();
    const seen = !!db.prepare('SELECT 1 FROM pr_watch_prs WHERE pr = ?').get(key);
    const seed = firstRun && !seen; // while the first pass is unfinished, a PR it has not read yet is backlog too
    const backlogOnly = !!ref.takeover && !seen && !firstRun;
    tx(db, () => {
      const failedNow: { name: string; run?: string }[] = [];
      const failedExt: string[] = [];
      // A taken-over PR (Zach's) read for the first time: its old comments and reviews are backlog, but its current merge blockers and failed checks are not.
      const quietOf = (f: Found) => (seed || (backlogOnly && !isBlockerKind(f.kind) && f.kind !== 'failed_check')) && !f.open; // an open Bugbot thread is never seeded quietly
      const priorOf = (f: Found) => db.prepare('SELECT sent_at FROM pr_watch_seen WHERE pr = ? AND kind = ? AND ext_id = ?').get(key, f.kind, f.ext_id) as { sent_at: string | null } | undefined;
      // A new comment in a thread (or a repeat waiting note on a file) Engineer closed as waiting on someone else stays quiet until its --until condition holds.
      // Worked out for every new review comment first, so a review can see whether all of its author's new inline comments this pass were kept quiet.
      const waitReasons = new Map<Found, string | null>();
      const inlineByAuthor = new Map<string, { all: number; quiet: number }>();
      for (const f of found) {
        if (f.kind !== 'review_comment' || ignore.has(f.author.toLowerCase()) || quietOf(f) || priorOf(f)) continue;
        const reason = suppressedByThreadWait(db, key, f, { headSha: sha || null, reviewerState: reviewerStateOf(reviewsOf(data), f.author) });
        waitReasons.set(f, reason);
        const n = inlineByAuthor.get(f.author.toLowerCase()) ?? { all: 0, quiet: 0 };
        n.all++;
        if (reason) n.quiet++;
        inlineByAuthor.set(f.author.toLowerCase(), n);
      }
      // A new review (CHANGES_REQUESTED wrapper, Dec 27 wake 3337) whose author's new inline comments this pass were all kept quiet only wraps them: quiet too.
      // One with no inline comment this pass, or any that still wakes, stays as it is; an APPROVED review stays FYI.
      const reviewWaitReason = (f: Found): string | null => {
        if (f.kind !== 'review' || f.state === 'APPROVED' || quietOf(f) || priorOf(f)) return null;
        const n = inlineByAuthor.get(f.author.toLowerCase());
        return n && n.all > 0 && n.quiet === n.all ? 'review_wraps_waiting_comments' : null;
      };
      for (const f of found) {
        if (ignore.has(f.author.toLowerCase())) continue;
        const quiet = quietOf(f);
        const prior = priorOf(f);
        if (!prior?.sent_at) f.repeat_of = repeatOfFinding(db, ref.number, f, found) ?? undefined;
        const waitReason = waitReasons.get(f) ?? reviewWaitReason(f);
        const detail = detailOf(f);
        // A new review summary that needs nothing (summaryNotNeeded: approved, empty or header-only) is closed by the board: never pending, sent or carded.
        // Seeded backlog stays seeded. Decided from this pass's full body; anything unsure wakes as before.
        const notNeeded = !quiet && !prior ? summaryNotNeeded(f) : null;
        if (notNeeded) {
          const r0 = db.prepare("INSERT OR IGNORE INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'summary_not_needed', ?)")
            .run(key, f.kind, f.ext_id, f.author, f.url, f.snippet, at, at, detail);
          if (r0.changes) closeSummary(db, { pr: key, kind: f.kind, ext_id: f.ext_id, url: f.url }, notNeeded, at, now, !!deps.dryRun);
          continue;
        }
        const item = (state: PlanItem['state']) => {
          if (state === 'new' || state === 'resent' || state === 'retry' || f.kind === 'failed_check' || f.bugbot) result.items.push({ pr: key, draft, kind: f.kind, state, where: where(f), url: f.url });
        };
        const r = db.prepare('INSERT OR IGNORE INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(key, f.kind, f.ext_id, f.author, f.url, f.snippet, at, quiet || waitReason ? at : null, quiet ? 'seeded' : waitReason ? 'wait_suppressed' : null, detail);
        if (r.changes && waitReason) {
          if (!deps.dryRun) noteSuppressed('Engineer', commentKey(ref.repo, ref.number, commentIdOf(f.url) ?? f.ext_id), waitReason, f.ext_id, at, key);
          continue;
        }
        if (r.changes) {
          item(quiet ? 'seeded' : 'new');
          if (f.kind === 'failed_check' && !deps.dryRun) db.prepare('DELETE FROM pr_watch_meta WHERE key = ?').run(holdKey(key, f.ext_id));
          if (quiet) continue;
          result.found++;
          if (hasBlockerCard(f.kind) && isActEvent(f) && !deps.dryRun) {
            const bref = blockerRef(ref.repo, ref.number, info.get(key)!.link, f);
            ensureBlockerPlaceholder(db, bref, now);
            supersedeOlderHeads(db, key, f.kind, bref.sha, now);
          }
          else if (f.kind !== 'failed_check' && !isBlockerKind(f.kind) && f.body && isActEvent(f) && !f.repeat_of && !deps.dryRun) ensurePlaceholder(db, { repo: ref.repo, number: ref.number, prLink: info.get(key)!.link, author: f.author, url: f.url, snippet: f.snippet, path: f.path, line: f.line, review: f.kind === 'review' }, now);
          if (f.kind === 'failed_check') { failedNow.push({ name: f.check ?? f.snippet, run: f.run }); failedExt.push(f.ext_id); }
          prWatchFound({ pr: key, kind: f.kind, author: f.author, extId: f.ext_id, at, snippetState: f.kind === 'review' ? (/^(APPROVED|CHANGES_REQUESTED|COMMENTED|DISMISSED)\b/.exec(f.snippet)?.[1] ?? null) : null });
          continue;
        }
        const row = db.prepare('SELECT sent_at, delivery FROM pr_watch_seen WHERE pr = ? AND kind = ? AND ext_id = ?').get(key, f.kind, f.ext_id) as { sent_at: string | null; delivery: string | null };
        if (row.delivery === 'cancelled' && isBlockerKind(f.kind)) {
          // Back after clearGoneBlockers (e.g. a PR's assigned reviewers dropped below what the gate needs): a new episode, so it wakes again.
          db.prepare('UPDATE pr_watch_seen SET sent_at = NULL, delivery = NULL WHERE pr = ? AND kind = ? AND ext_id = ?').run(key, f.kind, f.ext_id);
          row.sent_at = null;
          if (hasBlockerCard(f.kind) && !deps.dryRun) ensureBlockerPlaceholder(db, blockerRef(ref.repo, ref.number, info.get(key)!.link, f), now);
        }
        // A summary still pending from before summaryNotNeeded existed (or from a failed send) is closed now, before dispatch, instead of being sent.
        const pendingNotNeeded = !row.sent_at ? summaryNotNeeded(f) : null;
        if (pendingNotNeeded) {
          closeSummary(db, { pr: key, kind: f.kind, ext_id: f.ext_id, url: f.url }, pendingNotNeeded, at, now, !!deps.dryRun);
          continue;
        }
        if (!row.sent_at) {
          db.prepare('UPDATE pr_watch_seen SET detail = ? WHERE pr = ? AND kind = ? AND ext_id = ?').run(detail, key, f.kind, f.ext_id);
          item('retry');
        } else if (row.delivery !== 'wait_suppressed' && row.delivery !== 'summary_not_needed' && ((row.delivery === 'seeded' && f.open) || (f.body && (f.kind === 'review_comment' || f.kind === 'issue_comment') && !isBugbot(f.author) && (row.delivery === 'seeded' || row.sent_at <= rewakeBefore) && !commentCovered(db, f.url, ref.number, () => commentHandled(db, data, f, found, ignore))))) {
          // Uncovered human comments, seeded or sent: the first-pass seed buried real feedback, and pre-placeholder 'sent' rows never got a card.
          // Only thread and PR comments by people count: a review's substance is its inline comments, and Bugbot stays on the open-thread path above. An open Home card naming the comment, or proof it was handled (commentHandled), leaves it alone;
          // an unanswered one that was sent is re-woken at most once per UNCOVERED_REWAKE_MS (a seeded one never was sent).
          db.prepare('UPDATE pr_watch_seen SET sent_at = NULL, delivery = NULL, detail = ? WHERE pr = ? AND kind = ? AND ext_id = ?').run(detail, key, f.kind, f.ext_id);
          if (!deps.dryRun) ensurePlaceholder(db, { repo: ref.repo, number: ref.number, prLink: info.get(key)!.link, author: f.author, url: f.url, snippet: f.snippet, path: f.path, line: f.line, review: f.kind === 'review' }, now);
          result.resent++;
          item('resent');
        } else item(row.delivery === 'seeded' ? 'seeded' : 'sent');
      }
      // Written with the seen rows: a failure is announced once, even if the wake is absorbed or never sent.
      if (failedNow.length && !deps.dryRun) {
        const link = info.get(key)!.link;
        failNotices.push({ pr: key, repo: ref.repo, number: ref.number, link, checks: failedNow, extIds: failedExt });
      }
      db.prepare('INSERT OR IGNORE INTO pr_watch_prs (pr, seeded_at) VALUES (?, ?)').run(key, at);
    });
    if (!deps.dryRun) settleProof(db, key, data, at, ignore);
    if (!deps.dryRun) clearGoneBlockers(db, key, blockerKeys.get(key) ?? new Set(), at, now);
    // GitHub's unresolved review threads against the board's open cards (src/thread-reconcile.ts, GB-327): an uncovered one goes on Eric's Home. No wake.
    if (!deps.dryRun && !seed) {
      try { reconcileThreads(db, { repo: ref.repo, number: ref.number, link: info.get(key)!.link }, data, now, ignore); }
      catch (e) { console.error(`pr-watch: thread reconcile on ${key} failed: ${errText(e)}`); void reportFailure(db, { kind: 'pr-watch', ref: `threads ${key}`, error: e }); }
    }
    if (!deps.dryRun && deps.work !== false) {
      // The ownership ledger: every failed check, conflict and draft here is owned, waiting, carded or dispatched; resolved only from this data.
      try {
        const inert: PrWorkDeps = { failureLog: async () => null, rerun: async () => false, markReady: async () => false, lastCall: () => undefined, claudeRunning: () => false, qaRecords: () => [],
          jobs: { start: () => null, result: () => 'running' }, afterReady: async () => ({ autoMerge: false, label: false }), requestReviewers: async () => ({ done: false, requested: false, tier: null, need: 0, have: [], add: [], reason: 'inert' }) };
        // A head that only adds clean base merges to a QA-passed one gets its pass recorded before the ledger asks for QA (src/merge-pass.ts).
        closeStaleReadyCards(db, ref.repo, ref.number, String(data.headRefOid ?? ''), now);
        if (!deps.prData) autoPassMergeOnly(db, { repo: ref.repo, pr: ref.number, base: String(data.baseRefName ?? ''), head: String(data.headRefOid ?? '') });
        const w = await reconcilePrWork(db, ref, data, now, { ...(deps.prData ? inert : { qaRecords: qaRecordsOf }), ...(deps.work ?? {}), send: send as unknown as (p: Json) => Promise<boolean>, own: !ref.takeover, ericPr: true, seedPass: seed, heldDraft: draftHeld(db, data, ref.repo, ref.number), deferDispatch: deferred });
        // What a script owns (an infra rerun or card, a Pint fix, an ordinary merge for a conflict or a base the head is behind) is never an
        // Engineer wake: its pending row is handed to the ledger, which wakes Engineer itself only if the script fails.
        const scripted = db.prepare("SELECT kind, json_extract(detail, '$.check') AS check_name FROM work_items WHERE pr = ? AND state <> 'resolved' AND (kind = 'infra_check' OR owner = 'script')").all(key) as { kind: string; check_name: string | null }[];
        const hand = db.prepare("UPDATE pr_watch_seen SET sent_at = ?, delivery = 'script' WHERE pr = ? AND kind = ? AND ext_id = ? AND sent_at IS NULL");
        for (const r of scripted) {
          if ((r.kind === 'infra_check' || r.kind === 'failed_check') && r.check_name) hand.run(at, key, 'failed_check', `${data.headRefOid}:${r.check_name}`);
          else if (r.kind === 'conflict') hand.run(at, key, 'conflict', `${data.headRefOid}:conflict`);
          else if (r.kind === 'base_behind') hand.run(at, key, 'base_behind', `${data.headRefOid}:base_behind`);
        }
        if (w.dispatched.length || w.reran.length || w.escalated.length || w.readied) console.log(`pr-watch: ledger on ${key}: dispatched ${w.dispatched.length}, reran ${w.reran.length}, escalated ${w.escalated.length}${w.readied ? ', marked ready' : ''}`);
      } catch (e) {
        console.error(`pr-watch: work ledger on ${key} failed: ${errText(e)}`);
        void reportFailure(db, { kind: 'pr-watch', ref: `work ${key}`, error: e });
      }
    }
    // Re-request review from whoever asked for changes once their threads are resolved and CI (not the review gate) is green (src/rereview.ts). Own PRs only.
    const rereview = deps.rereview ?? (deps.prData ? false : rerequestChangesReviewers);
    if (rereview && !ref.takeover && !deps.dryRun && !seed) {
      try {
        const rr = await rereview(db, { repo: ref.repo, pr: ref.number, data, now, gh: deps.rereviewGh ?? rereviewGh });
        if (rr.requested.length) console.log(`pr-watch: re-requested review on ${key} from ${rr.requested.join(', ')}`);
      } catch (e) {
        console.error(`pr-watch: re-request review on ${key} failed: ${errText(e)}`);
        void reportFailure(db, { kind: 'pr-watch', ref: `rereview ${key}`, error: e });
      }
    }
  }
  // Due ledger items from every PR of this pass: one wake per owner per cooldown window, across PRs, oldest first.
  if (deferred.length) {
    try { await flushDeferredDispatches(db, deferred, now, send as unknown as (p: Json) => Promise<boolean>); }
    catch (e) { console.error(`pr-watch: ledger dispatch failed: ${errText(e)}`); void reportFailure(db, { kind: 'pr-watch', ref: 'work dispatch', error: e }); }
  }
  if (firstRun && prs.length && !result.failed) db.prepare("INSERT OR IGNORE INTO pr_watch_meta (key, value) VALUES ('seeded', ?)").run(at);

  type Row = { pr: string; kind: Kind; ext_id: string; author: string; url: string | null; snippet: string; detail: string | null };
  // Revalidate before dispatch: an event on a PR that is no longer in the open list (closed or merged) is never sent.
  const openPrs = new Set(prs.map((r) => `${r.repo}#${r.number}`));
  let allPending = db.prepare('SELECT pr, kind, ext_id, author, url, snippet, detail FROM pr_watch_seen WHERE sent_at IS NULL ORDER BY first_seen, rowid').all() as Row[];
  // Pending review summaries on PRs this pass did not read in full (the change gate skipped them): decided from the stored, unclipped snippet,
  // and closed instead of sent. A clipped or unreadable one stays pending and wakes as before.
  const staleSummaries = allPending.map((r) => ({ r, why: openPrs.has(r.pr) ? storedSummaryNotNeeded(r) : null })).filter((x): x is { r: Row; why: SummaryNotNeeded } => !!x.why);
  if (staleSummaries.length) {
    tx(db, () => { for (const { r, why } of staleSummaries) closeSummary(db, r, why, at, now, !!deps.dryRun); });
    allPending = allPending.filter((r) => !staleSummaries.some((x) => x.r === r));
  }
  const pending = allPending.filter((r) => openPrs.has(r.pr) && !isNotReady(db, r.pr)); // a labeled PR's rows wait, unsent, until the label is gone
  result.cancelled = allPending.filter((r) => !openPrs.has(r.pr)).length;
  // Only a trustworthy list (not empty, not truncated at MAX_PRS) is allowed to retire rows for good, so a gh glitch never loses events.
  // Only Engineer's PR targets: QA's follow PRs by other authors, which are never in this list.
  if (prs.length > 0 && prs.length < MAX_PRS && !partialLists.has(prs) && !deps.dryRun) {
    const gone = allPending.filter((r) => !openPrs.has(r.pr));
    const waiting = (db.prepare("SELECT key, kind, bot, item_key, pr, label, link, ask_ids, woken_at, retries, notification_id, wake_kind, item_kind, item_ref, comment_id, branch_sha_at_wake FROM wake_targets WHERE state = 'waiting' AND kind = 'pr' AND bot = 'Engineer'").all() as WakeTargetRow[]).filter((t) => !openPrs.has(t.pr ?? ''));
    if (gone.length || waiting.length) {
      tx(db, () => {
        const upd = db.prepare("UPDATE pr_watch_seen SET sent_at = ?, delivery = 'cancelled' WHERE pr = ? AND kind = ? AND ext_id = ? AND sent_at IS NULL");
        for (const r of gone) upd.run(at, r.pr, r.kind, r.ext_id);
        for (const t of waiting) endTarget(db, t, 'closed', at);
      });
      console.log(`pr-watch: ${gone.length} pending event(s) cancelled and ${waiting.length} waiting wake target(s) closed (PR no longer open)`);
    }
  }
  result.pending = pending.length;
  // The failure notices (see failNotices): "Engineer is on it" only when one of that PR's new failed checks was in a wake Engineer's webhook accepted this pass.
  const flushFailNotices = () => {
    for (const n of failNotices.splice(0)) {
      try {
        // Sent now, or joined the head's open CI wake that Engineer is working (openWakeCover): either way Engineer is on it.
        const sent = n.extIds.some((x) => !!db.prepare("SELECT 1 FROM pr_watch_seen WHERE pr = ? AND kind = 'failed_check' AND ext_id = ? AND delivery = 'sent'").get(n.pr, x)
          || openCiWake(db, n.pr, /^([0-9a-f]{7,40}):/.exec(x)?.[1] ?? null));
        postNotice(db, { bot: 'Grok Bot', kind: 'ci.failed', category: 'ci', itemKey: `pr:${n.repo}/${n.number}`, text: failNotice(n.link, n.number, n.checks, now, sent), link: n.link, at });
      } catch (e) { console.error(`pr-watch: failure notice on ${n.pr} failed: ${errText(e)}`); }
    }
  };
  const synced = () => {
    flushFailNotices(); if (!deps.dryRun) db.prepare("INSERT INTO pr_watch_meta (key, value) VALUES ('last_sync', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(at); };
  if (!pending.length) { synced(); return result; }

  // A wake sent in the last ABSORB_MS absorbs these events; older open wakes are closed so a new wake can go out.
  const cut = new Date(now.getTime() - ABSORB_MS).toISOString();
  closeExpiredWakes(db, cut, at);
  const absorbs = openWakeCover(db);
  const open = pending.filter((r) => !absorbs(r));
  if (!open.length) { synced(); return result; }

  const actRows = open.filter((r) => isActEvent({ kind: r.kind, snippet: r.snippet, state: (r.detail ? JSON.parse(r.detail) : {}).state }));
  const fyiRows = open.filter((r) => !isActEvent({ kind: r.kind, snippet: r.snippet, state: (r.detail ? JSON.parse(r.detail) : {}).state }));

  const build = (rows: Row[]) => {
    const groups = new Map<string, WatchGroup>();
    const refs: string[] = [];
    for (const r of rows) {
      const i = info.get(r.pr);
      const g = groups.get(r.pr) ?? { pr: r.pr, number: Number(r.pr.split('#')[1]), ...(i?.title ? { title: i.title } : {}), ...(i ? { draft: i.draft } : {}), link: i?.link ?? `https://github.com/ROWSHR/${r.pr.replace('#', '/pull/')}`, events: [], more: 0 };
      const d: Json = r.detail ? JSON.parse(r.detail) : {};
      if (g.events.length < PER_PR) {
        g.events.push({ author: r.author, kind: r.kind, url: r.url ?? '', snippet: r.snippet, path: d.path ?? null, line: d.line ?? null, outdated: !!d.outdated, ...(r.kind === 'failed_check' || isBlockerKind(r.kind) ? { check: d.check, sha: d.sha, run: d.run } : {}) });
        refs.push(`${r.pr}:${r.kind}:${r.ext_id.split('#').pop()!.split('/').pop()}`);
      } else g.more++;
      groups.set(r.pr, g);
    }
    const list = [...groups.values()];
    const entries: WakeEntry[] = rows.map((r) => {
      const [repo, num] = [r.pr.split('#')[0], Number(r.pr.split('#')[1])];
      const d: Json = r.detail ? JSON.parse(r.detail) : {};
      const sha = info.get(r.pr)?.sha ?? null;
      const base = { pr: r.pr, sha, link: r.url ?? info.get(r.pr)?.link ?? null };
      if (hasBlockerCard(r.kind) || r.kind === 'base_behind') {
        const bref = blockerRef(repo, num, info.get(r.pr)?.link ?? '', { kind: r.kind, ext_id: r.ext_id, url: r.url ?? '', snippet: r.snippet, sha: d.sha, check: d.check });
        const at7 = bref.sha.slice(0, 7);
        const what = r.kind === 'failed_check' ? `failed check "${d.check ?? r.snippet}"` : BLOCKER_WORDS[r.kind] ?? r.kind;
        if (r.kind === 'base_behind') return { ...base, key: blockerItemKey(r.pr, r.kind, r.ext_id), kind: r.kind, ref: `${r.pr} ${r.snippet}`, label: `#${num} behind base` };
        // A check cancelled by its job timeout is a hang: the ledger stored the likely hung test (detail.hang), so the card carries it.
        const hang = r.kind === 'failed_check' ? (db.prepare("SELECT json_extract(detail, '$.hang') AS hang FROM work_items WHERE pr = ? AND kind = 'failed_check' AND json_extract(detail, '$.check') = ?").get(r.pr, d.check ?? r.snippet) as { hang: string | null } | undefined)?.hang : null;
        if (hang) bref.text = `${bref.text} (cancelled by the job timeout, a hang; ${String(hang).slice(0, 1500)})`;
        const hangNote = (hang ? ` (cancelled by the job timeout, a hang; ${String(hang).slice(0, 300).replace(/\s+/g, ' ')})` : '') + (r.kind === 'failed_check' ? checkDiagnosisNote(db, r.pr, d.check ?? r.snippet, now) + noFixPathNote(db, r.pr, d.check ?? r.snippet, bref.sha) : '');
        // The card Engineer can actually raise: a placeholder the script closed is never handed back (ab raise refuses an answered id, GB-330);
        // blockerCardFor is read-only, so a dry run names the same card the real run writes.
        if (!deps.dryRun) ensureBlockerPlaceholder(db, bref, now);
        const cardLine = blockerCardLine(blockerCardFor(db, bref));
        const key = r.kind === 'failed_check' ? checkItemKey(repo, num, d.check ?? r.snippet) : blockerItemKey(r.pr, r.kind, r.ext_id);
        // A review-gate blocker's state is its text (which approvals are missing), not the head: bot-wake's SHA_FREE_KINDS dedups it across pushes.
        return { ...base, key, kind: r.kind === 'failed_check' ? 'check' : r.kind, ...(SHA_FREE_KINDS.has(r.kind) ? { state: r.snippet.replace(GATE_STALE_NOTE, '') } : {}), ref: `${r.pr} ${what} at ${at7}${hangNote} -> ${cardLine}`, label: `#${num} ${what}`.trim(), link: r.kind === 'failed_check' ? (d.run ?? r.url ?? null) : base.link };
      }
      const id = commentIdOf(r.url) ?? `x${createHash('sha256').update(r.ext_id).digest('hex').slice(0, 10)}`;
      const noun = r.kind === 'review' ? 'review' : 'comment';
      const act = isActEvent({ kind: r.kind, snippet: r.snippet, state: d.state });
      const repeat = typeof d.repeat_of === 'string' ? d.repeat_of : null;
      if (act && !repeat && !deps.dryRun && d.body !== false && commentIdOf(r.url)) ensurePlaceholder(db, { repo, number: num, prLink: info.get(r.pr)?.link ?? '', author: r.author, url: r.url ?? '', snippet: r.snippet, path: d.path ?? null, line: d.line ?? null, review: r.kind === 'review' }, now);
      const cardId = repeat ?? placeholderIdFor(db, num, id);
      return act
        ? { ...base, key: commentKey(repo, num, id), kind: noun, ref: `${r.pr} ${noun} ${id.replace(/^r/, '')} by ${r.author} ${repeat ? repeatFindingRef(db, repeat) : `-> card ${cardId} (re-raise this id)`}`, label: `#${num} ${noun} ${id.replace(/^r/, '')}`, comment_id: id }
        : { ...base, key: commentKey(repo, num, id), kind: noun, ref: `${r.pr} ${noun} ${id.replace(/^r/, '')} by ${r.author}`, label: `#${num} ${noun} ${id.replace(/^r/, '')}`, comment_id: id };
    });
    return { groups, refs, list, entries };
  };

  const markSent = (rows: Row[]) => {
    const upd = db.prepare("UPDATE pr_watch_seen SET sent_at = ?, delivery = 'sent' WHERE pr = ? AND kind = ? AND ext_id = ? AND sent_at IS NULL");
    for (const r of rows) upd.run(at, r.pr, r.kind, r.ext_id);
  };

  const recordActWake = (sent: Row[]) => {
    db.prepare("INSERT OR IGNORE INTO tasks (id, title, state) VALUES (?, 'Watch Eric''s open PRs for new feedback', 'building')").run(TASK);
    const w = db.prepare('INSERT INTO wakes (task_id, bot, reason, event_ids, cycle, sent_at, send_ok, created_at) VALUES (?, ?, ?, ?, 1, ?, 1, ?)')
      .run(TASK, 'engineer', 'pr_watch', JSON.stringify([...new Set(sent.map((r) => r.pr)), ...sent.map(eventKeyOf)]), at, at);
    wakeEvent('wake.sent', { id: Number(w.lastInsertRowid), task_id: TASK, bot: 'engineer', reason: 'pr_watch', cycle: 1 }, { outcome: 'delivered', at, reason: 'pr_watch' });
  };

  const sendAct = async (rows: Row[]) => {
    if (!rows.length) return false;
    const keep: Row[] = [];
    for (const r of rows) {
      if (r.url && commentIdOf(r.url) && commentCovered(db, r.url, Number(r.pr.split('#')[1]), () => commentSaid(db, r.url!, (r.detail ? JSON.parse(r.detail) : {}).created_at))) {
        markSent([r]);
        const id = commentIdOf(r.url ?? '');
        if (id) {
          const itemKey = commentKey(r.pr.split('#')[0], Number(r.pr.split('#')[1]), id);
          const t = db.prepare(`SELECT key, kind, bot, item_key, pr, label, link, ask_ids, woken_at, retries, notification_id, wake_kind, item_kind, item_ref, comment_id, branch_sha_at_wake FROM wake_targets WHERE item_key = ? AND state = 'waiting'`).get(itemKey) as WakeTargetRow | undefined;
          if (t) endTarget(db, t, 'acted', at);
        }
        continue;
      }
      keep.push(r);
    }
    rows = keep;
    if (!rows.length) return false;
    const { groups, refs, list, entries } = build(rows);
    // Approvals ride this wake as an FYI block: not items, so no placeholder and no tracking.
    const fyi = fyiRows.length ? build(fyiRows).list : [];
    const text = fyi.length ? `${wakeText(list)}\n\nFYI (no action required):\n${wakeText(fyi)}` : wakeText(list);
    const payload: PrWatchPayload = { event: 'pr.watch', to_bot: 'Engineer', agent_id: deps.agentId ?? loadAttentionConfig().engineerAgentId, text, prs: list, ...(fyi.length ? { fyi } : {}), instruction: fyi.length ? `${INSTRUCTION} ${FYI_LINE}` : INSTRUCTION, read_more: 'ab context --bot Engineer' };
    if (deps.dryRun) {
      result.payload = withWake(payload, 'act', entries);
      return true;
    }
    // markSent (and the wakes row) run inside the delivery's own transaction, so a crash never leaves a sent wake unmarked.
    // A row whose item key its proof would be refused for was left out of the wake (wakeBot): it stays pending, and the rest still go out.
    const delivered = rows.filter((_, i) => !unprovableKeys([entries[i].key]).length);
    const onDelivered = () => { markSent([...delivered, ...fyiRows]); recordActWake(delivered); };
    const ok = await wakeBot({ db, kind: 'act', bot: 'engineer', items: entries, send, payload, task: TASK, at, refs, onDelivered, okLine: `pr-watch: woke Engineer (act) for ${rows.length} event(s) on ${groups.size} PR(s)${fyi.length ? ` plus ${fyiRows.length} FYI` : ''}`, failLine: `pr-watch: Engineer's webhook did not accept the act wake; ${rows.length} event(s) stay pending` });
    return ok;
  };

  let actOk = false;
  try { actOk = await sendAct(actRows); } finally { flushFailNotices(); }
  synced();
  result.woke = actOk;
  return result;
}

/** Close expired pr-watch wakes. Outcome comes from act wake_targets on the PRs in event_ids (not woken_at, which a re-wake rewrites): waiting items are pass_through, proved items real_work, none nothing. */
function closeExpiredWakes(db: DatabaseSync, cut: string, at: string): void {
  const rows = db.prepare('SELECT id, sent_at, event_ids FROM wakes WHERE task_id = ? AND done_at IS NULL AND sent_at <= ?').all(TASK, cut) as { id: number; sent_at: string; event_ids: string }[];
  for (const w of rows) {
    let prs: string[] = [];
    try { prs = (JSON.parse(w.event_ids) as unknown[]).filter((x): x is string => typeof x === 'string' && !x.includes(':')); } catch { /* leave empty */ }
    const counts = prs.length
      ? db.prepare(`SELECT COUNT(*) FILTER (WHERE state = 'waiting') AS waiting, COUNT(*) FILTER (WHERE state = 'acted') AS acted
          FROM wake_targets WHERE bot = 'Engineer' AND wake_kind = 'act' AND pr IN (${prs.map(() => '?').join(',')})`).get(...prs) as { waiting: number; acted: number }
      : { waiting: 0, acted: 0 };
    const outcome = counts.waiting > 0 ? 'pass_through' : counts.acted > 0 ? 'real_work' : 'nothing';
    wakesAboutToClose(db, 'id = ?', [w.id], outcome, at, counts.waiting > 0 ? 'pr_watch_superseded' : 'pr_watch_closed');
    db.prepare('UPDATE wakes SET done_at = coalesce(done_at, ?), outcome = coalesce(outcome, ?) WHERE id = ?').run(at, outcome, w.id);
  }
}

/** Sends through Engineer's own webhook only: with no webhook nothing is sent, and it never falls back to Grok Bot's. Never logs a URL or secret. */
export function makePrWatchSend(db: DatabaseSync, opts: DeliverOpts = {}): PrWatchSend {
  return makeBotSend<PrWatchPayload>(db, opts);
}

/** pr_watch_meta.last_sync older than this means the watcher is not finishing passes. */
export const STALE_SYNC_MS = 10 * 60_000;

/** A heartbeat tick due every FREEZE_TICK_MS that lands more than FREEZE_GAP_MS late means the box (or this process) was frozen in between. */
const FREEZE_TICK_MS = 5_000;
const FREEZE_GAP_MS = 30_000;

/** Frozen time seen by the heartbeat: tick() records how late each tick landed past FREEZE_GAP_MS; frozenSince() sums the frozen time after a moment. */
export function freezeClock(startMs: number) {
  let last = startMs;
  const gaps: { end: number; ms: number }[] = [];
  return {
    tick(atMs: number) {
      const late = atMs - last - FREEZE_TICK_MS;
      if (late > FREEZE_GAP_MS) gaps.push({ end: atMs, ms: late });
      if (gaps.length > 100) gaps.shift();
      last = atMs;
    },
    frozenSince: (sinceMs: number) => gaps.reduce((sum, g) => sum + Math.max(0, Math.min(g.ms, g.end - sinceMs)), 0),
  };
}
export type FreezeClock = ReturnType<typeof freezeClock>;

/**
 * Reports (once per failure-hook dedupe window, the age digits are normalized) when pr-watch has not finished a pass in STALE_SYNC_MS. Returns whether it is stale.
 * Frozen box time is not counted (Eric, Dec 14 2026, card grok-bots-pr-watch-box-freeze: "Yes, skip frozen time"), and the pass that just ended
 * (it stamped last_sync at passStart) is fresh however long it ran.
 */
export function syncWatchdog(db: DatabaseSync, now: Date, frozen?: FreezeClock, passStart?: Date): boolean {
  const last = metaGet(db, 'last_sync');
  if (!last) return false;
  const lastMs = Date.parse(last);
  if (passStart && lastMs >= passStart.getTime()) return false;
  frozen?.tick(now.getTime());
  const age = now.getTime() - lastMs - (frozen?.frozenSince(lastMs) ?? 0);
  if (!(age > STALE_SYNC_MS)) return false;
  void reportFailure(db, { kind: 'pr-watch', ref: 'last_sync stale', error: `pr_watch_meta.last_sync is ${Math.round(age / 60_000)} min old not counting frozen box time (${last}); pr-watch is not finishing passes`, now });
  return true;
}

/** Delay before the pass after one the box was frozen during. */
export const AFTER_FREEZE_MS = 1_000;
/**
 * The delay before pr-watch's next pass: AFTER_FREEZE_MS when the box was frozen during the pass that just ended, else normal(). The PRs that
 * pass read before the freeze were read with stale data (rows-backend#2897, Dec 30 2026: the box was suspended from 12:45 to 1:53 PM ET in the
 * middle of a pass, the `test` rerun went green meanwhile, and the ledger kept ci_running until a pass after the resume read the PR again).
 *
 * @example
 * ```ts
 * import { delayAfterPass, freezeClock, AFTER_FREEZE_MS } from './pr-watch.ts'
 * const t0 = Date.parse('2026-12-30T17:44:42Z')
 * const calm = freezeClock(t0)
 * calm.tick(t0 + 5_000)
 * assert.equal(delayAfterPass(calm, t0, t0 + 10_000, () => 60_000), 60_000)
 * const slept = freezeClock(t0)
 * assert.equal(delayAfterPass(slept, t0, t0 + 4_121_693, () => 60_000), AFTER_FREEZE_MS)
 * ```
 */
export function delayAfterPass(clock: FreezeClock, passStartMs: number, nowMs: number, normal: () => number): number {
  clock.tick(nowMs);
  return clock.frozenSince(passStartMs) > 0 ? AFTER_FREEZE_MS : normal();
}

/**
 * Runs inside the server; overlapping runs are skipped. Adaptive (nextPrWatchDelay) unless everyMs is given, which means a fixed interval; when
 * adaptive, a pass the box was frozen during is followed at once by another (delayAfterPass). Returns a stop function.
 * @no-example starts real timers and a poller inside the server; delayAfterPass and nextPrWatchDelay carry the examples
 */
export function startPrWatchTimer(db: DatabaseSync, send: PrWatchSend, deps: PrWatchDeps = {}, now: () => Date = () => new Date(), everyMs?: number): () => void {
  const how = everyMs ? `every ${Math.round(everyMs / 60_000)} min` : `adaptive (${PR_WATCH_ACTIVE_MS / 60_000} min with active work, ${PR_WATCH_IDLE_MS / 60_000} min idle, ${PR_WATCH_SLOW_MS / 60_000} min when the rate limit is low)`;
  console.log(`pr-watch timer on: ${how}, reads GitHub only, wakes Engineer on new comments, reviews and failed checks`);
  // A wedged poller is never silent: a pass that throws or hangs leaves last_sync behind, and the watchdog reports that once per failure-hook window.
  const clock = freezeClock(now().getTime());
  const beat = setInterval(() => clock.tick(now().getTime()), FREEZE_TICK_MS);
  beat.unref?.();
  let passStart = now().getTime();
  const tick = async () => { const start = now(); passStart = start.getTime(); try { return await runPrWatch(db, start, send, deps); } finally { syncWatchdog(db, now(), clock, start); } };
  const next = () => delayAfterPass(clock, passStart, now().getTime(), () => nextPrWatchDelay(db, now()));
  const stop = everyMs ? startPoller('pr-watch', tick, everyMs) : startAdaptivePoller('pr-watch', tick, next);
  return () => { clearInterval(beat); stop(); };
}

// ---------- backfill CLI ----------

const TABLES = ['pr_watch_seen', 'pr_watch_prs', 'pr_watch_meta'];

/** A throwaway in-memory copy of the watcher's tables from the DB file (none yet: empty), run through the same migration. The file is opened read-only. */
function scratchCopy(path: string): DatabaseSync {
  const mem = open(':memory:');
  let src: DatabaseSync | null = null;
  try {
    src = new DatabaseSync(path, { readOnly: true });
  } catch { /* no DB yet */ }
  if (src) {
    for (const t of TABLES) {
      const have = (src.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
      const cols = (mem.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name).filter((c) => have.includes(c));
      if (!cols.length) continue;
      const ins = mem.prepare(`INSERT INTO ${t} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
      for (const r of src.prepare(`SELECT ${cols.join(',')} FROM ${t}`).all() as Json[]) ins.run(...cols.map((c) => r[c]));
    }
    src.close();
    // The copy kept the old rows as they were; label them like open() does on the real DB.
    migratePrWatch(mem);
  }
  return mem;
}

const LABEL: Record<PlanItem['state'], string> = { new: 'NEW      ', resent: 'RE-SENT  ', retry: 'RETRY    ', sent: 'already sent', seeded: 'seeded, not sent' };
const show = (i: PlanItem) => `${LABEL[i.state].padEnd(16)} ${i.pr}${i.draft ? ' (draft)' : ''} ${i.kind} ${i.where}\n${' '.repeat(17)}${i.url}`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dry = process.argv.includes('--dry-run');
  if (!dry && !process.argv.includes('--once')) {
    console.error('usage: node --env-file-if-exists=.env src/pr-watch.ts --dry-run | --once');
    process.exit(2);
  }
  if (dry) {
    const r = await runPrWatch(scratchCopy(loadDbPath()), new Date(), async () => false, { dryRun: true });
    console.log(`${r.prs} open PR(s) read, ${r.failed} unreadable; ${r.pending} event(s) would go in the next wake, ${r.cancelled} cancelled (PR no longer open)`);
    for (const i of r.items) console.log(show(i));
    if (r.payload) console.log(`--- text sent to Engineer ---\n${r.payload.text}`);
    else console.log('nothing would wake Engineer');
  } else {
    const db = open(loadDbPath());
    const r = await runPrWatch(db, new Date(), makePrWatchSend(db));
    console.log(`woke=${r.woke} prs=${r.prs} failed=${r.failed} found=${r.found} resent=${r.resent} pending=${r.pending} cancelled=${r.cancelled}`);
    for (const i of r.items.filter((x) => x.state === 'new' || x.state === 'resent' || x.state === 'retry')) console.log(show(i));
  }
}




/**
 * A blocker that is gone on a PR this pass read in full: its pending row is cancelled (never sent), its waiting wake target is closed,
 * and its untouched placeholder card is closed. Comment and review rows are never touched here.
 */
function clearGoneBlockers(db: DatabaseSync, pr: string, present: Set<string>, at: string, now: Date): void {
  const kinds = ['failed_check', ...BLOCKER_KINDS];
  const inKinds = kinds.map((k) => `'${k}'`).join(',');
  const rows = db.prepare(`SELECT kind, ext_id, url, snippet, detail, sent_at FROM pr_watch_seen WHERE pr = ? AND kind IN (${inKinds}) AND delivery IS NOT 'cancelled'`).all(pr) as { kind: string; ext_id: string; url: string | null; snippet: string; detail: string | null; sent_at: string | null }[];
  const gone = rows.filter((r) => !present.has(`${r.kind}\n${r.ext_id}`));
  if (!gone.length) return;
  const [repo, num] = [pr.split('#')[0], Number(pr.split('#')[1])];
  tx(db, () => {
    const upd = db.prepare("UPDATE pr_watch_seen SET sent_at = ?, delivery = 'cancelled' WHERE pr = ? AND kind = ? AND ext_id = ? AND sent_at IS NULL");
    for (const r of gone) upd.run(at, pr, r.kind, r.ext_id);
    // A blocker that was already sent is labelled too, so pr-watch can tell it coming back from one that was handled.
    const label = db.prepare("UPDATE pr_watch_seen SET delivery = 'cancelled' WHERE pr = ? AND kind = ? AND ext_id = ? AND sent_at IS NOT NULL");
    for (const r of gone) if (isBlockerKind(r.kind)) label.run(pr, r.kind, r.ext_id);
  });
  const waiting = db.prepare("SELECT key, kind, bot, item_key, pr, label, link, ask_ids, woken_at, retries, notification_id, wake_kind, item_kind, item_ref, comment_id, branch_sha_at_wake FROM wake_targets WHERE state = 'waiting' AND kind = 'pr' AND pr = ? AND bot = 'Engineer'").all(pr) as WakeTargetRow[];
  for (const r of gone) {
    const d: Json = r.detail ? JSON.parse(r.detail) : {};
    const itemKey = r.kind === 'failed_check' ? checkItemKey(repo, num, d.check ?? r.snippet) : blockerItemKey(pr, r.kind, r.ext_id);
    const legacyKey = r.kind === 'failed_check' ? 'chk:' + `${repo}/${num}:${d.check ?? r.snippet}` : itemKey; // minted with the raw name before checkItemKey
    // A failed check whose name fails again on a newer head is still failing: its target stays.
    if (r.kind === 'failed_check' && [...present].some((k) => k.startsWith('failed_check\n') && k.endsWith(`:${d.check ?? r.snippet}`))) continue;
    const t = waiting.find((w) => w.item_key === itemKey || w.item_key === legacyKey);
    if (t) endTarget(db, t, 'closed', at);
    // The last blocker of its kind is gone (not just an older head's): its return is a new episode, so forget the wake already delivered for it.
    if (isBlockerKind(r.kind) && ![...present].some((k) => k.startsWith(r.kind + '\n'))) forgetWakeState(db, 'Engineer', wakeSubject({ kind: r.kind, pr, key: itemKey }));
    if (r.sent_at && hasBlockerCard(r.kind as Kind)) closeBlockerPlaceholder(db, blockerPlaceholderId(blockerRef(repo, num, '', { kind: r.kind as Kind, ext_id: r.ext_id, url: r.url ?? '', snippet: r.snippet, sha: d.sha, check: d.check })), now);
  }
}
