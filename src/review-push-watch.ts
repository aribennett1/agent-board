import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { DeliverOpts } from './deliver.ts';
import { makeBotSend, NOTICE_TAIL, wakeBot, type WakeEntry } from './bot-wake.ts';
import { tx } from './board.ts';
import { loadDbPath, loadReviewPushConfig, type ReviewPushConfig } from './config.ts';
import { emit } from './telemetry.ts';
import { errText, ghRun, startPoller } from './gh.ts';
import { reportFailure } from './failure-hook.ts';
import { liveReviewPrs, openDraftPrs } from './review-stale-drafts.ts';
import { reconcileReviewWork, type ReviewWorkDeps } from './work-ledger.ts';
import { draftedPrKeys, qaRecordsOf } from './feed.ts';
import { ownEditsSame, ownEditsSameOnBase } from './merge-only-cards.ts';
import { recordReviewBase } from './base-gate.ts';
import { autoPassMergeOnly, checkBaseMergePush, type BaseMergeFn, type MergePassFn } from './merge-pass.ts';
import { closeEndedCards, closeStaleReadyCards, endedCardPrs } from './ready-upkeep.ts';
import { labelConflicts, type AddLabel, type RemoveLabel } from './conflict-label.ts';
import { noopReviewPush, type NoopFn, type NoopReason } from './review-push-noop.ts';
import { recordActivity } from './activity.ts';
import { shadowLegacySkip } from './disposition-log.ts';
import type { NoopProof } from './disposition.ts';
import { workflowRun } from './workflow-log.ts';
import { defaultLastQaCall, HOLD_MAX_MS, qaReviewInFlight, type InFlightReason, type LastQaCall } from './review-push-inflight.ts';
import { prDataAsync } from '../bin/gh-enrich.mjs';

// Wakes QA once per new head SHA on teammate PRs where Eric is asked to review or has reviewed.
// - Reads only: two gh searches (review-requested, reviewed-by) list the PRs; per changed PR, gh api compare plus the PR's commit list check for a base-merge-only push.
// - GitHub drops a reviewer from requested reviewers once he submits, hence the reviewed-by search. A PR with no ledger row starts from the commit of his latest review, if any.
// - review_push_seen holds the last SHA handed over per PR. It changes only after the wake was delivered (or the push was
//   skipped as merge-only), so a failed delivery or gh error retries next tick and a SHA is never sent twice.
// - A PR with an open drafted comment on the board is in scope too (gh pr view), even when Eric is not requested or has not reviewed it (a teammate PR QA reviewed).
//   On a new head, deps.hide hides the open comments whose code changed (src/review-stale-drafts.ts); the wake names them so QA rechecks (re-raise or addressed).
// - A push QA would find nothing new in is not woken for (src/review-push-noop.ts: QA already recorded this head, same tree, rebase or clean merge only,
//   an equivalent tree QA passed, docs-only change; Eric, Dec 24 2026 5:21 PM ET). It is recorded like a merge-only skip, with one activity line and an
//   avoided-wake telemetry row. A listed PR that GitHub says is no longer open is dropped (pr_closed). Hidden comments and hand-resolved merges always wake QA.
// - A burst is one wake, and QA is never woken for a PR it is still reviewing (Eric, Dec 24 2026: "coalesce bursts", "active jobs"). A new head
//   that needs review while QA's last wake about that PR is still in flight (src/review-push-inflight.ts: its wake target is waiting, it made ab calls
//   on the PR in the last 10 minutes, or the wake is still queued in the outbox) is deferred: the ledger stays on the head QA was handed, the newest
//   head and any comments hidden meanwhile wait in review_push_held, and once the job ends ONE wake covers last_sha..latest head. Later pushes in
//   the burst only move the held head. Unsure, or held longer than HOLD_MAX_MS, wakes. No-op pushes are still decided first and never wake.
// - Every PR changed in one tick rides in one wake to QA's own webhook. It is an act wake (src/bot-wake.ts): each PR is an item and wake target, and src/rewake.ts wakes QA again after 10 minutes if nothing from it lands on the board for that PR.

type Json = Record<string, any>;

export const TASK = 'review-push-watch';
export { NOTICE_TAIL };
export const INSTRUCTION = `New commits landed on PRs you are reviewing for Eric. For each PR, review only the changes since prev_sha: read git diff prev_sha..new_sha and check whether your earlier findings on that PR are fixed; do not re-review the whole PR. Only when prev_sha is null (your first look) review the whole PR. When a PR has merge_delta, only merges of its base came since merge_delta.from (whatever your verdict there), and a merge differs from the clean merge: review just those files and hunks (do not re-review the PR or the base's changes), keep your earlier findings and verdict unless those hunks change them, and post nothing new when nothing changed. Then refresh your draft review. A comment listed in hidden_comments is hidden from Eric because its code changed: re-raise it at the new lines and head, or mark it addressed (ab review-status <repo>#<pr> <id> addressed --note "fixed at <sha>"). Never write to GitHub without his OK. ${NOTICE_TAIL}`;

export type Gh = (args: string[]) => Promise<string>;
export type PushPr = { number: number; url: string; title: string; prev_sha: string | null; new_sha: string; hidden_comments?: string[];
  /** A hand-resolved merge since QA's pass: only these files and hunks differ from the clean merge. */
  merge_delta?: { from: string; files: string[]; hunks: string } };
export type PushPayload = {
  event: 'pr.review_push';
  to_bot: 'QA';
  agent_id: string;
  repo: string;
  text: string;
  prs: PushPr[];
  instruction: string;
  read_more: 'ab context --bot QA';
};
export type PushSend = (payload: PushPayload) => Promise<boolean>;
/** Hides the open drafted comments of repoName#pr whose code changed at sha; resolves their ids. */
export type Hide = (repoName: string, pr: number, sha: string) => Promise<string[]>;
/** Retires the drafted review of repoName#pr, whose PR is no longer open (src/review-stale-drafts.ts). */
export type Retire = (repoName: string, pr: number, state: 'merged' | 'closed') => Promise<unknown>;
export type PushDeps = { gh?: Gh; hide?: Hide; retire?: Retire; send: PushSend; now?: () => Date; config?: ReviewPushConfig; dryRun?: boolean; work?: ReviewWorkDeps | false;
  /** True only when the PR's own edits are known to be the same at prev and new (default: ownEditsSame or ownEditsSameOnBase on the local rows-backend clone). */
  unchangedEdits?: (base: string, prev: string, next: string) => boolean;
  mergePass?: MergePassFn;
  /** Base-merge-only push since prev, whatever QA's verdict (default: checkBaseMergePush on the local rows-backend clone). */
  baseMerge?: BaseMergeFn;
  /** Why this push is a no-op for QA, or null to wake (default: noopReviewPush on the local rows-backend clone). */
  noop?: NoopFn;
  /** QA's latest ab call naming the PR (default: telemetry; off under an injected gh unless given). null turns the telemetry check off. */
  lastQaCall?: LastQaCall | null;
  addLabel?: AddLabel; removeLabel?: RemoveLabel };
export type NoopPr = PushPr & { reason: NoopReason; from: string | null; files?: string[] };
/** A head that needs review, held while QA's review of the PR is in flight: qa_since is that wake, held_since the first deferral, held_sha the head held before. */
export type HeldPr = PushPr & { reason: InFlightReason; qa_since: string; held_since: string; held_sha: string | null };
type HeldRow = { sha: string; since: string; hidden: string };
const parseIds = (s: string | undefined): string[] => { try { const v = JSON.parse(s ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
export type PushResult = { seen: number; noop: NoopPr[]; held: HeldPr[]; closed: number[]; requested?: { number: number; url: string; title: string; sha: string; base?: string }[]; review_work?: { dispatched: string[]; resolved: string[] }; woke: PushPr[]; merged: PushPr[]; reviewed: PushPr[]; retired: { number: number; state: 'merged' | 'closed' }[]; failed: number; delivered: boolean };

const defaultGh: Gh = (args) => ghRun(args, 'review-push-watch', args[0] === 'api' ? 'api compare' : 'pr list');

const note = (kind: string, outcome: string, f: { repo: string; pr?: number; sha?: string; meta?: Json }) => {
  try {
    emit({ source: 'script', kind: `review_push.${kind}`, outcome, bot: 'qa', repo: f.repo, pr: f.pr ?? null, sha: f.sha ?? null, meta: f.meta ?? null });
  } catch { /* telemetry never blocks the watcher */ }
};

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when every one of the PR's own commits is a merge of its base branch into the head. Commits that came in with the base are ignored when prShas is given. Any doubt (empty, truncated or odd compare) is false. */
export function isBaseMergeOnly(compare: Json, base: string, prShas?: Set<string>): boolean {
  let commits = compare?.commits;
  if (!Array.isArray(commits) || !commits.length || Number(compare.total_commits ?? commits.length) > commits.length) return false;
  if (prShas) commits = commits.filter((c: Json) => prShas.has(String(c?.sha)));
  if (!commits.length) return false;
  const b = esc(base);
  const re = new RegExp(`^Merge (?:remote-tracking )?branch '(?:origin/)?${b}'`);
  return commits.every((c: Json) => Array.isArray(c?.parents) && c.parents.length > 1 && re.test(String(c?.commit?.message ?? '')));
}

type Candidate = { number: number; url: string; title: string; base: string; sha: string; requested?: boolean; author: string; mergeable: string | null; labels: string[] };

async function listCandidates(gh: Gh, cfg: ReviewPushConfig, drafted: number[] = []): Promise<{ cands: Candidate[]; ended: PushResult['retired']; closed: number[] }> {
  const search = (q: string) => gh(['pr', 'list', '--repo', cfg.repo, '--state', 'open', '--search', `${q}:${cfg.login}`, '--limit', '100', '--json', 'number,url,headRefOid,baseRefName,author,title,mergeable,labels,state']);
  const outs = await Promise.all([search('review-requested'), search('reviewed-by')]);
  const me = cfg.login.toLowerCase();
  const byNumber = new Map<number, Json>();
  const requested = new Set((JSON.parse(outs[0]) as Json[]).map((p) => Number(p.number)));
  // The search index can lag a merge or close by minutes: a row GitHub already marks as not open wakes nobody (pr_closed).
  const closed = new Set<number>();
  for (const o of outs) for (const p of JSON.parse(o) as Json[]) {
    if (p.state && p.state !== 'OPEN') closed.add(Number(p.number));
    else byNumber.set(Number(p.number), p);
  }
  for (const n of closed) byNumber.delete(n);
  // PRs QA has an open draft on, whoever asked for the review: not found by the searches above.
  const ended: PushResult['retired'] = [];
  for (const n of drafted.filter((n) => !byNumber.has(n))) {
    try {
      const p = JSON.parse(await gh(['pr', 'view', String(n), '--repo', cfg.repo, '--json', 'number,url,headRefOid,baseRefName,author,title,state'])) as Json;
      if (p.state === 'OPEN') byNumber.set(n, p);
      else if (p.state === 'MERGED' || p.state === 'CLOSED') ended.push({ number: n, state: p.state === 'MERGED' ? 'merged' : 'closed' });
    } catch (e) { console.error(`review-push-watch: could not read drafted #${n}: ${errText(e)}`); }
  }
  const cands = [...byNumber.values()]
    .filter((p) => String(p.author?.login ?? '').toLowerCase() !== me && p.headRefOid && Number(p.number) > 0)
    .map((p) => ({ number: Number(p.number), url: String(p.url), title: String(p.title ?? ''), base: String(p.baseRefName ?? ''), sha: String(p.headRefOid), requested: requested.has(Number(p.number)),
      author: String(p.author?.login ?? ''), mergeable: p.mergeable ?? null, labels: ((p.labels ?? []) as Json[]).map((l) => String(l.name)) }));
  return { cands, ended, closed: [...closed] };
}

/** commit_id of the login's latest submitted review, or null when there is none. */
async function lastReviewedSha(gh: Gh, cfg: ReviewPushConfig, n: number): Promise<string | null> {
  const me = cfg.login.toLowerCase();
  const out = await gh(['api', `repos/${cfg.repo}/pulls/${n}/reviews`, '--paginate', '--jq', '.[]']);
  const mine = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Json).filter((r) => String(r.user?.login ?? '').toLowerCase() === me && r.submitted_at && r.commit_id);
  mine.sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at)));
  return mine.length ? String(mine[mine.length - 1].commit_id) : null;
}

/** The PR's own commit SHAs. An empty set (truncated at GitHub's 250 cap) makes isBaseMergeOnly say false. */
async function prCommitShas(gh: Gh, cfg: ReviewPushConfig, n: number): Promise<Set<string>> {
  const out = await gh(['api', `repos/${cfg.repo}/pulls/${n}/commits`, '--paginate', '--jq', '.[].sha']);
  const shas = out.split('\n').map((l) => l.trim()).filter(Boolean);
  return new Set(shas.length >= 250 ? [] : shas);
}

const NOOP_WHY: Record<NoopReason, string> = {
  qa_recorded: 'QA already recorded this head',
  same_tree: 'same tree as the head QA was last handed',
  rebase_only: 'rebase or clean base merge only: the PR merged onto the base tip is the same tree as before',
  qa_passed_tree: 'the PR merged onto the base tip is the same tree as a head QA passed',
  non_code: 'only non-code files changed',
  clean_base_merge: 'only merges of the base since then, each the same tree as its clean merge',
};

const HELD_WHY: Record<InFlightReason, string> = {
  wake_queued: 'a QA wake for this PR is still queued',
  qa_working: 'QA is working on this PR right now',
  qa_not_acted: 'QA has not finished its last wake for this PR',
};

/** One activity line, one skip note and one avoided-wake row per skipped head. The ledger moves to the head in the same pass, so a head is logged once. */
function noteNoop(db: DatabaseSync, repo: string, repoName: string, p: NoopPr): void {
  const since = p.from && p.from !== p.new_sha ? ` (since ${p.from.slice(0, 7)})` : '';
  const files = p.files ? ` (${p.files.slice(0, 5).join(', ')})` : '';
  note('skip', p.reason, { repo, pr: p.number, sha: p.new_sha, meta: { from: p.from, ...(p.files ? { files: p.files.slice(0, 20) } : {}) } });
  workflowRun({ name: 'review_push_noop', outcome: p.reason, key: `${repo}#${p.number}@${p.new_sha}`, repo, pr: p.number, sha: p.new_sha, avoidedWakes: 1, reason: p.files?.join(', ') });
  recordActivity(db, { bot: 'board', kind: 'review_push_skip', category: 'qa_review', itemKey: `${repoName}#${p.number}`, source: 'script',
    text: `QA not woken for ${repoName}#${p.number} at ${p.new_sha.slice(0, 7)}${since}: ${NOOP_WHY[p.reason]}${files}.` });
}

const messageText = (prs: PushPr[]) => `New commits on ${prs.length} PR(s) you are reviewing:\n${prs.map((p) => `- #${p.number} ${p.title} ${p.url} (${p.prev_sha ? `${p.prev_sha.slice(0, 7)}..${p.new_sha.slice(0, 7)}` : `first look at ${p.new_sha.slice(0, 7)}`})${p.merge_delta ? ` base merge only: review just merge_delta (${p.merge_delta.files.length} file(s))` : ''}`).join('\n')}`;

/**
 * One pass, then review coverage (src/work-ledger.ts reconcileReviewWork): every open review request to Eric has QA work, a legit wait or a card.
 * Never throws; safe to run any number of times and after restarts.
 */
export async function runReviewPushWatch(db: DatabaseSync | null, deps: PushDeps): Promise<PushResult> {
  const result = await runPushPass(db, deps);
  // An injected gh (tests) runs coverage only when the test asks for it (deps.work).
  if (!db || deps.dryRun || deps.work === false || (deps.gh && !deps.work) || !result.requested) return result;
  try {
    const cfg = deps.config ?? loadReviewPushConfig();
    const repoName = cfg.repo.split('/').pop()!;
    const live: ReviewWorkDeps = { qaRecords: qaRecordsOf, prFacts: deps.gh ? undefined : (n) => prDataAsync(repoName, n, cfg.repo.split('/')[0]) as Promise<Json | null>, drafted: () => new Set(draftedPrKeys(db).filter((k) => k.repo === repoName).map((k) => k.number)) };
    result.review_work = await reconcileReviewWork(db, repoName, result.requested, (deps.now ?? (() => new Date()))(), { ...live, ...(deps.work ?? {}), send: deps.send as unknown as (p: Json) => Promise<boolean> });
  } catch (e) {
    console.error(`review-push-watch: review coverage failed: ${errText(e)}`);
    void reportFailure(db, { kind: 'review-push-watch', ref: 'review coverage', error: e });
  }
  return result;
}

async function runPushPass(db: DatabaseSync | null, deps: PushDeps): Promise<PushResult> {
  const cfg = deps.config ?? loadReviewPushConfig();
  const gh = deps.gh ?? defaultGh;
  const now = (deps.now ?? (() => new Date()))();
  const result: PushResult = { seen: 0, noop: [], held: [], closed: [], woke: [], merged: [], reviewed: [], retired: [], failed: 0, delivered: false };
  const at = now.toISOString();
  const repoName = cfg.repo.split('/').pop()!;

  let cands: Candidate[];
  try {
    const listed = await listCandidates(gh, cfg, db ? [...new Set([...openDraftPrs(db, repoName).keys(), ...liveReviewPrs(db, repoName), ...endedCardPrs(db, repoName)])] : []);
    cands = listed.cands;
    result.retired = listed.ended;
    result.closed = listed.closed;
  } catch (e) {
    result.failed++;
    console.error(`review-push-watch: could not list PRs: ${errText(e)}`);
    void reportFailure(db, { kind: 'review-push-watch', ref: cfg.repo, error: e });
    note('error', 'list_failed', { repo: cfg.repo });
    return result;
  }
  result.seen = cands.length;
  // Conflicted teammate PRs get their label from the board, and lose it once GitHub says MERGEABLE (src/conflict-label.ts; state in the board DB).
  // An injected gh (tests) writes nothing unless it brings addLabel / removeLabel; a missing one of the two is then a no-op, never a real gh write.
  const noLabelWrite = async () => undefined;
  const writers = deps.gh ? { add: deps.addLabel ?? noLabelWrite, remove: deps.removeLabel ?? noLabelWrite } : { add: deps.addLabel, remove: deps.removeLabel };
  if (!deps.dryRun && (deps.addLabel || deps.removeLabel || !deps.gh)) await labelConflicts(db, cfg.repo, cands, writers).catch((e) => console.error(`review-push-watch: conflict labels failed: ${errText(e)}`));
  // base: the current base branch, so the ledger's dev-only gate (src/base-gate.ts) sees a retarget on the next pass.
  result.requested = cands.filter((c) => c.requested).map((c) => ({ number: c.number, url: c.url, title: c.title, sha: c.sha, base: c.base }));
  // Every teammate PR read here, drafted ones too even when Eric is no longer requested: its current base, so QA's review-comment cards are held
  // while it does not target dev and shown once it does (src/base-gate.ts markBaseGated). A dry run writes nothing.
  if (db && !deps.dryRun) for (const c of cands) { try { recordReviewBase(db, repoName, c.number, c.base, c.author); } catch { /* the next pass records it */ } }
  // A drafted PR that merged or closed no longer asks Eric anything: its open comments and cards go (ab review-close). The next tick finds nothing left to retire.
  // Its ready and drafts cards go the same way, every head, before ab review-close settles the rows (src/ready-upkeep.ts closeEndedCards). Every PR with
  // such a card is looked up each tick, startup included, so cards left from before, or from a merge never seen, come down too.
  if (db && !deps.dryRun) for (const p of result.retired) closeEndedCards(db, repoName, p.number, p.state, now);
  if (deps.retire && !deps.dryRun) for (const p of result.retired) await deps.retire(repoName, p.number, p.state).catch((e) => console.error(`review-push-watch: could not retire #${p.number}: ${errText(e)}`));

  const ledger = (n: number) => {
    try {
      return (db?.prepare('SELECT last_sha FROM review_push_seen WHERE repo = ? AND pr = ?').get(cfg.repo, n) as { last_sha: string } | undefined)?.last_sha ?? null;
    } catch {
      return null;
    }
  };
  const heldOf = (n: number): HeldRow | null => {
    try {
      return (db?.prepare('SELECT sha, since, hidden FROM review_push_held WHERE repo = ? AND pr = ?').get(cfg.repo, n) as HeldRow | undefined) ?? null;
    } catch {
      return null;
    }
  };
  const lastQaCall = deps.lastQaCall !== undefined ? deps.lastQaCall : deps.gh ? null : defaultLastQaCall;
  // QA's review of this PR still running, unless the newest head has been held for HOLD_MAX_MS already. Unsure is null: wake.
  const inFlight = (n: number, held: HeldRow | null) => {
    if (!db || (held && now.getTime() - Date.parse(held.since) >= HOLD_MAX_MS)) return null;
    return qaReviewInFlight(db, repoName, n, now, lastQaCall);
  };
  const dropHeld: number[] = [];
  for (const c of cands) {
    // A ready card for an older head closes itself (src/ready-upkeep.ts).
    if (db && !deps.dryRun) closeStaleReadyCards(db, repoName, c.number, c.sha, now);
    let prev = ledger(c.number);
    const held = heldOf(c.number);
    if (prev === c.sha) { if (held) dropHeld.push(c.number); continue; }
    // The same held head while QA is still on the PR: nothing new to decide, no git or gh work.
    if (held?.sha === c.sha && inFlight(c.number, held)) continue;
    // The head moved: open drafted comments whose code changed are hidden before QA is woken for them. Ones hidden while the wake was held ride along.
    const fresh = deps.hide && !deps.dryRun ? await deps.hide(repoName, c.number, c.sha).catch(() => []) : [];
    const hidden = [...new Set([...parseIds(held?.hidden), ...fresh])];
    if (!prev) {
      try {
        prev = await lastReviewedSha(gh, cfg, c.number);
      } catch (e) {
        console.error(`review-push-watch: reviews failed for #${c.number}, treating as a first look: ${errText(e)}`);
        note('error', 'reviews_failed', { repo: cfg.repo, pr: c.number, sha: c.sha });
      }
      // Hidden comments are QA's to recheck: they are woken for even when Eric already reviewed this head.
      if (prev === c.sha) { if (!hidden.length) { result.reviewed.push({ number: c.number, url: c.url, title: c.title, prev_sha: prev, new_sha: c.sha }); continue; } prev = null; }
    }
    const entry: PushPr = { number: c.number, url: c.url, title: c.title, prev_sha: prev, new_sha: c.sha, ...(hidden.length ? { hidden_comments: hidden } : {}) };
    const pass = deps.dryRun ? null : (deps.mergePass ?? autoPassMergeOnly)(db, { repo: cfg.repo, pr: c.number, base: c.base, head: c.sha });
    if (pass?.status === 'passed' && !hidden.length) { result.merged.push(entry); continue; }
    if (pass?.status === 'hand_resolved') entry.merge_delta = { from: pass.from, files: pass.files, hunks: pass.hunks };
    // A hand-resolved merge always goes to QA for its delta; hidden comments always go to QA to recheck.
    if (!hidden.length && !entry.merge_delta) {
      const why = pass?.status === 'recorded' ? { reason: 'qa_recorded' as const, from: c.sha } : (deps.noop ?? noopReviewPush)({ repo: cfg.repo, pr: c.number, base: c.base, prev, head: c.sha });
      if (why) { result.noop.push({ ...entry, ...why }); continue; }
    }
    // Only merges of the base since the head QA was last handed, whatever QA's verdict there (#1942 FAIL re-reviews after "Merge dev"):
    // each merge equal to its clean merge is a skip; one that differs in a small set tied to the merge (src/merge-pass.ts LIGHT_EXTRA_MAX)
    // is a light wake scoped by merge_delta; larger hand edits (#2846 ecdd113), a commit of the PR's own or any doubt stay a full re-review.
    if (prev && !entry.merge_delta && pass?.status !== 'recorded') {
      const bm = (deps.baseMerge ?? checkBaseMergePush)({ repo: cfg.repo, pr: c.number, base: c.base, prev, head: c.sha });
      if (bm.status === 'clean' && !hidden.length) { result.noop.push({ ...entry, reason: 'clean_base_merge', from: bm.from }); continue; }
      if (bm.status === 'light') {
        entry.merge_delta = { from: bm.from, files: bm.files, hunks: bm.hunks };
        note('light', 'base_merge_delta', { repo: cfg.repo, pr: c.number, sha: c.sha, meta: { from: bm.from, merges: bm.merges, files: bm.files.slice(0, 20), conflicted: bm.conflicted.length, extra: bm.extra.slice(0, 20) } });
      } else if (bm.status === 'full' && bm.step === 'hand_edits') note('full', 'base_merge_hand_edits', { repo: cfg.repo, pr: c.number, sha: c.sha, meta: { from: prev, reason: bm.reason } });
    }
    if (prev && !entry.merge_delta) {
      try {
        const cmp = JSON.parse(await gh(['api', `repos/${cfg.repo}/compare/${prev}...${c.sha}`]));
        // Commit messages alone are not enough: a "Merge dev" can drop a dev change (#1942 7a6e280d6a deleted dev's HomeControllerTest query-budget
        // test). Skip only when the PR's own diff against its base is also known to be unchanged (Eric, Dec 21 2026).
        const unchanged = deps.unchangedEdits ?? ((b, o, n) => ownEditsSame(b, o, n) || ownEditsSameOnBase(b, o, n));
        if (isBaseMergeOnly(cmp, c.base, await prCommitShas(gh, cfg, c.number)) && !hidden.length && unchanged(c.base, prev, c.sha)) { result.merged.push(entry); continue; }
      } catch (e) {
        result.failed++;
        console.error(`review-push-watch: compare failed for #${c.number}, treating as a real push: ${errText(e)}`);
        note('error', 'compare_failed', { repo: cfg.repo, pr: c.number, sha: c.sha });
      }
    }
    // This head needs review. If QA is still on the PR, hold it: the ledger stays on the head QA was handed, so nothing is marked seen, and the
    // wake after the job covers every push of the burst at once.
    const busy = inFlight(c.number, held);
    if (busy) { result.held.push({ ...entry, reason: busy.reason, qa_since: busy.since, held_since: held?.since ?? at, held_sha: held?.sha ?? null }); continue; }
    result.woke.push(entry);
  }

  if (deps.dryRun || !db) return result;
  const record = (prs: PushPr[], skipped: number) => {
    const up = db.prepare('INSERT INTO review_push_seen (repo, pr, last_sha, skipped, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (repo, pr) DO UPDATE SET last_sha = excluded.last_sha, skipped = excluded.skipped, updated_at = excluded.updated_at');
    for (const p of prs) up.run(cfg.repo, p.number, p.new_sha, skipped, at);
  };
  const unhold = (ns: number[]) => {
    const del = db.prepare('DELETE FROM review_push_held WHERE repo = ? AND pr = ?');
    for (const n of ns) del.run(cfg.repo, n);
  };
  const hold = (p: PushPr, reason: string, since: string) => db.prepare(`INSERT INTO review_push_held (repo, pr, sha, since, hidden, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (repo, pr) DO UPDATE SET sha = excluded.sha, hidden = excluded.hidden, reason = excluded.reason, updated_at = excluded.updated_at`)
    .run(cfg.repo, p.number, p.new_sha, since, JSON.stringify(p.hidden_comments ?? []), reason, at);
  try {
    tx(db, () => {
      record(result.merged, 1); record(result.reviewed, 1); record(result.noop, 1);
      unhold([...result.merged, ...result.reviewed, ...result.noop].map((p) => p.number).concat(dropHeld));
      for (const p of result.held) hold(p, p.reason, p.held_since);
    });
    // One line per newly held head; the same head held again next tick logs nothing.
    for (const p of result.held.filter((h) => h.held_sha !== h.new_sha)) {
      const why = HELD_WHY[p.reason];
      note('defer', p.reason, { repo: cfg.repo, pr: p.number, sha: p.new_sha, meta: { prev: p.prev_sha, replaces: p.held_sha, qa_since: p.qa_since, held_since: p.held_since } });
      console.log(`review-push-watch: QA not woken yet for #${p.number} at ${p.new_sha.slice(0, 7)}: ${why}; one wake follows when it is done`);
      recordActivity(db, { bot: 'board', kind: 'review_push_held', category: 'qa_review', itemKey: `${repoName}#${p.number}`, source: 'script',
        text: `QA wake for ${repoName}#${p.number} at ${p.new_sha.slice(0, 7)} held: ${why}. It will cover ${p.prev_sha ? p.prev_sha.slice(0, 7) + '..' : 'the PR at '}the newest head once that review is done.` });
    }
    for (const p of result.merged) note('skip', 'base_merge_only', { repo: cfg.repo, pr: p.number, sha: p.new_sha });
    for (const p of result.reviewed) note('skip', 'already_reviewed', { repo: cfg.repo, pr: p.number, sha: p.new_sha });
    for (const p of result.noop) noteNoop(db, cfg.repo, repoName, p);
    for (const n of result.closed) note('skip', 'pr_closed', { repo: cfg.repo, pr: n });
    // Shadow disposition (src/disposition-log.ts): the pushes this watcher already skipped or held, logged with woke = 0. Never changes them.
    const shadowSkip = (p: PushPr, outcome: string, noop: NoopProof | null) => shadowLegacySkip({ db, task: TASK, bot: 'qa', at, event: 'pr.review_push',
      items: [{ key: `pr:${repoName}/${p.number}`, kind: 'review_push', pr: `${repoName}#${p.number}`, sha: p.new_sha, state: p.new_sha }], extra: { noop, headSha: p.new_sha } }, outcome);
    for (const p of result.noop) shadowSkip(p, 'noop:' + p.reason, p.reason === 'clean_base_merge' ? 'rebase_only' : p.reason);
    for (const p of result.merged) shadowSkip(p, 'base_merge_only', 'rebase_only');
    for (const p of result.reviewed) shadowSkip(p, 'already_reviewed', null);
    for (const p of result.held.filter((h) => h.held_sha !== h.new_sha)) shadowSkip(p, 'held:' + p.reason, null);
  } catch (e) {
    console.error(`review-push-watch: could not record skipped pushes: ${errText(e)}`);
    void reportFailure(db, { kind: 'review-push-watch', ref: cfg.repo, error: e });
  }
  if (!result.woke.length) return result;

  const payload: PushPayload = { event: 'pr.review_push', to_bot: 'QA', agent_id: cfg.agentId, repo: cfg.repo, text: messageText(result.woke), prs: result.woke, instruction: INSTRUCTION, read_more: 'ab context --bot QA' };
  const items: WakeEntry[] = result.woke.map((p) => ({ key: `pr:${repoName}/${p.number}`, kind: 'review_push', ref: `${repoName}#${p.number} new commits (${(p.prev_sha ?? 'none').slice(0, 7)} -> ${p.new_sha.slice(0, 7)}): refresh your draft review`, pr: `${repoName}#${p.number}`, link: p.url, label: `#${p.number} new push`, state: p.new_sha }));
  const ok = await wakeBot({ db, kind: 'act', items, send: deps.send, payload, task: TASK, bot: 'qa', at, refs: result.woke.map((p) => `#${p.number}@${p.new_sha.slice(0, 7)}`), okLine: `review-push-watch: woke QA for ${result.woke.length} PR(s)`, failLine: `review-push-watch: QA's webhook did not accept the wake; ${result.woke.length} PR(s) retry next tick` });
  if (!ok) {
    note('error', 'delivery_failed', { repo: cfg.repo, meta: { prs: result.woke.length } });
    // Comments hidden for this wake are hidden already: keep their ids so the retry still names them.
    try { tx(db, () => { for (const p of result.woke) if (p.hidden_comments?.length) hold(p, 'delivery_failed', at); }); } catch { /* the retry still wakes QA */ }
    return result;
  }
  try {
    tx(db, () => { record(result.woke, 0); unhold(result.woke.map((p) => p.number)); });
  } catch (e) {
    console.error(`review-push-watch: delivered but could not record: ${errText(e)}`);
    void reportFailure(db, { kind: 'review-push-watch', ref: cfg.repo, error: e });
  }
  for (const p of result.woke) note('wake', 'delivered', { repo: cfg.repo, pr: p.number, sha: p.new_sha });
  result.delivered = true;
  return result;
}

/** Sends through QA's own webhook only; with no webhook nothing is sent. Never logs a URL or secret. */
export function makeReviewPushSend(db: DatabaseSync, opts: DeliverOpts = {}): PushSend {
  return makeBotSend<PushPayload>(db, opts);
}

/** Runs every config.everyMs inside the server; overlapping runs are skipped. Returns a stop function. */
export function startReviewPushTimer(db: DatabaseSync, send: PushSend, deps: Partial<PushDeps> = {}): () => void {
  const config = deps.config ?? loadReviewPushConfig();
  if (!config.enabled) return () => {};
  console.log(`review-push-watch on: every ${(config.everyMs / 60_000).toFixed(1)} min, reads GitHub only, wakes QA on new commits to ${config.repo} PRs ${config.login} is asked to review or has reviewed`);
  return startPoller('review-push-watch', () => runReviewPushWatch(db, { ...deps, send, config }), config.everyMs);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes('--dry-run')) {
    console.error('usage: node --env-file-if-exists=.env src/review-push-watch.ts --dry-run');
    process.exit(2);
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(loadDbPath(), { readOnly: true });
  } catch { /* no ledger yet: every PR is a first look */ }
  const cfg = loadReviewPushConfig();
  const r = await runReviewPushWatch(db, { config: cfg, dryRun: true, send: async () => false });
  if (r.failed && !r.seen) console.log('gh failed: see error above');
  console.log(`${r.seen} PR(s) in scope (asked to review or has reviewed) on ${cfg.repo} for ${cfg.login}`);
  for (const p of r.woke) console.log(`WAKE QA  #${p.number} ${p.title}\n         ${p.url}\n         prev=${p.prev_sha ?? 'null'} new=${p.new_sha}`);
  for (const p of r.merged) console.log(`SKIP     #${p.number} ${p.title} (base-merge only) prev=${p.prev_sha} new=${p.new_sha}`);
  for (const p of r.reviewed) console.log(`SKIP     #${p.number} ${p.title} (Eric already reviewed this head) prev=${p.prev_sha} new=${p.new_sha}`);
  for (const p of r.noop) console.log(`SKIP     #${p.number} ${p.title} (${p.reason}: ${NOOP_WHY[p.reason]}) prev=${p.prev_sha} new=${p.new_sha}`);
  for (const n of r.closed) console.log(`SKIP     #${n} (no longer open)`);
  for (const p of r.held) console.log(`HOLD     #${p.number} ${p.title} (${p.reason}: ${HELD_WHY[p.reason]}) prev=${p.prev_sha} new=${p.new_sha}`);
  if (!r.woke.length && !r.merged.length && !r.reviewed.length && !r.noop.length && !r.held.length) console.log('nothing would wake QA');
}
