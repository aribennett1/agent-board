import { execFile } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { deliverToBot, type DeliverOpts } from './deliver.ts';
import { inShabbos } from './rewake.ts';
import { tx } from './board.ts';
import { prDataAsync } from '../bin/gh-enrich.mjs';
import { prWatchFound, subprocessEvent, wakeEvent, wakesAboutToClose } from './telemetry-board.ts';

// Wakes Engineer when something new lands on one of Eric's open PRs, so a card gets raised without anyone asking.
// - Reads only: one gh search lists his open PRs, then bin/gh-enrich.mjs makes one read-only GraphQL call per PR (prDataAsync: the same query as prData, without blocking the server).
//   Nothing here posts, labels, resolves or reruns anything on GitHub.
// - An event is a review comment (any thread comment), a review (with a body, or approved / changes requested) or a failed
//   or errored check on the latest commit. Events by Eric's own account (and AB_PRWATCH_IGNORE, comma list) are skipped.
// - Every event is stored once in pr_watch_seen. The first pass marks what is already there as sent, so the backlog stays quiet.
// - One wake carries every pending PR, grouped per PR. It goes to Engineer's own webhook (never Grok Bot's) and is logged in
//   `wakes` (task pr-watch) like dev-merge does. A wake sent in the last ABSORB_MS absorbs new events: they stay pending and ride
//   in the next wake, so nothing is lost and Engineer is not woken twice in a row. A failed send leaves them pending for the next pass.
// - Nothing runs from Friday 1 PM to Saturday 9 PM ET (inShabbos); whatever happened meanwhile goes out in one wake after.

type Json = Record<string, any>;

export const PR_WATCH_EVERY_MS = 5 * 60_000;
export const ABSORB_MS = 15 * 60_000;
export const AUTHOR = 'aribennett1';
export const TASK = 'pr-watch';
export const NOTICE_TAIL = '(This action was performed via scheduled script, not a bot.)';
const SNIPPET = 200;
const PER_PR = 15;
const MAX_PRS = 100;

export type Kind = 'review_comment' | 'review' | 'failed_check';
export type WatchEvent = { author: string; kind: Kind; url: string; snippet: string };
export type WatchGroup = { pr: string; link: string; events: WatchEvent[]; more: number };
export type PrWatchPayload = {
  event: 'pr.watch';
  to_bot: 'Engineer';
  prs: WatchGroup[];
  instruction: string;
  read_more: 'ab context --bot Engineer';
};
export type PrWatchSend = (payload: PrWatchPayload) => Promise<boolean>;
export type PrRef = { repo: string; number: number };
export type PrWatchDeps = {
  listPrs?: () => Promise<PrRef[]>;
  prData?: (repo: string, number: number) => Json | null | Promise<Json | null>;
  /** GitHub logins whose activity never wakes Engineer, on top of AUTHOR. */
  ignore?: string[];
};
export type PrWatchResult = { skipped?: 'shabbos'; prs: number; failed: number; found: number; pending: number; woke: boolean };

const FAILED_RUN = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']);
const FAILED_STATUS = new Set(['FAILURE', 'ERROR']);

const clip = (s: unknown, n = SNIPPET) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0].slice(0, 200);

export const INSTRUCTION = `New feedback on Eric's open PRs. For each PR, raise a board card: a push-OK card if you have a fix ready, or a question card if the comment needs his call. Check Bugbot against the saved lesson before agreeing with it. Never write to GitHub without his OK. ${NOTICE_TAIL}`;

/** Logins that never count: Eric's own account, plus AB_PRWATCH_IGNORE (the QA and Engineer logins if they post under their own). */
export function ignoreList(extra: string[] = [], env: string | undefined = process.env.AB_PRWATCH_IGNORE): string[] {
  return [AUTHOR, ...(env ?? '').split(','), ...extra].map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export type Found = { kind: Kind; ext_id: string; author: string; url: string; snippet: string };

/** Everything on one PR that could be an event, before the ignore list and the seen check. */
export function eventsOf(pr: Json): Found[] {
  const out: Found[] = [];
  for (const t of pr?.reviewThreads?.nodes ?? []) {
    for (const c of t?.comments?.nodes ?? []) {
      if (!c?.url) continue;
      out.push({ kind: 'review_comment', ext_id: String(c.url), author: c.author?.login ?? 'unknown', url: String(c.url), snippet: clip(c.body) });
    }
  }
  for (const r of pr?.reviews?.nodes ?? []) {
    if (!r?.url) continue;
    const body = clip(r.body);
    // A plain COMMENTED review with no text only wraps its line comments, which count on their own.
    if (!body && !['APPROVED', 'CHANGES_REQUESTED'].includes(r.state)) continue;
    out.push({ kind: 'review', ext_id: String(r.url), author: r.author?.login ?? 'unknown', url: String(r.url), snippet: body ? `${r.state}: ${body}`.slice(0, SNIPPET) : String(r.state) });
  }
  const sha = String(pr?.headRefOid ?? '');
  for (const c of pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []) {
    if (c?.__typename === 'CheckRun' && FAILED_RUN.has(c.conclusion)) {
      out.push({ kind: 'failed_check', ext_id: `${sha}:${c.name}`, author: 'ci', url: String(c.detailsUrl ?? pr.url ?? ''), snippet: `${c.name}: ${String(c.conclusion).toLowerCase()}` });
    } else if (c?.__typename === 'StatusContext' && FAILED_STATUS.has(c.state)) {
      out.push({ kind: 'failed_check', ext_id: `${sha}:${c.context}`, author: 'ci', url: String(c.targetUrl ?? pr.url ?? ''), snippet: `${c.context}: ${String(c.state).toLowerCase()}` });
    }
  }
  return out;
}

const ghList = (): Promise<PrRef[]> => new Promise((resolve, reject) => {
  const startedAt = Date.now();
  execFile('gh', ['search', 'prs', '--owner', 'ROWSHR', '--author', AUTHOR, '--state', 'open', '--limit', String(MAX_PRS), '--json', 'number,repository'], { timeout: 60_000, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
    subprocessEvent({ category: 'gh', startedAt, code: err ? (typeof err.code === 'number' ? err.code : null) : 0, outBytes: typeof stdout === 'string' ? Buffer.byteLength(stdout) : null, meta: { caller: 'pr-watch', subcommand: 'search prs' } });
    if (err) return reject(new Error(String(stderr || err.message).split('\n')[0].slice(0, 200)));
    try {
      resolve((JSON.parse(stdout) as Json[]).map((p) => ({ repo: String(p.repository?.name), number: Number(p.number) })).filter((p) => p.repo && p.number > 0));
    } catch {
      reject(new Error('gh search returned unreadable output'));
    }
  });
});

const metaGet = (db: DatabaseSync, key: string) => (db.prepare('SELECT value FROM pr_watch_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;

/** One pass. Safe to run any number of times and after restarts. */
export async function runPrWatch(db: DatabaseSync, now: Date, send: PrWatchSend, deps: PrWatchDeps = {}): Promise<PrWatchResult> {
  const result: PrWatchResult = { prs: 0, failed: 0, found: 0, pending: 0, woke: false };
  if (inShabbos(now)) return { ...result, skipped: 'shabbos' };
  const at = now.toISOString();
  const ignore = new Set(ignoreList(deps.ignore));
  const read = deps.prData ?? ((repo: string, n: number) => prDataAsync(repo, n, 'ROWSHR') as Promise<Json>);
  const prs = await (deps.listPrs ?? ghList)();
  result.prs = prs.length;
  const firstRun = !metaGet(db, 'seeded');
  const links = new Map<string, string>();

  for (const ref of prs) {
    const key = `${ref.repo}#${ref.number}`;
    let data: Json | null;
    try {
      data = await read(ref.repo, ref.number);
    } catch (e) {
      result.failed++;
      console.error(`pr-watch: could not read ${key}: ${errText(e)}`);
      continue;
    }
    if (!data) { result.failed++; continue; }
    links.set(key, String(data.url ?? `https://github.com/ROWSHR/${ref.repo}/pull/${ref.number}`));
    const seen = !!db.prepare('SELECT 1 FROM pr_watch_prs WHERE pr = ?').get(key);
    const seed = firstRun && !seen; // while the first pass is unfinished, a PR it has not read yet is backlog too
    tx(db, () => {
      for (const f of eventsOf(data)) {
        if (ignore.has(f.author.toLowerCase())) continue;
        const r = db.prepare('INSERT OR IGNORE INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(key, f.kind, f.ext_id, f.author, f.url, f.snippet, at, seed ? at : null);
        if (r.changes && !seed) result.found++;
        if (r.changes && !seed) prWatchFound({ pr: key, kind: f.kind, author: f.author, extId: f.ext_id, at, snippetState: f.kind === 'review' ? (/^(APPROVED|CHANGES_REQUESTED|COMMENTED|DISMISSED)\b/.exec(f.snippet)?.[1] ?? null) : null });
      }
      db.prepare('INSERT OR IGNORE INTO pr_watch_prs (pr, seeded_at) VALUES (?, ?)').run(key, at);
    });
  }
  if (firstRun && prs.length && !result.failed) db.prepare("INSERT OR IGNORE INTO pr_watch_meta (key, value) VALUES ('seeded', ?)").run(at);

  type Row = { pr: string; kind: Kind; ext_id: string; author: string; url: string | null; snippet: string };
  const pending = db.prepare('SELECT pr, kind, ext_id, author, url, snippet FROM pr_watch_seen WHERE sent_at IS NULL ORDER BY first_seen, rowid').all() as Row[];
  result.pending = pending.length;
  if (!pending.length) return result;

  // A wake sent in the last ABSORB_MS absorbs these events; older open wakes are closed so nothing stays open forever.
  const cut = new Date(now.getTime() - ABSORB_MS).toISOString();
  wakesAboutToClose(db, 'task_id = ? AND done_at IS NULL AND sent_at <= ?', [TASK, cut], 'nothing', at, 'pr_watch_superseded');
  db.prepare("UPDATE wakes SET done_at = coalesce(done_at, ?), outcome = coalesce(outcome, 'nothing') WHERE task_id = ? AND done_at IS NULL AND sent_at <= ?").run(at, TASK, cut);
  if (db.prepare("SELECT 1 FROM wakes WHERE task_id = ? AND bot = 'engineer' AND done_at IS NULL AND send_ok = 1").get(TASK)) return result;

  const groups = new Map<string, WatchGroup>();
  for (const r of pending) {
    const g = groups.get(r.pr) ?? { pr: r.pr, link: links.get(r.pr) ?? `https://github.com/ROWSHR/${r.pr.replace('#', '/pull/')}`, events: [], more: 0 };
    if (g.events.length < PER_PR) g.events.push({ author: r.author, kind: r.kind, url: r.url ?? '', snippet: r.snippet });
    else g.more++;
    groups.set(r.pr, g);
  }
  const payload: PrWatchPayload = { event: 'pr.watch', to_bot: 'Engineer', prs: [...groups.values()], instruction: INSTRUCTION, read_more: 'ab context --bot Engineer' };
  let ok = false;
  try {
    ok = await send(payload);
  } catch {
    ok = false;
  }
  if (!ok) {
    console.error(`pr-watch: Engineer's webhook did not accept the wake; ${pending.length} event(s) stay pending`);
    return result;
  }
  tx(db, () => {
    db.prepare('UPDATE pr_watch_seen SET sent_at = ? WHERE sent_at IS NULL').run(at);
    db.prepare("INSERT OR IGNORE INTO tasks (id, title, state) VALUES (?, 'Watch Eric''s open PRs for new feedback', 'building')").run(TASK);
    const w = db.prepare('INSERT INTO wakes (task_id, bot, reason, event_ids, cycle, sent_at, send_ok, created_at) VALUES (?, ?, ?, ?, 1, ?, 1, ?)')
      .run(TASK, 'engineer', 'pr_watch', JSON.stringify([...groups.keys()]), at, at);
    wakeEvent('wake.sent', { id: Number(w.lastInsertRowid), task_id: TASK, bot: 'engineer', reason: 'pr_watch', cycle: 1 }, { outcome: 'delivered', at, reason: 'pr_watch' });
  });
  console.log(`pr-watch: woke Engineer for ${pending.length} new event(s) on ${groups.size} PR(s)`);
  result.woke = true;
  return result;
}

/** Sends through Engineer's own webhook only: with no webhook nothing is sent, and it never falls back to Grok Bot's. Never logs a URL or secret. */
export function makePrWatchSend(db: DatabaseSync, opts: DeliverOpts = {}): PrWatchSend {
  return async (p) => (await deliverToBot(db, p, opts)) === 'delivered';
}

/** Runs every PR_WATCH_EVERY_MS inside the server; overlapping runs are skipped. Returns a stop function. */
export function startPrWatchTimer(db: DatabaseSync, send: PrWatchSend, deps: PrWatchDeps = {}, now: () => Date = () => new Date(), everyMs = PR_WATCH_EVERY_MS): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runPrWatch(db, now(), send, deps);
    } catch (e) {
      console.error(`pr-watch pass failed: ${errText(e)}`);
    } finally {
      running = false;
    }
  };
  console.log(`pr-watch timer on: every ${Math.round(everyMs / 60_000)} min, reads GitHub only, wakes Engineer on new comments, reviews and failed checks`);
  const t = setInterval(tick, everyMs);
  t.unref?.();
  void tick();
  return () => clearInterval(t);
}
