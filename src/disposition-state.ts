// The state adapter for src/disposition.ts: reads the board's AUTHORITATIVE CURRENT state for one logical wake event, never the stale
// notification payload (the payload only names WHICH item, run, PR or repo; every fact about it is read here). Sources, all read-only:
//   board DB      work_items (ledger), wake_targets, wake_state_keys, ticket_events (pr.merged / pr.closed), ui_feed (the cached PR / CI
//                 feed), ui_doc (drafted reviews, decision cards), authorizations, ci_diagnoses, wake_dispositions (the previous decision)
//   telemetry DB  qa_reviews (QA's records per head), through src/feed.ts qaRecordsIfKnown (undefined = unknown, never "no record")
//   files         CLAUDE_RUNS_DIR/<launch id>/result.json + meta.json; tooling-sync's state file (TOOLING_SYNC_STATE, else next to the board DB)
// No network, no git, no subprocess, no LLM. A fact that cannot be read is null / listed in `unknown`, and decideDisposition then falls back to
// EXECUTE (the legacy wake). Reads are memoized per wake call (DispositionReads), so a 20-item wake parses the board doc once.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { claudeItemDone, claudeRunsDir, CLAUDE_KEY_RE } from './claude-item.ts';
import { feedPrs, findFeedPr } from './feed-prs.ts';
import { checkNameFromKey } from './item-keys.ts';
import { normalizeCheckName } from './ci-diagnosis.ts';
import { externalWait } from './wake-actionable.ts';
import { findingOnEricsTurn } from './card-lifecycle.ts';
import { withTelemetryDb } from './telemetry.ts';
import { eventIdOf, familyOf, NOOP_PROOFS, type DispositionEvent, type DispositionPolicy, type DispositionState, type NoopProof } from './disposition.ts';

type Json = Record<string, any>;

/** One wake item as the waking path names it (src/bot-wake.ts WakeEntry fields; nothing else is read from it). */
export type EventItem = { key: string; kind?: string | null; pr?: string | null; sha?: string | null; state?: string | null; comment_id?: string | null };

/** What the choke point knows before the legacy path runs: the item's dedup key state and its wake target (both change once a wake is sent). */
export type PreSnapshot = { delivered: boolean | null; target: { state: string; woken_at: string; retries: number } | null };

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const readJson = (f: string): { kind: 'missing' } | { kind: 'malformed' } | { kind: 'ok'; v: Json } => {
  if (!existsSync(f)) return { kind: 'missing' };
  try { const v = JSON.parse(readFileSync(f, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? { kind: 'ok', v } : { kind: 'malformed' }; } catch { return { kind: 'malformed' }; }
};
const sameSha = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.length >= 7 && b.length >= 7 && (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase()));
const prParts =(pr: string | null | undefined): { repo: string; n: number } | null => {
  const m = /^([\w.-]+)#(\d+)$/.exec(pr ?? '');
  return m ? { repo: m[1], n: Number(m[2]) } : null;
};

/**
 * The logical event for one wake item (or an itemless wake): the deterministic id covers task, bot, item key, the item's own state version
 * (state / comment id / kind) and head SHA, so the same unchanged item seen again is the same event.
 * @example
 * ```ts
 * import { eventOf } from './disposition-state.ts';
 * const e = eventOf({ task: 'ci-wait', bot: 'Engineer', at: '2026-12-25T12:00:00.000Z', event: 'ci.result', status: 'failed' }, { key: 'ci:rows-backend#7', kind: 'ci_result', pr: 'rows-backend#7', sha: 'a'.repeat(40), state: 'failed' });
 * assert.equal(e.workItemId, 'ci:rows-backend#7');
 * assert.equal(e.bot, 'engineer');
 * assert.equal(e.status, 'failed');
 * assert.equal(e.id, eventOf({ task: 'ci-wait', bot: 'engineer', at: '2026-12-26T00:00:00.000Z', event: 'ci.result', status: 'failed' }, { key: 'ci:rows-backend#7', kind: 'ci_result', pr: 'rows-backend#7', sha: 'a'.repeat(40), state: 'failed' }).id);
 * ```
 */
export function eventOf(w: { task: string; bot: string; at: string; event: string | null; status?: string | null }, item: EventItem | null): DispositionEvent {
  const bot = String(w.bot ?? '').toLowerCase();
  return {
    id: eventIdOf([w.task, bot, w.event ?? null, item?.key ?? null, item?.state ?? null, item?.comment_id ?? null, item?.kind ?? null, item?.sha ?? null, item ? null : w.status ?? null]),
    // A wake item whose dedup state is a full head SHA (review-push sends `state: <new head>`) is about that head.
    event: w.event, task: w.task, bot, at: w.at, workItemId: item?.key ?? null, itemKind: item?.kind ?? null, pr: item?.pr ?? null,
    sha: item?.sha ?? (item?.state && /^[0-9a-f]{40}$/i.test(item.state) ? item.state : null),
    status: w.status ?? item?.state ?? null,
  };
}

/** Per-wake-call memo of the expensive reads. */
export type DispositionReads = { feed?: Json[] | null; drafts?: Map<string, Map<number, string[]>>; decisions?: Json[] | null; tooling?: Json | null };

/** Extra, already-decided facts a caller may hand over (the review-push watcher's own no-op verdict). Never payload text. */
export type GatherExtra = {
  noop?: NoopProof | 'none' | null;
  /** The PR head the caller itself just read from GitHub (the review-push watcher's listing): fresher than the cached feed, so it wins. */
  headSha?: string | null;
  launchPayload?: { repo?: string | null };
};

/**
 * Reads the current state for one event. Never throws: an unreadable source becomes null facts plus a name in `unknown`; a crash in here
 * returns { unknown: ['state'] }, which decideDisposition turns into the legacy wake.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * import { gatherState, eventOf } from './disposition-state.ts';
 * import { DEFAULT_POLICY } from './disposition.ts';
 * const db = new DatabaseSync(':memory:');
 * const s = gatherState(db, eventOf({ task: 'ci-wait', bot: 'engineer', at: '2026-12-25T12:00:00.000Z', event: 'ci.result', status: 'failed' }, { key: 'ci:rows-backend#7', pr: 'rows-backend#7' }), DEFAULT_POLICY);
 * assert.equal(s.ci?.headSha, null);
 * assert.ok(s.unknown?.includes('feed_pr'));
 * ```
 */
export function gatherState(db: DatabaseSync, ev: DispositionEvent, policy: DispositionPolicy, o: { pre?: PreSnapshot | null; reads?: DispositionReads; extra?: GatherExtra; runsDir?: string; toolingStateFile?: string } = {}): DispositionState {
  try {
    const reads = o.reads ?? {};
    const unknown: string[] = [];
    const s: DispositionState = { unknown };
    if (o.pre?.delivered === true) s.deliveredUnchanged = true;
    const family = familyOf(ev);
    if (family === 'claude_lifecycle') s.claude = claudeState(db, ev, o.runsDir ?? claudeRunsDir(), unknown);
    else if (family === 'ci') s.ci = ciState(db, ev, reads, unknown);
    else if (family === 'pr_update') s.pr = prState(db, ev, reads, o.extra ?? {}, unknown);
    else if (family === 'reminder') s.reminder = reminderState(db, ev, o.pre ?? null, reads, unknown);
    else if (family === 'decision_answer') s.decision = decisionState(db, ev, policy, reads, unknown);
    else if (family === 'tooling_sync') s.tooling = toolingState(ev, o.extra?.launchPayload?.repo ?? null, o.toolingStateFile, reads, unknown);
    return s;
  } catch {
    return { unknown: ['state'] };
  }
}

function claudeState(db: DatabaseSync, ev: DispositionEvent, dir: string, unknown: string[]): NonNullable<DispositionState['claude']> {
  const id = CLAUDE_KEY_RE.exec(ev.workItemId ?? '')?.[1];
  if (!id) { unknown.push('launch_id'); return { resultFile: 'missing', running: null, workLanded: null }; }
  const res = readJson(join(dir, id, 'result.json'));
  const meta = readJson(join(dir, id, 'meta.json'));
  const m = meta.kind === 'ok' ? meta.v : null;
  if (meta.kind !== 'ok') unknown.push('meta_json');
  let result: NonNullable<DispositionState['claude']>['result'];
  if (res.kind === 'ok') {
    const r = res.v;
    const status = str(r.status);
    // The launcher writes status 'ok' only when the agent exited 0 AND did not report an error; its own is_error is in meta.claude_reported.
    const reportedError = m?.claude_reported && typeof m.claude_reported.is_error === 'boolean' ? m.claude_reported.is_error : null;
    result = {
      status, exitCode: num(r.exit_code), isError: reportedError ?? (status === 'ok' ? false : status ? true : null),
      blocked: !!r.blocked, hasResultText: typeof r.result === 'string' && !!r.result.trim(), commits: num(r.commits),
    };
  }
  let workLanded: 'pushed' | 'handoff' | null = null;
  try {
    const done = claudeItemDone(db, { bot: ev.bot, item_key: ev.workItemId!, pr: ev.pr, woken_at: ev.at }, dir);
    // A tooling run that is merged, names another bot, or is off Engineer's lane is landed work too: it counts as pushed.
    workLanded = done === 'handoff' ? 'handoff' : done ? 'pushed' : null;
  } catch { unknown.push('work_landed'); }
  return { resultFile: res.kind === 'ok' ? 'present' : res.kind, result, running: m ? m.status === 'running' && res.kind === 'missing' : null, workLanded };
}

const feedOf = (db: DatabaseSync, reads: DispositionReads): Json[] | null => {
  if (reads.feed === undefined) { const f = feedPrs(db); reads.feed = f.at ? f.prs : null; }
  return reads.feed;
};
const feedPr = (db: DatabaseSync, ev: DispositionEvent, reads: DispositionReads, unknown: string[]): Json | null => {
  const p = prParts(ev.pr);
  const prs = p ? feedOf(db, reads) : null;
  const hit = p && prs ? findFeedPr(prs, p.repo, p.n) ?? null : null;
  if (!hit) unknown.push('feed_pr');
  return hit;
};

function workRows(db: DatabaseSync, key: string | null): { state: string; attempts: number; waiting_on: string | null; sha: string | null; lease_until: string | null; resolved_at: string | null }[] {
  if (!key) return [];
  try { return db.prepare('SELECT state, attempts, waiting_on, sha, lease_until, resolved_at FROM work_items WHERE wake_key = ?').all(key) as any[]; } catch { return []; }
}

function ciState(db: DatabaseSync, ev: DispositionEvent, reads: DispositionReads, unknown: string[]): NonNullable<DispositionState['ci']> {
  const pr = feedPr(db, ev, reads, unknown);
  const rows = workRows(db, ev.workItemId);
  const decision = pr ? String(pr.review_decision ?? '') : '';
  let failureClass: 'code' | 'flaky' | 'not_ours' | 'unknown' = 'unknown';
  const check = checkNameFromKey(ev.workItemId ?? '');
  if (check) {
    try {
      const r = db.prepare('SELECT verdict FROM ci_diagnoses WHERE check_name = ? AND expires_at > ? ORDER BY recorded_at DESC LIMIT 1').get(normalizeCheckName(check), ev.at) as { verdict: string } | undefined;
      if (r && ['code', 'flaky', 'not_ours'].includes(r.verdict)) failureClass = r.verdict as typeof failureClass;
    } catch { unknown.push('ci_diagnoses'); }
  }
  return {
    headSha: pr ? str(pr.head_sha) : null,
    resolved: rows.length > 0 && rows.every((r) => r.state === 'resolved'),
    requiredPending: pr && pr.checks && typeof pr.checks.pending === 'number' ? pr.checks.pending > 0 : null,
    approvalsMissing: !pr || !decision ? null : decision === 'REVIEW_REQUIRED' || decision === 'CHANGES_REQUESTED' ? true : decision === 'APPROVED' ? false : null,
    attempts: rows.length ? Math.max(...rows.map((r) => Number(r.attempts) || 0)) : null,
    failureClass,
  };
}

function prState(db: DatabaseSync, ev: DispositionEvent, reads: DispositionReads, extra: GatherExtra, unknown: string[]): NonNullable<DispositionState['pr']> {
  const p = prParts(ev.pr);
  const pr = feedPr(db, ev, reads, unknown);
  const noop = extra.noop;
  let open: boolean | null = pr || extra.headSha ? true : null;
  if (!pr && ev.pr) {
    try {
      const ended = db.prepare("SELECT 1 FROM ticket_events WHERE kind IN ('pr.merged', 'pr.closed') AND json_extract(detail, '$.pr') = ? LIMIT 1").get(ev.pr);
      if (ended) open = false;
    } catch { unknown.push('pr_ended'); }
  }
  const head = str(extra.headSha) ?? (pr ? str(pr.head_sha) : null);
  const repoFull = pr ? str(pr.repo_full) : null;
  // Same read as src/feed.ts qaRecordsIfKnown (not imported: feed.ts reaches bot-wake.ts through failure-hook.ts). undefined = unknown.
  const records = repoFull && p ? withTelemetryDb((t) => t.prepare('SELECT DISTINCT sha FROM qa_reviews WHERE repo = ? AND pr = ?').all(repoFull, p.n) as { sha: string }[]) : undefined;
  if (!records) unknown.push('qa_records');
  const covered = (sha: string | null): boolean | null => (!records || !sha ? null : records.some((r) => sameSha(r.sha, sha)));
  let pendingFindings: number | null = null;
  if (p) {
    try {
      reads.drafts ??= new Map();
      if (!reads.drafts.has(p.repo)) reads.drafts.set(p.repo, draftsOnEricsTurn(db, p.repo));
      pendingFindings = reads.drafts.get(p.repo)!.get(p.n)?.length ?? 0;
    } catch { unknown.push('drafts'); }
  }
  // Teammate comments: a resolved thread, or our reply after it, answers it (the feed's threads carry both). Unknown when the feed has no such thread.
  let commentAnswered: boolean | null = null;
  const cid = /:(\d+)$/.exec(ev.workItemId ?? '')?.[1];
  if (pr && cid && Array.isArray(pr.threads)) {
    const t = pr.threads.find((x: Json) => typeof x?.url === 'string' && x.url.endsWith(cid));
    if (t) commentAnswered = !!t.resolved || !!t.reply;
  }
  const requested = pr ? (pr.who === 'Your review requested') : null;
  return {
    headSha: head, open, noop: noop && ((NOOP_PROOFS as readonly string[]).includes(noop) || noop === 'none') ? noop : null,
    coveredAtEventHead: covered(ev.sha), coveredAtNewestHead: covered(head), pendingFindings,
    reviewObligation: requested === null ? null : requested && covered(head) !== true, commentAnswered,
  };
}

/** Drafted findings still on Eric's turn per PR (the read src/review-stale-drafts.ts openDraftPrs makes, without its gh imports). */
function draftsOnEricsTurn(db: DatabaseSync, repo: string): Map<number, string[]> {
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  const reviews = row ? JSON.parse(row.json)?.reviews : [];
  const out = new Map<number, string[]>();
  for (const r of Array.isArray(reviews) ? reviews : []) {
    const ids = (Array.isArray(r?.comments) ? r.comments : []).filter((c: Json) => c?.head && findingOnEricsTurn(c)).map((c: Json) => String(c.id));
    if (r?.repo === repo && Number.isInteger(r.pr) && ids.length) out.set(r.pr, ids);
  }
  return out;
}

/** The dependency facts a reminder waits on, hashed: the item's ledger rows and the PR's head and CI as the feed holds them. */
const dependencyOf = (rows: ReturnType<typeof workRows>, pr: Json | null): string =>
  eventIdOf([rows.map((r) => [r.state, r.waiting_on, r.sha]).sort(), pr ? [pr.head_sha ?? null, pr.ci ?? null, pr.review_decision ?? null] : null]);

function reminderState(db: DatabaseSync, ev: DispositionEvent, pre: PreSnapshot | null, reads: DispositionReads, unknown: string[]): NonNullable<DispositionState['reminder']> {
  const key = ev.workItemId;
  let target = pre?.target ?? null;
  if (!target && key) {
    try { target = (db.prepare('SELECT state, woken_at, retries FROM wake_targets WHERE lower(bot) = ? AND item_key = ? ORDER BY woken_at LIMIT 1').get(ev.bot, key) as PreSnapshot['target']) ?? null; } catch { unknown.push('wake_target'); }
  }
  if (!target) unknown.push('wake_target');
  const rows = workRows(db, key);
  const pr = ev.pr ? feedPr(db, ev, reads, unknown) : null;
  const leased = rows.some((r) => r.state !== 'resolved' && !!r.lease_until && r.lease_until > ev.at);
  let before: string | null = null;
  try {
    before = (db.prepare("SELECT dep_version FROM wake_dispositions WHERE bot = ? AND work_item_id = ? AND dep_version IS NOT NULL ORDER BY id DESC LIMIT 1").get(ev.bot, key) as { dep_version: string } | undefined)?.dep_version ?? null;
  } catch { /* no log yet */ }
  return {
    targetState: target?.state ?? null, inProgress: leased ? true : null, externalWait: key ? externalWait(db, { item_key: key }) : null,
    dependency: key ? dependencyOf(rows, pr) : null, dependencyBefore: before, firstWokenAt: target?.woken_at ?? null, retries: target ? Number(target.retries) || 0 : null,
  };
}

function decisionState(db: DatabaseSync, ev: DispositionEvent, policy: DispositionPolicy, reads: DispositionReads, unknown: string[]): NonNullable<DispositionState['decision']> {
  // With no mapping registered nothing can match: the card is not read at all (no cost on Eric's answers).
  const id = (ev.workItemId ?? '').replace(/^decision:/, '');
  if (!policy.decisionMappings.length || !id) return { kind: null, version: null, authorized: false };
  if (reads.decisions === undefined) {
    try { reads.decisions = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined)?.json ?? '{}')?.decisions ?? null; } catch { reads.decisions = null; }
  }
  const d = (reads.decisions ?? []).find((x: Json) => x?.id === id);
  if (!d) { unknown.push('decision_card'); return { kind: null, version: null, authorized: false }; }
  let authorized = false;
  try { authorized = !!db.prepare("SELECT 1 FROM authorizations WHERE source_kind = 'decision' AND source_id = ? AND status = 'active' LIMIT 1").get(id); } catch { unknown.push('authorizations'); }
  const version = d.version ?? d.rev ?? null;
  // Persist first (PRD A2): the card must already hold exactly this answer; any custom text makes it free text.
  const a = d.answer && typeof d.answer === 'object' ? d.answer : null;
  const answerPersisted = !!a && !!a.answered_at && !!ev.status && (a.answer === ev.status || a.action === ev.status);
  const freeText = a ? (typeof a.custom_text === 'string' && !!a.custom_text.trim()) : null;
  return { kind: str(d.kind), version: version === null ? null : String(version), authorized, answerPersisted, freeText };
}

function toolingState(ev: DispositionEvent, repo: string | null, file: string | undefined, reads: DispositionReads, unknown: string[]): NonNullable<DispositionState['tooling']> {
  const path = file || process.env.TOOLING_SYNC_STATE?.trim() || join(dirname(process.env.AGENT_BOARD_DB?.trim() || '/workspace/agent-board-data/board.db'), 'tooling-sync-state.json');
  if (reads.tooling === undefined) { const r = readJson(path); reads.tooling = r.kind === 'ok' ? r.v : null; }
  const name = repo ?? /^failure:tooling-sync\/([^/]+)\//.exec(ev.workItemId ?? '')?.[1] ?? null;
  const n = name ? num(reads.tooling?.repos?.[name]?.push_failures) : null;
  if (n === null) unknown.push('tooling_state');
  return { consecutiveFailures: n };
}
