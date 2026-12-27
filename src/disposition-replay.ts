// Shadow replay of wake dispositions (PRD "Deterministic Agent Efficiency", section 6 step 1; docs/disposition.md). Read-only and offline:
// takes real past wakes from a board.db snapshot (wake_outbox) plus the hourly telemetry export (NDJSON), rebuilds each event's state AS OF the
// moment it was decided (never the snapshot's current state where history exists), runs the same pure decideDisposition the live shadow runs,
// and compares the predicted SUPPRESS / DEFER with what the woken turn actually did. No LLM, no network, no writes to any board or telemetry DB.
//
// Honesty rules (the point of the replay):
//  - Every fact carries a basis: `as_of` (rebuilt from timestamped history up to the event), `event` (the wake's own item / label), or a fact
//    that only CURRENT state or nothing at all could give. Current-only and unknown facts are left null (the adapter's own "could not read") in the
//    strict prediction and tried with their plausible values in a sensitivity pass: a suppression that holds only under some of those values is
//    `unverifiable`, never counted as proof.
//  - The live adapter's claudeItemDone counts pushes made AFTER the wake; read against today's snapshot that would let the woken turn's own push
//    predict its own suppression. Every history read here is cut at the event time.
//  - Outcome = what the turn did AFTER the wake was delivered: board writes and pushes/commits/Claude dispatches/php-check requests carrying the
//    turn's invocation id, plus the turn's own changed flags when the turn started at the wake. No turn seen = unverifiable, not "did nothing".
//  - Cost is an ESTIMATE attached to suppressible wakes: provider-reported cents from turn_attribution (shared run ids already carried once),
//    each turn counted once, never summed with Claude Code's own estimate (reported apart). No savings claim.
import type { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { decideDisposition, DEFAULT_POLICY, eventIdOf, familyOf, type Disposition, type DispositionEvent, type DispositionPolicy, type DispositionState, type Family } from './disposition.ts';
import { eventOf, type EventItem } from './disposition-state.ts';
import { checkNameFromKey } from './item-keys.ts';
import { normalizeCheckName } from './ci-diagnosis.ts';

type Row = Record<string, any>;
const parse = (s: unknown): any => { if (s && typeof s === 'object') return s; try { return typeof s === 'string' && s ? JSON.parse(s) : null; } catch { return null; } };
const ms = (iso: string | null | undefined): number => { const t = Date.parse(String(iso ?? '')); return Number.isFinite(t) ? t : NaN; };
const sameSha = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.length >= 7 && b.length >= 7 && (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase()));

// ── Telemetry export: load and deduplicate (docs/telemetry.md: one row per natural key; events INSERT OR IGNORE by event_uid) ─────────────

export type Telemetry = {
  events: Map<string, Row>; botTurns: Map<number, Row>; turnAttribution: Map<number, Row>; turnCosts: Map<number, Row>;
  usage: Map<string, Row>; qaReviews: Map<string, Row>; hours: string[];
};

const later = (a: Row | undefined, b: Row, col: string): boolean => !a || String(b[col] ?? '') >= String(a[col] ?? '');

/**
 * Deduplicates hourly-export rows the way the telemetry DB itself keys them: events by event_uid (first wins, like INSERT OR IGNORE),
 * bot_turns by id and turn_attribution / bot_turn_costs by turn_id (the newest recompute wins), provider usage by provider + account +
 * dedup_key (newest last_seen_at), qa_reviews by repo + pr + sha + criterion. A row exported again in a later hour is never counted twice.
 * @example
 * ```ts
 * import { dedupTelemetry } from './disposition-replay.ts';
 * const t = dedupTelemetry([
 *   { table: 'events', event_uid: 'e1', kind: 'a' }, { table: 'events', event_uid: 'e1', kind: 'b' },
 *   { table: 'turn_attribution', turn_id: 7, cost_cents: 1, computed_at: '2026-12-25T13:00:00Z' },
 *   { table: 'turn_attribution', turn_id: 7, cost_cents: 2, computed_at: '2026-12-25T14:00:00Z' },
 * ]);
 * assert.equal(t.events.size, 1);
 * assert.equal(t.events.get('e1')!.kind, 'a');
 * assert.equal(t.turnAttribution.get(7)!.cost_cents, 2);
 * ```
 */
export function dedupTelemetry(rows: Iterable<Row>, hours: string[] = []): Telemetry {
  const t: Telemetry = { events: new Map(), botTurns: new Map(), turnAttribution: new Map(), turnCosts: new Map(), usage: new Map(), qaReviews: new Map(), hours };
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    switch (r.table) {
      case 'events': if (r.event_uid && !t.events.has(r.event_uid)) t.events.set(r.event_uid, r); break;
      case 'bot_turns': if (later(t.botTurns.get(r.id), r, 'last_seen_at')) t.botTurns.set(r.id, r); break;
      case 'turn_attribution': if (later(t.turnAttribution.get(r.turn_id), r, 'computed_at')) t.turnAttribution.set(r.turn_id, r); break;
      case 'bot_turn_costs': if (later(t.turnCosts.get(r.turn_id), r, 'computed_at')) t.turnCosts.set(r.turn_id, r); break;
      case 'provider_usage_events': { const k = `${r.provider ?? ''}|${r.account ?? ''}|${r.dedup_key}`; if (later(t.usage.get(k), r, 'last_seen_at')) t.usage.set(k, r); break; }
      case 'qa_reviews': { const k = `${r.repo}|${r.pr}|${r.sha}|${r.criterion}`; if (later(t.qaReviews.get(k), r, 'updated_at')) t.qaReviews.set(k, r); break; }
      default: break;
    }
  }
  return t;
}

/**
 * Reads every `*.ndjson` file of an hourly export directory (sorted by name) and deduplicates it (dedupTelemetry). Malformed lines are skipped.
 * `through` (`YYYY-MM-DDTHH`) keeps only files of that hour or earlier: the export as a reader saw it then (late rows re-exported after
 * that hour are left out).
 * @no-example reads files; covered by test/disposition-replay.test.ts
 */
export function loadHourlyDir(dir: string, through?: string | null): Telemetry {
  const hourOf = (f: string) => /(\d{4}-\d{2}-\d{2}T\d{2})/.exec(f)?.[1] ?? '';
  const files = readdirSync(dir).filter((f) => f.endsWith('.ndjson') && (!through || hourOf(f) <= through)).sort();
  const hours = files.map((f) => /(\d{4}-\d{2}-\d{2}T\d{2})/.exec(f)?.[1]).filter((x): x is string => !!x);
  function* rows(): Generator<Row> {
    for (const f of files) for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) { if (line.trim()) { try { yield JSON.parse(line); } catch { /* skip */ } } }
  }
  return dedupTelemetry(rows(), hours);
}

// ── Board snapshot: the timestamped history the as-of state is rebuilt from ──────────────────────────────────────────────────────────

export type BoardHistory = {
  wakes: Row[]; commits: { pr: string; sha: string | null; at: string }[]; ended: { pr: string; at: string }[]; opened: { pr: string; at: string }[];
  workItems: Row[]; transitions: Map<string, Row[]>; diagnoses: Row[]; targets: Row[]; handoffs: Row[]; liveShadow: Row[]; missing: string[];
};

/**
 * Reads the snapshot tables the replay needs (wake_outbox rows created in [since, until), the PR commit / opened / merged / closed
 * ticket_events, the work ledger, ci_diagnoses, wake_targets, handoff_notes, and live wake_dispositions rows in [since, until)).
 * ticket_events, the ledger, diagnoses, targets and handoffs are read whole, not cut to the window. Read-only; a missing table is named in
 * `missing`, never fatal.
 * @no-example reads a board DB; covered by test/disposition-replay.test.ts
 */
export function readBoardHistory(db: DatabaseSync, since: string, until: string): BoardHistory {
  const missing: string[] = [];
  const all = (name: string, sql: string, ...p: any[]): Row[] => { try { return db.prepare(sql).all(...p) as Row[]; } catch { missing.push(name); return []; } };
  const wakes = all('wake_outbox', 'SELECT id, task, bot, kind, refs, targets, state, created_at, acked_at, completed_at, last_error FROM wake_outbox WHERE created_at >= ? AND created_at < ? ORDER BY created_at, id', since, until);
  const te = all('ticket_events', "SELECT kind, at, json_extract(detail, '$.pr') AS pr, json_extract(detail, '$.sha') AS sha FROM ticket_events WHERE kind IN ('pr.commit', 'pr.merged', 'pr.closed', 'pr.opened') AND json_extract(detail, '$.pr') IS NOT NULL");
  const workItems = all('work_items', 'SELECT id, kind, pr, wake_key FROM work_items');
  const transitions = new Map<string, Row[]>();
  for (const r of all('work_transitions', 'SELECT item_id, at, from_state, to_state, waiting_on, sha FROM work_transitions ORDER BY at, id')) {
    const l = transitions.get(r.item_id) ?? []; l.push(r); transitions.set(r.item_id, l);
  }
  return {
    wakes, missing, workItems, transitions,
    commits: te.filter((r) => r.kind === 'pr.commit').map((r) => ({ pr: String(r.pr), sha: r.sha ?? null, at: r.at })),
    ended: te.filter((r) => r.kind === 'pr.merged' || r.kind === 'pr.closed').map((r) => ({ pr: String(r.pr), at: r.at })),
    opened: te.filter((r) => r.kind === 'pr.opened').map((r) => ({ pr: String(r.pr), at: r.at })),
    diagnoses: all('ci_diagnoses', 'SELECT check_name, verdict, recorded_at, expires_at FROM ci_diagnoses'),
    targets: all('wake_targets', 'SELECT key, kind, bot, item_key, pr, label, woken_at, retries, state, updated_at, item_kind, comment_id, branch_sha_at_wake, rewoken_at FROM wake_targets'),
    handoffs: all('handoff_notes', 'SELECT item, bot, at FROM handoff_notes'),
    liveShadow: all('wake_dispositions', 'SELECT event_id, work_item_id, family, disposition, reason, policy_version, woke, bot, task, at FROM wake_dispositions WHERE at >= ? AND at < ?', since, until),
  };
}

// ── Telemetry indexes ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A delivered wake as telemetry recorded it (flow wake.delivered). */
export type Delivered = { at: string; bot: string | null; task: string | null; event: string | null; itemKeys: string[] };

/** One CI check edge of a PR head. `measured` = stamped when pr-watch first saw it (no GitHub timestamp): it happened at or before `at`. */
export type CiEdge = { sha: string; at: string; check: string; edge: 'begins' | 'completes'; outcome: string | null; measured: boolean };

export type TelIndex = {
  delivered: Map<number, Delivered>;
  begins: Map<number, { invocation: string; at: string; bot: string | null }[]>;
  claudeDone: Map<string, { at: string; outcome: string | null; sha: string | null; headAfter: string | null }>;
  claudeBlocked: Map<string, string>;
  ciRuns: Map<string, CiEdge[]>;
  byInvocation: Map<string, Row[]>;
  turnByInvocation: Map<string, Row>;
  attrByWake: Map<number, number[]>;
  attrByRoot: Map<number, Row[]>;
  qaByPr: Map<string, { sha: string; at: string }[]>;
  deliveriesForDecisions: Row[];
};

/** `rows-backend#7` from a repo column and a PR number column (or an already-joined value). */
const prKey = (repo: unknown, pr: unknown): string | null => {
  const p = String(pr ?? '');
  if (/^[\w.-]+#\d+$/.test(p)) return p.toLowerCase();
  if (!/^\d+$/.test(p)) return null;
  const r = String(repo ?? '').split('/').pop();
  return r ? `${r}#${p}`.toLowerCase() : null;
};

/**
 * Builds the lookups the replay joins on from deduplicated telemetry: delivered wakes (flow wake.delivered), the turn each wake began
 * (lifecycle.wake_begins -> invocation id), Claude run completions, CI check edges per PR, events per invocation, turns by invocation,
 * turn attribution by wake and by tree root, QA records per PR, and Eric's answer / message deliveries.
 * @example
 * ```ts
 * import { dedupTelemetry, indexTelemetry } from './disposition-replay.ts';
 * const t = dedupTelemetry([{ table: 'events', event_uid: 'w', source: 'flow', kind: 'wake.delivered', occurred_at: '2026-12-25T13:00:00Z', bot: 'QA', meta: JSON.stringify({ wake_id: 5, task: 'review-push-watch', event: 'pr.review_push', item_keys: ['pr:r/1'] }) }]);
 * const ix = indexTelemetry(t);
 * assert.equal(ix.delivered.get(5)!.event, 'pr.review_push');
 * ```
 */
export function indexTelemetry(t: Telemetry): TelIndex {
  const ix: TelIndex = { delivered: new Map(), begins: new Map(), claudeDone: new Map(), claudeBlocked: new Map(), ciRuns: new Map(), byInvocation: new Map(), turnByInvocation: new Map(), attrByWake: new Map(), attrByRoot: new Map(), qaByPr: new Map(), deliveriesForDecisions: [] };
  for (const e of t.events.values()) {
    const meta = parse(e.meta) ?? {};
    if (e.source === 'flow' && e.kind === 'wake.delivered' && Number.isInteger(meta.wake_id)) {
      ix.delivered.set(meta.wake_id, { at: e.occurred_at, bot: e.bot ?? null, task: meta.task ?? e.trigger ?? null, event: meta.event ?? null, itemKeys: Array.isArray(meta.item_keys) ? meta.item_keys : [] });
    } else if (e.source === 'flow' && e.kind === 'lifecycle.wake_begins' && Number.isInteger(meta.wake_id) && meta.invocation_id) {
      const l = ix.begins.get(meta.wake_id) ?? []; l.push({ invocation: meta.invocation_id, at: e.occurred_at, bot: e.bot ?? null }); ix.begins.set(meta.wake_id, l);
    } else if (e.source === 'flow' && e.kind === 'lifecycle.claude_execution_completes' && meta.launch_id) {
      ix.claudeDone.set(meta.launch_id, { at: e.occurred_at, outcome: e.outcome ?? null, sha: e.sha ?? null, headAfter: ix.claudeDone.get(meta.launch_id)?.headAfter ?? null });
    } else if (e.source === 'flow' && e.kind === 'lifecycle.changes_committed' && meta.launch_id) {
      const c = ix.claudeDone.get(meta.launch_id);
      if (c) c.headAfter = meta.head_after ?? c.headAfter; else ix.claudeDone.set(meta.launch_id, { at: '', outcome: null, sha: null, headAfter: meta.head_after ?? null });
    } else if (e.kind === 'claude_code.blocked' && meta.launch_id) {
      ix.claudeBlocked.set(meta.launch_id, e.occurred_at);
    } else if (e.source === 'flow' && (e.kind === 'lifecycle.ci_begins' || e.kind === 'lifecycle.ci_completes') && e.sha) {
      const k = prKey(e.repo, e.pr);
      if (k) { const l = ix.ciRuns.get(k) ?? []; l.push({ sha: String(e.sha), at: e.occurred_at, check: String(meta.check ?? ''), edge: e.kind.endsWith('begins') ? 'begins' : 'completes', outcome: e.outcome ?? null, measured: e.value_kind !== 'provider_reported' }); ix.ciRuns.set(k, l); }
    } else if (e.source === 'webhook' && /^(forward|notify)\.(decision\.|item\.message|review\.answer|task\.)/.test(String(e.kind))) {
      ix.deliveriesForDecisions.push(e);
    }
    for (const inv of new Set([e.invocation_id, e.parent_invocation_id].filter(Boolean))) { const l = ix.byInvocation.get(inv) ?? []; l.push(e); ix.byInvocation.set(inv, l); }
  }
  for (const b of t.botTurns.values()) ix.turnByInvocation.set(`${String(b.bot).toLowerCase()}|${b.invocation_id}`, b);
  for (const a of t.turnAttribution.values()) {
    if (Number.isInteger(a.wake_id)) { const l = ix.attrByWake.get(a.wake_id) ?? []; l.push(a.turn_id); ix.attrByWake.set(a.wake_id, l); }
    const l = ix.attrByRoot.get(a.root_turn_id) ?? []; l.push(a); ix.attrByRoot.set(a.root_turn_id, l);
  }
  for (const q of t.qaReviews.values()) {
    const k = prKey(q.repo, q.pr); if (!k) continue;
    const l = ix.qaByPr.get(k) ?? []; l.push({ sha: String(q.sha), at: q.recorded_at }); ix.qaByPr.set(k, l);
  }
  return ix;
}

// ── Events: one per wake item, built the way the live shadow builds them (eventOf), from what the outbox kept ───────────────────────────

/** The payload event a waking task sends, for an outbox row with no telemetry delivery record. */
export const TASK_EVENTS: Readonly<Record<string, string>> = Object.freeze({
  'ci-wait': 'ci.result', 'review-push-watch': 'pr.review_push', 'pr-watch': 'pr.watch', 'claude-launch': 'claude_code.result', 'claude-tool': 'claude_code.result',
  'tooling-sync': 'tooling_sync.alert', boxq: 'boxq.done', 'pr-opened-watch': 'pr.opened', 'pr-ready-watch': 'pr.ready_check', 'wake-coalesce': 'wake.batch',
  'work-ledger': 'work.dispatch', 'failure-hook': 'board.failure', 'ci-infra': 'ci.infra',
});

const CLAUDE_STATUSES = ['launch_failed', 'claude_failed', 'timed_out', 'cancelled', 'finished', 'failed', 'stuck', 'dead'];

/**
 * The status the live shadow would have read from the wake payload (bot-wake.ts shadowStatus), recovered from what the outbox keeps after the
 * payload is cleared: a tooling-sync problem from its item key, a CI result from the target label (`#7 checks failed`), a Claude run status
 * from its label (`Claude Code finished on ROWS-1`). Null when the kept record does not say (boxq exit codes, PR events).
 * @example
 * ```ts
 * import { statusOfItem } from './disposition-replay.ts';
 * assert.equal(statusOfItem('tooling_sync.alert', { key: 'failure:tooling-sync/agent-board/push' }), 'push');
 * assert.equal(statusOfItem('ci.result', { key: 'ci:rows-backend#7', label: '#7 checks failed' }), 'failed');
 * assert.equal(statusOfItem('claude_code.result', { key: 'claude:r1', label: 'Claude Code finished on ROWS-1' }), 'finished');
 * assert.equal(statusOfItem('pr.review_push', { key: 'pr:rows-backend/7' }), null);
 * ```
 */
export function statusOfItem(event: string | null, item: { key: string; label?: string | null }): string | null {
  const key = item.key ?? '';
  if (event === 'tooling_sync.alert' || key.startsWith('failure:tooling-sync/')) return /^failure:tooling-sync\/[^/]+\/([^/]+)$/.exec(key)?.[1] ?? null;
  const label = String(item.label ?? '');
  if (key.startsWith('ci:')) return /checks (\S+)\s*$/.exec(label)?.[1]?.toLowerCase() ?? null;
  if (key.startsWith('claude:')) { for (const s of CLAUDE_STATUSES) if (new RegExp(`\\b${s}\\b`).test(label)) return s; return null; }
  return null;
}

/**
 * The PR (`repo#n`, lower case) an item names, or its key encodes.
 * @example
 * ```ts
 * import { prOfItem } from './disposition-replay.ts';
 * assert.equal(prOfItem({ key: 'pr:rows-backend/1942' }), 'rows-backend#1942');
 * assert.equal(prOfItem({ key: 'ci:rows-backend#7' }), 'rows-backend#7');
 * assert.equal(prOfItem({ key: 'claude:abc', pr: 'Rows-Backend#9' }), 'rows-backend#9');
 * assert.equal(prOfItem({ key: 'claude:abc' }), null);
 * ```
 */
export function prOfItem(item: { key: string; pr?: string | null }): string | null {
  if (item.pr && /^[\w.-]+#\d+$/.test(item.pr)) return item.pr.toLowerCase();
  const m = /^(?:pr|mypr|prc|rev|blk|chk|review|conflict|behind|draft|ready):([\w.-]+)\/(\d+)/.exec(item.key) ?? /^ci:([\w.-]+)#(\d+)$/.exec(item.key);
  return m ? `${m[1]}#${m[2]}`.toLowerCase() : null;
}

export type ReplayItem = EventItem & { label?: string | null };
export type ReplayWake = { wakeId: number; task: string; bot: string; at: string; deliveredAt: string | null; event: string | null; eventFrom: 'telemetry' | 'task' | 'none'; status: string | null; items: ReplayItem[] };

const KEY_RE = /^[a-z]+:[^\s]+$/i;

/**
 * Turns one wake_outbox row into the wake the live choke point saw: its items (targets, else refs; a re-wake's refs resolved through
 * wake_targets), the payload event (telemetry delivery record, else the task's known event), and the payload-level status.
 * @example
 * ```ts
 * import { wakeOfRow } from './disposition-replay.ts';
 * const w = wakeOfRow({ id: 9, task: 'ci-wait', bot: 'engineer', created_at: '2026-12-25T13:00:00.000Z', refs: '["ci:rows-backend#7"]',
 *   targets: JSON.stringify([{ item_key: 'ci:rows-backend#7', item_kind: 'ci_result', pr: 'rows-backend#7', sha: 'a'.repeat(40), label: '#7 checks green' }]) }, null, []);
 * assert.equal(w.event, 'ci.result');
 * assert.equal(w.status, 'green');
 * assert.equal(w.items[0].state, 'green');
 * ```
 */
export function wakeOfRow(r: Row, delivered: Delivered | null | undefined, targets: Row[]): ReplayWake {
  const bot = String(r.bot ?? '').toLowerCase();
  const event = delivered?.event ?? TASK_EVENTS[r.task] ?? null;
  const eventFrom = delivered?.event ? 'telemetry' : TASK_EVENTS[r.task] ? 'task' : 'none';
  const tg = parse(r.targets);
  let items: ReplayItem[] = [];
  if (Array.isArray(tg) && tg.length) {
    items = tg.filter((t: Row) => t?.item_key).map((t: Row) => ({ key: String(t.item_key), kind: t.item_kind ?? null, pr: t.pr ?? null, sha: t.sha ?? null, comment_id: t.comment_id ?? null, label: t.label ?? null }));
  } else {
    const refs: string[] = (parse(r.refs) ?? []).filter((x: unknown) => typeof x === 'string');
    const keys = [...new Set([...refs, ...(delivered?.itemKeys ?? [])])].filter((x) => KEY_RE.test(x));
    items = keys.map((k) => {
      const t = targets.find((x) => String(x.bot).toLowerCase() === bot && x.item_key === k);
      return { key: k, kind: t?.item_kind ?? (k.startsWith('failure:tooling-sync/') ? 'tooling_sync' : null), pr: t?.pr ?? null, sha: t?.branch_sha_at_wake ?? null, comment_id: t?.comment_id ?? null, label: t?.label ?? null };
    });
    // A re-wake names its item and the ask ids; only refs that are wake targets of this bot are items.
    if (r.task === 'rewake') { const known = items.filter((i) => targets.some((x) => String(x.bot).toLowerCase() === bot && x.item_key === i.key)); if (known.length) items = known; }
  }
  for (const i of items) {
    const st = statusOfItem(event, i);
    if (st) i.state = st;
    else if (i.sha && /^[0-9a-f]{40}$/i.test(i.sha) && (event === 'pr.review_push' || i.key.startsWith('pr:'))) i.state = i.sha;
  }
  // Payload-level status (shadowStatus): only these events carry one; a batch carries none (its items' states stand).
  const status = event === 'tooling_sync.alert' || event === 'ci.result' || event === 'claude_code.result' ? (items[0]?.state ?? null) : null;
  return { wakeId: Number(r.id), task: String(r.task), bot, at: String(r.created_at), deliveredAt: delivered?.at ?? r.completed_at ?? r.acked_at ?? null, event, eventFrom, status, items };
}

// ── As-of state ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type Basis = 'as_of' | 'event' | 'current_only' | 'unknown';
/** One fact the strict state could not prove: its name, why, and the values to try in the sensitivity pass. */
export type Uncertain = { fact: string; basis: Exclude<Basis, 'as_of' | 'event'>; variants: ((s: DispositionState) => void)[] };
export type AsOfState = { state: DispositionState; bases: Record<string, Basis>; uncertain: Uncertain[] };

export type ReplayContext = { board: BoardHistory; ix: TelIndex; policy: DispositionPolicy; prevDependency: Map<string, string> };

const headAsOf = (ctx: ReplayContext, pr: string | null, at: string): string | null => {
  if (!pr) return null;
  let best: { sha: string; at: string } | null = null;
  for (const c of ctx.board.commits) if (c.pr.toLowerCase() === pr && c.sha && c.at <= at && (!best || c.at >= best.at)) best = { sha: c.sha, at: c.at };
  for (const c of ctx.ix.ciRuns.get(pr) ?? []) if (c.at <= at && (!best || c.at > best.at)) best = { sha: c.sha, at: c.at };
  return best?.sha ?? null;
};

const workOf = (ctx: ReplayContext, key: string | null): Row[] => (key ? ctx.board.workItems.filter((w) => w.wake_key === key) : []);
const stateAt = (ctx: ReplayContext, itemId: string, at: string): Row | null => { let s: Row | null = null; for (const t of ctx.board.transitions.get(itemId) ?? []) if (t.at <= at) s = t; return s; };

/** Hash of what a reminder waits on, as of the event: its ledger items' states, the PR head and the CI edges at that head. */
const dependencyAsOf = (ctx: ReplayContext, key: string, pr: string | null, at: string): string => {
  const items = workOf(ctx, key).map((w) => { const s = stateAt(ctx, w.id, at); return [s?.to_state ?? null, s?.waiting_on ?? null, s?.sha ?? null]; }).sort();
  const head = headAsOf(ctx, pr, at);
  const ci = pr && head ? (ctx.ix.ciRuns.get(pr) ?? []).filter((c) => c.at <= at && sameSha(c.sha, head)).map((c) => [c.check, c.edge, c.outcome]).sort() : null;
  return eventIdOf([items, head, ci]);
};

const GATE_CHECK = /review.?gate|review tier/i;

/**
 * Whether a required (non human-gate) check was still running at `at`, from the CI edges of ONE head: `true` only when a check that began
 * by `at` has no completion that could have happened by then; `false` when every begun check had completed; `null` when no edge was seen
 * yet, or when every open check's completion is `measured` (stamped when pr-watch first saw it, after `at`): such a check may have finished
 * before `at`, so the edge proves nothing about `at` (all ten ci DEFERs of the Dec 25 replay were this: the waiter saw green, pr-watch saw
 * the same completions 1-5 min later). A GitHub-timestamped completion after `at` still proves the check was running.
 * @example
 * ```ts
 * import { requiredPendingAsOf } from './disposition-replay.ts';
 * const e = (check: string, edge: 'begins' | 'completes', at: string, measured = false) => ({ sha: 'a'.repeat(40), check, edge, at, outcome: null, measured });
 * const begun = e('test', 'begins', '2026-12-25T13:00:00Z');
 * assert.equal(requiredPendingAsOf([begun, e('test', 'completes', '2026-12-25T13:05:00.123Z', true)], '2026-12-25T13:04:00Z'), null);
 * assert.equal(requiredPendingAsOf([begun, e('test', 'completes', '2026-12-25T13:05:00Z')], '2026-12-25T13:04:00Z'), true);
 * assert.equal(requiredPendingAsOf([begun], '2026-12-25T13:04:00Z'), true);
 * assert.equal(requiredPendingAsOf([begun, e('test', 'completes', '2026-12-25T13:03:00Z', true)], '2026-12-25T13:04:00Z'), false);
 * assert.equal(requiredPendingAsOf([e('review-gate', 'begins', '2026-12-25T13:00:00Z')], '2026-12-25T13:04:00Z'), false);
 * assert.equal(requiredPendingAsOf([], '2026-12-25T13:04:00Z'), null);
 * ```
 */
export function requiredPendingAsOf(edgesAtHead: readonly CiEdge[], at: string): boolean | null {
  const seen = edgesAtHead.filter((c) => c.at <= at);
  if (!seen.length) return null;
  const done = new Set(seen.filter((c) => c.edge === 'completes').map((c) => c.check));
  const open = [...new Set(seen.filter((c) => c.edge === 'begins' && !GATE_CHECK.test(c.check)).map((c) => c.check))].filter((c) => !done.has(c));
  if (!open.length) return false;
  const maybeDone = (check: string) => edgesAtHead.some((c) => c.check === check && c.edge === 'completes' && c.at > at && c.measured);
  return open.some((c) => !maybeDone(c)) ? true : null;
}

/**
 * Rebuilds one event's DispositionState as of `ev.at` from the snapshot's history and the telemetry export. Facts with history are `as_of`;
 * facts only current state (or nothing) could give are left null and listed in `uncertain` with the values the sensitivity pass tries.
 * @example
 * ```ts
 * import { stateAsOf } from './disposition-replay.ts';
 * import { DEFAULT_POLICY } from './disposition.ts';
 * const board = { wakes: [], commits: [], ended: [], opened: [], workItems: [], transitions: new Map(), diagnoses: [], targets: [], handoffs: [], liveShadow: [], missing: [] };
 * const ix = { delivered: new Map(), begins: new Map(), claudeDone: new Map(), claudeBlocked: new Map(), ciRuns: new Map(), byInvocation: new Map(), turnByInvocation: new Map(), attrByWake: new Map(), attrByRoot: new Map(), qaByPr: new Map(), deliveriesForDecisions: [] };
 * const ev = { id: 'x', event: 'tooling_sync.alert', task: 'tooling-sync', bot: 'grok bot', at: '2026-12-25T13:00:00.000Z', workItemId: 'failure:tooling-sync/agent-board/push', itemKind: 'tooling_sync', pr: null, sha: null, status: 'push' };
 * const s = stateAsOf(ev, { board, ix, policy: DEFAULT_POLICY, prevDependency: new Map() });
 * assert.ok(s.state.tooling);
 * assert.equal(s.uncertain.length, 0);
 * ```
 */
export function stateAsOf(ev: DispositionEvent, ctx: ReplayContext): AsOfState {
  const bases: Record<string, Basis> = {};
  const uncertain: Uncertain[] = [];
  const state: DispositionState = { unknown: [] };
  const f = familyOf(ev);
  const at = ev.at;
  const pr = prOfItem({ key: ev.workItemId ?? '', pr: ev.pr });
  // A delivered wake passed the legacy dedup (same bot + subject + SHA + trigger + state already delivered drops it), so it was not an
  // unchanged re-send; dedup-exempt triggers (rewake, failure-hook, ...) cannot be told apart.
  bases.deliveredUnchanged = 'as_of';
  if (['rewake', 'board-nudge', 'failure-hook', 'resource-watch'].includes(ev.task) && f !== 'reminder') {
    bases.deliveredUnchanged = 'unknown'; uncertain.push({ fact: 'deliveredUnchanged', basis: 'unknown', variants: [(s) => { s.deliveredUnchanged = true; }] });
  }
  if (f === 'claude_lifecycle') {
    const id = /^claude:([\w-]+)$/.exec(ev.workItemId ?? '')?.[1] ?? null;
    if ((ev.workItemId ?? '').startsWith('boxq:') || ev.event === 'boxq.done') {
      // boxq: the exit code was only in the cleared payload; both values are EXECUTE (exit 0 is never success), the pass proves it.
      state.claude = { resultFile: 'missing', running: null, workLanded: null };
      if (!ev.status) { bases.status = 'unknown'; uncertain.push({ fact: 'boxq_exit_code', basis: 'unknown', variants: [] }); }
      return { state, bases, uncertain };
    }
    const done = id ? ctx.ix.claudeDone.get(id) : undefined;
    const ended = done?.at && done.at <= addMs(at, 60_000) ? done : undefined;
    bases.resultFile = ended ? 'as_of' : 'unknown';
    const blockedAt = id ? ctx.ix.claudeBlocked.get(id) : undefined;
    const ok = ended?.outcome === 'ok';
    state.claude = {
      resultFile: ended ? 'present' : 'missing',
      result: ended ? { status: ok ? 'ok' : ended.outcome, exitCode: null, isError: ok ? false : true, blocked: !!blockedAt && blockedAt <= addMs(at, 60_000), hasResultText: true, commits: null } : undefined,
      running: ended ? false : null, workLanded: null,
    };
    if (!ended) uncertain.push({ fact: 'claude_result', basis: 'unknown', variants: [(s) => { s.claude!.resultFile = 'present'; s.claude!.result = { status: 'ok', exitCode: 0, isError: false, blocked: false, hasResultText: true, commits: null }; s.claude!.running = false; }] });
    // result.json's text is not in the snapshot or the export: a clean success is assumed to carry one, and the opposite is tried.
    if (ended && ok) { bases.hasResultText = 'unknown'; uncertain.push({ fact: 'result_text', basis: 'unknown', variants: [(s) => { if (s.claude?.result) s.claude.result.hasResultText = false; }] }); }
    // Work landed (claudeItemDone), cut at the event time: a push or handoff after the run ended and up to the wake, never after it.
    if (!pr) {
      bases.workLanded = 'unknown';
      uncertain.push({ fact: 'work_landed(no_pr)', basis: 'unknown', variants: [(s) => { s.claude!.workLanded = 'pushed'; }] });
    } else {
      bases.workLanded = 'as_of';
      const after = ended?.at && ended.at < at ? ended.at : at;
      const head = id ? ctx.ix.claudeDone.get(id)?.headAfter ?? ended?.sha ?? null : null;
      const commits = ctx.board.commits.filter((c) => c.pr.toLowerCase() === pr && c.at <= at);
      if (commits.some((c) => c.at > after) || (head && commits.some((c) => sameSha(c.sha, head)))) state.claude.workLanded = 'pushed';
      else if (ctx.board.handoffs.some((h) => String(h.item).toLowerCase() === pr && String(h.bot).toLowerCase() === ev.bot && h.at > after && h.at <= at)) state.claude.workLanded = 'handoff';
    }
    return { state, bases, uncertain };
  }
  if (f === 'ci') {
    const head = headAsOf(ctx, pr, at);
    bases.headSha = head ? 'as_of' : 'unknown';
    const rows = workOf(ctx, ev.workItemId);
    const states = rows.map((w) => stateAt(ctx, w.id, at));
    const check = checkNameFromKey(ev.workItemId ?? '');
    let failureClass: 'code' | 'flaky' | 'not_ours' | 'unknown' = 'unknown';
    if (check) {
      const d = ctx.board.diagnoses.filter((x) => x.check_name === normalizeCheckName(check) && x.recorded_at <= at && x.expires_at > at).sort((a, b) => String(b.recorded_at).localeCompare(String(a.recorded_at)))[0];
      if (d && ['code', 'flaky', 'not_ours'].includes(d.verdict)) failureClass = d.verdict;
    }
    // Edges after the event are read only to tell whether an open check's completion was merely seen late (requiredPendingAsOf).
    const pending = pr && head ? requiredPendingAsOf((ctx.ix.ciRuns.get(pr) ?? []).filter((c) => sameSha(c.sha, head)), at) : null;
    bases.requiredPending = pending === null ? 'unknown' : 'as_of';
    bases.approvalsMissing = 'current_only';
    state.ci = {
      headSha: head, resolved: states.length > 0 && states.every((s) => s?.to_state === 'resolved'), requiredPending: pending, approvalsMissing: null,
      attempts: rows.length ? rows.reduce((n, w) => n + (ctx.board.transitions.get(w.id) ?? []).filter((t) => t.at <= at && t.to_state === 'assigned').length, 0) : null,
      failureClass,
    };
    if (!head) uncertain.push({ fact: 'ci_head', basis: 'unknown', variants: [(s) => { s.ci!.headSha = ev.sha ?? 'f'.repeat(40); }] });
    if (pending === null) uncertain.push({ fact: 'ci_required_pending', basis: 'unknown', variants: [(s) => { s.ci!.requiredPending = true; }, (s) => { s.ci!.requiredPending = false; }] });
    uncertain.push({ fact: 'ci_approvals', basis: 'current_only', variants: [(s) => { s.ci!.approvalsMissing = true; }, (s) => { s.ci!.approvalsMissing = false; }] });
    return { state, bases, uncertain };
  }
  if (f === 'pr_update') {
    const head = headAsOf(ctx, pr, at) ?? ev.sha ?? null;
    bases.headSha = headAsOf(ctx, pr, at) ? 'as_of' : ev.sha ? 'event' : 'unknown';
    const closedAt = pr ? ctx.board.ended.find((e) => e.pr.toLowerCase() === pr && e.at <= at) : undefined;
    const knownPr = !!pr && (ctx.board.commits.some((c) => c.pr.toLowerCase() === pr) || ctx.board.opened.some((c) => c.pr.toLowerCase() === pr) || (ctx.ix.ciRuns.get(pr)?.length ?? 0) > 0);
    const open = closedAt ? false : knownPr ? true : null;
    bases.open = open === null ? 'unknown' : 'as_of';
    const qa = pr ? (ctx.ix.qaByPr.get(pr) ?? []).filter((q) => q.at <= at) : [];
    const covered = (sha: string | null): boolean | null => (!sha ? null : qa.some((q) => sameSha(q.sha, sha)));
    bases.qa = 'as_of';
    state.pr = { headSha: head, open, noop: null, coveredAtEventHead: covered(ev.sha), coveredAtNewestHead: covered(head), pendingFindings: null, reviewObligation: null, commentAnswered: null };
    // The live watcher hands over no no-op proof for a woken push (docs/disposition.md limits), so noop stays null: faithful, not a gap.
    bases.noop = 'as_of';
    bases.pendingFindings = 'current_only'; bases.reviewObligation = 'current_only'; bases.commentAnswered = 'current_only';
    if (open === null) uncertain.push({ fact: 'pr_open', basis: 'unknown', variants: [(s) => { s.pr!.open = true; }, (s) => { s.pr!.open = false; }] });
    uncertain.push({ fact: 'pending_findings', basis: 'current_only', variants: [(s) => { s.pr!.pendingFindings = 0; }, (s) => { s.pr!.pendingFindings = 1; }] });
    uncertain.push({ fact: 'review_obligation', basis: 'current_only', variants: [(s) => { s.pr!.reviewObligation = true; }, (s) => { s.pr!.reviewObligation = false; }] });
    if (/^(prc|rev):/.test(ev.workItemId ?? '') || ['comment', 'review', 'review_comment', 'issue_comment'].includes(ev.itemKind ?? '')) {
      uncertain.push({ fact: 'comment_answered', basis: 'current_only', variants: [(s) => { s.pr!.commentAnswered = true; }, (s) => { s.pr!.commentAnswered = false; }] });
    }
    return { state, bases, uncertain };
  }
  if (f === 'reminder') {
    const key = ev.workItemId;
    const t = key ? ctx.board.targets.find((x) => String(x.bot).toLowerCase() === ev.bot && x.item_key === key) : undefined;
    // A re-wake fires only for a target still waiting; the row's woken_at / retries are as of the event only if nothing touched it since.
    const untouched = !!t && String(t.updated_at) <= at;
    const justRewoken = !!t && !!t.rewoken_at && Math.abs(ms(t.rewoken_at) - ms(at)) <= 5 * 60_000 && String(t.woken_at) <= at;
    const firstWokenAt = t && (untouched || justRewoken) ? String(t.woken_at) : null;
    const retries = t ? (untouched ? Number(t.retries) || 0 : justRewoken ? Math.max(0, (Number(t.retries) || 0) - 1) : null) : null;
    bases.target = !t ? 'unknown' : untouched ? 'as_of' : justRewoken ? 'as_of' : 'current_only';
    const dep = key ? dependencyAsOf(ctx, key, pr, at) : null;
    const pk = `${ev.bot}|${key}`;
    const before = ctx.prevDependency.get(pk) ?? null;
    if (dep) ctx.prevDependency.set(pk, dep);
    bases.dependency = dep ? 'as_of' : 'unknown';
    bases.inProgress = 'current_only';
    state.reminder = { targetState: t ? 'waiting' : null, inProgress: null, externalWait: null, dependency: dep, dependencyBefore: before, firstWokenAt, retries };
    if (t && !(untouched || justRewoken)) uncertain.push({ fact: 'reminder_target', basis: 'current_only', variants: [(s) => { s.reminder!.firstWokenAt = String(t.woken_at); s.reminder!.retries = Number(t.retries) || 0; }] });
    if (workOf(ctx, key).length) uncertain.push({ fact: 'ledger_lease', basis: 'current_only', variants: [(s) => { s.reminder!.inProgress = true; }] });
    if (!before) uncertain.push({ fact: 'dependency_before', basis: 'unknown', variants: [(s) => { s.reminder!.dependencyBefore = s.reminder!.dependency; }] });
    return { state, bases, uncertain };
  }
  if (f === 'decision_answer') { state.decision = { kind: null, version: null, authorized: false }; bases.decision = 'as_of'; return { state, bases, uncertain }; }
  if (f === 'tooling_sync') { state.tooling = { consecutiveFailures: null }; bases.status = ev.status ? 'event' : 'unknown'; return { state, bases, uncertain }; }
  return { state, bases, uncertain };
}

const addMs = (iso: string, d: number): string => { const t = ms(iso); return Number.isFinite(t) ? new Date(t + d).toISOString() : iso; };

// ── Prediction with sensitivity ──────────────────────────────────────────────────────────────────────────────────────────────────────

export type Prediction = { d: Disposition; robust: boolean; anyVariantAvoids: boolean; dependsOn: string[] };

const clone = (s: DispositionState): DispositionState => JSON.parse(JSON.stringify(s));

/**
 * The strict prediction (unproven facts null) plus a sensitivity pass over every combination of the uncertain facts' values (capped; past the cap,
 * one fact at a time). `robust` = every variant agrees on whether a wake is avoided; `dependsOn` names the facts that flip it.
 * @example
 * ```ts
 * import { predict } from './disposition-replay.ts';
 * import { DEFAULT_POLICY } from './disposition.ts';
 * const ev = { id: 'x', event: 'pr.watch', task: 'pr-watch', bot: 'engineer', at: '2026-12-25T13:00:00.000Z', workItemId: 'prc:rows-backend/7:1', itemKind: 'comment', pr: 'rows-backend#7', sha: null, status: null };
 * const state = { pr: { headSha: 'a'.repeat(40), open: true, noop: null, coveredAtEventHead: null, coveredAtNewestHead: null, pendingFindings: null, reviewObligation: null, commentAnswered: null } };
 * const p = predict(ev, { state, bases: {}, uncertain: [{ fact: 'comment_answered', basis: 'current_only', variants: [(s) => { s.pr!.commentAnswered = true; }] }] }, DEFAULT_POLICY);
 * assert.equal(p.d.reason, 'pr_comment_open');
 * assert.equal(p.robust, false);
 * assert.deepEqual(p.dependsOn, ['comment_answered']);
 * ```
 */
export function predict(ev: DispositionEvent, s: AsOfState, policy: DispositionPolicy = DEFAULT_POLICY): Prediction {
  const d = decideDisposition(ev, s.state, policy);
  const withVariants = s.uncertain.filter((u) => u.variants.length);
  const combos = withVariants.reduce((n, u) => n * (u.variants.length + 1), 1);
  const flips = new Set<string>();
  let anyAvoid = d.avoidsWake;
  const run = (choice: number[]) => {
    const st = clone(s.state);
    choice.forEach((c, i) => { if (c > 0) withVariants[i].variants[c - 1](st); });
    const v = decideDisposition(ev, st, policy);
    if (v.avoidsWake) anyAvoid = true;
    if (v.avoidsWake !== d.avoidsWake) choice.forEach((c, i) => { if (c > 0) flips.add(withVariants[i].fact); });
  };
  if (combos <= 512) {
    const choice = withVariants.map(() => 0);
    for (let n = 0; n < combos; n++) {
      let x = n; for (let i = 0; i < withVariants.length; i++) { choice[i] = x % (withVariants[i].variants.length + 1); x = Math.floor(x / (withVariants[i].variants.length + 1)); }
      if (n > 0) run(choice);
    }
  } else {
    withVariants.forEach((u, i) => u.variants.forEach((_, k) => { const c = withVariants.map(() => 0); c[i] = k + 1; run(c); }));
  }
  return { d, robust: flips.size === 0, anyVariantAvoids: anyAvoid, dependsOn: [...flips].sort() };
}

// ── Outcome: what the woken turn did after the wake ──────────────────────────────────────────────────────────────────────────────────

const NOT_WRITES = new Set(['card.displayed', 'card.opened', 'card.attempt', 'notice.displayed', 'attention.active']);
// Statements and their own bookkeeping. `completion.recorded` and `notice.suppressed` are written by the same `ab say` / `ab done` call
// (bin/ab.mjs say: postNotice -> activity row with notice.suppressed, then recordCompletion source 'say'), never on their own by a turn.
// `handoff` (the end-of-session note for the next session on the item) stays a write: the claude_lifecycle rule reads it as work landed.
const WEAK = new Set(['say', 'notify', 'done', 'stamp', 'activity', 'completion.recorded', 'notice.suppressed']);

/**
 * One action label per write event (board mutation, push, commit, Claude dispatch, php-check request, and the ab qa-record, qa-finding,
 * reviews and pr-status calls, plus ab work when it wrote), or null for a read.
 * @example
 * ```ts
 * import { actionOf } from './disposition-replay.ts';
 * assert.equal(actionOf({ source: 'board_mutation', kind: 'card.reply' }), 'reply');
 * assert.equal(actionOf({ source: 'board_mutation', kind: 'card.displayed' }), null);
 * assert.equal(actionOf({ source: 'flow', kind: 'lifecycle.changes_pushed' }), 'push');
 * assert.equal(actionOf({ source: 'ab_cli', kind: 'ab.context' }), null);
 * ```
 */
export function actionOf(e: Row): string | null {
  const k = String(e.kind ?? '');
  if (e.source === 'board_mutation') return NOT_WRITES.has(k) ? null : k.replace(/^card\./, '').replace(/^review\./, 'review_');
  if (e.source === 'flow') return ({ 'lifecycle.changes_pushed': 'push', 'lifecycle.changes_committed': 'commit', 'lifecycle.claude_dispatch_requested': 'claude_dispatch' } as Record<string, string>)[k] ?? null;
  if (k === 'php_check.request') return 'php_check';
  if (e.source === 'ab_cli' && ['ab.qa-record', 'ab.qa-finding', 'ab.reviews', 'ab.pr-status', 'ab.work'].includes(k)) {
    const meta = parse(e.meta) ?? {};
    if (k === 'ab.work' && !meta.wrote) return null;
    return k.replace(/^ab\./, '');
  }
  return null;
}

export type TurnOutcome = {
  turnIds: number[]; rootTurnIds: number[]; actions: Record<string, number>; prsTouched: string[]; acted: boolean; weakOnly: boolean;
  changedBefore: boolean | null; changedInFreshTurn: boolean | null; observed: boolean; turnPredatesWake: boolean;
};

/**
 * What the turn(s) a wake started did after delivery. Turns come from lifecycle.wake_begins (wake -> invocation) and turn_attribution.wake_id;
 * each brings its subagent tree. Actions = write events of those invocations from delivery until the turn's last call (6 h cap). A turn that
 * started before the wake (a long-running session) contributes only its post-wake events, never its turn-level changed flags.
 * @example
 * ```ts
 * import { dedupTelemetry, indexTelemetry, outcomeOfWake } from './disposition-replay.ts';
 * const t = dedupTelemetry([
 *   { table: 'events', event_uid: 'b', source: 'flow', kind: 'lifecycle.wake_begins', bot: 'Engineer', occurred_at: '2026-12-25T13:01:00Z', meta: JSON.stringify({ wake_id: 5, invocation_id: 'inv1' }) },
 *   { table: 'events', event_uid: 'p', source: 'flow', kind: 'lifecycle.changes_pushed', invocation_id: 'inv1', occurred_at: '2026-12-25T13:05:00Z', pr: 'rows-backend#7' },
 *   { table: 'bot_turns', id: 1, bot: 'Engineer', invocation_id: 'inv1', started_at: '2026-12-25T13:01:00Z', last_seen_at: '2026-12-25T13:06:00Z', changed_in_turn: 1, changed_since_prev_turn: 0 },
 * ]);
 * const o = outcomeOfWake(indexTelemetry(t), 5, 'engineer', '2026-12-25T13:00:30Z');
 * assert.equal(o.acted, true);
 * assert.equal(o.actions.push, 1);
 * assert.deepEqual(o.turnIds, [1]);
 * ```
 */
export function outcomeOfWake(ix: TelIndex, wakeId: number, bot: string, deliveredAt: string): TurnOutcome {
  const turns = new Map<number, Row>();
  const invs = new Set<string>();
  for (const b of ix.begins.get(wakeId) ?? []) {
    invs.add(b.invocation);
    const t = ix.turnByInvocation.get(`${String(b.bot ?? bot).toLowerCase()}|${b.invocation}`) ?? ix.turnByInvocation.get(`${bot}|${b.invocation}`);
    if (t) turns.set(t.id, t);
  }
  const roots = new Set<number>();
  for (const id of ix.attrByWake.get(wakeId) ?? []) roots.add(id);
  for (const id of turns.keys()) roots.add(id);
  const tree = new Map<number, Row>();
  for (const r of roots) for (const a of ix.attrByRoot.get(r) ?? []) tree.set(a.turn_id, a);
  // Turn rows of the tree (subagents too): their invocation ids carry the actions.
  const byId = new Map<number, Row>();
  for (const t of ix.turnByInvocation.values()) if (tree.has(t.id) || turns.has(t.id)) byId.set(t.id, t);
  for (const t of byId.values()) invs.add(t.invocation_id);
  const end = Math.min(...[...byId.values()].map((t) => ms(t.last_seen_at)).filter(Number.isFinite), ms(deliveredAt) + 6 * 3600_000);
  const from = ms(deliveredAt);
  const actions: Record<string, number> = {};
  const prs = new Set<string>();
  for (const inv of invs) for (const e of ix.byInvocation.get(inv) ?? []) {
    const t = ms(e.occurred_at);
    if (!(t >= from && t <= (Number.isFinite(end) ? Math.max(end, from) + 60_000 : from + 6 * 3600_000))) continue;
    const a = actionOf(e);
    if (!a) continue;
    actions[a] = (actions[a] ?? 0) + 1;
    if (e.pr) prs.add(String(e.pr));
  }
  const rootRows = [...byId.values()].filter((t) => roots.has(t.id));
  const fresh = rootRows.filter((t) => ms(t.started_at) >= from - 120_000);
  const changedInFreshTurn = fresh.length ? fresh.some((t) => Number(t.changed_in_turn) === 1) : null;
  const changedBefore = fresh.length ? fresh.some((t) => Number(t.changed_since_prev_turn) === 1) : null;
  const kinds = Object.keys(actions);
  const acted = kinds.length > 0 || changedInFreshTurn === true;
  return {
    turnIds: [...new Set([...tree.keys(), ...byId.keys()])].sort((a, b) => a - b), rootTurnIds: [...roots].sort((a, b) => a - b), actions, prsTouched: [...prs].sort(),
    acted, weakOnly: acted && kinds.length > 0 && kinds.every((k) => WEAK.has(k)) && changedInFreshTurn !== true,
    changedBefore, changedInFreshTurn, observed: byId.size > 0 || tree.size > 0, turnPredatesWake: rootRows.length > 0 && fresh.length === 0,
  };
}

// ── Classification and the run ───────────────────────────────────────────────────────────────────────────────────────────────────────

export type Verdict = 'not_suppressed' | 'likely_correct' | 'false_suppression_candidate' | 'unverifiable_state' | 'unverifiable_no_turn' | 'variant_only_candidate';

/**
 * How one replayed item compares with what happened. Predicted SUPPRESS / DEFER whose turn did something after the wake = a FALSE-SUPPRESSION
 * CANDIDATE whatever the state proof (safety first). Predicted and the turn did nothing = `likely_correct` only when the prediction is robust;
 * otherwise `unverifiable_state`. No turn observed = `unverifiable_no_turn`. Not predicted, but some unproven state variant would suppress and
 * the turn acted = `variant_only_candidate` (listed apart; it needs that variant to be true first).
 * @example
 * ```ts
 * import { verdictOf } from './disposition-replay.ts';
 * const p = (avoids: boolean, robust = true, any = avoids) => ({ d: { avoidsWake: avoids } as any, robust, anyVariantAvoids: any, dependsOn: [] });
 * const o = (acted: boolean, observed = true) => ({ acted, observed } as any);
 * assert.equal(verdictOf(p(true), o(true)), 'false_suppression_candidate');
 * assert.equal(verdictOf(p(true), o(false)), 'likely_correct');
 * assert.equal(verdictOf(p(true, false), o(false)), 'unverifiable_state');
 * assert.equal(verdictOf(p(true), o(false, false)), 'unverifiable_no_turn');
 * assert.equal(verdictOf(p(false, false, true), o(true)), 'variant_only_candidate');
 * assert.equal(verdictOf(p(false), o(true)), 'not_suppressed');
 * ```
 */
export function verdictOf(p: Pick<Prediction, 'd' | 'robust' | 'anyVariantAvoids'>, o: Pick<TurnOutcome, 'acted' | 'observed'>): Verdict {
  if (p.d.avoidsWake) {
    if (!o.observed) return 'unverifiable_no_turn';
    if (o.acted) return 'false_suppression_candidate';
    return p.robust ? 'likely_correct' : 'unverifiable_state';
  }
  if (p.anyVariantAvoids && o.observed && o.acted) return 'variant_only_candidate';
  return 'not_suppressed';
}

export type ReplayRow = {
  wakeId: number; task: string; bot: string; at: string; deliveredAt: string | null; event: string | null; eventFrom: ReplayWake['eventFrom'];
  item: string | null; itemKind: string | null; pr: string | null; family: Family; disposition: Disposition['disposition']; reason: string;
  avoids: boolean; robust: boolean; anyVariantAvoids: boolean; dependsOn: string[]; bases: Record<string, Basis>; verdict: Verdict; outcome: TurnOutcome;
  batchAvoids: boolean;
};

export type ReplayResult = { rows: ReplayRow[]; wakes: number; policyVersion: string; board: BoardHistory; tel: Telemetry; ix: TelIndex; since: string; until: string; decisions: { n: number; observed: number; acted: number } };

/**
 * Replays every wake_outbox row in `board.wakes` that was delivered (telemetry has its wake.delivered, or its state is completed / acked), item
 * by item, in time order (so a reminder compares its dependency with the previous replayed decision for the same item, as the live log does).
 * Itemless wakes are one event. The wakes are NOT filtered by time here: readBoardHistory(db, since, until) already cut them to the window.
 * `o.since` / `o.until` bound only the count of Eric's answer / message deliveries (`decisions`). `policy` defaults to DEFAULT_POLICY.
 * @no-example needs a board snapshot and an export; covered by test/disposition-replay.test.ts
 */
export function runReplay(board: BoardHistory, tel: Telemetry, o: { since: string; until: string; policy?: DispositionPolicy }): ReplayResult {
  const policy = o.policy ?? DEFAULT_POLICY;
  const ix = indexTelemetry(tel);
  const ctx: ReplayContext = { board, ix, policy, prevDependency: new Map() };
  const rows: ReplayRow[] = [];
  let wakes = 0;
  for (const r of board.wakes) {
    const delivered = ix.delivered.get(Number(r.id));
    if (!delivered && !['completed', 'acked'].includes(String(r.state))) continue;
    wakes++;
    const w = wakeOfRow(r, delivered, board.targets);
    const outcome = outcomeOfWake(ix, w.wakeId, w.bot, w.deliveredAt ?? w.at);
    const items: (ReplayItem | null)[] = w.items.length ? w.items : [null];
    const batch: ReplayRow[] = [];
    for (const it of items) {
      const ev = eventOf({ task: w.task, bot: w.bot, at: w.at, event: w.event, status: w.status }, it);
      const s = stateAsOf(ev, ctx);
      const p = predict(ev, s, policy);
      batch.push({
        wakeId: w.wakeId, task: w.task, bot: w.bot, at: w.at, deliveredAt: w.deliveredAt, event: w.event, eventFrom: w.eventFrom, item: it?.key ?? null, itemKind: it?.kind ?? null,
        pr: it ? prOfItem(it) : null, family: p.d.family, disposition: p.d.disposition, reason: p.d.reason, avoids: p.d.avoidsWake, robust: p.robust,
        anyVariantAvoids: p.anyVariantAvoids, dependsOn: p.dependsOn, bases: s.bases, verdict: verdictOf(p, outcome), outcome, batchAvoids: false,
      });
    }
    const all = batch.every((b) => b.avoids);
    for (const b of batch) { b.batchAvoids = all; rows.push(b); }
  }
  // Eric's answers and messages (decision_answer) go through the forward / notify, not the outbox: no mapping is registered, so each one is
  // EXECUTE decision_agent_session. Counted here so the family appears; never a suppression.
  let dn = 0, dobs = 0, dact = 0;
  for (const e of ix.deliveriesForDecisions) {
    if (!(e.occurred_at >= o.since && e.occurred_at < o.until)) continue;
    dn++;
    const turns = [...tel.turnAttribution.values()].filter((a) => a.trigger_ref === e.event_uid);
    if (turns.length) { dobs++; if (turns.some((a) => Number(a.artifact_total) > 0 || Number(a.changed_in_turn) === 1)) dact++; }
  }
  return { rows, wakes, policyVersion: policy.version, board, tel, ix, since: o.since, until: o.until, decisions: { n: dn, observed: dobs, acted: dact } };
}

// ── Summary and report ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type FamilySummary = {
  family: Family; events: number; wakes: number; byDisposition: Record<string, number>; byReason: Record<string, number>;
  predictedAvoid: number; robustAvoid: number; likelyCorrect: number; candidates: number; unverifiableState: number; unverifiableNoTurn: number; variantOnly: number;
};

/**
 * Per-family counts of a replay: events, distinct wakes, dispositions, reasons, predicted avoids (and how many are robust), and the verdicts.
 * @example
 * ```ts
 * import { summarize } from './disposition-replay.ts';
 * const row = (family: string, disposition: string, verdict: string, wakeId = 1) => ({ family, disposition, reason: 'r', avoids: disposition === 'SUPPRESS', robust: true, verdict, wakeId } as any);
 * const s = summarize([row('ci', 'EXECUTE', 'not_suppressed'), row('ci', 'SUPPRESS', 'likely_correct', 2), row('pr_update', 'SUPPRESS', 'false_suppression_candidate')]);
 * const ci = s.find((x) => x.family === 'ci')!;
 * assert.equal(ci.events, 2);
 * assert.equal(ci.likelyCorrect, 1);
 * assert.equal(s.find((x) => x.family === 'pr_update')!.candidates, 1);
 * ```
 */
export function summarize(rows: readonly Pick<ReplayRow, 'family' | 'disposition' | 'reason' | 'avoids' | 'robust' | 'verdict' | 'wakeId'>[]): FamilySummary[] {
  const out = new Map<Family, FamilySummary & { _w: Set<number> }>();
  for (const r of rows) {
    const f = out.get(r.family) ?? { family: r.family, events: 0, wakes: 0, byDisposition: {}, byReason: {}, predictedAvoid: 0, robustAvoid: 0, likelyCorrect: 0, candidates: 0, unverifiableState: 0, unverifiableNoTurn: 0, variantOnly: 0, _w: new Set<number>() };
    f.events++; f._w.add(r.wakeId);
    f.byDisposition[r.disposition] = (f.byDisposition[r.disposition] ?? 0) + 1;
    f.byReason[`${r.disposition} ${r.reason}`] = (f.byReason[`${r.disposition} ${r.reason}`] ?? 0) + 1;
    if (r.avoids) { f.predictedAvoid++; if (r.robust) f.robustAvoid++; }
    if (r.verdict === 'likely_correct') f.likelyCorrect++;
    if (r.verdict === 'false_suppression_candidate') f.candidates++;
    if (r.verdict === 'unverifiable_state') f.unverifiableState++;
    if (r.verdict === 'unverifiable_no_turn') f.unverifiableNoTurn++;
    if (r.verdict === 'variant_only_candidate') f.variantOnly++;
    out.set(r.family, f);
  }
  return [...out.values()].map(({ _w, ...f }) => ({ ...f, wakes: _w.size })).sort((a, b) => a.family.localeCompare(b.family));
}

export type CostEstimate = { turns: number; cents: number; steps: number; cacheRead: number; claudeUsd: number; turnsUpper: number; centsUpper: number };

/**
 * Turns and provider-reported cents attached to wakes the replay predicts avoidable: `turns` / `cents` count a turn (with its subagent tree) only
 * when EVERY wake linked to it is avoidable as a whole (no item would still wake); the `*Upper` bound counts a turn linked to at least one.
 * Each turn is counted once; cents come from turn_attribution (provider-reported, shared run ids already carried by one row), cache reads
 * from bot_turn_costs; Claude Code's own estimate is summed apart and never added. An ESTIMATE, not a saving.
 * @example
 * ```ts
 * import { costOfAvoidable } from './disposition-replay.ts';
 * const tel = { turnAttribution: new Map([[1, { turn_id: 1, cost_cents: 50, steps: 2, claude_cost_usd: 0 }], [2, { turn_id: 2, cost_cents: 30, steps: 1, claude_cost_usd: 1.5 }]]), turnCosts: new Map([[1, { cache_read_tokens: 1000 }]]) } as any;
 * const rows = [
 *   { wakeId: 1, batchAvoids: true, outcome: { turnIds: [1] } }, { wakeId: 1, batchAvoids: true, outcome: { turnIds: [1] } },
 *   { wakeId: 2, batchAvoids: true, outcome: { turnIds: [2] } }, { wakeId: 3, batchAvoids: false, outcome: { turnIds: [2] } },
 * ] as any;
 * const c = costOfAvoidable(rows, tel);
 * assert.equal(c.turns, 1);
 * assert.equal(c.cents, 50);
 * assert.equal(c.turnsUpper, 2);
 * assert.equal(c.centsUpper, 80);
 * assert.equal(c.claudeUsd, 0);
 * ```
 */
export function costOfAvoidable(rows: readonly Pick<ReplayRow, 'wakeId' | 'batchAvoids' | 'outcome'>[], tel: Pick<Telemetry, 'turnAttribution' | 'turnCosts'>): CostEstimate {
  const wakeAvoids = new Map<number, boolean>();
  const turnWakes = new Map<number, Set<number>>();
  for (const r of rows) {
    wakeAvoids.set(r.wakeId, r.batchAvoids);
    for (const t of r.outcome.turnIds) { const s = turnWakes.get(t) ?? new Set(); s.add(r.wakeId); turnWakes.set(t, s); }
  }
  const c: CostEstimate = { turns: 0, cents: 0, steps: 0, cacheRead: 0, claudeUsd: 0, turnsUpper: 0, centsUpper: 0 };
  for (const [t, ws] of turnWakes) {
    const a = tel.turnAttribution.get(t);
    const cents = Number(a?.cost_cents) || 0;
    const list = [...ws];
    if (list.some((w) => wakeAvoids.get(w))) { c.turnsUpper++; c.centsUpper += cents; }
    if (list.every((w) => wakeAvoids.get(w))) {
      c.turns++; c.cents += cents; c.steps += Number(a?.steps) || 0; c.cacheRead += Number(tel.turnCosts.get(t)?.cache_read_tokens) || 0; c.claudeUsd += Number(a?.claude_cost_usd) || 0;
    }
  }
  c.cents = Math.round(c.cents * 100) / 100; c.centsUpper = Math.round(c.centsUpper * 100) / 100; c.claudeUsd = Math.round(c.claudeUsd * 100) / 100;
  return c;
}

export type Baseline = { turns: number; withPrev: number; idle: number; idlePriced: number; idleCents: number; idleCacheRead: number; steps: number; chargedCents: number; tokenCents: number };

/**
 * The PRD section 2 baseline recomputed from the same export with the same definitions (docs/telemetry.md): bot turns started in the window,
 * idle = no change since the previous turn and none during it (first turns, with no previous, are not idle), priced idle turns from
 * bot_turn_costs, and provider steps / cents from provider_usage_events in the window. A check that the dedup matches the PRD's numbers.
 * @example
 * ```ts
 * import { baselineOf } from './disposition-replay.ts';
 * const tel = { botTurns: new Map([[1, { id: 1, started_at: '2026-12-25T13:10:00Z', changed_since_prev_turn: 0, changed_in_turn: 0 }], [2, { id: 2, started_at: '2026-12-25T18:00:00Z', changed_since_prev_turn: 0, changed_in_turn: 0 }]]),
 *   turnCosts: new Map([[1, { cost_cents: 12.5, cache_read_tokens: 100 }]]), usage: new Map([['k', { occurred_at: '2026-12-25T13:20:00Z', charged_cents: 3, token_total_cents: 3 }]]) } as any;
 * const b = baselineOf(tel, '2026-12-25T13:00:00Z', '2026-12-25T17:00:00Z');
 * assert.deepEqual([b.turns, b.idle, b.idlePriced, b.idleCents, b.steps, b.chargedCents], [1, 1, 1, 12.5, 1, 3]);
 * ```
 */
export function baselineOf(tel: Pick<Telemetry, 'botTurns' | 'turnCosts' | 'usage'>, since: string, until: string): Baseline {
  const inWin = (x: unknown) => { const t = ms(String(x)); return t >= ms(since) && t < ms(until); };
  const turns = [...tel.botTurns.values()].filter((t) => inWin(t.started_at));
  const idle = turns.filter((t) => t.changed_since_prev_turn !== null && t.changed_since_prev_turn !== undefined && Number(t.changed_since_prev_turn) === 0 && Number(t.changed_in_turn) === 0);
  const priced = idle.filter((t) => (Number(tel.turnCosts.get(t.id)?.cost_cents) || 0) > 0);
  const usage = [...tel.usage.values()].filter((u) => inWin(u.occurred_at));
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return {
    turns: turns.length, withPrev: turns.filter((t) => t.changed_since_prev_turn !== null && t.changed_since_prev_turn !== undefined).length, idle: idle.length,
    idlePriced: priced.length, idleCents: r2(priced.reduce((n, t) => n + (Number(tel.turnCosts.get(t.id)?.cost_cents) || 0), 0)),
    idleCacheRead: priced.reduce((n, t) => n + (Number(tel.turnCosts.get(t.id)?.cache_read_tokens) || 0), 0),
    steps: usage.length, chargedCents: r2(usage.reduce((n, u) => n + (Number(u.charged_cents) || 0), 0)), tokenCents: r2(usage.reduce((n, u) => n + (Number(u.token_total_cents) || 0), 0)),
  };
}

/**
 * A UTC ISO time as Eastern time (`Dec 25 9:03 AM ET`).
 * @example
 * ```ts
 * import { etOf } from './disposition-replay.ts';
 * assert.equal(etOf('2026-12-25T14:03:00.000Z'), 'Dec 25 9:03 AM ET');
 * ```
 */
export function etOf(iso: string | null | undefined): string {
  const t = ms(iso);
  if (!Number.isFinite(t)) return '?';
  const s = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(t));
  return s.replace(',', '').replace(/ /g, ' ') + ' ET';
}

const actionText = (o: TurnOutcome): string => {
  const parts = Object.entries(o.actions).sort().map(([k, n]) => (n > 1 ? `${k} x${n}` : k));
  if (o.changedInFreshTurn && !parts.length) parts.push('board/head/CI state changed during the turn (no write event attributed)');
  return parts.join(', ') + (o.prsTouched.length ? ` (on ${o.prsTouched.slice(0, 4).join(', ')}${o.prsTouched.length > 4 ? ', ...' : ''})` : '') + (o.weakOnly ? ' [statements only]' : '');
};

/**
 * One plain line per false-suppression candidate: ids, time ET, the event, the predicted disposition, and what the turn did after the wake.
 * Ids, keys, codes and times only (no prompt, message, code or transcript text).
 * @example
 * ```ts
 * import { candidateLine } from './disposition-replay.ts';
 * const line = candidateLine({ wakeId: 7, item: 'pr:rows-backend/7', at: '2026-12-25T14:03:00.000Z', task: 'review-push-watch', event: 'pr.review_push', bot: 'qa', family: 'pr_update', disposition: 'SUPPRESS', reason: 'pr_already_covered', robust: true, dependsOn: [], batchAvoids: true,
 *   outcome: { actions: { qa_record: 1 }, prsTouched: ['rows-backend#7'], weakOnly: false, changedInFreshTurn: false, rootTurnIds: [3] } } as any);
 * assert.match(line, /^wake #7 · pr:rows-backend\/7 · Dec 25 9:03 AM ET/);
 * assert.match(line, /qa_record/);
 * ```
 */
export function candidateLine(r: ReplayRow): string {
  return `wake #${r.wakeId} · ${r.item ?? '(no item)'} · ${etOf(r.at)} · ${r.bot} ← ${r.task}/${r.event ?? '?'} · predicted ${r.disposition} ${r.reason}` +
    `${r.robust ? '' : ` (unproven: ${r.dependsOn.join(', ')})`}${r.avoids && !r.batchAvoids ? ' (another item in the wake still wakes)' : ''} · turn ${r.outcome.rootTurnIds.join('/') || '?'} did: ${actionText(r.outcome) || '?'}`;
}

/** PRD section 6 step 2 order: low-risk lifecycle and tooling-sync first, then the rest incrementally. */
const ROLLOUT_ORDER: readonly Family[] = ['claude_lifecycle', 'tooling_sync', 'reminder', 'ci', 'pr_update', 'decision_answer', 'unknown'];

/**
 * A deterministic recommendation per family from the replay: `ready to enforce first` only with zero false-suppression and variant-only
 * candidates, at least one robust prediction confirmed by an idle turn, and no more unverifiable predictions than confirmed ones; families that
 * never avoid a wake have nothing to enable; anything else is `not yet`, with the reason. Order follows PRD section 6 step 2.
 * @example
 * ```ts
 * import { recommend } from './disposition-replay.ts';
 * const f = (family: string, x: object) => ({ family, events: 3, wakes: 3, byDisposition: {}, byReason: {}, predictedAvoid: 0, robustAvoid: 0, likelyCorrect: 0, candidates: 0, unverifiableState: 0, unverifiableNoTurn: 0, variantOnly: 0, ...x } as any);
 * const r = recommend([f('tooling_sync', { predictedAvoid: 2, robustAvoid: 2, likelyCorrect: 2 }), f('pr_update', { predictedAvoid: 2, robustAvoid: 1, candidates: 1 }), f('ci', {})]);
 * assert.match(r[0], /^- \*\*tooling_sync\*\*: ready to enforce first/);
 * assert.ok(r.some((l) => /pr_update\*\*: not yet.*1 false-suppression candidate/.test(l)));
 * assert.ok(r.some((l) => /ci\*\*: nothing to enable/.test(l)));
 * ```
 */
export function recommend(s: readonly FamilySummary[]): string[] {
  const out: string[] = [];
  const by = new Map(s.map((f) => [f.family, f]));
  for (const fam of ROLLOUT_ORDER) {
    const f = by.get(fam);
    if (!f) continue;
    const unver = f.unverifiableState + f.unverifiableNoTurn;
    if (!f.predictedAvoid && !f.variantOnly) { out.push(`- **${fam}**: nothing to enable: no event in the replay would have been suppressed or deferred (${f.events} events, all EXECUTE / ESCALATE).`); continue; }
    const why: string[] = [];
    if (f.candidates) why.push(`${f.candidates} false-suppression candidate(s) to review`);
    if (f.variantOnly) why.push(`${f.variantOnly} variant-only candidate(s): read the unproven facts at decision time first`);
    if (!f.likelyCorrect) why.push('no prediction confirmed by an idle turn yet');
    if (unver > f.likelyCorrect) why.push(`more unverifiable (${unver}) than confirmed (${f.likelyCorrect}) predictions`);
    if (fam === 'decision_answer' || fam === 'unknown') why.push('outside the PRD\'s enable order for now');
    out.push(why.length
      ? `- **${fam}**: not yet: ${why.join('; ')}.`
      : `- **${fam}**: ready to enforce first (PRD 6.2): ${f.likelyCorrect} of ${f.predictedAvoid} predicted avoids confirmed by an idle turn, no candidates. Keep the per-family kill file and the watchdog on; enabling still needs an enforcement hook (ENFORCEMENT_HOOKS is empty).`);
  }
  return out;
}

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '–');
const money = (c: number) => `$${(c / 100).toFixed(2)}`;
const table = (head: string[], body: (string | number)[][]) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...body.map((r) => `| ${r.join(' | ')} |`)].join('\n');

/** `baselineAt`: the same export read only through an earlier hour (loadHourlyDir `through`), shown as a second baseline row. */
export type ReportInput = { result: ReplayResult; baselineWindow: [string, string]; recommendation: string[]; note?: string[]; baselineAt?: { through: string; tel: Pick<Telemetry, 'botTurns' | 'turnCosts' | 'usage'> } };

/**
 * The markdown report (docs/disposition-replay-YYYY-MM-DD.md): baseline check, per-family tables (whole range and PRD window), reasons,
 * cost estimate, the false-suppression candidates one per line, variant-only candidates, coverage gaps and the recommendation. Ids, codes,
 * counts and times only. The title and the regenerate command it prints name 2026-12-25 whatever the replay window is (hardcoded).
 * @no-example renders a whole replay; covered by test/disposition-replay.test.ts
 */
export function renderReport(inp: ReportInput): string {
  const { result: R } = inp;
  const [b0, b1] = inp.baselineWindow;
  const inBase = (r: ReplayRow) => r.at >= b0 && r.at < b1;
  const fam = summarize(R.rows);
  const famB = summarize(R.rows.filter(inBase));
  const base = baselineOf(R.tel, b0, b1);
  const famTable = (s: FamilySummary[], decisions: boolean, rows: readonly ReplayRow[]) => table(
    ['Family', 'Events', 'Wakes', 'EXECUTE', 'ESCALATE', 'SUPPRESS', 'DEFER', 'Predicted avoid (robust)', 'Likely correct', '**False-suppression candidates**', 'Unverifiable: state', 'Unverifiable: no turn', 'Variant-only'],
    [...s.map((f) => [f.family, f.events, f.wakes, f.byDisposition.EXECUTE ?? 0, f.byDisposition.ESCALATE ?? 0, f.byDisposition.SUPPRESS ?? 0, f.byDisposition.DEFER ?? 0,
      `${f.predictedAvoid} (${f.robustAvoid})`, f.likelyCorrect, f.candidates, f.unverifiableState, f.unverifiableNoTurn, f.variantOnly]),
    ...(decisions ? [['decision_answer (forward / notify)', R.decisions.n, '–', R.decisions.n, 0, 0, 0, '0 (0)', 0, 0, 0, 0, 0]] : []),
    ['**total**', s.reduce((n, f) => n + f.events, 0), new Set(rows.filter((r) => s.some((f) => f.family === r.family)).map((r) => r.wakeId)).size,
      ...['EXECUTE', 'ESCALATE', 'SUPPRESS', 'DEFER'].map((d) => s.reduce((n, f) => n + (f.byDisposition[d] ?? 0), 0)),
      `${s.reduce((n, f) => n + f.predictedAvoid, 0)} (${s.reduce((n, f) => n + f.robustAvoid, 0)})`, s.reduce((n, f) => n + f.likelyCorrect, 0), s.reduce((n, f) => n + f.candidates, 0),
      s.reduce((n, f) => n + f.unverifiableState, 0), s.reduce((n, f) => n + f.unverifiableNoTurn, 0), s.reduce((n, f) => n + f.variantOnly, 0)]]);
  const cost = costOfAvoidable(R.rows, R.tel);
  const costB = costOfAvoidable(R.rows.filter(inBase), R.tel);
  const robustRows = R.rows.filter((r) => r.batchAvoids && r.robust);
  const costRobust = costOfAvoidable(R.rows.map((r) => ({ ...r, batchAvoids: robustRows.some((x) => x.wakeId === r.wakeId) && R.rows.filter((x) => x.wakeId === r.wakeId).every((x) => x.robust && x.avoids) })), R.tel);
  const candidates = R.rows.filter((r) => r.verdict === 'false_suppression_candidate');
  const variantOnly = R.rows.filter((r) => r.verdict === 'variant_only_candidate');
  const observed = new Set(R.rows.filter((r) => r.outcome.observed).map((r) => r.wakeId)).size;
  const predates = new Set(R.rows.filter((r) => r.outcome.turnPredatesWake).map((r) => r.wakeId)).size;
  const fromTask = new Set(R.rows.filter((r) => r.eventFrom !== 'telemetry').map((r) => r.wakeId)).size;
  const hoursSeen = new Set(R.tel.hours);
  const wakeHours = [...new Set(R.rows.map((r) => r.at.slice(0, 13)))].sort();
  const noTelHours = wakeHours.filter((h) => !hoursSeen.has(h));
  const basisCount = new Map<string, number>();
  for (const r of R.rows) for (const [k, v] of Object.entries(r.bases)) if (v === 'current_only' || v === 'unknown') basisCount.set(`${r.family}: ${k} (${v})`, (basisCount.get(`${r.family}: ${k} (${v})`) ?? 0) + 1);
  const reasons = (s: FamilySummary[]) => s.flatMap((f) => Object.entries(f.byReason).sort((a, b) => b[1] - a[1]).map(([k, n]) => `- ${f.family}: ${k} × ${n}`));
  const L: string[] = [];
  L.push('# Disposition shadow replay, 2026-12-25', '');
  L.push(`Policy \`${R.policyVersion}\`. Replay of ${R.wakes} delivered wakes (${R.rows.length} item events) from ${etOf(R.since)} to ${etOf(R.until)}, PRD section 6 step 1. Shadow only: nothing here changes what wakes. ` +
    'Regenerate with `npm run replay:disposition -- --db <board.db snapshot> --hourly <hourly export dir> --write docs/disposition-replay-2026-12-25.md` (read-only; see `scripts/disposition-replay.mjs`).', '');
  L.push('**How to read this.** Each wake item is replayed through the same `decideDisposition` the live shadow runs, with its state rebuilt *as of the moment it was decided* ' +
    '(work-ledger transitions, PR commits and closes, CI check edges, QA records, Claude run completions and wake targets, each cut at the event time). ' +
    'Facts only current state could give (drafted findings, review requests, comment threads, approvals, ledger leases) are left unknown in the prediction and tried both ways in a sensitivity pass: ' +
    'a suppression that holds only for some of those values is *unverifiable*, never proof. "The turn did something" = a board write, push, commit, Claude dispatch, php-check request or QA record ' +
    'by the woken turn (or its subagents) after delivery, or a change of board / head / CI state during a turn that began at the wake. No turn seen = unverifiable, not idle.', '');
  if (inp.note?.length) L.push(...inp.note, '');
  L.push('## Baseline check (same export, same definitions as docs/telemetry.md)', '');
  const baseRow = (label: string, b: Baseline) => [label, b.turns, b.withPrev, `${b.idle} (${pct(b.idle, b.withPrev)})`, b.idlePriced, money(b.idleCents), `${(b.idleCacheRead / 1e6).toFixed(2)}M`, b.steps, money(b.chargedCents), money(b.tokenCents)];
  L.push(`Window ${etOf(b0)} – ${etOf(b1)}.`, '');
  L.push(table(['Export read', 'Bot turns', 'with a previous turn', 'Idle (no change before or during)', 'Idle and priced', 'Idle priced cost', 'Idle priced cache-read tokens', 'Provider steps', 'Provider charged', 'Provider token value'],
    [baseRow(`all files (through ${R.tel.hours.at(-1) ?? '?'})`, base), ...(inp.baselineAt ? [baseRow(`files through ${inp.baselineAt.through} only`, baselineOf(inp.baselineAt.tel, b0, b1))] : [])]), '');
  L.push('PRD section 2 states 38/109 idle turns, 33 priced idle turns at $45.15 and 81.35M cached-read tokens, and $199.67 across 2,424 steps for this window. ' +
    'Turn costs and attribution are recomputed hourly over the last 3 days and late usage rows are re-exported in a later hour (docs/telemetry.md), so the same window reads differently depending on which hourly files were present.', '');
  L.push('## Per family, whole replay range', '', famTable(fam, true, R.rows), '');
  L.push(`## Per family, PRD baseline window (${etOf(b0)} – ${etOf(b1)})`, '', famB.length ? famTable(famB, false, R.rows.filter(inBase)) :'_No delivered wakes in this window in the snapshot._', '');
  L.push('Columns: *Predicted avoid* = SUPPRESS + DEFER (+ mapped decisions); *(robust)* = the prediction holds for every value of the unproven facts. *Likely correct* = robust prediction and the turn did nothing after the wake. ' +
    '*Unverifiable: state* = predicted, the turn did nothing, but the prediction depends on a fact only current state could give. *Unverifiable: no turn* = predicted, but no turn was linked to the wake. ' +
    '*Variant-only* = not predicted under strict state, would be under some unproven value, and the turn did act (listed below; they need that value to be true first).', '');
  L.push('## Reasons', '', ...reasons(fam), '');
  L.push('## Turns and provider-reported cost attached to suppressible wakes (ESTIMATE, not a saving)', '');
  L.push(table(['Scope', 'Turns (every linked wake avoidable)', 'Provider-reported cost', 'Steps', 'Cache-read tokens', 'Claude Code own estimate (not added)', 'Upper bound: turns / cost (any linked wake avoidable)'], [
    ['Whole range, strict prediction', cost.turns, money(cost.cents), cost.steps, `${(cost.cacheRead / 1e6).toFixed(2)}M`, `$${cost.claudeUsd.toFixed(2)}`, `${cost.turnsUpper} / ${money(cost.centsUpper)}`],
    ['Whole range, robust predictions only', costRobust.turns, money(costRobust.cents), costRobust.steps, `${(costRobust.cacheRead / 1e6).toFixed(2)}M`, `$${costRobust.claudeUsd.toFixed(2)}`, `${costRobust.turnsUpper} / ${money(costRobust.centsUpper)}`],
    ['PRD window, strict prediction', costB.turns, money(costB.cents), costB.steps, `${(costB.cacheRead / 1e6).toFixed(2)}M`, `$${costB.claudeUsd.toFixed(2)}`, `${costB.turnsUpper} / ${money(costB.centsUpper)}`],
  ]), '');
  L.push('Each turn (with its subagent tree) is counted once, however many wakes link to it; cents are turn_attribution `cost_cents` (provider-reported value, a shared run id carried by one row), never summed with Claude Code\'s own estimate or with provider counters. ' +
    'A turn that also served a wake that would still go out is not in the first column. The cost of a suppressed turn that did work (the candidates below) is included in these numbers, which is one more reason they are not savings.', '');
  L.push(`## False-suppression candidates (${candidates.length})`, '');
  L.push('Predicted SUPPRESS / DEFER, and the woken turn did something after the wake. One line each: wake id · item · time ET · bot ← trigger/event · prediction · what the turn did.', '');
  L.push(...(candidates.length ? candidates.map((r) => `- ${candidateLine(r)}`) : ['- none']), '');
  L.push(`## Variant-only candidates (${variantOnly.length})`, '');
  L.push('Not predicted under strict state; some unproven value (named) would make it SUPPRESS / DEFER, and the turn acted. Before any family is enforced, these facts must be read at decision time.', '');
  L.push(...(variantOnly.length ? variantOnly.map((r) => `- ${candidateLine(r)}`) : ['- none']), '');
  L.push('## Coverage gaps', '');
  L.push(`- Wakes with a linked turn: ${observed} of ${R.wakes}. ${predates} wake(s) landed in a turn that began before the wake (a long-running session); only their post-wake write events count.`);
  L.push(`- Wakes whose payload event came from the task name, not a telemetry delivery record: ${fromTask}.`);
  L.push(`- Hours with wakes but no telemetry export file: ${noTelHours.length ? noTelHours.join(', ') : 'none'}. Wakes in them have no observed turn unless a later export re-carried the turn rows. Export files present: ${R.tel.hours.join(', ')}.`);
  if (R.board.missing.length) L.push(`- Snapshot tables missing or unreadable: ${[...new Set(R.board.missing)].join(', ')}.`);
  L.push(`- Live shadow rows (wake_dispositions) in the range: ${R.board.liveShadow.length}${R.board.liveShadow.length ? ` (${Object.entries(R.board.liveShadow.reduce((m: Record<string, number>, r) => { m[`${r.family} ${r.disposition}`] = (m[`${r.family} ${r.disposition}`] ?? 0) + 1; return m; }, {})).map(([k, n]) => `${k} × ${n}`).join(', ')})` : ''}.`);
  for (const s of R.board.liveShadow.filter((x) => x.disposition !== 'EXECUTE')) {
    const twin = R.rows.find((r) => r.item === s.work_item_id && r.bot === String(s.bot ?? '').toLowerCase() && Math.abs(ms(r.at) - ms(s.at)) <= 120_000);
    L.push(`  - live ${s.family} ${s.disposition} ${s.reason} · ${s.work_item_id ?? '(no item)'} · ${etOf(s.at)} · ${s.bot} ← ${s.task} · policy ${s.policy_version}` +
      (twin ? ` · replayed as wake #${twin.wakeId}: ${twin.disposition} ${twin.reason}` : ' · no replayed twin'));
  }
  L.push('- Facts only current state (or nothing) could give, by family and fact (events affected):');
  L.push(...[...basisCount.entries()].sort().map(([k, n]) => `  - ${k}: ${n}`));
  L.push('- Not reconstructable at all: result.json text of Claude runs (assumed present for a clean success, opposite tried), boxq exit codes (both values are EXECUTE), the cached PR feed as it was (approvals, review requests, threads), drafted findings, ledger leases. ' +
    'QA records older than the export window are not in it, so `pr_already_covered` can only be under-predicted. Wakes the legacy path dropped or deduped are not in the outbox as delivered and are not replayed (they woke nobody). ' +
    'Turns that never ran `ab` are invisible, and a turn\'s writes outside `ab` / the wrappers (file edits, shell) are not seen.', '');
  L.push('## Recommendation', '', ...inp.recommendation, '');
  return L.join('\n');
}
