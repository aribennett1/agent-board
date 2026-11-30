import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { deliverToBot, type DeliverOpts } from './deliver.ts';
import { inShabbos } from './rewake.ts';
import { tx } from './board.ts';
import { loadDbPath, loadReviewPushConfig, type ReviewPushConfig } from './config.ts';
import { emit } from './telemetry.ts';
import { errText, ghRun, startPoller } from './gh.ts';

// Wakes QA once per new head SHA on teammate PRs where Eric is a requested reviewer.
// - Reads only: one gh search lists the PRs, one gh api compare per changed PR checks for a base-merge-only push.
// - review_push_seen holds the last SHA handed over per PR. It changes only after the wake was delivered (or the push was
//   skipped as merge-only), so a failed delivery or gh error retries next tick and a SHA is never sent twice.
// - Every PR changed in one tick rides in one wake to QA's own webhook.

type Json = Record<string, any>;

export const TASK = 'review-push-watch';
export const NOTICE_TAIL = '(This action was performed via scheduled script, not a bot.)';
export const INSTRUCTION = `New commits landed on PRs you are reviewing for Eric. For each PR, re-review the changes since prev_sha (the whole PR if prev_sha is null) and refresh your draft review. Never write to GitHub without his OK. ${NOTICE_TAIL}`;

export type Gh = (args: string[]) => Promise<string>;
export type PushPr = { number: number; url: string; title: string; prev_sha: string | null; new_sha: string };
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
export type PushDeps = { gh?: Gh; send: PushSend; now?: () => Date; config?: ReviewPushConfig; dryRun?: boolean };
export type PushResult = { skipped?: 'shabbos'; seen: number; woke: PushPr[]; merged: PushPr[]; failed: number; delivered: boolean };

const defaultGh: Gh = (args) => ghRun(args, 'review-push-watch', args[0] === 'api' ? 'api compare' : 'pr list');

const note = (kind: string, outcome: string, f: { repo: string; pr?: number; sha?: string; meta?: Json }) => {
  try {
    emit({ source: 'script', kind: `review_push.${kind}`, outcome, bot: 'qa', repo: f.repo, pr: f.pr ?? null, sha: f.sha ?? null, meta: f.meta ?? null });
  } catch { /* telemetry never blocks the watcher */ }
};

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when every commit is a merge of the PR's base branch into the head. Any doubt (empty, truncated or odd compare) is false. */
export function isBaseMergeOnly(compare: Json, base: string): boolean {
  const commits = compare?.commits;
  if (!Array.isArray(commits) || !commits.length || Number(compare.total_commits ?? commits.length) > commits.length) return false;
  const b = esc(base);
  const re = new RegExp(`^Merge (?:remote-tracking )?branch '(?:origin/)?${b}'`);
  return commits.every((c: Json) => Array.isArray(c?.parents) && c.parents.length > 1 && re.test(String(c?.commit?.message ?? '')));
}

type Candidate = { number: number; url: string; title: string; base: string; sha: string };

async function listCandidates(gh: Gh, cfg: ReviewPushConfig): Promise<Candidate[]> {
  const out = await gh(['pr', 'list', '--repo', cfg.repo, '--state', 'open', '--search', `review-requested:${cfg.login}`, '--limit', '100', '--json', 'number,url,headRefOid,baseRefName,author,title']);
  const me = cfg.login.toLowerCase();
  return (JSON.parse(out) as Json[])
    .filter((p) => String(p.author?.login ?? '').toLowerCase() !== me && p.headRefOid && Number(p.number) > 0)
    .map((p) => ({ number: Number(p.number), url: String(p.url), title: String(p.title ?? ''), base: String(p.baseRefName ?? ''), sha: String(p.headRefOid) }));
}

const messageText = (prs: PushPr[]) => `New commits on ${prs.length} PR(s) you are reviewing:\n${prs.map((p) => `- #${p.number} ${p.title} ${p.url} (${p.prev_sha ? `${p.prev_sha.slice(0, 7)}..${p.new_sha.slice(0, 7)}` : `first look at ${p.new_sha.slice(0, 7)}`})`).join('\n')}`;

/** One pass. Never throws; safe to run any number of times and after restarts. */
export async function runReviewPushWatch(db: DatabaseSync | null, deps: PushDeps): Promise<PushResult> {
  const cfg = deps.config ?? loadReviewPushConfig();
  const gh = deps.gh ?? defaultGh;
  const now = (deps.now ?? (() => new Date()))();
  const result: PushResult = { seen: 0, woke: [], merged: [], failed: 0, delivered: false };
  if (inShabbos(now)) return { ...result, skipped: 'shabbos' };
  const at = now.toISOString();

  let cands: Candidate[];
  try {
    cands = await listCandidates(gh, cfg);
  } catch (e) {
    result.failed++;
    console.error(`review-push-watch: could not list PRs: ${errText(e)}`);
    note('error', 'list_failed', { repo: cfg.repo });
    return result;
  }
  result.seen = cands.length;

  const ledger = (n: number) => {
    try {
      return (db?.prepare('SELECT last_sha FROM review_push_seen WHERE repo = ? AND pr = ?').get(cfg.repo, n) as { last_sha: string } | undefined)?.last_sha ?? null;
    } catch {
      return null;
    }
  };
  for (const c of cands) {
    const prev = ledger(c.number);
    if (prev === c.sha) continue;
    const entry: PushPr = { number: c.number, url: c.url, title: c.title, prev_sha: prev, new_sha: c.sha };
    if (prev) {
      try {
        const cmp = JSON.parse(await gh(['api', `repos/${cfg.repo}/compare/${prev}...${c.sha}`]));
        if (isBaseMergeOnly(cmp, c.base)) { result.merged.push(entry); continue; }
      } catch (e) {
        result.failed++;
        console.error(`review-push-watch: compare failed for #${c.number}, treating as a real push: ${errText(e)}`);
        note('error', 'compare_failed', { repo: cfg.repo, pr: c.number, sha: c.sha });
      }
    }
    result.woke.push(entry);
  }

  if (deps.dryRun || !db) return result;
  const record = (prs: PushPr[], skipped: number) => {
    const up = db.prepare('INSERT INTO review_push_seen (repo, pr, last_sha, skipped, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (repo, pr) DO UPDATE SET last_sha = excluded.last_sha, skipped = excluded.skipped, updated_at = excluded.updated_at');
    for (const p of prs) up.run(cfg.repo, p.number, p.new_sha, skipped, at);
  };
  try {
    tx(db, () => record(result.merged, 1));
    for (const p of result.merged) note('skip', 'base_merge_only', { repo: cfg.repo, pr: p.number, sha: p.new_sha });
  } catch (e) {
    console.error(`review-push-watch: could not record skipped pushes: ${errText(e)}`);
  }
  if (!result.woke.length) return result;

  const payload: PushPayload = { event: 'pr.review_push', to_bot: 'QA', agent_id: cfg.agentId, repo: cfg.repo, text: messageText(result.woke), prs: result.woke, instruction: INSTRUCTION, read_more: 'ab context --bot QA' };
  let ok = false;
  try {
    ok = await deps.send(payload);
  } catch {
    ok = false;
  }
  if (!ok) {
    console.error(`review-push-watch: QA's webhook did not accept the wake; ${result.woke.length} PR(s) retry next tick`);
    note('error', 'delivery_failed', { repo: cfg.repo, meta: { prs: result.woke.length } });
    return result;
  }
  try {
    tx(db, () => record(result.woke, 0));
  } catch (e) {
    console.error(`review-push-watch: delivered but could not record: ${errText(e)}`);
  }
  for (const p of result.woke) note('wake', 'delivered', { repo: cfg.repo, pr: p.number, sha: p.new_sha });
  console.log(`review-push-watch: woke QA for ${result.woke.length} PR(s)`);
  result.delivered = true;
  return result;
}

/** Sends through QA's own webhook only; with no webhook nothing is sent. Never logs a URL or secret. */
export function makeReviewPushSend(db: DatabaseSync, opts: DeliverOpts = {}): PushSend {
  return async (p) => (await deliverToBot(db, p, opts)) === 'delivered';
}

/** Runs every config.everyMs inside the server; overlapping runs are skipped. Returns a stop function. */
export function startReviewPushTimer(db: DatabaseSync, send: PushSend, deps: Partial<PushDeps> = {}): () => void {
  const config = deps.config ?? loadReviewPushConfig();
  if (!config.enabled) return () => {};
  console.log(`review-push-watch on: every ${(config.everyMs / 60_000).toFixed(1)} min, reads GitHub only, wakes QA on new commits to ${config.repo} PRs ${config.login} is asked to review`);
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
  if (r.skipped) console.log(`quiet hours (${r.skipped}): nothing would run`);
  else if (r.failed && !r.seen) console.log('gh failed: see error above');
  console.log(`${r.seen} PR(s) in scope on ${cfg.repo} for ${cfg.login}`);
  for (const p of r.woke) console.log(`WAKE QA  #${p.number} ${p.title}\n         ${p.url}\n         prev=${p.prev_sha ?? 'null'} new=${p.new_sha}`);
  for (const p of r.merged) console.log(`SKIP     #${p.number} ${p.title} (base-merge only) prev=${p.prev_sha} new=${p.new_sha}`);
  if (!r.woke.length && !r.merged.length) console.log('nothing would wake QA');
}
