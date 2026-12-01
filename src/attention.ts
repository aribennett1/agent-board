import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DeliverOpts } from './deliver.ts';
import { makeBotSend, wakeBot, withWake, type WakeEntry } from './bot-wake.ts';
import { commentIdOf, commentKey, placeholderId } from './pr-comment-card.ts';
import { hydrateRows } from './review-rows.ts';
import { loadAttentionConfig } from './config.ts';
import { inShabbos } from './rewake.ts';
import { TICKET_RE } from './ticket-links.ts';
import { emit } from './telemetry.ts';
import { isStatement } from './card-lifecycle.ts';

// The feed shows Eric's PRs, but nothing used to turn "a PR needs work" into a prompt: that depended on a bot remembering.
// After each feed refresh, any of his open PRs that has changes requested, failing checks or open human review threads, and
// that no open card names, wakes Engineer once it has stayed that way for GRACE_MS. Eric is not notified: Engineer owns it,
// and either does the work (then asks for a push OK on the board) or raises a question card when a comment needs his call.
// - The wake carries what Engineer needs to act (ticket, head SHA, review state, failing checks, open threads).
// - pr_attention_wakes is the ledger: one row per (PR, state_key), where state_key hashes head SHA + review state + failing
//   check names + open human thread ids. A state is woken once, ever (restarts, the PR leaving and coming back); a new commit,
//   new thread, resolved thread or review change is a new state and one new wake. The row is written only after delivery.
// - First run after deploy: a pr_attention row already woken at the current coarse sig, with no ledger row for the PR, is
//   adopted into the ledger without waking (Engineer was already told).
// - It is an act wake (src/bot-wake.ts) with one item per open human thread comment (`prc:<repo>/<pr>:<comment id>`, the same key pr-watch uses), one for changes
//   requested and one for failing checks, each with the head SHA at the wake: a new commit on the branch is proof (src/pr-watch.ts settleProof).
// - Nothing is sent during Shabbos (bookkeeping continues, so the wake goes out after), or with AB_ATTENTION_WAKE=0.
// - Notifications this watcher wrote before are cleared on its next run.

type Json = Record<string, any>;

export const GRACE_MS = 30 * 60_000;
export const ENGINEER_INSTRUCTION = 'Eric\'s PR needs work and no card covers it. Do the work yourself: make local fixes, then raise a push-OK card (you never push without Eric\'s OK). If a review comment needs Eric\'s call, raise a question card instead. Do not reply to Eric outside the board. Whenever you act on a PR, record who it waits on: ab pr-status <pr> --waiting-on <eric|product|qa|ci|base|engineer|reviewers> --note "one line".';
const BOT_AUTHOR = /^(cursor|claude|copilot|github-actions|linear-code|dev-server-coolify-notfications)$|\[bot\]$/i;
const THREAD_BODY_CLIP = 300;
const MAX_THREADS = 10;

export type AttentionThread = { id: string; author: string; path: string; url: string; body: string };
export type AttentionPayload = {
  event: 'pr.attention';
  pr: number;
  link: string | null;
  agent_id: string;
  repo: string;
  title: string;
  ticket: string | null;
  head_sha: string | null;
  review_state: string;
  changes_requested_by: string[];
  failing_checks: string[];
  threads: AttentionThread[];
  reasons: string[];
  instruction: string;
  read_more: 'ab context --bot Engineer';
  to_bot: 'Engineer';
  wake?: 'act' | 'fyi';
  items?: { key: string; kind: string; ref: string; link: string | null }[];
};

/** Why a PR needs work: a stable key (for change detection), notification wording, and compact reasons for the Engineer wake. */
export function attentionOf(pr: Json): { sig: string; reasons: string[]; wakeReasons: string[] } {
  const keys: string[] = [];
  const reasons: string[] = [];
  const wakeReasons: string[] = [];
  if (pr.state === 'changes requested') {
    keys.push('changes');
    reasons.push('changes requested');
    wakeReasons.push('changes requested');
  }
  if (pr.ci === 'failing') {
    const names: string[] = pr.checks?.failing ?? [];
    keys.push(`ci:${names.join(',')}`);
    const r = `failing checks${names.length ? ` (${names.join(', ')})` : ''}`;
    reasons.push(r);
    wakeReasons.push(r);
  }
  const people = [...new Set<string>((pr.unresolved ?? []).map((t: Json) => String(t.author)).filter((a: string) => !BOT_AUTHOR.test(a)))];
  if (people.length) {
    keys.push('threads');
    reasons.push(`open threads from ${people.join(', ')}`);
    wakeReasons.push(`${people.length} open human thread${people.length === 1 ? '' : 's'}`);
  }
  return { sig: keys.join('|'), reasons, wakeReasons };
}

const humanThreads = (pr: Json): Json[] => (pr.unresolved ?? []).filter((t: Json) => !BOT_AUTHOR.test(String(t.author)));
const threadId = (t: Json) => String(t.id ?? `${t.author}@${t.path}@${t.url}`);

export function ticketOf(pr: Json): string | null {
  for (const text of [pr.title, pr.branch, pr.body]) {
    const m = String(text ?? '').match(TICKET_RE);
    if (m) return m[0].toUpperCase();
  }
  return null;
}

/** Stable key of what is wrong right now: head SHA, review state, failing checks and open human threads. */
export function stateKeyOf(pr: Json): string {
  const parts = [pr.head_sha ?? '', pr.state ?? '', [...(pr.checks?.failing ?? [])].sort().join(','), humanThreads(pr).map(threadId).sort().join(',')];
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 24);
}

export function attentionPayload(pr: Json, wakeReasons: string[], agentId = loadAttentionConfig().engineerAgentId): AttentionPayload {
  return {
    event: 'pr.attention',
    pr: pr.number,
    link: pr.link ?? null,
    agent_id: agentId,
    repo: pr.repo_full ?? pr.repo ?? '',
    title: String(pr.title ?? ''),
    ticket: ticketOf(pr),
    head_sha: pr.head_sha ?? null,
    review_state: String(pr.state ?? ''),
    changes_requested_by: pr.changes_requested_by ?? [],
    failing_checks: pr.ci === 'failing' ? pr.checks?.failing ?? [] : [],
    threads: humanThreads(pr).slice(0, MAX_THREADS).map((t) => ({ id: threadId(t), author: String(t.author), path: String(t.path ?? ''), url: String(t.url ?? ''), body: String(t.body ?? '').slice(0, THREAD_BODY_CLIP) })),
    reasons: wakeReasons,
    instruction: ENGINEER_INSTRUCTION,
    read_more: 'ab context --bot Engineer',
    to_bot: 'Engineer',
  };
}

/** The items of an attention wake: one per open human thread comment, plus changes requested and failing checks. */
export function attentionItems(pr: Json, payload: AttentionPayload): WakeEntry[] {
  const repo = String(pr.repo_full ?? pr.repo ?? '').split('/').pop() ?? '';
  const prKey = `${repo}#${pr.number}`;
  const base = { pr: prKey, sha: pr.head_sha ?? null };
  const out: WakeEntry[] = payload.threads.flatMap((t) => {
    const id = commentIdOf(t.url);
    return id ? [{ ...base, key: commentKey(repo, pr.number, id), kind: 'comment', ref: `${prKey} comment ${id.replace(/^r/, '')} by ${t.author} -> card ${placeholderId(pr.number, id)} (re-raise this id)`, label: `#${pr.number} comment ${id.replace(/^r/, '')}`, link: t.url, comment_id: id }] : [];
  });
  if (payload.changes_requested_by.length) out.push({ ...base, key: `rev:${repo}/${pr.number}`, kind: 'changes_requested', ref: `${prKey} changes requested by ${payload.changes_requested_by.join(', ')}`, label: `#${pr.number} changes requested`, link: payload.link });
  if (payload.failing_checks.length) out.push({ ...base, key: `chk:${repo}/${pr.number}:ci`, kind: 'check', ref: `${prKey} failing checks (${payload.failing_checks.join(', ')})`, label: `#${pr.number} failing checks`, link: payload.link });
  if (!out.length) out.push({ ...base, key: `attn:${repo}/${pr.number}`, kind: 'pr_attention', ref: `${prKey} needs work: ${payload.reasons.join('; ')}`, label: `#${pr.number} needs work`, link: payload.link });
  return out;
}

/** Throws if the Engineer webhook did not accept the wake, so the next tick can retry without a second notification. */
export type AttentionWake = (payload: AttentionPayload, items?: WakeEntry[], at?: string) => Promise<void>;

export function makeEngineerAttentionWake(db: DatabaseSync, opts: DeliverOpts = {}): AttentionWake {
  const send = makeBotSend<AttentionPayload>(db, opts);
  return async (payload, items = [], at = new Date().toISOString()) => {
    const ok = await wakeBot({ db, kind: 'act', items, send, payload, task: 'attention', bot: 'engineer', at, refs: [`${payload.repo}#${payload.pr}`], okLine: `attention: woke Engineer for #${payload.pr}`, failLine: `attention: Engineer's webhook did not accept the wake for #${payload.pr}` });
    if (!ok) throw new Error('engineer webhook did not accept the wake');
  };
}

/** Open cards (not answered, not cleared) whose id, group, link, title or question names this PR number. */
function coveredBy(db: DatabaseSync): (n: number) => boolean {
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  let decisions: Json[] = [];
  try {
    decisions = row ? hydrateRows(JSON.parse(row.json)).decisions ?? [] : [];
  } catch { /* an unreadable board document covers nothing */ }
  const cleared = new Set((db.prepare('SELECT decision_id FROM ui_derived_state WHERE cleared_at IS NOT NULL').all() as Json[]).map((r) => r.decision_id));
  const open = decisions.filter((d) => !d.answer && !cleared.has(d.id) && !isStatement(d));
  const text = open.map((d) => [d.id, d.group, d.card_ref, d.title, d.question].filter(Boolean).join(' '));
  return (n) => {
    const re = new RegExp(`(?:#|[/:]|\\bPR\\s+)${n}(?!\\d)`, 'i');
    return text.some((t) => re.test(t));
  };
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

type Seen = { once: Set<string>; covered: Set<string> };
const seenByDb = new WeakMap<DatabaseSync, Seen>();

/** Telemetry never throws into the watcher. */
const note = (kind: string, outcome: string, pr: Json, meta: Json | null = null) => {
  try {
    emit({ source: 'script', kind: `attention.${kind}`, outcome, bot: 'engineer', repo: pr.repo_full ?? null, pr: pr.number ?? null, sha: pr.head_sha ?? null, ticket: ticketOf(pr), meta });
  } catch { /* telemetry never blocks the watcher */ }
};

/** Run after a good feed refresh with the open "mine" PRs. Wakes Engineer once per distinct PR state; returns the PR numbers woken now. */
export async function watchAttention(db: DatabaseSync, mine: Json[], now: Date, wake?: AttentionWake): Promise<number[]> {
  const at = now.toISOString();
  const cfg = loadAttentionConfig();
  const seenOnce = seenByDb.get(db) ?? seenByDb.set(db, { once: new Set(), covered: new Set() }).get(db)!;
  // Engineer owns these now: close any notification an older version of this watcher left open.
  db.prepare('UPDATE ui_notifications SET cleared_at = ? WHERE cleared_at IS NULL AND id IN (SELECT notification_id FROM pr_attention WHERE notification_id IS NOT NULL)').run(at);
  db.prepare('UPDATE pr_attention SET notification_id = NULL WHERE notification_id IS NOT NULL').run();
  const covered = coveredBy(db);
  const woken: number[] = [];
  const seen = new Set<string>();
  const once = (k: string, fn: () => void) => { if (!seenOnce.once.has(k)) { seenOnce.once.add(k); fn(); } };
  for (const pr of mine) {
    const key = `${pr.repo_full}#${pr.number}`;
    const { sig, wakeReasons } = attentionOf(pr);
    const row = db.prepare('SELECT sig, first_seen, woken_at FROM pr_attention WHERE pr = ?').get(key) as Json | undefined;
    const isCovered = !!sig && covered(pr.number);
    if (!isCovered) seenOnce.covered.delete(key);
    if (!sig || isCovered) {
      if (isCovered && !seenOnce.covered.has(key)) {
        seenOnce.covered.add(key);
        note('skip', 'covered', pr);
      }
      if (row) db.prepare('DELETE FROM pr_attention WHERE pr = ?').run(key);
      continue;
    }
    seen.add(key);
    let firstSeen = row?.first_seen as string | undefined;
    let wokenAt = row?.woken_at as string | null | undefined;
    if (!row || row.sig !== sig) {
      firstSeen = at;
      wokenAt = null;
      db.prepare('INSERT INTO pr_attention (pr, sig, first_seen, notification_id, woken_at) VALUES (?, ?, ?, NULL, NULL) ON CONFLICT(pr) DO UPDATE SET sig = excluded.sig, first_seen = excluded.first_seen, notification_id = NULL, woken_at = NULL').run(key, sig, at);
    }
    const stateKey = stateKeyOf(pr);
    const meta = { state_key: stateKey, reasons: wakeReasons, thread_count: humanThreads(pr).length, review_state: pr.state, failing_checks: pr.ci === 'failing' ? pr.checks?.failing ?? [] : [] };
    const inLedger = db.prepare('SELECT 1 FROM pr_attention_wakes WHERE pr = ? AND state_key = ?').get(key, stateKey);
    if (!inLedger && wokenAt && !db.prepare('SELECT 1 FROM pr_attention_wakes WHERE pr = ?').get(key)) {
      db.prepare("INSERT INTO pr_attention_wakes (pr, state_key, outcome, reasons, woken_at) VALUES (?, ?, 'adopted', ?, ?)").run(key, stateKey, wakeReasons.join('; '), at);
      note('adopted', 'adopted', pr, meta);
      continue;
    }
    if (now.getTime() - Date.parse(firstSeen!) < GRACE_MS) continue;
    if (inLedger) {
      once(`${key}|${stateKey}|dedupe`, () => note('skip', 'dedupe', pr, meta));
      continue;
    }
    if (!wake) continue;
    if (!cfg.wakeEnabled) {
      once(`${key}|${stateKey}|disabled`, () => { console.error('attention wake skipped: AB_ATTENTION_WAKE=0'); note('skip', 'disabled', pr, meta); });
      continue;
    }
    if (inShabbos(now)) {
      once(`${key}|${stateKey}|shabbos`, () => note('skip', 'shabbos', pr, meta));
      continue;
    }
    try {
      const payload = attentionPayload(pr, wakeReasons, cfg.engineerAgentId);
      const items = attentionItems(pr, payload);
      await wake(withWake(payload, 'act', items), items, at);
    } catch (e) {
      console.error(`attention wake failed: ${errText(e)}`);
      note('wake', 'failed', pr, meta);
      continue;
    }
    db.prepare("INSERT OR IGNORE INTO pr_attention_wakes (pr, state_key, outcome, reasons, woken_at) VALUES (?, ?, 'delivered', ?, ?)").run(key, stateKey, wakeReasons.join('; '), at);
    db.prepare('UPDATE pr_attention SET woken_at = ? WHERE pr = ?').run(at, key);
    note('wake', 'delivered', pr, meta);
    woken.push(pr.number);
  }
  for (const r of db.prepare('SELECT pr FROM pr_attention').all() as Json[]) {
    if (!seen.has(r.pr)) db.prepare('DELETE FROM pr_attention WHERE pr = ?').run(r.pr);
  }
  return woken;
}
