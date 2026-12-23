import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { DeliverOpts } from './deliver.ts';
import { makeBotSend, NOTICE_TAIL, wakeBot, type WakeEntry } from './bot-wake.ts';
import { tx } from './board.ts';
import { loadDbPath, loadReviewPushConfig, type ReviewPushConfig } from './config.ts';
import { allPosts } from './bot-posts.ts';
import { boardReviews, qaRecordsOf } from './feed.ts';
import { reportFailure } from './failure-hook.ts';
import { errText, ghRun, startPoller } from './gh.ts';
import { prAuthors } from './pr-authors.ts';
import { handsOffNow } from './not-ready.ts';
import { shaCovers } from './pr-status.ts';
import { DEFAULT_TELEMETRY_DB, prOf } from './telemetry.ts';

// Wakes QA (event pr.opened) once each time one of Eric's PRs opens, draft or not: his own and the ones he took over (src/pr-authors.json).
// - Same machinery as the QA push watch (src/review-push-watch.ts): an act wake through QA's own webhook (wakeBot), the same config
//   (repo, QA agent id, interval), the same poller. Reads GitHub only (`gh pr list --author`, one call per author).
// - One wake per PR, opens and catch-up alike: one batched wake of 24 PRs reached QA cut off after #2328, the rest without title, draft or base (QA, Dec 9 2026 5:05 PM ET).
//   Each PR's ledger row is written in its own wake's delivery transaction; the first failed send stops the pass and the rest retry next tick.
// - pr_opened_seen holds each PR's state: 'open' while GitHub lists it, 'closed' once it is gone. A PR with no row, or a closed one that is listed again (a reopen),
//   is an open: it wakes QA. A woken PR's row changes only after its wake was delivered, so a failed delivery or a gh error retries next tick and a PR is never woken twice for one open.
//   A PR closed and reopened inside one interval (3 min) looks like it never closed and is not woken again.
// - First run (no pr_watch_meta 'pr_opened_seeded:<repo>' marker): the PRs open right now are recorded as seeded and not woken, except the open PRs, drafts or not, QA has no proof for (no qa_reviews row covering the head, no drafted review on the board): those get a catch_up wake.
//   QA proof also counts an ab say by QA on the PR (pr:<repo>/<n>, mypr:<repo>/<n> or its link) at or after the head commit's time: QA proves reviews that way, and
//   the first catch-up flagged all 24 open PRs for want of it (QA, Dec 9 2026 5:05 PM ET).
//   A PR already in the ledger is not caught up again, so a retried first run wakes only the PRs whose wake failed. The first run ends when the marker lands,
//   after every catch-up wake was delivered, so a restart never repeats the catch-up.

type Json = Record<string, any>;

export const TASK = 'pr-opened-watch';
export { NOTICE_TAIL };
export const INSTRUCTION = `Eric's PR was opened (or reopened), or it is open and you have no review for it yet. For each PR, review it now: run your review criteria on head_sha, record the review (ab qa-record) and draft your findings as usual. Never write to GitHub without his OK. Then prove each PR with ab say --ref <its key>. ${NOTICE_TAIL}`;

export type Gh = (args: string[]) => Promise<string>;
export type OpenedReason = 'opened' | 'reopened' | 'catch_up';
export type OpenedPr = { number: number; url: string; title: string; head_sha: string; base: string; draft: boolean; author: string; reason: OpenedReason };
export type OpenedPayload = {
  event: 'pr.opened';
  to_bot: 'QA';
  agent_id: string;
  repo: string;
  text: string;
  prs: OpenedPr[];
  instruction: string;
  read_more: 'ab context --bot QA';
};
export type OpenedSend = (payload: OpenedPayload) => Promise<boolean>;
/** True when QA already has a review on record for this PR head. */
export type HasProof = (repoFull: string, pr: number, head: string) => Promise<boolean>;
/** The head commit's time (ISO), or null when GitHub could not say. */
export type HeadAt = (repoFull: string, head: string) => Promise<string | null>;
export type OpenedDeps = { gh?: Gh; send: OpenedSend; now?: () => Date; config?: ReviewPushConfig; hasProof?: HasProof; dryRun?: boolean };
export type OpenedResult = { seen: number; seeding: boolean; woke: OpenedPr[]; closed: number; failed: number; delivered: boolean };

const LIMIT = 100;
const defaultGh: Gh = (args) => ghRun(args, 'pr-opened-watch', 'pr list');

/** The head commit's committer time from GitHub; null (no say counts) when the lookup fails. */
export const headAtOf = (gh: Gh): HeadAt => async (repoFull, head) => {
  try { return (await gh(['api', `repos/${repoFull}/commits/${head}`, '--jq', '.commit.committer.date'])).trim() || null; } catch (e) {
    console.error(`pr-opened-watch: could not read the time of ${head.slice(0, 7)}: ${errText(e)}`);
    return null;
  }
};

// A QA say that only announces work ("Started QA review of #2328…", "Re-reviewing #1821 at d034c35…", "Being reviewed now", "QA is checking this head…",
// "Review started.", "New push on #2084 (…). Re-reviewing just the new commits now.", "Can't re-review #1980 at 054a566 yet.") is not proof; only a result say is
// (QA, Dec 9 2026 5:19 PM ET). Its first or last sentence, links read as their text, opens with an in-progress review verb, says a review started, or says it can't review yet.
const IN_PROGRESS = /^(?:also\b[\s:]*|qa\s+(?:is\s+)?|still\s+|now\s+|i'?m\s+|i\s+am\s+)*(?:start(?:ed|ing)?\b|re-?reviewing\b|reviewing\b|re-?checking\b|checking\b|looking\s+(?:at|into)\b|picking\s+up\b|being\s+reviewed\b)/i;
const REVIEW_STARTED = /\b(?:re-?)?review\b[^.;:]{0,60}\b(?:has\s+)?started\b/i;
const NOT_YET = /^can(?:'|no)?t\s+(?:re-?)?(?:review|check)\b/i;
/** True when a QA say only announces a review (started, under way, or not possible yet) rather than giving its result. */
export function isStartNotice(text: string): boolean {
  const plain = String(text ?? '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
  const sentences = plain.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  const ends = [...new Set([sentences[0] ?? '', sentences[sentences.length - 1] ?? ''])];
  return ends.some((x) => IN_PROGRESS.test(x) || REVIEW_STARTED.test(x) || NOT_YET.test(x));
}

/**
 * QA has proof for a PR head when a qa_reviews row covers it, a drafted review of the PR is on the board, or QA said something on the PR
 * (ab say --ref pr:<repo>/<n>, mypr:<repo>/<n> or the PR link) at or after the head commit's time, and that say is a result, not a start notice.
 */
export const qaProofOf = (db: DatabaseSync | null, headAt: HeadAt, records: (repoFull: string, pr: number) => { sha: string }[] = qaRecordsOf): HasProof => {
  let says: Map<string, number> | null = null; // repo#n -> newest QA say (ms), read once per pass
  const newestSay = (key: string) => {
    if (!says) {
      says = new Map();
      for (const n of db ? allPosts(db, { bot: 'QA', kinds: ['notice'] }) : []) {
        if (isStartNotice(n.text ?? '')) continue;
        const k = prOf(n.link), t = Date.parse(n.at);
        if (k && !Number.isNaN(t) && t > (says.get(k) ?? -1)) says.set(k, t);
      }
    }
    return says.get(key);
  };
  return async (repoFull, pr, head) => {
    const repo = repoFull.split('/').pop()!;
    if (db && boardReviews(db).some((d) => String(d.repo).split('/').pop() === repo && d.pr === pr)) return true;
    if (records(repoFull, pr).some((r) => shaCovers(r.sha, head))) return true;
    const said = newestSay(`${repo}#${pr}`);
    if (said === undefined) return false;
    const at = Date.parse((await headAt(repoFull, head)) ?? '');
    return !Number.isNaN(at) && said >= at;
  };
};

const messageText = (prs: OpenedPr[]) => `${prs.length} of Eric's PR(s) to review:\n${prs.map((p) => `- #${p.number} ${p.title} ${p.url} (${p.reason === 'catch_up' ? 'open with no QA review yet' : p.reason}${p.draft ? ', draft' : ''}, head ${p.head_sha.slice(0, 7)}, base ${p.base})`).join('\n')}`;

/** One pass. Never throws; safe to run any number of times and after restarts. */
export async function runPrOpenedWatch(db: DatabaseSync | null, deps: OpenedDeps): Promise<OpenedResult> {
  const cfg = deps.config ?? loadReviewPushConfig();
  const gh = deps.gh ?? defaultGh;
  const now = (deps.now ?? (() => new Date()))();
  const result: OpenedResult = { seen: 0, seeding: false, woke: [], closed: 0, failed: 0, delivered: false };
  const at = now.toISOString();
  const repoName = cfg.repo.split('/').pop()!;

  let open: Json[];
  try {
    const lists = await Promise.all(prAuthors(repoName).map((a) => gh(['pr', 'list', '--repo', cfg.repo, '--author', a, '--state', 'open', '--limit', String(LIMIT), '--json', 'number,url,title,headRefOid,baseRefName,isDraft,author'])));
    open = lists.flatMap((o) => JSON.parse(o) as Json[]).filter((p) => p.headRefOid && Number(p.number) > 0);
    if (lists.some((o) => (JSON.parse(o) as Json[]).length >= LIMIT)) throw new Error(`more than ${LIMIT} open PRs for one author`);
  } catch (e) {
    result.failed++;
    console.error(`pr-opened-watch: could not list PRs: ${errText(e)}`);
    void reportFailure(db, { kind: 'pr-opened-watch', ref: cfg.repo, error: e });
    return result;
  }
  result.seen = open.length;

  let rows: { pr: number; state: string; how: string }[] = [];
  try { rows = (db?.prepare('SELECT pr, state, how FROM pr_opened_seen WHERE repo = ?').all(cfg.repo) ?? []) as typeof rows; } catch { /* a dry run on a board DB that has not got the table yet: first run */ }
  const state = new Map(rows.map((r) => [r.pr, r.state]));
  const seenHow = new Map(rows.map((r) => [r.pr, r.how]));
  const marker = `pr_opened_seeded:${cfg.repo}`;
  try { result.seeding = !db?.prepare('SELECT 1 FROM pr_watch_meta WHERE key = ?').get(marker); } catch { result.seeding = true; }
  const hasProof = deps.hasProof ?? qaProofOf(db, headAtOf(gh));
  const how = new Map<number, string>();
  for (const p of open) {
    const n = Number(p.number);
    const prev = state.get(n);
    // A stacked PR (not based on dev) is hands-off and recorded as 'stacked'. Once it is based on dev it counts as an open. A draft whose base
    // merged is also woken by pr-ready-watch (base_merged); whichever wake reaches QA first for that (PR, head) is the only one (see below).
    const unstacked = prev === 'open' && seenHow.get(n) === 'stacked';
    // QA proof (a review at this head, a drafted review, a result say) means QA has nothing to do: opens and reopens check it too, not only the first-run catch-up.
    let reason: OpenedReason | null = result.seeding
      ? (prev === undefined && !(await hasProof(cfg.repo, n, String(p.headRefOid))) ? 'catch_up' : null)
      : prev === undefined ? 'opened' : prev === 'closed' ? 'reopened' : unstacked ? 'opened' : null;
    if (reason && !result.seeding && (await hasProof(cfg.repo, n, String(p.headRefOid)))) reason = null;
    how.set(n, reason ?? (result.seeding ? 'seeded' : 'open'));
    if (reason && !handsOffNow(db, `${repoName}#${n}`, p)) result.woke.push({ number: n, url: String(p.url), title: String(p.title ?? ''), head_sha: String(p.headRefOid), base: String(p.baseRefName ?? ''), draft: !!p.isDraft, author: String(p.author?.login ?? ''), reason });
  }
  const listed = new Set(open.map((p) => Number(p.number)));
  const gone = rows.filter((r) => r.state === 'open' && !listed.has(r.pr)).map((r) => r.pr);
  result.closed = gone.length;
  if (deps.dryRun || !db) return result;

  const up = (p: Json) => db.prepare("INSERT INTO pr_opened_seen (repo, pr, state, how, head_sha, updated_at) VALUES (?, ?, 'open', ?, ?, ?) ON CONFLICT (repo, pr) DO UPDATE SET state = 'open', how = CASE WHEN pr_opened_seen.state <> 'open' OR excluded.how = 'stacked' OR pr_opened_seen.how = 'stacked' THEN excluded.how ELSE pr_opened_seen.how END, head_sha = excluded.head_sha, updated_at = excluded.updated_at")
    .run(cfg.repo, Number(p.number), how.get(Number(p.number)) ?? 'open', String(p.headRefOid), at);
  const byNumber = new Map(open.map((p) => [Number(p.number), p]));
  // A draft that left its stack for dev is woken by pr-ready-watch too (base_merged). When that wake for the same (PR, head) already reached QA
  // (delivered, or held for coalescing and on its way), this watcher records the PR without waking QA again (#2664 at 9b56982, Dec 22 2026;
  // #2659 at e66c482, Dec 23 2026: both watchers woke QA within a second).
  const baseMergedTold = (p: OpenedPr) => {
    try { return !!db.prepare("SELECT 1 FROM wake_outbox WHERE task = 'pr-ready-watch' AND lower(bot) = 'qa' AND refs LIKE ? AND (state IN ('held', 'sending', 'acked') OR completed_at IS NOT NULL AND state IN ('completed', 'coalesced')) LIMIT 1").get('%' + JSON.stringify(`#${p.number}@${p.head_sha.slice(0, 7)}:base_merged`) + '%'); } catch { return false; }
  };
  const skipped: OpenedPr[] = [];
  for (const p of result.woke) if (p.draft && baseMergedTold(p)) { skipped.push(p); up(byNumber.get(p.number)!); }
  if (skipped.length) { console.log(`pr-opened-watch: QA already got the base_merged wake for ${skipped.map((p) => `#${p.number}`).join(', ')}; not woken again`); result.woke = result.woke.filter((p) => !skipped.includes(p)); }
  for (const [i, p] of result.woke.entries()) {
    const payload: OpenedPayload = { event: 'pr.opened', to_bot: 'QA', agent_id: cfg.agentId, repo: cfg.repo, text: messageText([p]), prs: [p], instruction: INSTRUCTION, read_more: 'ab context --bot QA' };
    const items: WakeEntry[] = [{ key: `mypr:${repoName}/${p.number}`, kind: 'pr_opened', ref: `${repoName}#${p.number} ${p.reason === 'catch_up' ? 'is open with no QA review' : p.reason} (head ${p.head_sha.slice(0, 7)}): review it`, pr: `${repoName}#${p.number}`, link: p.url, label: `#${p.number} ${p.reason}`, sha: p.head_sha }];
    const ok = await wakeBot({ db, kind: 'act', items, send: deps.send, payload, task: TASK, bot: 'qa', at, refs: [`#${p.number}@${p.head_sha.slice(0, 7)}:${p.reason}`], onDelivered: () => up(byNumber.get(p.number)!), okLine: `pr-opened-watch: woke QA for #${p.number} (${p.reason})`, failLine: `pr-opened-watch: QA's webhook did not accept the wake for #${p.number}; it and ${result.woke.length - i - 1} more PR(s) retry next tick` });
    if (!ok) { result.failed++; break; }
  }
  result.delivered = result.woke.length > 0 && !result.failed;

  // The rest of the ledger: PRs not woken (seeded or still open), closed ones, and the first-run marker once every catch-up wake was delivered.
  const woken = new Set(result.woke.map((p) => p.number));
  // A PR not based on dev is recorded as 'stacked' (not woken), so its move to dev is seen as leaving the stack rather than as a new open.
  const rest = open.filter((p) => !woken.has(Number(p.number)));
  for (const p of rest) if (handsOffNow(db, `${repoName}#${p.number}`, p)) how.set(Number(p.number), 'stacked');
  const mark = result.seeding && !result.failed;
  if (!mark && !gone.length && !rest.some((p) => state.get(Number(p.number)) !== 'open')) return result;
  try {
    tx(db, () => {
      for (const p of rest) up(p);
      if (mark) db.prepare('INSERT OR IGNORE INTO pr_watch_meta (key, value) VALUES (?, ?)').run(marker, at);
      for (const n of gone) db.prepare("UPDATE pr_opened_seen SET state = 'closed', updated_at = ? WHERE repo = ? AND pr = ?").run(at, cfg.repo, n);
    });
  } catch (e) {
    console.error(`pr-opened-watch: could not record: ${errText(e)}`);
    void reportFailure(db, { kind: 'pr-opened-watch', ref: cfg.repo, error: e });
  }
  return result;
}

/** Sends through QA's own webhook only; with no webhook nothing is sent. */
export const makePrOpenedSend = (db: DatabaseSync, opts: DeliverOpts = {}): OpenedSend => makeBotSend<OpenedPayload>(db, opts);

/** Runs every config.everyMs inside the server; overlapping runs are skipped. Returns a stop function. */
export function startPrOpenedTimer(db: DatabaseSync, send: OpenedSend, deps: Partial<OpenedDeps> = {}): () => void {
  const config = deps.config ?? loadReviewPushConfig();
  if (!config.openedEnabled) return () => {};
  console.log(`pr-opened-watch on: every ${(config.everyMs / 60_000).toFixed(1)} min, reads GitHub only, wakes QA when a PR of ${config.login}'s (or one he took over) opens in ${config.repo}`);
  return startPoller('pr-opened-watch', () => runPrOpenedWatch(db, { ...deps, send, config }), config.everyMs);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes('--dry-run')) {
    console.error('usage: node --env-file-if-exists=.env src/pr-opened-watch.ts --dry-run');
    process.exit(2);
  }
  // Read-only: the board DB and telemetry.db are opened readOnly and nothing is written or sent.
  let db: DatabaseSync | null = null;
  try { db = new DatabaseSync(loadDbPath(), { readOnly: true }); } catch { /* no ledger yet: first run */ }
  let tel: DatabaseSync | null = null;
  try { tel = new DatabaseSync(process.env.TELEMETRY_DB?.trim() || DEFAULT_TELEMETRY_DB, { readOnly: true }); } catch { /* no QA records */ }
  const records = (repoFull: string, pr: number) => { try { return (tel?.prepare('SELECT sha FROM qa_reviews WHERE repo = ? AND pr = ? GROUP BY sha').all(repoFull, pr) ?? []) as { sha: string }[]; } catch { return []; } };
  const cfg = loadReviewPushConfig();
  const r = await runPrOpenedWatch(db, { config: cfg, dryRun: true, send: async () => false, hasProof: qaProofOf(db, headAtOf(defaultGh), records) });
  console.log(`${r.seen} open PR(s) of ${cfg.login}'s${r.seeding ? ' (first run: open PRs with no QA proof would wake QA)' : ''}`);
  for (const p of r.woke) console.log(`WAKE QA  #${p.number} [${p.reason}${p.draft ? ', draft' : ''}] ${p.title}\n         ${p.url}\n         head=${p.head_sha} base=${p.base} author=${p.author}`);
  if (!r.woke.length) console.log('nothing would wake QA');
}
