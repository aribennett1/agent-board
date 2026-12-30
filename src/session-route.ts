import type { DatabaseSync } from 'node:sqlite';
import { isRevise } from './card-lifecycle.ts';
import { botMainContext, contextStaleMs, conversationContext, type ContextMeasure } from './session-context.ts';
import { buildCheckpoint, switchOwnership, type Checkpoint } from './session-checkpoint.ts';
import { boardDoc, canonicalWorkItem, findCard, itemArgOf, itemFacts, knownSecrets } from './session-item.ts';
import { buildPacket, eventIdOf, packetInputOf, packetMaxBytes, type Packet } from './session-packet.ts';
import { activeSession, attachJob, claimSession, completeJob, ensureSessionRegistry, observeShadow, setSessionContext, touchSession, type TaskSession } from './session-registry.ts';
import { decideRotation, rotationThresholds, type RotationDecision } from './session-rotation.ts';
import { emit } from './telemetry.ts';
import { withTelemetryDb } from './telemetry.ts';
import { defaultAgentNames } from './usage-collector.ts';

// Session routing (docs/session-routing.md): the one place a wake payload may gain task-session fields. Called at the two POST points
// (src/deliver.ts deliverToBot for ask.rewake / bot.rewake, src/ui-routes.ts forward for decision.answered) on the payload exactly as it
// would be sent. Off by default. With AB_SESSION_ROUTING=off and AB_SESSION_SHADOW=on (the default) it records what it would do (registry
// shadow row, context, packet size, rotation reason, telemetry) and returns the SAME object. With AB_SESSION_ROUTING=fresh, for the listed
// bots and those three events only, it adds session_route / session / context_packet / session_instruction next to every legacy field.
// Any failure is caught, logged and recorded; the payload then goes out unchanged (legacy).
//
// A routed run is a job "run:<event id>" on the item's task session. It ends when the role leaves `ab handoff` on the item (the safe
// checkpoint) or after AB_SESSION_RUN_TTL_MIN. While a run is open the item's session holds an active claim and further events on the item
// go legacy. Between runs the rotation policy reads the session's measured context and, when it says rotate, a validated checkpoint hands the
// session to its next generation.

type Json = Record<string, any>;

export const ROUTED_EVENTS: ReadonlySet<string> = new Set(['decision.answered', 'ask.rewake', 'bot.rewake']);
export const DEFAULT_RUN_TTL_MS = 60 * 60_000;
/** The session routing / rotation policy version stamped on every session.route row. Bump it when eligibility, claims, rotation or the packet change meaning. */
export const SESSION_POLICY_VERSION = 'session-routing/1';
export type RoutingConfig = { mode: 'off' | 'fresh'; shadow: boolean; bots: string[]; runTtlMs: number };

/**
 * The routing flags: AB_SESSION_ROUTING off (default) | fresh, AB_SESSION_ROUTING_BOTS (comma list, default "Planner"), AB_SESSION_SHADOW on
 * (default) | off, AB_SESSION_RUN_TTL_MIN (default 60). Anything unrecognised means off / on / the default, never fresh.
 * @example
 * ```ts
 * import { routingConfig } from './session-route.ts'
 * assert.deepEqual(routingConfig({}), { mode: 'off', shadow: true, bots: ['Planner'], runTtlMs: 3600000 })
 * assert.deepEqual(routingConfig({ AB_SESSION_ROUTING: 'FRESH', AB_SESSION_SHADOW: 'off', AB_SESSION_ROUTING_BOTS: 'Planner, QA' }).bots, ['Planner', 'QA'])
 * assert.equal(routingConfig({ AB_SESSION_ROUTING: 'yes' }).mode, 'off')
 * ```
 */
export function routingConfig(env: Record<string, string | undefined> = process.env): RoutingConfig {
  const mode = env.AB_SESSION_ROUTING?.trim().toLowerCase() === 'fresh' ? 'fresh' : 'off';
  const shadow = env.AB_SESSION_SHADOW?.trim().toLowerCase() !== 'off';
  const bots = (env.AB_SESSION_ROUTING_BOTS?.trim() || 'Planner').split(',').map((b) => b.trim()).filter(Boolean);
  const ttl = Number(env.AB_SESSION_RUN_TTL_MIN?.trim());
  return { mode, shadow, bots, runTtlMs: Number.isFinite(ttl) && ttl > 0 ? Math.round(ttl * 60_000) : DEFAULT_RUN_TTL_MS };
}

/**
 * True when this payload to this bot is one session routing may touch: a listed bot, one of the three events, and not a revise or a
 * Send/Post answer (those stay legacy). Interactive chat and every other event are never eligible.
 * @example
 * ```ts
 * import { eligible } from './session-route.ts'
 * const cfg = { mode: 'fresh', shadow: true, bots: ['Planner'], runTtlMs: 1 }
 * assert.equal(eligible({ event: 'decision.answered', decision_id: 'p-1' }, 'Planner', cfg), true)
 * assert.equal(eligible({ event: 'decision.answered', decision_id: 'p-1', action: 'revise' }, 'Planner', cfg), false)
 * assert.equal(eligible({ event: 'bot.rewake', item_key: 'x' }, 'Engineer', cfg), false)
 * assert.equal(eligible({ event: 'item.message' }, 'Planner', cfg), false)
 * ```
 */
export function eligible(p: Json, bot: string | null | undefined, cfg: RoutingConfig): boolean {
  if (!bot || !p || typeof p !== 'object' || !cfg.bots.some((b) => b.toLowerCase() === bot.toLowerCase())) return false;
  if (!ROUTED_EVENTS.has(String(p.event))) return false;
  if (p.event === 'decision.answered' && (isRevise(p) || p.action === 'send' || p.action === 'revise' || typeof p.decision_id !== 'string' || !p.decision_id)) return false;
  if (p.event !== 'decision.answered' && (typeof p.item_key !== 'string' || !p.item_key)) return false;
  return true;
}

/**
 * The one instruction line a fresh-routed payload carries. This run already is the fresh, item-scoped session the bot rules ask for, so it
 * does the work itself: cost audit Dec 29 2026, every Planner routed run (8618, and the ROWS-6704 runs) started a second fresh subagent
 * from its brief and waited for it (8619: $9.80, 164 steps, 10 help lookups, against $2.05 for the run), a second cold start for one event.
 * @example
 * ```ts
 * import { sessionInstruction } from './session-route.ts'
 * assert.match(sessionInstruction('decision:planner-a', 'Planner'), /ab handoff planner-a --bot Planner/)
 * assert.match(sessionInstruction('decision:planner-a', 'Planner'), /This run is already the fresh session for this item: do the work here; do not start another subagent for it\./)
 * ```
 */
export function sessionInstruction(workItem: string, role: string): string {
  return `Session routing: do this one event from context_packet in this run, for ${workItem} only. This run is already the fresh session for this item: do the work here; do not start another subagent for it. Do not WakeParent for it. When done, leave \`ab handoff ${itemArgOf(workItem)} --bot ${/^[\w-]+$/.test(role) ? role : JSON.stringify(role)}\`. Fetch more (ab brief / ab context) only as needed.`;
}

export type RouteDeps = {
  env?: Record<string, string | undefined>;
  now?: () => Date;
  agentNames?: () => Map<string, string>;
  /** Run fn on telemetry.db (read-only use); default: the shared connection (src/telemetry.ts withTelemetryDb). */
  withTelemetry?: <T>(fn: (tdb: DatabaseSync) => T) => T | undefined;
  skillVersion?: (id: string) => string;
  emit?: typeof emit;
  log?: (line: string) => void;
};

type Outcome = { route: 'fresh' | 'legacy' | 'shadow'; reason: string; workItem: string | null; session: TaskSession | null; ctx: ContextMeasure | null; main: ContextMeasure | null; rotation: RotationDecision | null; packet: Packet | null; skills: string[]; checkpointFailed?: string[]; runJob?: string };

export type WakeRef = { delivery_kind: string; event_id: string; ask_ids: string[]; item_key: string | null; decision_id: string | null; reminder: number | null; of: number | null };

/**
 * The identifiers a session.route row shares with the wake it rode on, so it joins to the delivery and (by bot and time, docs/telemetry.md)
 * the turn and its provider cost: the webhook telemetry kind written at the same POST (`forward.decision.answered` / `deliver.<event>`), the
 * event id the run job uses, the ask ids (ui_ask_delivered / ask_rewakes), item key, card id and reminder number. Ids only, never text.
 * @example
 * ```ts
 * import { wakeRefOf } from './session-route.ts'
 * assert.deepEqual(wakeRefOf({ event: 'decision.answered', decision_id: 'p-1', custom_text: 'secret words' }),
 *   { delivery_kind: 'forward.decision.answered', event_id: 'p-1:answer', ask_ids: ['p-1:answer'], item_key: null, decision_id: 'p-1', reminder: null, of: null })
 * const r = wakeRefOf({ event: 'ask.rewake', item_key: 'decision:p-1', reminder: 1, of: 2, asks: [{ id: 'p-1:answer', text: 'words' }] })
 * assert.deepEqual([r.delivery_kind, r.event_id, r.ask_ids, r.reminder], ['deliver.ask.rewake', 'ask.rewake:decision:p-1:1', ['p-1:answer'], 1])
 * ```
 */
export function wakeRefOf(p: Json): WakeRef {
  const ev = String(p?.event);
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const int = (v: unknown) => (Number.isInteger(v) ? (v as number) : null);
  const askIds = ev === 'decision.answered' ? (str(p.decision_id) ? [p.decision_id + ':answer'] : [])
    : Array.isArray(p.asks) ? p.asks.map((a: Json) => str(a?.id)).filter((x: string | null): x is string => !!x).sort() : [];
  return { delivery_kind: (ev === 'decision.answered' ? 'forward.' : 'deliver.') + ev, event_id: eventIdOf(p), ask_ids: askIds, item_key: str(p.item_key), decision_id: str(p.decision_id), reminder: int(p.reminder), of: int(p.of) };
}

/** Telemetry meta keeps flat values only (src/telemetry.ts cleanMeta drops nested objects), so the wake ref goes in as wake_<field>. */
const wakeMeta = (w: WakeRef): Json => Object.fromEntries(Object.entries(w).filter(([k]) => k !== 'event_id').map(([k, v]) => ['wake_' + k, v]));

/**
 * Route one outgoing payload (see the top of this file). Returns the payload itself (legacy, shadow, any failure) or a new object with the
 * session fields added (fresh). Never throws.
 * @no-example writes the session registry and telemetry and reads the board; covered by test/session-routing.test.ts
 */
export function routeSession(db: DatabaseSync, payload: Json, bot: string | null | undefined, deps: RouteDeps = {}): Json {
  let cfg: RoutingConfig;
  try {
    cfg = routingConfig(deps.env ?? process.env);
    if (cfg.mode === 'off' && !cfg.shadow) return payload;
    if (!eligible(payload, bot, cfg)) return payload;
  } catch { return payload; }
  const role = String(bot);
  const mode = cfg.mode === 'fresh' ? 'enforced' : 'shadow';
  let now = new Date();
  try {
    now = (deps.now ?? (() => new Date()))();
    const o = cfg.mode === 'fresh' ? enforce(db, payload, role, cfg, now, deps) : shadow(db, payload, role, now, deps);
    record(deps, mode, role, payload, now, o);
    if (o.route !== 'fresh' || !o.packet || !o.session || !o.workItem) return payload;
    return { ...payload, session_route: 'fresh', session: { scope: o.session.scope, generation: o.session.generation }, context_packet: o.packet.text, session_instruction: sessionInstruction(o.workItem, role) };
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200);
    try { (deps.log ?? console.error)(`session-route: ${mode} failed for ${role} ${String(payload.event)}; sent legacy: ${msg}`); } catch { /* ignore */ }
    try {
      const w = wakeRefOf(payload);
      (deps.emit ?? emit)({ source: 'wake', kind: 'session.route', outcome: 'error', bot: role, occurred_at: now.toISOString(), trigger: String(payload.event),
        meta: { mode, policy_version: SESSION_POLICY_VERSION, event: String(payload.event), event_id: w.event_id, ...wakeMeta(w), error: (e as Error)?.name ?? 'Error' } });
    } catch { /* ignore */ }
    return payload;
  }
}

/** Telemetry for one routing decision: sizes, states and reasons only (never packet text, prompts or secrets). */
function record(deps: RouteDeps, mode: string, role: string, p: Json, now: Date, o: Outcome): void {
  const ctx = mode === 'shadow' ? o.main : o.ctx;
  const w = wakeRefOf(p);
  (deps.emit ?? emit)({
    source: 'wake', kind: 'session.route', outcome: o.route, bot: role, occurred_at: now.toISOString(),
    // correlation_id = the work item, as for other work-item rows (docs/telemetry.md), so the item's timeline includes its routing.
    correlation_id: o.workItem ?? undefined, trigger: String(p.event),
    meta: {
      mode, policy_version: SESSION_POLICY_VERSION, event: String(p.event), event_id: w.event_id, run_job: o.runJob ?? null, session_id: o.session?.id ?? null,
      runtime_session_id: o.session?.runtime_session_id ?? null, ...wakeMeta(w),
      work_item: o.workItem, reason: o.reason, scope: o.session?.scope ?? null, generation: o.session?.generation ?? null,
      rotation_reason: o.rotation?.reason ?? null, rotation_action: o.rotation?.action ?? null, context_state: ctx?.state ?? null, main_context_state: o.main?.state ?? null,
      skill_versions: o.skills, packet_cut: o.packet?.cut ?? [], packet_sha: o.packet?.sha ?? null, state_version: o.packet?.state_version ?? null,
      checkpoint_missing: o.checkpointFailed ?? null,
    },
    metrics: {
      context_tokens: ctx?.tokens ?? null, context_age_ms: ctx?.age_ms ?? null, main_context_tokens: o.main?.tokens ?? null, main_context_age_ms: o.main?.age_ms ?? null,
      packet_bytes: o.packet?.bytes ?? null, packet_est_tokens: o.packet?.est_tokens ?? null,
    },
  });
}

/** The card and canonical work item a payload is about. */
function itemOf(db: DatabaseSync, p: Json): { board: Json; card: Json | null; workItem: string | null; key: string } {
  const board = boardDoc(db);
  const key = p.event === 'decision.answered' ? 'decision:' + p.decision_id : String(p.item_key);
  const cardId = /^decision:(.+)$/.exec(key)?.[1];
  const card = cardId ? findCard(db, board, cardId) : null;
  return { board, card, workItem: canonicalWorkItem(key, card), key };
}

const measure = (deps: RouteDeps, f: (tdb: DatabaseSync) => ContextMeasure, fallback: ContextMeasure): ContextMeasure =>
  (deps.withTelemetry ?? withTelemetryDb)(f) ?? fallback;
const UNKNOWN: ContextMeasure = { tokens: null, measured_at: null, age_ms: null, state: 'unknown', conversation_id: null };

function mainContext(deps: RouteDeps, role: string, now: Date): ContextMeasure {
  const names = (deps.agentNames ?? defaultAgentNames)();
  const staleMs = contextStaleMs(deps.env ?? process.env);
  return measure(deps, (tdb) => botMainContext(tdb, role, names, { now, staleMs }), UNKNOWN);
}

function packetFor(p: Json, o: { role: string; workItem: string; facts: ReturnType<typeof itemFacts>; card: Json | null; session: TaskSession | null; checkpoint: Checkpoint | null; deps: RouteDeps }): Packet {
  const input = packetInputOf(p, { role: o.role, workItem: o.workItem, facts: o.facts, card: o.card, session: o.session ? { scope: o.session.scope, generation: o.session.generation } : null,
    activeJobs: (o.session?.active_jobs ?? []).filter((j) => !j.startsWith('run:')), checkpoint: o.checkpoint, skillVersion: o.deps.skillVersion, secrets: knownSecrets(o.deps.env ?? process.env) });
  return buildPacket(input, packetMaxBytes(o.deps.env ?? process.env));
}

/** Shadow: measure, size the packet, note the rotation reason and the registry shadow row; change nothing that is sent. */
function shadow(db: DatabaseSync, p: Json, role: string, now: Date, deps: RouteDeps): Outcome {
  const { board, card, workItem } = itemOf(db, p);
  const main = mainContext(deps, role, now);
  if (!workItem) return { route: 'shadow', reason: 'no_work_item', workItem: null, session: null, ctx: null, main, rotation: null, packet: null, skills: [] };
  const facts = itemFacts(db, workItem, role, board, now);
  // What the policy says about carrying this event in the bot's main conversation, as it stands.
  const rotation = decideRotation({ context: main, toolCallInFlight: false, implementationInProgress: false, atSafeCheckpoint: true }, rotationThresholds(deps.env ?? process.env));
  observeShadow(db, { role, workItem, at: now.toISOString(), context: { tokens: main.tokens, measured_at: main.measured_at, state: main.state } });
  const packet = packetFor(p, { role, workItem, facts, card, session: null, checkpoint: null, deps });
  return { route: 'shadow', reason: 'shadow', workItem, session: null, ctx: null, main, rotation, packet, skills: skillsOf(packet) };
}

const skillsOf = (pk: Packet | null): string[] => /SKILLS \(load these, at these versions\): (.*)/.exec(pk?.text ?? '')?.[1].split(', ').filter((s) => s !== 'none') ?? [];

/** Close the session's open runs that ended: a handoff by the role on the item since the run began, or the run TTL passed. */
function reconcileRuns(db: DatabaseSync, s: TaskSession, keys: string[], at: Date, ttlMs: number): void {
  const runs = db.prepare("SELECT job_id, added_at FROM task_session_jobs WHERE session_id = ? AND done_at IS NULL AND job_id LIKE 'run:%'").all(s.id) as { job_id: string; added_at: string }[];
  for (const r of runs) {
    const handed = db.prepare(`SELECT 1 FROM handoff_notes WHERE lower(bot) = lower(?) AND at >= ? AND item IN (${keys.map(() => '?').join(', ')}) LIMIT 1`).get(s.role, r.added_at, ...keys);
    if (handed || at.getTime() - Date.parse(r.added_at) > ttlMs) completeJob(db, r.job_id, at.toISOString());
  }
}

/** Fresh mode: claim, reconcile, maybe rotate, build the packet, open the run. Every "legacy" return sends the payload unchanged. */
function enforce(db: DatabaseSync, p: Json, role: string, cfg: RoutingConfig, now: Date, deps: RouteDeps): Outcome {
  ensureSessionRegistry(db);
  const at = now.toISOString();
  const { board, card, workItem } = itemOf(db, p);
  const main = mainContext(deps, role, now);
  const base = { ctx: null, main, rotation: null, packet: null, skills: [] as string[] };
  if (!workItem) return { route: 'legacy', reason: 'no_work_item', workItem: null, session: null, ...base };
  const keys = [...new Set([workItem, ...(card ? ['decision:' + card.id] : [])])];
  const existing = activeSession(db, role, workItem);
  if (existing) reconcileRuns(db, existing, keys, now, cfg.runTtlMs);
  let session = claimSession(db, { role, workItem, at }).session;
  if (session.active_jobs.some((j) => j.startsWith('run:'))) return { route: 'legacy', reason: 'active_claim', workItem, session, ...base };
  const facts = itemFacts(db, workItem, role, board, now);
  // Rotation between runs: the session's own runtime conversation, measured.
  const ctx = measure(deps, (tdb) => conversationContext(tdb, session.runtime_session_id, { now, staleMs: contextStaleMs(deps.env ?? process.env) }), { ...UNKNOWN, conversation_id: session.runtime_session_id });
  setSessionContext(db, session.id, { tokens: ctx.tokens, measured_at: ctx.measured_at, state: ctx.state });
  const handedOff = !!db.prepare(`SELECT 1 FROM handoff_notes WHERE lower(bot) = lower(?) AND at >= ? AND item IN (${keys.map(() => '?').join(', ')}) LIMIT 1`).get(role, session.created_at, ...keys);
  const implementing = (facts?.ledger ?? []).some((w) => w.state === 'working' && String(w.owner ?? '').toLowerCase() === role.toLowerCase());
  const rotation = decideRotation({ context: ctx, toolCallInFlight: session.active_jobs.length > 0, implementationInProgress: implementing, atSafeCheckpoint: handedOff }, rotationThresholds(deps.env ?? process.env));
  let checkpoint: Checkpoint | null = null;
  if (rotation.action === 'rotate') {
    checkpoint = buildCheckpoint(facts, session);
    const sw = switchOwnership(db, session, checkpoint, { at, reason: 'rotate:' + rotation.reason });
    // A failed checkpoint keeps the original session and this event goes out legacy (escalated once inside switchOwnership).
    if (!sw.ok) return { route: 'legacy', reason: 'checkpoint_failed', workItem, session, ...base, ctx, rotation, checkpointFailed: sw.missing };
    session = sw.session;
  }
  const packet = packetFor(p, { role, workItem, facts, card, session, checkpoint, deps });
  const runJob = 'run:' + eventIdOf(p) + ':' + at;
  attachJob(db, session.id, runJob, at);
  touchSession(db, session.id, { at });
  return { route: 'fresh', reason: rotation.action === 'rotate' ? 'rotated' : 'routed', workItem, session, ctx, main, rotation, packet, skills: skillsOf(packet), runJob };
}

/**
 * `ab handoff` reports the run's runtime conversation id (CURSOR_CONVERSATION_ID) onto the role's active session for the item, so the
 * rotation policy can measure that conversation. Only touches an existing active session; a no-op otherwise. Never throws.
 * Each touched session also gets one telemetry row (kind `session.run_linked`): session id, scope, generation, its run jobs, and the run's
 * conversation id in `session_id` (joins provider_usage_events.conversation_id, so the routed run's steps and cost) and turn id
 * (CURSOR_REQUEST_ID) in `invocation_id`. Ids only.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { claimSession, sessionById } from './session-registry.ts'
 * import { noteHandoffRun } from './session-route.ts'
 * const db = new DatabaseSync(':memory:')
 * const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:a', at: '2026-12-25T10:00:00.000Z' })
 * const rows = []
 * noteHandoffRun(db, { role: 'Planner', items: ['decision:a'], runtimeSessionId: 'conv-9', at: '2026-12-25T10:10:00.000Z', turnId: 'req-1', emit: (e) => (rows.push(e), true) })
 * assert.equal(sessionById(db, session.id)?.runtime_session_id, 'conv-9')
 * assert.deepEqual([rows[0].kind, rows[0].session_id, rows[0].invocation_id, rows[0].meta.generation], ['session.run_linked', 'conv-9', 'req-1', 1])
 * ```
 */
export function noteHandoffRun(db: DatabaseSync, h: { role: string; items: string[]; runtimeSessionId: string | null; at: string; turnId?: string | null; emit?: typeof emit }): void {
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_sessions'").get();
    if (!has) return;
    const seen = new Set<number>();
    for (const item of [...new Set(h.items.filter(Boolean))]) {
      const s = activeSession(db, h.role, item);
      if (!s || seen.has(s.id)) continue;
      seen.add(s.id);
      touchSession(db, s.id, { at: h.at, runtimeSessionId: h.runtimeSessionId });
      try {
        const turn = h.turnId === undefined ? process.env.CURSOR_REQUEST_ID?.trim() || null : h.turnId;
        (h.emit ?? emit)({ source: 'wake', kind: 'session.run_linked', outcome: h.runtimeSessionId ? 'linked' : 'no_conversation_id', bot: h.role, occurred_at: h.at,
          correlation_id: s.work_item, session_id: h.runtimeSessionId ?? undefined, invocation_id: turn ?? undefined,
          meta: { policy_version: SESSION_POLICY_VERSION, session_id: s.id, scope: s.scope, generation: s.generation, work_item: s.work_item, run_jobs: s.active_jobs.filter((j) => j.startsWith('run:')) } });
      } catch { /* telemetry never breaks a handoff */ }
    }
  } catch { /* the registry is optional */ }
}
