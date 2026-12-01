import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { DeliverOpts } from './deliver.ts';
import { etTime, makeBotSend, NOTICE_TAIL, shabbosGate, wakeBot, withWake, type WakeEntry } from './bot-wake.ts';
import { commentIdOf, commentKey, ensurePlaceholder, placeholderId } from './pr-comment-card.ts';
import { endTarget, type WakeTargetRow } from './rewake.ts';
import { tx } from './board.ts';
import { loadAttentionConfig, loadDbPath } from './config.ts';
import { migratePrWatch, open } from './db.ts';
import { prDataAsync } from '../bin/gh-enrich.mjs';
import { prWatchFound, wakeEvent, wakesAboutToClose } from './telemetry-board.ts';
import { errText, ghRun, startPoller } from './gh.ts';

// Wakes Engineer when something needs attention on one of Eric's open PRs (drafts included), so a card gets raised without anyone asking.
// - Reads only: one gh search lists his open PRs, then bin/gh-enrich.mjs makes one read-only GraphQL call per PR (prDataAsync: the same query as prData, without blocking the server).
//   Nothing here posts, labels, resolves or reruns anything on GitHub.
// - An event is a review comment (any thread comment), a review (with a body, or approved / changes requested) or a failed
//   or errored check on the latest commit (one per head SHA and check name). Events by Eric's own account (and AB_PRWATCH_IGNORE, comma list) are skipped.
// - Bugbot (login cursor / cursor[bot]) is held to a stricter rule: the first comment of every unresolved thread it opened is sent once,
//   even when it was already there on the first pass. A Bugbot thread that was only marked seeded goes back to pending on any later pass
//   while it is still unresolved and nobody but Bugbot has replied in it; once sent it is never sent again.
// - Every event is stored once in pr_watch_seen. The first pass marks what is already there as seeded (not sent), so the backlog stays quiet,
//   except the Bugbot threads above. delivery says 'seeded' or 'sent'.
// - One wake carries every pending PR, grouped per PR, with file:line, the comment link, or the check name and run link, as structured `prs`
//   and as plain `text` (one line per item). It goes to Engineer's own webhook (never Grok Bot's) and is logged in
//   `wakes` (task pr-watch) like dev-merge does. A wake sent in the last ABSORB_MS absorbs new events: they stay pending and ride
//   in the next wake, so nothing is lost and Engineer is not woken twice in a row. A failed send leaves them pending for the next pass.
//   Every attempt, ok or not, is also a row in bot_wake_log. An accepted wake is also a wake target per PR: src/rewake.ts wakes Engineer again if nothing from it lands on the board.
// - It is an act wake (src/bot-wake.ts): each comment, review and failed check is its own item and wake target (`prc:<repo>/<pr>:<comment id>`, a review is `r<id>`),
//   with the PR head SHA at the wake. A new commit on the PR branch, or a reply in that comment's thread by Eric's account (the bots post as aribennett1), proves
//   the item(s) of that PR from this poll's data, with no extra GitHub call (settleProof); src/rewake.ts re-wakes an item without proof after 10 minutes.
// - A NEW (not seeded) comment or review with a body from someone but Eric / AB_PRWATCH_IGNORE also gets a placeholder card owned by Engineer, created in the same pass
//   (engineer-prc-<pr>-<comment id>, src/pr-comment-card.ts); the item line tells Engineer to re-raise that id.
// - The first time a check is seen failing, Eric also gets a board notification (one per PR per poll, Grok Bot) in the same transaction as its pr_watch_seen row,
//   so it never repeats and does not depend on the wake being sent, absorbed or failing. Seeded backlog and --dry-run post nothing.
// - Nothing runs from Friday 1 PM to Saturday 9 PM ET (shabbosGate); whatever happened meanwhile goes out in one wake after.
// - `node --env-file-if-exists=.env src/pr-watch.ts --dry-run` prints what the next pass would send, on a throwaway copy of the DB.
//   `--once` runs one real pass.

type Json = Record<string, any>;

export const PR_WATCH_EVERY_MS = 5 * 60_000;
export const ABSORB_MS = 15 * 60_000;
export const AUTHOR = 'aribennett1';
export const TASK = 'pr-watch';
export { NOTICE_TAIL };
/** Bugbot's login: `cursor` in GraphQL, `cursor[bot]` in REST. Lower case. */
export const BUGBOT_LOGINS = ['cursor', 'cursor[bot]'];
export const isBugbot = (login: unknown) => BUGBOT_LOGINS.includes(String(login ?? '').toLowerCase());
const SNIPPET = 200;
const PER_PR = 15;
const MAX_PRS = 100;

export type Kind = 'review_comment' | 'review' | 'failed_check';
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
  /** Engineer's agent id for the payload; defaults to the one attention.ts uses. */
  agentId?: string;
  /** Work out what would be sent and stop before sending (result.payload). Use on a throwaway DB: the pass still writes it. */
  dryRun?: boolean;
};
/** state: new, resent (a seeded Bugbot thread coming back), retry (pending from an earlier pass), sent, seeded (marked at the first pass, not sent). */
export type PlanItem = { pr: string; draft: boolean; kind: Kind; state: 'new' | 'resent' | 'retry' | 'sent' | 'seeded'; where: string; url: string };
export type PrWatchResult = { skipped?: 'shabbos'; prs: number; failed: number; found: number; resent: number; pending: number; woke: boolean; items: PlanItem[]; payload?: PrWatchPayload };

const FAILED_RUN = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']);
const FAILED_STATUS = new Set(['FAILURE', 'ERROR']);

const clip = (s: unknown, n = SNIPPET) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

export const INSTRUCTION = `New feedback on Eric's open PRs. Each comment or review above already has a placeholder card (the id after "->"). Handle every item: re-raise that SAME id with ab raise as a push-OK card if you have a fix ready, or as a question card if the comment needs his call (a new commit or a reply on the thread also counts). A failed check is handled by pushing a fix or telling Eric on the board. Check Bugbot against the saved lesson before agreeing with it. For draft PRs, keep pushing each one toward ready for review, raising cards as you go. Never write to GitHub without his OK. Whenever you act on a PR, record who it waits on: ab pr-status <pr> --waiting-on <eric|product|qa|ci|base|engineer|reviewers> --note "one line". ${NOTICE_TAIL}`;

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
  /** The first comment of a thread Bugbot opened. */
  bugbot: boolean;
  /** ...and the thread is unresolved with no reply from anyone but Bugbot: it must reach Engineer once, seeded or not. */
  open: boolean;
};

/** Everything on one PR that could be an event, before the ignore list and the seen check. */
export function eventsOf(pr: Json): Found[] {
  const out: Found[] = [];
  const base = { path: null, line: null, outdated: false, bugbot: false, open: false, body: true };
  for (const t of pr?.reviewThreads?.nodes ?? []) {
    const cs: Json[] = t?.comments?.nodes ?? [];
    const open = !t?.isResolved && !cs.slice(1).some((c) => !isBugbot(c?.author?.login ?? 'unknown'));
    cs.forEach((c, i) => {
      if (!c?.url) return;
      const author = c.author?.login ?? 'unknown';
      const bugbot = i === 0 && isBugbot(author);
      out.push({ ...base, kind: 'review_comment', ext_id: String(c.url), author, url: String(c.url), snippet: clip(c.body), path: t.path ?? null, line: t.line ?? t.originalLine ?? null, outdated: !!t.isOutdated, bugbot, open: bugbot && open });
    });
  }
  for (const r of pr?.reviews?.nodes ?? []) {
    if (!r?.url) continue;
    const body = clip(r.body);
    // A plain COMMENTED review with no text only wraps its line comments, which count on their own.
    if (!body && !['APPROVED', 'CHANGES_REQUESTED'].includes(r.state)) continue;
    out.push({ ...base, kind: 'review', ext_id: String(r.url), author: r.author?.login ?? 'unknown', url: String(r.url), snippet: body ? `${r.state}: ${body}`.slice(0, SNIPPET) : String(r.state), body: !!body });
  }
  const sha = String(pr?.headRefOid ?? '');
  for (const c of pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []) {
    if (c?.__typename === 'CheckRun' && FAILED_RUN.has(c.conclusion)) {
      const url = String(c.detailsUrl ?? pr.url ?? '');
      out.push({ ...base, kind: 'failed_check', ext_id: `${sha}:${c.name}`, author: 'ci', url, snippet: `${c.name}: ${String(c.conclusion).toLowerCase()}`, check: String(c.name), sha, run: url });
    } else if (c?.__typename === 'StatusContext' && FAILED_STATUS.has(c.state)) {
      const url = String(c.targetUrl ?? pr.url ?? '');
      out.push({ ...base, kind: 'failed_check', ext_id: `${sha}:${c.context}`, author: 'ci', url, snippet: `${c.context}: ${String(c.state).toLowerCase()}`, check: String(c.context), sha, run: url });
    }
  }
  return out;
}

const where = (e: { path?: string | null; line?: number | null; check?: string }) => (e.check ? `check "${e.check}"` : e.path ? `${e.path}${e.line ? `:${e.line}` : ''}` : '');

/** One line per item: `#2036 (draft) Bugbot app/X.php:176 <link> – <snippet>` or `#2103 (draft) failed check "test" at c49c172 <run link>`. */
export function wakeText(groups: WatchGroup[]): string {
  const lines: string[] = [];
  for (const g of groups) {
    const head = `#${g.number}${g.draft ? ' (draft)' : ''}`;
    for (const e of g.events) {
      if (e.kind === 'failed_check') lines.push(`${head} failed check "${e.check ?? e.snippet}" at ${(e.sha ?? '').slice(0, 7)} ${e.url}`);
      else if (e.kind === 'review') lines.push(`${head} review by ${e.author} ${e.url} – ${e.snippet}`);
      else lines.push(`${head} ${isBugbot(e.author) ? 'Bugbot' : `comment by ${e.author}`} ${[where(e), e.outdated ? '(outdated)' : ''].filter(Boolean).join(' ')} ${e.url} – ${e.snippet}`.replace(/ {2,}/g, ' '));
    }
    if (g.more) lines.push(`${head} and ${g.more} more`);
  }
  return lines.join('\n');
}

const ghList = async (): Promise<PrRef[]> => {
  const out = await ghRun(['search', 'prs', '--owner', 'ROWSHR', '--author', AUTHOR, '--state', 'open', '--limit', String(MAX_PRS), '--json', 'number,repository'], 'pr-watch', 'search prs');
  try {
    return (JSON.parse(out) as Json[]).map((p) => ({ repo: String(p.repository?.name), number: Number(p.number) })).filter((p) => p.repo && p.number > 0);
  } catch {
    throw new Error('gh search returned unreadable output');
  }
};

const metaGet = (db: DatabaseSync, key: string) => (db.prepare('SELECT value FROM pr_watch_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;

/** What the wake shows besides author, link and snippet, kept with the row so a retry carries it too. */
const detailOf = (f: Found) => JSON.stringify({ path: f.path, line: f.line, outdated: f.outdated, check: f.check, sha: f.sha, run: f.run, body: f.body });

const MAX_NOTICE_CHECKS = 5;

/** The board notice for the checks that just failed on one PR: short, Markdown, under the 800 character limit. */
export function failNotice(link: string, number: number, checks: { name: string; run?: string }[], now: Date): string {
  const label = (c: { name: string; run?: string }) => { const n = c.name.replace(/[\[\]\r\n]+/g, ' ').trim(); return c.run ? `[${n.slice(0, 80)}](${c.run})` : n.slice(0, 80); };
  const shown = checks.slice(0, MAX_NOTICE_CHECKS).map(label).join(', ');
  const more = checks.length > MAX_NOTICE_CHECKS ? ` and ${checks.length - MAX_NOTICE_CHECKS} more` : '';
  return `[#${number}](${link}) ${shown}${more} failed at ${etTime(now)}. Engineer is on it.\n\n${NOTICE_TAIL}`;
}

/**
 * Proof from this poll's own data (no extra GitHub call): an act item of this PR that was woken is handled when the head SHA is no longer the one at its wake
 * (a new commit on the branch), or, for a comment, when its thread has a later reply by Eric's account or an ignored account (a bot's own login, AB_PRWATCH_IGNORE).
 * Each item is judged alone: a reply in one thread never closes another comment's item.
 */
export function settleProof(db: DatabaseSync, pr: string, data: Json, at: string, ignore: Set<string> = new Set(ignoreList())): string[] {
  const rows = db.prepare("SELECT key, kind, bot, item_key, pr, label, link, ask_ids, woken_at, retries, notification_id, wake_kind, item_kind, item_ref, comment_id, branch_sha_at_wake FROM wake_targets WHERE state = 'waiting' AND kind = 'pr' AND pr = ? AND wake_kind = 'act'").all(pr) as WakeTargetRow[];
  const head = data?.headRefOid ? String(data.headRefOid) : null;
  const closed: string[] = [];
  for (const t of rows) {
    let proof = !!(t.branch_sha_at_wake && head && head !== t.branch_sha_at_wake);
    if (!proof && t.comment_id && t.link) {
      for (const th of data?.reviewThreads?.nodes ?? []) {
        const cs: Json[] = th?.comments?.nodes ?? [];
        if (!cs.some((c) => c?.url === t.link)) continue;
        proof = cs.some((c) => ignore.has(String(c?.author?.login ?? '').toLowerCase()) && Date.parse(c.createdAt) > Date.parse(t.woken_at));
      }
    }
    if (proof) { endTarget(db, t, 'acted', at); closed.push(t.item_key); }
  }
  return closed;
}

/** One pass. Safe to run any number of times and after restarts. */
export async function runPrWatch(db: DatabaseSync, now: Date, send: PrWatchSend, deps: PrWatchDeps = {}): Promise<PrWatchResult> {
  const result: PrWatchResult = { prs: 0, failed: 0, found: 0, resent: 0, pending: 0, woke: false, items: [] };
  const skipped = shabbosGate(now);
  if (skipped) return { ...result, skipped };
  const at = now.toISOString();
  const ignore = new Set(ignoreList(deps.ignore));
  const read = deps.prData ?? ((repo: string, n: number) => prDataAsync(repo, n, 'ROWSHR') as Promise<Json>);
  const prs = await (deps.listPrs ?? ghList)();
  result.prs = prs.length;
  const firstRun = !metaGet(db, 'seeded');
  const info = new Map<string, { link: string; title?: string; draft: boolean; sha: string | null }>();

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
    const draft = !!data.isDraft;
    info.set(key, { link: String(data.url ?? `https://github.com/ROWSHR/${ref.repo}/pull/${ref.number}`), title: data.title ? String(data.title) : undefined, draft, sha: data.headRefOid ? String(data.headRefOid) : null });
    const seen = !!db.prepare('SELECT 1 FROM pr_watch_prs WHERE pr = ?').get(key);
    const seed = firstRun && !seen; // while the first pass is unfinished, a PR it has not read yet is backlog too
    tx(db, () => {
      const failedNow: { name: string; run?: string }[] = [];
      for (const f of eventsOf(data)) {
        if (ignore.has(f.author.toLowerCase())) continue;
        const quiet = seed && !f.open; // an open Bugbot thread is never seeded quietly
        const detail = detailOf(f);
        const item = (state: PlanItem['state']) => {
          if (state === 'new' || state === 'resent' || state === 'retry' || f.kind === 'failed_check' || f.bugbot) result.items.push({ pr: key, draft, kind: f.kind, state, where: where(f), url: f.url });
        };
        const r = db.prepare('INSERT OR IGNORE INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(key, f.kind, f.ext_id, f.author, f.url, f.snippet, at, quiet ? at : null, quiet ? 'seeded' : null, detail);
        if (r.changes) {
          item(quiet ? 'seeded' : 'new');
          if (quiet) continue;
          result.found++;
          if (f.kind !== 'failed_check' && f.body && !deps.dryRun) ensurePlaceholder(db, { repo: ref.repo, number: ref.number, prLink: info.get(key)!.link, author: f.author, url: f.url, snippet: f.snippet, path: f.path, line: f.line, review: f.kind === 'review' }, now);
          if (f.kind === 'failed_check') failedNow.push({ name: f.check ?? f.snippet, run: f.run });
          prWatchFound({ pr: key, kind: f.kind, author: f.author, extId: f.ext_id, at, snippetState: f.kind === 'review' ? (/^(APPROVED|CHANGES_REQUESTED|COMMENTED|DISMISSED)\b/.exec(f.snippet)?.[1] ?? null) : null });
          continue;
        }
        const row = db.prepare('SELECT sent_at, delivery FROM pr_watch_seen WHERE pr = ? AND kind = ? AND ext_id = ?').get(key, f.kind, f.ext_id) as { sent_at: string | null; delivery: string | null };
        if (!row.sent_at) {
          db.prepare('UPDATE pr_watch_seen SET detail = ? WHERE pr = ? AND kind = ? AND ext_id = ?').run(detail, key, f.kind, f.ext_id);
          item('retry');
        } else if (row.delivery === 'seeded' && f.open) {
          db.prepare('UPDATE pr_watch_seen SET sent_at = NULL, delivery = NULL, detail = ? WHERE pr = ? AND kind = ? AND ext_id = ?').run(detail, key, f.kind, f.ext_id);
          result.resent++;
          item('resent');
        } else item(row.delivery === 'seeded' ? 'seeded' : 'sent');
      }
      // Written with the seen rows: a failure is announced once, even if the wake is absorbed or never sent.
      if (failedNow.length && !deps.dryRun) {
        const link = info.get(key)!.link;
        db.prepare('INSERT INTO ui_notifications (bot, text, next_update, link, created_at) VALUES (?, ?, ?, ?, ?)').run('Grok Bot', failNotice(link, ref.number, failedNow, now), null, link, at);
      }
      db.prepare('INSERT OR IGNORE INTO pr_watch_prs (pr, seeded_at) VALUES (?, ?)').run(key, at);
    });
    if (!deps.dryRun) settleProof(db, key, data, at, ignore);
  }
  if (firstRun && prs.length && !result.failed) db.prepare("INSERT OR IGNORE INTO pr_watch_meta (key, value) VALUES ('seeded', ?)").run(at);

  type Row = { pr: string; kind: Kind; ext_id: string; author: string; url: string | null; snippet: string; detail: string | null };
  const pending = db.prepare('SELECT pr, kind, ext_id, author, url, snippet, detail FROM pr_watch_seen WHERE sent_at IS NULL ORDER BY first_seen, rowid').all() as Row[];
  result.pending = pending.length;
  if (!pending.length) return result;

  // A wake sent in the last ABSORB_MS absorbs these events; older open wakes are closed so nothing stays open forever.
  const cut = new Date(now.getTime() - ABSORB_MS).toISOString();
  wakesAboutToClose(db, 'task_id = ? AND done_at IS NULL AND sent_at <= ?', [TASK, cut], 'nothing', at, 'pr_watch_superseded');
  db.prepare("UPDATE wakes SET done_at = coalesce(done_at, ?), outcome = coalesce(outcome, 'nothing') WHERE task_id = ? AND done_at IS NULL AND sent_at <= ?").run(at, TASK, cut);
  if (db.prepare("SELECT 1 FROM wakes WHERE task_id = ? AND bot = 'engineer' AND done_at IS NULL AND send_ok = 1").get(TASK)) return result;

  const groups = new Map<string, WatchGroup>();
  const refs: string[] = [];
  for (const r of pending) {
    const i = info.get(r.pr);
    const g = groups.get(r.pr) ?? { pr: r.pr, number: Number(r.pr.split('#')[1]), ...(i?.title ? { title: i.title } : {}), ...(i ? { draft: i.draft } : {}), link: i?.link ?? `https://github.com/ROWSHR/${r.pr.replace('#', '/pull/')}`, events: [], more: 0 };
    const d: Json = r.detail ? JSON.parse(r.detail) : {};
    if (g.events.length < PER_PR) {
      g.events.push({ author: r.author, kind: r.kind, url: r.url ?? '', snippet: r.snippet, path: d.path ?? null, line: d.line ?? null, outdated: !!d.outdated, ...(r.kind === 'failed_check' ? { check: d.check, sha: d.sha, run: d.run } : {}) });
      refs.push(`${r.pr}:${r.kind}:${r.ext_id.split('#').pop()!.split('/').pop()}`); // a comment's #discussion_r id, or sha:check; never a URL
    } else g.more++;
    groups.set(r.pr, g);
  }
  const list = [...groups.values()];
  const payload: PrWatchPayload = { event: 'pr.watch', to_bot: 'Engineer', agent_id: deps.agentId ?? loadAttentionConfig().engineerAgentId, text: wakeText(list), prs: list, instruction: INSTRUCTION, read_more: 'ab context --bot Engineer' };
  // One item per comment, review and failed check, each with the exact id the bot must act on (and the placeholder card id to re-raise for a comment).
  const entries: WakeEntry[] = pending.map((r) => {
    const [repo, num] = [r.pr.split('#')[0], Number(r.pr.split('#')[1])];
    const d: Json = r.detail ? JSON.parse(r.detail) : {};
    const sha = info.get(r.pr)?.sha ?? null;
    const base = { pr: r.pr, sha, link: r.url ?? info.get(r.pr)?.link ?? null };
    if (r.kind === 'failed_check') return { ...base, key: `chk:${repo}/${num}:${d.check ?? r.snippet}`, kind: 'check', ref: `${r.pr} failed check "${d.check ?? r.snippet}" at ${String(d.sha ?? '').slice(0, 7)}`, label: `#${num} failed check ${d.check ?? ''}`.trim(), link: d.run ?? r.url ?? null };
    const id = commentIdOf(r.url) ?? `x${createHash('sha256').update(r.ext_id).digest('hex').slice(0, 10)}`;
    const noun = r.kind === 'review' ? 'review' : 'comment';
    const cardId = placeholderId(num, id);
    if (!deps.dryRun && d.body !== false && commentIdOf(r.url)) ensurePlaceholder(db, { repo, number: num, prLink: info.get(r.pr)?.link ?? '', author: r.author, url: r.url ?? '', snippet: r.snippet, path: d.path ?? null, line: d.line ?? null, review: r.kind === 'review' }, now);
    return { ...base, key: commentKey(repo, num, id), kind: noun, ref: `${r.pr} ${noun} ${id.replace(/^r/, '')} by ${r.author} -> card ${cardId} (re-raise this id)`, label: `#${num} ${noun} ${id.replace(/^r/, '')}`, comment_id: id };
  });
  if (deps.dryRun) return { ...result, payload: withWake(payload, 'act', entries) };
  const ok = await wakeBot({ db, kind: 'act', bot: 'engineer', items: entries, send, payload, task: TASK, at, refs, okLine: `pr-watch: woke Engineer for ${pending.length} new event(s) on ${groups.size} PR(s)`, failLine: `pr-watch: Engineer's webhook did not accept the wake; ${pending.length} event(s) stay pending` });
  if (!ok) return result;
  tx(db, () => {
    db.prepare("UPDATE pr_watch_seen SET sent_at = ?, delivery = 'sent' WHERE sent_at IS NULL").run(at);
    db.prepare("INSERT OR IGNORE INTO tasks (id, title, state) VALUES (?, 'Watch Eric''s open PRs for new feedback', 'building')").run(TASK);
    const w = db.prepare('INSERT INTO wakes (task_id, bot, reason, event_ids, cycle, sent_at, send_ok, created_at) VALUES (?, ?, ?, ?, 1, ?, 1, ?)')
      .run(TASK, 'engineer', 'pr_watch', JSON.stringify([...groups.keys()]), at, at);
    wakeEvent('wake.sent', { id: Number(w.lastInsertRowid), task_id: TASK, bot: 'engineer', reason: 'pr_watch', cycle: 1 }, { outcome: 'delivered', at, reason: 'pr_watch' });
  });
  result.woke = true;
  return result;
}

/** Sends through Engineer's own webhook only: with no webhook nothing is sent, and it never falls back to Grok Bot's. Never logs a URL or secret. */
export function makePrWatchSend(db: DatabaseSync, opts: DeliverOpts = {}): PrWatchSend {
  return makeBotSend<PrWatchPayload>(db, opts);
}

/** Runs every PR_WATCH_EVERY_MS inside the server; overlapping runs are skipped. Returns a stop function. */
export function startPrWatchTimer(db: DatabaseSync, send: PrWatchSend, deps: PrWatchDeps = {}, now: () => Date = () => new Date(), everyMs = PR_WATCH_EVERY_MS): () => void {
  console.log(`pr-watch timer on: every ${Math.round(everyMs / 60_000)} min, reads GitHub only, wakes Engineer on new comments, reviews and failed checks`);
  return startPoller('pr-watch', () => runPrWatch(db, now(), send, deps), everyMs);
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
    if (r.skipped) console.log(`quiet hours (${r.skipped}): nothing would run`);
    console.log(`${r.prs} open PR(s) read, ${r.failed} unreadable; ${r.pending} event(s) would go in the next wake`);
    for (const i of r.items) console.log(show(i));
    if (r.payload) console.log(`--- text sent to Engineer ---\n${r.payload.text}`);
    else console.log('nothing would wake Engineer');
  } else {
    const db = open(loadDbPath());
    const r = await runPrWatch(db, new Date(), makePrWatchSend(db));
    console.log(`woke=${r.woke} skipped=${r.skipped ?? 'no'} prs=${r.prs} failed=${r.failed} found=${r.found} resent=${r.resent} pending=${r.pending}`);
    for (const i of r.items.filter((x) => x.state === 'new' || x.state === 'resent' || x.state === 'retry')) console.log(show(i));
  }
}
