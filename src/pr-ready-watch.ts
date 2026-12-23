import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { DeliverOpts } from './deliver.ts';
import { makeBotSend, NOTICE_TAIL, wakeBot, type WakeEntry } from './bot-wake.ts';
import { tx } from './board.ts';
import { loadDbPath, loadReviewPushConfig, type ReviewPushConfig } from './config.ts';
import { reportFailure } from './failure-hook.ts';
import { errText, ghRun, openPrListArgs, startPoller } from './gh.ts';
import { DEFAULT_BRANCHES } from './my-pr-status.ts';
import { prAuthors } from './pr-authors.ts';
import { qaRecordsOf } from './feed.ts';
import { autoPassMergeOnly, type MergePassFn } from './merge-pass.ts';
import { shaCovers } from './pr-status.ts';
import { handsOffNow } from './not-ready.ts';
import { emit } from './telemetry.ts';
import { TICKET_RE } from './ticket-links.ts';

/**
 * Merged PRs into telemetry (one github/pr.merged event per PR, stable event_uid, so a PR seen on every pass is one row): the "merged PR" and
 * "completed ticket" denominators of the efficiency report (sql/reports/47-efficiency.sql). Reuses the merged list this watcher already fetches.
 */
export function recordMergedPrs(repoFull: string, merged: { number?: unknown; headRefName?: unknown; mergedAt?: unknown }[]): number {
  const repo = String(repoFull).split('/').pop() || 'rows-backend';
  let n = 0;
  for (const m of merged) {
    const num = Number(m.number);
    if (!(num > 0) || typeof m.mergedAt !== 'string') continue;
    const ticket = String(m.headRefName ?? '').match(TICKET_RE)?.[0]?.toUpperCase() ?? null;
    if (emit({ source: 'github', kind: 'pr.merged', event_uid: `prmerged:${repo}#${num}`, occurred_at: m.mergedAt, outcome: 'merged', pr: `${repo}#${num}`, repo, ticket, attribution: 'exact', value_kind: 'provider_reported' })) n++;
  }
  return n;
}

// Wakes QA (event pr.ready_check) when one of Eric's draft PRs may be ready for review now: his own and the ones he took over (src/pr-authors.json).
// Eric's rule (Nov 28 and Dec 2 2026, QA's profile): QA marks his clean drafts ready; a draft that fails QA gives him a card. Nothing woke QA when a draft's
// checks finished, so a draft QA had passed sat as a draft overnight (#2354, Dec 9 2026). Two things can make a draft ready, and each wakes QA once:
//   checks_green  every check at the current head passed (and the required ones ran: REQUIRED_CHECKS). Not for a stacked draft whose base PR is still open: it waits for base_merged.
//   base_merged   its base or stack-parent PR merged: the base branch's PR is merged and no PR is open from that branch, or GitHub retargeted the draft off a base that has since merged.
// - Same machinery as pr-opened-watch (src/pr-opened-watch.ts): an act wake through QA's own webhook (wakeBot), the same config (repo, QA agent id, interval),
//   the same poller; reads GitHub only (`gh pr list`, one call per author, plus one per stack-parent branch it cannot place). One wake per PR.
// - pr_ready_seen holds one row per (PR, head sha, reason), written only after the wake was delivered, so a failed delivery retries next tick and a wake is never repeated.
//   A new head sha is a new row: checks going green again after a push wakes QA again. A draft that goes ready (or closes) just stops being listed.
// - pr_draft_base remembers each draft's base between passes (a retarget is how a merged parent shows); pr_merged_seen remembers the PRs seen merged, which My PRs
//   uses to clear a hold such as "Wait for #1976 to merge" (src/my-pr-status.ts).
// - No first-run seeding: a draft that is already green at deploy wakes once, which is the point (QA then marks it ready or says what blocks it).

type Json = Record<string, any>;

export const TASK = 'pr-ready-watch';
export const EVENT = 'pr.ready_check';
export { NOTICE_TAIL };
export const INSTRUCTION = `One of Eric's draft PRs may be ready for review now (see reason: checks_green = every check at head_sha passed, base_merged = its base or stack-parent PR merged). For each PR: if you have no review at head_sha, review it now and record it with ab qa-record (ab qa-record --pass when it passes). Do not mark it ready yourself: the board's work ledger (src/work-ledger.ts) marks an own draft ready on its next pass once your pass at head_sha is recorded, checks are green, there is no conflict and no open thread. The board then turns on auto-merge, adds the ready label and requests the review-gate tier's reviewers itself (src/pr-ready-steps.ts): do none of those by hand. If something blocks it, raise it on the board. Never write to GitHub for any other PR. Then record each PR with ab say --ref <its key> (a record, not a notice). ${NOTICE_TAIL}`;

/** Checks that must be present and passed before checks_green: the repo's merge-blocking test job (a push shows its fast checks first). AB_PR_READY_REQUIRED overrides (comma list). */
export const REQUIRED_CHECKS = ['test'];
const PASSED_RUN = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

export type Gh = (args: string[]) => Promise<string>;
export type ReadyReason = 'checks_green' | 'base_merged';
export type ReadyPr = { number: number; url: string; title: string; head_sha: string; base: string; author: string; mergeable: string | null; reason: ReadyReason; /** The base branch that merged, for base_merged. */ detail: string | null;
  /** A hand-resolved merge since QA's pass (src/merge-pass.ts): review only these. */
  merge_delta?: { from: string; files: string[]; hunks: string } };
export type ReadyPayload = {
  event: 'pr.ready_check';
  to_bot: 'QA';
  agent_id: string;
  repo: string;
  text: string;
  prs: ReadyPr[];
  instruction: string;
  read_more: 'ab context --bot QA';
};
export type ReadySend = (payload: ReadyPayload) => Promise<boolean>;
export type ReadyDeps = { gh?: Gh; send: ReadySend; now?: () => Date; config?: ReviewPushConfig; required?: string[]; dryRun?: boolean; /** QA's recorded reviews of one PR (default: telemetry.db qa_reviews). */ qaRecords?: (repoFull: string, pr: number) => { sha: string }[]; mergePass?: MergePassFn };
export type ReadyResult = { seen: number; woke: ReadyPr[]; failed: number; delivered: boolean };

const LIMIT = 100;
const MERGED_LIMIT = 30;
const defaultGh: Gh = (args) => ghRun(args, 'pr-ready-watch', 'pr list');

/** True when every check in the rollup passed and every required check is among them. An empty rollup is not green: GitHub has not reported yet. */
export function checksGreen(rollup: Json[] | null | undefined, required: string[] = REQUIRED_CHECKS): boolean {
  const nodes = rollup ?? [];
  if (!nodes.length) return false;
  const names = new Set<string>();
  for (const n of nodes) {
    if (n.__typename === 'StatusContext') { if (n.state !== 'SUCCESS') return false; names.add(String(n.context)); continue; }
    if (n.status !== 'COMPLETED' || !PASSED_RUN.has(String(n.conclusion))) return false;
    names.add(String(n.name));
  }
  return required.every((r) => names.has(r));
}

const messageText = (p: ReadyPr) => `Eric's draft #${p.number} ${p.title} ${p.url} may be ready (${p.reason === 'checks_green' ? 'every check passed' : `its base ${p.detail ?? p.base} merged`}, head ${p.head_sha.slice(0, 7)}, base ${p.base}${p.mergeable === 'CONFLICTING' ? ', has merge conflicts' : ''})`;

/** One pass. Never throws; safe to run any number of times and after restarts. */
export async function runPrReadyWatch(db: DatabaseSync | null, deps: ReadyDeps): Promise<ReadyResult> {
  const cfg = deps.config ?? loadReviewPushConfig();
  const gh = deps.gh ?? defaultGh;
  const required = deps.required ?? (process.env.AB_PR_READY_REQUIRED?.trim() ? process.env.AB_PR_READY_REQUIRED.split(',').map((x) => x.trim()).filter(Boolean) : REQUIRED_CHECKS);
  const now = (deps.now ?? (() => new Date()))();
  const result: ReadyResult = { seen: 0, woke: [], failed: 0, delivered: false };
  const at = now.toISOString();
  const repoName = cfg.repo.split('/').pop()!;
  const authors = prAuthors(repoName);

  let drafts: Json[];
  let merged: Json[];
  let openBranches: Set<string>;
  try {
    const base = ['pr', 'list', '--repo', cfg.repo, '--limit'];
    const lists = await Promise.all(authors.map((a) => gh(openPrListArgs(cfg.repo, a, LIMIT))));
    const all = lists.flatMap((o) => JSON.parse(o) as Json[]).filter((p) => p.headRefOid && Number(p.number) > 0);
    if (lists.some((o) => (JSON.parse(o) as Json[]).length >= LIMIT)) throw new Error(`more than ${LIMIT} open PRs for one author`);
    drafts = all.filter((p) => p.isDraft);
    openBranches = new Set(all.map((p) => String(p.headRefName)));
    merged = (await Promise.all(authors.map((a) => gh([...base, String(MERGED_LIMIT), '--author', a, '--state', 'merged', '--json', 'number,headRefName,mergedAt'])))).flatMap((o) => JSON.parse(o) as Json[]);
  } catch (e) {
    result.failed++;
    console.error(`pr-ready-watch: could not list PRs: ${errText(e)}`);
    void reportFailure(db, { kind: 'pr-ready-watch', ref: cfg.repo, error: e });
    return result;
  }
  result.seen = drafts.length;
  recordMergedPrs(cfg.repo, merged);

  // Which branches have a merged PR (and no open one): what a base or parent branch merging means. Eric's own merged list covers most; others' parents (a teammate's PR he stacked on) are looked up once each.
  const mergedBranches = new Map<string, { pr: number; at: string | null }>(merged.map((m) => [String(m.headRefName), { pr: Number(m.number), at: m.mergedAt ?? null }]));
  const looked = new Map<string, boolean>();
  const baseMerged = async (branch: string): Promise<boolean> => {
    if (!branch || DEFAULT_BRANCHES.has(branch) || openBranches.has(branch)) return false;
    if (mergedBranches.has(branch)) return true;
    if (!looked.has(branch)) {
      try {
        const prs = JSON.parse(await gh(['pr', 'list', '--repo', cfg.repo, '--head', branch, '--state', 'all', '--limit', '5', '--json', 'number,state,mergedAt'])) as Json[];
        const hit = prs.find((p) => p.state === 'MERGED');
        if (hit && !prs.some((p) => p.state === 'OPEN')) mergedBranches.set(branch, { pr: Number(hit.number), at: hit.mergedAt ?? null });
        looked.set(branch, !!hit && !prs.some((p) => p.state === 'OPEN'));
      } catch (e) {
        console.error(`pr-ready-watch: could not look up the PR of ${branch}: ${errText(e)}`);
        looked.set(branch, false);
      }
    }
    return looked.get(branch)!;
  };

  const prevBase = new Map<number, string>();
  const done = new Set<string>();
  try {
    for (const r of (db?.prepare('SELECT pr, base FROM pr_draft_base WHERE repo = ?').all(cfg.repo) ?? []) as { pr: number; base: string }[]) prevBase.set(r.pr, r.base);
    for (const r of (db?.prepare('SELECT pr, head_sha, reason FROM pr_ready_seen WHERE repo = ?').all(cfg.repo) ?? []) as { pr: number; head_sha: string; reason: string }[]) done.add(`${r.pr}:${r.head_sha}:${r.reason}`);
  } catch { /* a dry run on a board DB that has not got the tables yet: nothing seen */ }

  for (const p of drafts) {
    const n = Number(p.number), head = String(p.headRefOid), base = String(p.baseRefName ?? '');
    // QA already reviewed this head (pass or fail): checks going green adds nothing for QA to do (#2682 at 322deb8, Dec 22 2026: QA failed it at
    // 18:38Z and was woken again at 19:14Z), and neither does its base merging (#2664 at 9b56982: QA failed it on Dec 21 and was woken base_merged
    // on Dec 22 21:04Z). A new head is not covered, so it still wakes QA.
    // Only clean base merges since QA's pass: the pass is recorded at this head first, so nothing below wakes QA (src/merge-pass.ts).
    const pass = deps.dryRun || (deps.qaRecords && !deps.mergePass) ? null : (deps.mergePass ?? autoPassMergeOnly)(db, { repo: cfg.repo, pr: n, base, head });
    let reviewed: boolean | undefined;
    const qaReviewedHead = () => (reviewed ??= (deps.qaRecords ?? qaRecordsOf)(cfg.repo, n).some((r) => shaCovers(r.sha, head)));
    const woke = (reason: ReadyReason, detail: string | null) => {
      if (done.has(`${n}:${head}:${reason}`) || handsOffNow(db, `${repoName}#${n}`, p)) return; // a PR not based on dev wakes nobody; a draft on dev does, label or not (Eric, Dec 17 2026 3:24 PM ET)
      if ((reason === 'checks_green' || reason === 'base_merged') && qaReviewedHead()) return;
      result.woke.push({ number: n, url: String(p.url), title: String(p.title ?? ''), head_sha: head, base, author: String(p.author?.login ?? ''), mergeable: p.mergeable ?? null, reason, detail, ...(pass?.status === 'hand_resolved' ? { merge_delta: { from: pass.from, files: pass.files, hunks: pass.hunks } } : {}) });
    };
    const stacked = !!base && !DEFAULT_BRANCHES.has(base);
    const parentMerged = stacked && await baseMerged(base);
    const old = prevBase.get(n);
    const retargeted = !!old && old !== base && await baseMerged(old);
    if (parentMerged || retargeted) woke('base_merged', parentMerged ? base : old!);
    if ((!stacked || parentMerged) && checksGreen(p.statusCheckRollup, required)) woke('checks_green', null);
  }
  if (deps.dryRun || !db) return result;

  const up = () => tx(db, () => {
    for (const p of drafts) db.prepare('INSERT INTO pr_draft_base (repo, pr, base, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (repo, pr) DO UPDATE SET base = excluded.base, updated_at = excluded.updated_at').run(cfg.repo, Number(p.number), String(p.baseRefName ?? ''), at);
    for (const [branch, m] of mergedBranches) db.prepare('INSERT INTO pr_merged_seen (repo, pr, branch, merged_at) VALUES (?, ?, ?, ?) ON CONFLICT (repo, pr) DO UPDATE SET branch = excluded.branch, merged_at = excluded.merged_at').run(cfg.repo, m.pr, branch, m.at);
  });
  // A stacked draft retargeted to dev is also woken by pr-opened-watch as opened. When that wake for the same (PR, head) already reached QA
  // (delivered, or held for coalescing and on its way), base_merged is recorded without waking QA again (#2664 at 9b56982, Dec 22 2026;
  // #2659 at e66c482, Dec 23 2026: both watchers woke QA within a second).
  const openedTold = (p: ReadyPr) => ['opened', 'reopened', 'catch_up'].some((why) => {
    try { return !!db.prepare("SELECT 1 FROM wake_outbox WHERE task = 'pr-opened-watch' AND lower(bot) = 'qa' AND refs LIKE ? AND (state IN ('held', 'sending', 'acked') OR completed_at IS NOT NULL AND state IN ('completed', 'coalesced')) LIMIT 1").get('%' + JSON.stringify(`#${p.number}@${p.head_sha.slice(0, 7)}:${why}`) + '%'); } catch { return false; }
  });
  for (const p of result.woke.filter((p) => p.reason === 'base_merged' && openedTold(p))) {
    db.prepare('INSERT OR IGNORE INTO pr_ready_seen (repo, pr, head_sha, reason, detail, woken_at) VALUES (?, ?, ?, ?, ?, ?)').run(cfg.repo, p.number, p.head_sha, p.reason, p.detail, at);
    console.log(`pr-ready-watch: QA already got the opened wake for #${p.number}; not woken again (base_merged)`);
    result.woke = result.woke.filter((q) => q !== p);
  }
  for (const [i, p] of result.woke.entries()) {
    const payload: ReadyPayload = { event: EVENT, to_bot: 'QA', agent_id: cfg.agentId, repo: cfg.repo, text: messageText(p), prs: [p], instruction: INSTRUCTION, read_more: 'ab context --bot QA' };
    const items: WakeEntry[] = [{ key: `mypr:${repoName}/${p.number}`, kind: 'pr_ready', ref: `${repoName}#${p.number} may be ready (${p.reason === 'checks_green' ? 'checks green' : `base ${p.detail} merged`}, head ${p.head_sha.slice(0, 7)}): ${p.merge_delta ? `a merge since your pass at ${p.merge_delta.from.slice(0, 7)} was hand-resolved, review only ${p.merge_delta.files.join(', ')} and record at this head` : 'review it at this head'}; the board marks it ready once your pass is recorded`, pr: `${repoName}#${p.number}`, link: p.url, label: `#${p.number} ${p.reason}`, sha: p.head_sha }];
    const ok = await wakeBot({ db, kind: 'act', items, send: deps.send, payload, task: TASK, bot: 'qa', at, refs: [`#${p.number}@${p.head_sha.slice(0, 7)}:${p.reason}`], onDelivered: () => { db.prepare('INSERT OR IGNORE INTO pr_ready_seen (repo, pr, head_sha, reason, detail, woken_at) VALUES (?, ?, ?, ?, ?, ?)').run(cfg.repo, p.number, p.head_sha, p.reason, p.detail, at); }, okLine: `pr-ready-watch: woke QA for #${p.number} (${p.reason})`, failLine: `pr-ready-watch: QA's webhook did not accept the wake for #${p.number}; it and ${result.woke.length - i - 1} more PR(s) retry next tick` });
    if (!ok) { result.failed++; break; }
  }
  result.delivered = result.woke.length > 0 && !result.failed;
  // The memory (each draft's base, the merged PRs) is written last and only when every wake went out: a retargeted draft whose wake failed is still seen retargeted next tick.
  if (!result.failed) {
    try { up(); } catch (e) {
      console.error(`pr-ready-watch: could not record: ${errText(e)}`);
      void reportFailure(db, { kind: 'pr-ready-watch', ref: cfg.repo, error: e });
    }
  }
  return result;
}

/** Sends through QA's own webhook only; with no webhook nothing is sent. */
export const makePrReadySend = (db: DatabaseSync, opts: DeliverOpts = {}): ReadySend => makeBotSend<ReadyPayload>(db, opts);

/** Runs every config.everyMs inside the server; overlapping runs are skipped. Returns a stop function. */
export function startPrReadyTimer(db: DatabaseSync, send: ReadySend, deps: Partial<ReadyDeps> = {}): () => void {
  const config = deps.config ?? loadReviewPushConfig();
  if (!config.readyEnabled) return () => {};
  console.log(`pr-ready-watch on: every ${(config.everyMs / 60_000).toFixed(1)} min, reads GitHub only, wakes QA when a draft of ${config.login}'s (or one he took over) has every check green or its base PR merged in ${config.repo}`);
  return startPoller('pr-ready-watch', () => runPrReadyWatch(db, { ...deps, send, config }), config.everyMs);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes('--dry-run')) {
    console.error('usage: node --env-file-if-exists=.env src/pr-ready-watch.ts --dry-run');
    process.exit(2);
  }
  // Read-only: the board DB is opened readOnly and nothing is written or sent.
  let db: DatabaseSync | null = null;
  try { db = new DatabaseSync(loadDbPath(), { readOnly: true }); } catch { /* no ledger yet */ }
  const cfg = loadReviewPushConfig();
  const r = await runPrReadyWatch(db, { config: cfg, dryRun: true, send: async () => false });
  console.log(`${r.seen} draft PR(s) of ${cfg.login}'s (and taken-over ones)`);
  for (const p of r.woke) console.log(`WAKE QA  #${p.number} [${p.reason}${p.detail ? ` ${p.detail}` : ''}] ${p.title}\n         ${p.url}\n         head=${p.head_sha} base=${p.base} author=${p.author}`);
  if (!r.woke.length) console.log('nothing would wake QA');
}
