// Engineer flow telemetry (docs/telemetry.md "Engineer flow"): append-only events with source 'flow' in the existing events table, so the hourly
// NDJSON export and the local snapshot carry them with no new table. Instrumentation only (Eric, Dec 12 2026 11:49 PM ET, t1295u): every function
// here is best-effort, never throws, never returns anything a caller acts on, and never changes what the board decides or sends.
//   lifecycle.<stage>  one row per transition, never overwritten (a repeat is a new row): correlation_id = work item id when one is known
//   wait.start / wait.end  one open interval per work item; reason from WAIT_REASONS (mechanical, from the ledger's state and waiting_on)
//   rework.<category>  work that became obsolete or must be repeated, with item, PR, sha, wake and Claude run ids
//   gap.vm_suspension / gap.process_stall / gap.process_down  board-process heartbeat: wall clock vs monotonic clock, and the downtime across a restart
//   wake.summary  one per Engineer wake, derived (value_kind inferred) from its handling turn's observable calls: never the bot's own report
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { emit, withTelemetryDb } from './telemetry.ts';

type Json = Record<string, any>;
export const FLOW = 'flow';
export const LIFECYCLE = ['event_received', 'work_item_created', 'work_item_actionable', 'wake_requested', 'wake_begins', 'work_item_claimed',
  'claude_dispatch_requested', 'claude_execution_begins', 'claude_execution_completes', 'validation_begins', 'validation_completes',
  'changes_committed', 'changes_pushed', 'ci_begins', 'ci_completes', 'work_item_resolved'] as const;
export type Stage = (typeof LIFECYCLE)[number];
export const WAIT_REASONS = ['waiting_engineer_availability', 'waiting_claude_availability', 'waiting_validation_slot', 'waiting_script_slot', 'waiting_ci',
  'waiting_upstream_pr', 'retry_backoff', 'waiting_user_input', 'vm_suspension', 'actionable_idle_unexplained', 'waiting_other'] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];
export const REWORK = ['parent_branch_change', 'concurrent_remote_push', 'inherited_ci_failure', 'duplicate_dispatch', 'superseded_claude_session',
  'repeated_merge_conflict', 'failed_or_rejected_operation'] as const;
export type Rework = (typeof REWORK)[number];

export type Ids = { item?: string | null; pr?: string | null; sha?: string | null; wake_id?: number | string | null; launch_id?: string | null; claude_session_id?: string | null; job_id?: string | number | null; bot?: string | null; branch?: string | null };
const safe = (fn: () => void) => { try { fn(); } catch { /* observational only */ } };
/** 'rows-backend#2365' or '2365' or a URL -> { repo, pr }. */
export function splitPr(pr: unknown): { repo: string | null; pr: string | null } {
  const s = String(pr ?? '');
  const m = /^([\w.-]+)#(\d+)$/.exec(s) ?? /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/.exec(s);
  if (m) return { repo: m[1], pr: m[2] };
  return { repo: null, pr: /^\d+$/.test(s) ? s : null };
}
function base(ids: Ids, at: string) {
  const p = splitPr(ids.pr);
  return { source: FLOW, occurred_at: at, correlation_id: ids.item ?? null, bot: ids.bot ?? null, repo: p.repo, pr: p.pr, sha: ids.sha ?? null,
    idMeta: { item: ids.item ?? null, wake_id: ids.wake_id ?? null, launch_id: ids.launch_id ?? null, claude_session_id: ids.claude_session_id ?? null, job_id: ids.job_id ?? null, branch: ids.branch ?? null } };
}

/** One lifecycle transition. uid: pass a stable one to dedup replays of the SAME transition; repeats of a stage get their own uid. */
export function lifecycle(stage: Stage, ids: Ids, f: { at?: string; uid?: string; value_kind?: 'measured' | 'inferred' | 'provider_reported'; trigger?: string | null; duration_ms?: number | null; ended_at?: string | null; outcome?: string | null; meta?: Json; metrics?: Json } = {}): void {
  safe(() => {
    const at = f.at ?? new Date().toISOString();
    const b = base(ids, at);
    emit({ source: b.source, kind: `lifecycle.${stage}`, event_uid: f.uid, occurred_at: at, ended_at: f.ended_at ?? null, duration_ms: f.duration_ms ?? null, outcome: f.outcome ?? null,
      correlation_id: b.correlation_id, bot: b.bot, repo: b.repo, pr: b.pr, sha: b.sha, trigger: f.trigger ?? null, value_kind: f.value_kind ?? 'measured',
      attribution: ids.item || b.pr ? 'exact' : 'unknown', metrics: f.metrics ?? null, meta: { stage, ...b.idMeta, ...(f.meta ?? {}) } });
  });
}

export function rework(category: Rework, ids: Ids, f: { at?: string; uid?: string; cause?: string; value_kind?: 'measured' | 'inferred'; meta?: Json } = {}): void {
  safe(() => {
    const at = f.at ?? new Date().toISOString();
    const b = base(ids, at);
    emit({ source: b.source, kind: `rework.${category}`, event_uid: f.uid, occurred_at: at, outcome: category, correlation_id: b.correlation_id, bot: b.bot, repo: b.repo, pr: b.pr, sha: b.sha,
      value_kind: f.value_kind ?? 'measured', attribution: ids.item || b.pr ? 'exact' : 'unknown', meta: { category, cause: f.cause ?? null, ...b.idMeta, ...(f.meta ?? {}) } });
  });
}

// ── waits: one open interval per work item ──────────────────────────────
export type Phase = { phase: 'active' | 'waiting' | 'actionable' | 'resolved'; reason: WaitReason | null; detail: string | null };

/** The ledger's (state, waiting_on) -> phase and canonical wait reason. Pure; the raw waiting_on is always kept as detail. */
export function phaseOf(state: string, waitingOn: string | null | undefined): Phase {
  const w = waitingOn ?? null;
  const W = (reason: WaitReason): Phase => ({ phase: 'waiting', reason, detail: w ?? state });
  if (state === 'resolved') return { phase: 'resolved', reason: null, detail: null };
  if (w) {
    if (['ci_running', 'infra_rerun', 'github_ready_pending', 'pint_fix_pushed', 'merge_pushed', 'merge_no_conflict'].includes(w)) return W('waiting_ci');
    if (['eric_card', 'eric', 'infra_escalation'].includes(w)) return W('waiting_user_input');
    if (['retry_backoff', 'behind_throttle', 'merge_failed'].includes(w)) return W('retry_backoff');
    if (w === 'owner_cooldown') return W('waiting_engineer_availability');
    if (['merge_queued', 'pint_queued', 'merge_busy', 'merge_unavailable'].includes(w)) return W('waiting_script_slot');
    if (w === 'claude_run') return { phase: 'active', reason: null, detail: 'claude_run' };
    if (['pint_fix', 'merge_attempt'].includes(w)) return { phase: 'active', reason: null, detail: `script:${w}` };
    if (w.startsWith('prereq:')) {
      const p = w.slice(7).split(',');
      if (p.includes('stacked_base_open')) return W('waiting_upstream_pr');
      if (p.includes('eric_hold')) return W('waiting_user_input');
      if (p.includes('checks_running')) return W('waiting_ci');
      if (p.includes('conflict') || p.includes('checks_failing') || p.includes('open_threads')) return W('waiting_other');
      return W('waiting_other');
    }
    return W('waiting_other');
  }
  if (state === 'blocked' || state === 'escalated') return W('waiting_user_input');
  if (state === 'assigned') return W('waiting_engineer_availability'); // dispatched, no observable start yet
  if (state === 'working') return { phase: 'active', reason: null, detail: 'working' };
  return { phase: 'actionable', reason: 'actionable_idle_unexplained', detail: state };
}

type Open = { uid: string; reason: string; at: string } | null;
function openWait(item: string): Open {
  return withTelemetryDb((db) => {
    const r = db.prepare("SELECT event_uid, kind, occurred_at, json_extract(meta, '$.reason') AS reason FROM events WHERE source = 'flow' AND correlation_id = ? AND kind IN ('wait.start', 'wait.end') ORDER BY id DESC LIMIT 1").get(item) as Json | undefined;
    return r && r.kind === 'wait.start' ? { uid: String(r.event_uid), reason: String(r.reason), at: String(r.occurred_at) } : null;
  }) ?? null;
}

/** Close the item's open wait if its reason changed, open the new one. reason null = not waiting (active, or resolved). */
export function setWait(item: string, reason: WaitReason | null, ids: Ids, at: string, detail: string | null = null): void {
  safe(() => {
    const open = openWait(item);
    if (open && open.reason === reason) return;
    const b = base({ ...ids, item }, at);
    if (open) emit({ source: FLOW, kind: 'wait.end', event_uid: `${open.uid}:end`, occurred_at: at, ended_at: at, duration_ms: Math.max(0, Date.parse(at) - Date.parse(open.at)),
      outcome: open.reason, correlation_id: item, parent_event_uid: open.uid, bot: b.bot, repo: b.repo, pr: b.pr, sha: b.sha,
      meta: { reason: open.reason, started_at: open.at, next: reason, ...b.idMeta } });
    if (reason) emit({ source: FLOW, kind: 'wait.start', occurred_at: at, outcome: reason, correlation_id: item, bot: b.bot, repo: b.repo, pr: b.pr, sha: b.sha,
      meta: { reason, detail, ...b.idMeta } });
  });
}

/** The work ledger calls this on every transition row it writes (src/work-ledger.ts telemetry()). */
export function onWorkTransition(w: { id: string; kind: string; pr: string; sha: string | null; owner: string | null; state: string; waiting_on: string | null; detail?: string | null }, f: { from: string | null; fromWaiting?: string | null; reason: string; at: string }): void {
  safe(() => {
    const ids: Ids = { item: w.id, pr: w.pr, sha: w.sha, bot: w.owner };
    const meta = { item_kind: w.kind, reason: f.reason, from: f.from, to: w.state, waiting_on: w.waiting_on };
    const created = f.reason === 'detected' || f.reason === 'reopened' || f.reason === 'new_head';
    if (created) lifecycle('work_item_created', ids, { at: f.at, meta: { ...meta, episode: f.reason } });
    if (w.state === 'resolved' && f.from !== 'resolved') lifecycle('work_item_resolved', ids, { at: f.at, meta });
    const now = phaseOf(w.state, w.waiting_on);
    const before = f.from == null || created ? null : phaseOf(f.from, f.fromWaiting ?? null);
    if (now.phase === 'actionable' && before?.phase !== 'actionable') lifecycle('work_item_actionable', ids, { at: f.at, meta });
    setWait(w.id, now.reason, ids, f.at, now.detail);
    // Rework the ledger itself can see.
    if (w.kind === 'conflict' && (f.reason === 'reopened' || (f.reason === 'new_head' && f.from !== 'resolved'))) rework('repeated_merge_conflict', ids, { at: f.at, cause: f.reason });
    if ((w.kind === 'conflict' || w.kind === 'base_behind') && created) rework('parent_branch_change', ids, { at: f.at, cause: `${w.kind}:${f.reason}` });
    if (f.reason.startsWith('dispatch_refused')) rework('failed_or_rejected_operation', ids, { at: f.at, cause: 'dispatch_refused' });
    if (f.reason === 'infra_rerun' || f.reason === 'infra_rerun_failed_again') rework('inherited_ci_failure', ids, { at: f.at, cause: f.reason });
    if (f.reason === 'redispatch_unhandled' || f.reason === 'redispatch_not_started') rework('duplicate_dispatch', ids, { at: f.at, cause: f.reason, value_kind: 'inferred' });
  });
}

// ── CI check transitions seen by pr-watch (once per check, sha and edge) ─
const seenCi = new Set<string>();
export function ciChecks(pr: string, sha: string | null, contexts: Json[]): void {
  safe(() => {
    if (!sha) return;
    for (const c of contexts ?? []) {
      const name = String(c?.__typename === 'StatusContext' ? c.context : c?.name ?? '');
      if (!name) continue;
      const status = String(c?.status ?? (c?.state === 'PENDING' ? 'IN_PROGRESS' : c?.state ? 'COMPLETED' : '')).toUpperCase();
      const conclusion = c?.conclusion ?? (c?.__typename === 'StatusContext' && c?.state !== 'PENDING' ? c?.state : null);
      const ids: Ids = { pr, sha };
      const key = `flow:ci:${pr}:${sha.slice(0, 12)}:${name}`;
      if (status && !seenCi.has(`${key}:b`)) {
        seenCi.add(`${key}:b`);
        lifecycle('ci_begins', ids, { uid: `${key}:begins`, at: c?.startedAt ?? c?.createdAt ?? new Date().toISOString(), value_kind: c?.startedAt ? 'provider_reported' : 'measured', meta: { check: name, status } });
      }
      if (status === 'COMPLETED' && !seenCi.has(`${key}:c`)) {
        seenCi.add(`${key}:c`);
        const at = c?.completedAt ?? new Date().toISOString();
        const start = c?.startedAt ? Date.parse(c.startedAt) : NaN;
        lifecycle('ci_completes', ids, { uid: `${key}:completes`, at, outcome: String(conclusion ?? 'unknown').toLowerCase(), value_kind: c?.completedAt ? 'provider_reported' : 'measured',
          duration_ms: Number.isFinite(start) ? Date.parse(at) - start : null, meta: { check: name, conclusion: conclusion ?? null } });
      }
    }
    if (seenCi.size > 20_000) seenCi.clear();
  });
}

// ── board-process heartbeat: suspension, stalls and downtime ────────────
export const HEARTBEAT_MS = 10_000;
/** Pure. wall and mono deltas since the last tick: wall - mono = time the host was suspended (CLOCK_MONOTONIC stops in a suspend), mono - interval = the event loop stalled. */
export function classifyTick(wallDelta: number, monoDelta: number, interval: number, threshold = 5_000): { kind: 'vm_suspension' | 'process_stall'; ms: number } | null {
  if (wallDelta - monoDelta > threshold) return { kind: 'vm_suspension', ms: Math.round(wallDelta - monoDelta) };
  if (monoDelta - interval > threshold) return { kind: 'process_stall', ms: Math.round(monoDelta - interval) };
  return null;
}
function bootId(): string | null { try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return null; } }

function gap(kind: string, startMs: number, endMs: number, meta: Json): void {
  emit({ source: FLOW, kind: `gap.${kind}`, event_uid: `flow:gap:${kind}:${new Date(startMs).toISOString()}`, occurred_at: new Date(startMs).toISOString(), ended_at: new Date(endMs).toISOString(),
    duration_ms: Math.round(endMs - startMs), outcome: kind, meta: { reason: kind === 'process_stall' ? 'process_stall' : 'vm_suspension', ...meta } });
}

/** Every HEARTBEAT_MS: compare wall and monotonic clocks; the last tick is kept in a file so a restart records the downtime (and whether the host rebooted). */
export function startFlowHeartbeat(file = process.env.AB_FLOW_HEARTBEAT_FILE || '/workspace/agent-board-data/flow-heartbeat.json', every = HEARTBEAT_MS, clock = { wall: () => Date.now(), mono: () => performance.now() }): () => void {
  safe(() => {
    if (!existsSync(file)) return;
    const prev = JSON.parse(readFileSync(file, 'utf8'));
    const now = clock.wall();
    const boot = bootId();
    if (Number.isFinite(prev.wall) && now - prev.wall > every * 3) gap('process_down', prev.wall, now, { host_rebooted: prev.boot && boot ? prev.boot !== boot : null, prev_pid: prev.pid ?? null });
  });
  let last = { wall: clock.wall(), mono: clock.mono() };
  let wrote = 0;
  const boot = bootId();
  const t = setInterval(() => safe(() => {
    const now = { wall: clock.wall(), mono: clock.mono() };
    const g = classifyTick(now.wall - last.wall, now.mono - last.mono, every);
    if (g) gap(g.kind, g.kind === 'vm_suspension' ? last.wall + (now.mono - last.mono) : last.wall + every, now.wall, { wall_delta_ms: now.wall - last.wall, mono_delta_ms: Math.round(now.mono - last.mono) });
    last = now;
    if (now.wall - wrote >= 30_000) { wrote = now.wall; const tmp = `${file}.tmp`; writeFileSync(tmp, JSON.stringify({ wall: now.wall, boot, pid: process.pid })); renameSync(tmp, file); }
  }), every);
  (t as any).unref?.();
  return () => clearInterval(t);
}

// ── wakes (src/bot-wake.ts sendWake): requested, delivered or failed, with the outbox row id as wake_id ──
/** Work items whose wake_key is one of these target keys (board DB, read-only). */
function itemsFor(db: any, keys: string[]): { id: string; pr: string; sha: string | null }[] {
  if (!db || !keys.length) return [];
  try { return db.prepare(`SELECT id, pr, sha FROM work_items WHERE wake_key IN (${keys.map(() => '?').join(',')})`).all(...keys); } catch { return []; }
}
/** Called by sendWake before the outbox row completes (so wake_targets still shows any earlier open wake for the same item). */
export function wakeSent(db: any, w: { row: number; task: string; bot: string; kind?: string | null; event?: string | null; refs: string[]; targetKeys: string[]; at: string; startedMs: number; ok: boolean; error?: string | null }): void {
  safe(() => {
    const ended = Date.now();
    const keys = [...new Set(w.targetKeys)];
    const items = itemsFor(db, keys);
    const itemIds = [...new Set([...items.map((i) => i.id), ...w.refs.filter((r) => /^(ci|conflict|behind|draft|ready|review):/.test(r))])];
    let prior: { item_key: string; woken_at: string }[] = [];
    try { if (db && keys.length) prior = db.prepare(`SELECT item_key, woken_at FROM wake_targets WHERE state = 'waiting' AND item_key IN (${keys.map(() => '?').join(',')})`).all(...keys); } catch { prior = []; }
    const bot = w.bot ? w.bot.charAt(0).toUpperCase() + w.bot.slice(1) : null;
    emit({ source: FLOW, kind: w.ok ? 'wake.delivered' : 'wake.failed', event_uid: `flow:wake:${w.row}:${w.ok ? 'delivered' : 'failed'}:${w.at}`, occurred_at: new Date(w.startedMs).toISOString(), ended_at: new Date(ended).toISOString(),
      duration_ms: ended - w.startedMs, outcome: w.ok ? 'delivered' : 'failed', correlation_id: `wake:${w.row}`, bot, trigger: w.task,
      metrics: { items: itemIds.length, targets: keys.length, refs: w.refs.length },
      meta: { wake_id: w.row, task: w.task, wake_kind: w.kind ?? null, event: w.event ?? null, work_item_ids: itemIds.slice(0, 40), item_keys: keys.slice(0, 40), error: w.error ? String(w.error).slice(0, 200) : null,
        latency_note: 'duration = webhook HTTP round trip; the runtime gives no start callback, see lifecycle.wake_begins' } });
    if (!w.ok) return;
    const byItem = new Map(items.map((i) => [i.id, i]));
    for (const id of itemIds.slice(0, 40)) {
      const it = byItem.get(id);
      lifecycle('wake_requested', { item: id, pr: it?.pr ?? null, sha: it?.sha ?? null, wake_id: w.row, bot }, { uid: `flow:wake_req:${w.row}:${id}`, at: w.at, trigger: w.task });
    }
    for (const p of prior) {
      const it = items.find((i) => (db.prepare('SELECT wake_key FROM work_items WHERE id = ?').get(i.id) as any)?.wake_key === p.item_key);
      rework('duplicate_dispatch', { item: it?.id ?? null, pr: it?.pr ?? null, sha: it?.sha ?? null, wake_id: w.row, bot }, { at: w.at, uid: `flow:dup:${w.row}:${p.item_key}`, cause: 'wake_while_target_waiting', meta: { item_key: p.item_key, prior_woken_at: p.woken_at, task: w.task } });
    }
  });
}

/** A bot turn started (src/telemetry-turns.ts): each wake it may answer gets wake_begins (correlated by bot and time) and its queue latency. */
export function wakesBegin(f: { bot: string; invocation: string; at: string; wakes: { id: number; task: string; completed_at?: string | null }[] }): void {
  safe(() => {
    for (const w of f.wakes) lifecycle('wake_begins', { wake_id: w.id, bot: f.bot }, {
      uid: `flow:wake_begins:${w.id}`, at: f.at, trigger: w.task, value_kind: 'inferred',
      metrics: { queue_latency_ms: w.completed_at ? Math.max(0, Date.parse(f.at) - Date.parse(w.completed_at)) : null },
      meta: { invocation_id: f.invocation, delivered_at: w.completed_at ?? null, basis: 'first ab call of the bot turn after delivery (runtime emits no turn-start callback)' },
    });
  });
}

// ── wake summaries (derived, deterministic, from observable calls only) ──
export const WAKE_QUIET_MS = 20 * 60_000;
const SUBSTANTIVE = /^(lifecycle\.(claude_dispatch_requested|claude_execution_begins|validation_begins|changes_committed|changes_pushed)|php_check\.(enqueue|job)|hook\.|dev_merge\.|review\.pass)/;
/** Pure: classify a wake from the events its handling turn produced. */
export function classifyWake(events: { source: string; kind: string }[]): 'substantive' | 'administrative' | 'no_op' {
  if (events.some((e) => SUBSTANTIVE.test(e.kind))) return 'substantive';
  return events.length ? 'administrative' : 'no_op';
}
/** One wake.summary per wake whose handling turn has been quiet WAKE_QUIET_MS (or that got no turn within 6 h). Idempotent (stable uid). Returns how many it wrote. */
export function deriveWakeSummaries(now = new Date()): number {
  return withTelemetryDb((db) => {
    let n = 0;
    const wakes = db.prepare(`SELECT d.occurred_at AS req_at, d.ended_at AS delivered_at, d.bot, d.trigger, json_extract(d.meta, '$.wake_id') AS wake_id, json_extract(d.meta, '$.work_item_ids') AS items,
        b.occurred_at AS begin_at, json_extract(b.meta, '$.invocation_id') AS inv, json_extract(b.metrics, '$.queue_latency_ms') AS qlat
      FROM events d LEFT JOIN events b ON b.event_uid = 'flow:wake_begins:' || json_extract(d.meta, '$.wake_id')
      WHERE d.source = 'flow' AND d.kind = 'wake.delivered' AND d.occurred_at > ?
        AND NOT EXISTS (SELECT 1 FROM events s WHERE s.event_uid = 'flow:wake_summary:' || json_extract(d.meta, '$.wake_id'))`).all(new Date(now.getTime() - 7 * 86_400_000).toISOString()) as Json[];
    for (const w of wakes) {
      const turn = w.inv ? db.prepare('SELECT started_at, last_seen_at, calls FROM bot_turns WHERE invocation_id = ? ORDER BY id LIMIT 1').get(w.inv) as Json | undefined : undefined;
      const last = turn?.last_seen_at ?? null;
      if (turn && now.getTime() - Date.parse(last) < WAKE_QUIET_MS) continue;
      if (!turn && now.getTime() - Date.parse(w.delivered_at) < 6 * 3_600_000) continue;
      const evs = w.inv ? db.prepare("SELECT source, kind, duration_ms, correlation_id, meta FROM events WHERE (invocation_id = ? AND source <> 'flow') OR (source = 'flow' AND json_extract(meta, '$.invocation_id') = ? AND kind <> 'lifecycle.wake_begins')").all(w.inv, w.inv) as Json[] : [];
      const calls = evs.filter((e) => e.source !== 'flow');
      const byKind: Record<string, { n: number; ms: number }> = {};
      for (const e of calls) { const k = byKind[e.kind] ??= { n: 0, ms: 0 }; k.n++; k.ms += Number(e.duration_ms ?? 0); }
      const launches = evs.filter((e) => /claude_dispatch_requested/.test(e.kind)).map((e) => { try { return JSON.parse(e.meta).launch_id; } catch { return null; } }).filter(Boolean);
      const items: string[] = (() => { try { return JSON.parse(w.items ?? '[]'); } catch { return []; } })();
      const end = last ?? w.delivered_at;
      const advanced = items.length ? (db.prepare(`SELECT DISTINCT correlation_id AS id, kind FROM events WHERE source = 'flow' AND kind IN ('lifecycle.work_item_resolved', 'wait.start') AND correlation_id IN (${items.map(() => '?').join(',')}) AND occurred_at BETWEEN ? AND ?`).all(...items, w.delivered_at, end) as Json[]) : [];
      const overlap = items.length && w.begin_at ? (db.prepare(`SELECT DISTINCT json_extract(o.meta, '$.wake_id') AS id FROM events o JOIN events ob ON ob.event_uid = 'flow:wake_begins:' || json_extract(o.meta, '$.wake_id')
          JOIN bot_turns t ON t.invocation_id = json_extract(ob.meta, '$.invocation_id')
          WHERE o.source = 'flow' AND o.kind = 'wake.delivered' AND json_extract(o.meta, '$.wake_id') <> ? AND ob.occurred_at <= ? AND t.last_seen_at >= ?
            AND EXISTS (SELECT 1 FROM json_each(json_extract(o.meta, '$.work_item_ids')) j WHERE j.value IN (${items.map(() => '?').join(',')}))`).all(w.wake_id, end, w.begin_at, ...items) as Json[]).map((r) => r.id) : [];
      const cls = classifyWake(evs as { source: string; kind: string }[]);
      emit({ source: FLOW, kind: 'wake.summary', event_uid: `flow:wake_summary:${w.wake_id}`, occurred_at: w.req_at, ended_at: end, duration_ms: Math.max(0, Date.parse(end) - Date.parse(w.req_at)),
        outcome: cls, bot: w.bot, trigger: w.trigger, invocation_id: w.inv ?? null, correlation_id: `wake:${w.wake_id}`, value_kind: 'inferred', attribution: w.inv ? 'correlated' : 'unknown',
        metrics: { queue_latency_ms: w.qlat ?? null, observed_span_ms: w.begin_at && last ? Date.parse(last) - Date.parse(w.begin_at) : null,
          tool_calls: calls.length, tool_ms: calls.reduce((s, e) => s + Number(e.duration_ms ?? 0), 0), claude_sessions: launches.length, items_advanced: new Set(advanced.map((a) => a.id)).size,
          items_resolved: advanced.filter((a) => a.kind === 'lifecycle.work_item_resolved').length },
        meta: { wake_id: w.wake_id, classification: cls, turn_observed: !!turn, work_item_ids: items.slice(0, 40), launch_ids: launches.slice(0, 20), calls_by_kind: Object.fromEntries(Object.entries(byKind).slice(0, 25)),
          concurrent_wake_overlap: overlap.length > 0, overlapping_wake_ids: overlap.slice(0, 20), end_basis: turn ? 'last observable call of the turn (runtime end-of-turn is not observable)' : 'no turn observed' } });
      n++;
    }
    return n;
  }) ?? 0;
}
