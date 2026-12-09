import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { DeliverOpts } from './deliver.ts';
import { makeBotSend, NOTICE_TAIL, shabbosGate, wakeBot, type WakeEntry } from './bot-wake.ts';
import { tx } from './board.ts';
import { loadDbPath, loadReviewPushConfig, type ReviewPushConfig } from './config.ts';
import { boardReviews, qaRecordsOf } from './feed.ts';
import { reportFailure } from './failure-hook.ts';
import { errText, ghRun, startPoller } from './gh.ts';
import { prAuthors } from './pr-authors.ts';
import { shaCovers } from './pr-status.ts';
import { DEFAULT_TELEMETRY_DB } from './telemetry.ts';

// Wakes QA (event pr.opened) once each time one of Eric's PRs opens, draft or not: his own and the ones he took over (src/pr-authors.json).
// - Same machinery as the QA push watch (src/review-push-watch.ts): one batched act wake per tick through QA's own webhook (wakeBot), the same config
//   (repo, QA agent id, interval), the same Shabbos gate and poller. Reads GitHub only (`gh pr list --author`, one call per author).
// - pr_opened_seen holds each PR's state: 'open' while GitHub lists it, 'closed' once it is gone. A PR with no row, or a closed one that is listed again (a reopen),
//   is an open: it wakes QA. Rows change only after the wake was delivered, so a failed delivery or a gh error retries next tick and a PR is never woken twice for one open.
//   A PR closed and reopened inside one interval (3 min) looks like it never closed and is not woken again.
// - First run (no pr_watch_meta 'pr_opened_seeded:<repo>' marker): the PRs open right now are recorded as seeded and not woken, except the open PRs, drafts or not, QA has no proof for (no qa_reviews row covering the head, no drafted review on the board): those get one catch_up wake.
//   The first run ends when its ledger write (rows and marker, one transaction) lands, so a restart never repeats the catch-up.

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
export type HasProof = (repoFull: string, pr: number, head: string) => boolean;
export type OpenedDeps = { gh?: Gh; send: OpenedSend; now?: () => Date; config?: ReviewPushConfig; hasProof?: HasProof; dryRun?: boolean };
export type OpenedResult = { skipped?: 'shabbos'; seen: number; seeding: boolean; woke: OpenedPr[]; closed: number; failed: number; delivered: boolean };

const LIMIT = 100;
const defaultGh: Gh = (args) => ghRun(args, 'pr-opened-watch', 'pr list');

/** QA has proof for a PR head when a qa_reviews row covers it or a drafted review of the PR is on the board. */
export const qaProofOf = (db: DatabaseSync | null, records: (repoFull: string, pr: number) => { sha: string }[] = qaRecordsOf): HasProof => (repoFull, pr, head) => {
  const repo = repoFull.split('/').pop();
  if (db && boardReviews(db).some((d) => String(d.repo).split('/').pop() === repo && d.pr === pr)) return true;
  return records(repoFull, pr).some((r) => shaCovers(r.sha, head));
};

const messageText = (prs: OpenedPr[]) => `${prs.length} of Eric's PR(s) to review:\n${prs.map((p) => `- #${p.number} ${p.title} ${p.url} (${p.reason === 'catch_up' ? 'open with no QA review yet' : p.reason}${p.draft ? ', draft' : ''}, head ${p.head_sha.slice(0, 7)}, base ${p.base})`).join('\n')}`;

/** One pass. Never throws; safe to run any number of times and after restarts. */
export async function runPrOpenedWatch(db: DatabaseSync | null, deps: OpenedDeps): Promise<OpenedResult> {
  const cfg = deps.config ?? loadReviewPushConfig();
  const gh = deps.gh ?? defaultGh;
  const now = (deps.now ?? (() => new Date()))();
  const result: OpenedResult = { seen: 0, seeding: false, woke: [], closed: 0, failed: 0, delivered: false };
  const skipped = shabbosGate(now);
  if (skipped) return { ...result, skipped };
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

  let rows: { pr: number; state: string }[] = [];
  try { rows = (db?.prepare('SELECT pr, state FROM pr_opened_seen WHERE repo = ?').all(cfg.repo) ?? []) as typeof rows; } catch { /* a dry run on a board DB that has not got the table yet: first run */ }
  const state = new Map(rows.map((r) => [r.pr, r.state]));
  const marker = `pr_opened_seeded:${cfg.repo}`;
  try { result.seeding = !db?.prepare('SELECT 1 FROM pr_watch_meta WHERE key = ?').get(marker); } catch { result.seeding = true; }
  const hasProof = deps.hasProof ?? qaProofOf(db);
  const how = new Map<number, string>();
  for (const p of open) {
    const n = Number(p.number);
    const prev = state.get(n);
    const reason: OpenedReason | null = result.seeding ? (!hasProof(cfg.repo, n, String(p.headRefOid)) ? 'catch_up' : null) : prev === undefined ? 'opened' : prev === 'closed' ? 'reopened' : null;
    how.set(n, reason ?? (result.seeding ? 'seeded' : 'open'));
    if (reason) result.woke.push({ number: n, url: String(p.url), title: String(p.title ?? ''), head_sha: String(p.headRefOid), base: String(p.baseRefName ?? ''), draft: !!p.isDraft, author: String(p.author?.login ?? ''), reason });
  }
  const listed = new Set(open.map((p) => Number(p.number)));
  const gone = rows.filter((r) => r.state === 'open' && !listed.has(r.pr)).map((r) => r.pr);
  result.closed = gone.length;
  if (deps.dryRun || !db) return result;

  const record = () => tx(db, () => {
    const up = db.prepare("INSERT INTO pr_opened_seen (repo, pr, state, how, head_sha, updated_at) VALUES (?, ?, 'open', ?, ?, ?) ON CONFLICT (repo, pr) DO UPDATE SET state = 'open', how = CASE WHEN pr_opened_seen.state = 'open' THEN pr_opened_seen.how ELSE excluded.how END, head_sha = excluded.head_sha, updated_at = excluded.updated_at");
    for (const p of open) up.run(cfg.repo, Number(p.number), how.get(Number(p.number)) ?? 'open', String(p.headRefOid), at);
    if (result.seeding) db.prepare('INSERT OR IGNORE INTO pr_watch_meta (key, value) VALUES (?, ?)').run(marker, at);
    for (const n of gone) db.prepare("UPDATE pr_opened_seen SET state = 'closed', updated_at = ? WHERE repo = ? AND pr = ?").run(at, cfg.repo, n);
  });
  const write = () => {
    try { record(); } catch (e) {
      console.error(`pr-opened-watch: could not record: ${errText(e)}`);
      void reportFailure(db, { kind: 'pr-opened-watch', ref: cfg.repo, error: e });
    }
  };
  const changed = result.seeding || gone.length > 0 || open.some((p) => state.get(Number(p.number)) !== 'open');
  if (!result.woke.length) { if (changed) write(); return result; }

  const payload: OpenedPayload = { event: 'pr.opened', to_bot: 'QA', agent_id: cfg.agentId, repo: cfg.repo, text: messageText(result.woke), prs: result.woke, instruction: INSTRUCTION, read_more: 'ab context --bot QA' };
  const items: WakeEntry[] = result.woke.map((p) => ({ key: `mypr:${repoName}/${p.number}`, kind: 'pr_opened', ref: `${repoName}#${p.number} ${p.reason === 'catch_up' ? 'is open with no QA review' : p.reason} (head ${p.head_sha.slice(0, 7)}): review it`, pr: `${repoName}#${p.number}`, link: p.url, label: `#${p.number} ${p.reason}`, sha: p.head_sha }));
  const ok = await wakeBot({ db, kind: 'act', items, send: deps.send, payload, task: TASK, bot: 'qa', at, refs: result.woke.map((p) => `#${p.number}@${p.head_sha.slice(0, 7)}:${p.reason}`), okLine: `pr-opened-watch: woke QA for ${result.woke.length} PR(s)`, failLine: `pr-opened-watch: QA's webhook did not accept the wake; ${result.woke.length} PR(s) retry next tick` });
  if (!ok) { result.failed++; return result; }
  write();
  result.delivered = true;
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
  const r = await runPrOpenedWatch(db, { config: cfg, dryRun: true, send: async () => false, hasProof: qaProofOf(db, records) });
  if (r.skipped) console.log(`quiet hours (${r.skipped}): nothing would run`);
  console.log(`${r.seen} open PR(s) of ${cfg.login}'s${r.seeding ? ' (first run: open PRs with no QA proof would wake QA)' : ''}`);
  for (const p of r.woke) console.log(`WAKE QA  #${p.number} [${p.reason}${p.draft ? ', draft' : ''}] ${p.title}\n         ${p.url}\n         head=${p.head_sha} base=${p.base} author=${p.author}`);
  if (!r.woke.length) console.log('nothing would wake QA');
}
