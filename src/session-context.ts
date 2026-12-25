import type { DatabaseSync } from 'node:sqlite';
import type { ContextState } from './session-registry.ts';

// How big a conversation's context is right now (Workstream B, docs/session-routing.md), from telemetry provider_usage_events: one row per
// model step, so the newest step's prompt (input + cache read + cache write) IS the context the next step re-reads. Never a sum over steps
// (that is spend, not context). Two rows stamped the same newest second are one step reported twice or two parallel calls: the larger counts.
// A bot's main conversation id is its agent UUID (the profile directory name; turn-attribution.ts sessionKind uses the same map).

export type ContextMeasure = { tokens: number | null; measured_at: string | null; age_ms: number | null; state: ContextState; conversation_id: string | null };

/** Default age after which a measurement is stale: provider usage rows arrive by polling, so a recent step can be missing. */
export const DEFAULT_CONTEXT_STALE_MS = 60 * 60_000;

/**
 * The stale age from AB_SESSION_CONTEXT_STALE_MIN (minutes), else DEFAULT_CONTEXT_STALE_MS.
 * @example
 * ```ts
 * import { contextStaleMs, DEFAULT_CONTEXT_STALE_MS } from './session-context.ts'
 * assert.deepEqual([contextStaleMs({ AB_SESSION_CONTEXT_STALE_MIN: '15' }), contextStaleMs({ AB_SESSION_CONTEXT_STALE_MIN: 'x' }), contextStaleMs({})], [900000, DEFAULT_CONTEXT_STALE_MS, DEFAULT_CONTEXT_STALE_MS])
 * ```
 */
export function contextStaleMs(env: Record<string, string | undefined> = process.env): number {
  const m = Number(env.AB_SESSION_CONTEXT_STALE_MIN?.trim());
  return Number.isFinite(m) && m > 0 ? Math.round(m * 60_000) : DEFAULT_CONTEXT_STALE_MS;
}

/**
 * The bot's main conversation id: the agent UUID whose profile name is the bot (case-insensitive), or null.
 * @example
 * ```ts
 * import { mainConversationId } from './session-context.ts'
 * const names = new Map([['1814d0ca-75e4-437a-82ec-7ca392aa207c', 'Engineer'], ['0b3c6a51-0000-4000-8000-000000000001', 'Planner']])
 * assert.deepEqual([mainConversationId('planner', names), mainConversationId('QA', names)], ['0b3c6a51-0000-4000-8000-000000000001', null])
 * ```
 */
export function mainConversationId(bot: string, agentNames: Map<string, string>): string | null {
  const want = bot.toLowerCase();
  for (const [id, name] of [...agentNames.entries()].sort(([a], [b]) => a.localeCompare(b))) if (name.toLowerCase() === want) return id;
  return null;
}

/**
 * The context of one conversation: its newest step's input + cache_read + cache_write tokens (peak among rows at that newest timestamp),
 * labelled measured, stale (older than staleMs) or unknown (no rows, no id, or the table is missing).
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { conversationContext } from './session-context.ts'
 * const t = new DatabaseSync(':memory:')
 * t.exec('CREATE TABLE provider_usage_events (conversation_id TEXT, occurred_at TEXT, input_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER)')
 * const ins = t.prepare('INSERT INTO provider_usage_events VALUES (?, ?, ?, ?, ?)')
 * ins.run('c1', '2026-12-25T10:00:00.000Z', 1000, 50000, 2000)
 * ins.run('c1', '2026-12-25T10:01:00.000Z', 500, 60000, 1000)
 * const now = new Date('2026-12-25T10:05:00.000Z')
 * assert.deepEqual(conversationContext(t, 'c1', { now }), { tokens: 61500, measured_at: '2026-12-25T10:01:00.000Z', age_ms: 240000, state: 'measured', conversation_id: 'c1' })
 * assert.equal(conversationContext(t, 'c1', { now, staleMs: 60000 }).state, 'stale')
 * assert.equal(conversationContext(t, 'nope', { now }).state, 'unknown')
 * ```
 */
export function conversationContext(tdb: DatabaseSync | null | undefined, conversationId: string | null, o: { now: Date; staleMs?: number }): ContextMeasure {
  const unknown: ContextMeasure = { tokens: null, measured_at: null, age_ms: null, state: 'unknown', conversation_id: conversationId };
  if (!tdb || !conversationId) return unknown;
  let row: { at: string | null; tokens: number | null } | undefined;
  try {
    row = tdb.prepare(`SELECT occurred_at AS at, max(coalesce(input_tokens, 0) + coalesce(cache_read_tokens, 0) + coalesce(cache_write_tokens, 0)) AS tokens
      FROM provider_usage_events WHERE conversation_id = ?1 AND occurred_at = (SELECT max(occurred_at) FROM provider_usage_events WHERE conversation_id = ?1)`)
      .get(conversationId) as typeof row;
  } catch {
    return unknown;
  }
  if (!row?.at || row.tokens == null) return unknown;
  const at = Date.parse(row.at);
  if (!Number.isFinite(at)) return unknown;
  const age = Math.max(0, o.now.getTime() - at);
  return { tokens: Number(row.tokens), measured_at: row.at, age_ms: age, state: age > (o.staleMs ?? DEFAULT_CONTEXT_STALE_MS) ? 'stale' : 'measured', conversation_id: conversationId };
}

/**
 * The context of a bot's main conversation (its agent UUID); unknown when the bot has no known agent id.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { botMainContext } from './session-context.ts'
 * const t = new DatabaseSync(':memory:')
 * t.exec('CREATE TABLE provider_usage_events (conversation_id TEXT, occurred_at TEXT, input_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER)')
 * t.prepare('INSERT INTO provider_usage_events VALUES (?, ?, ?, ?, ?)').run('a-1', '2026-12-25T10:00:00.000Z', 100, 120000, 0)
 * const names = new Map([['a-1', 'Planner']])
 * assert.equal(botMainContext(t, 'Planner', names, { now: new Date('2026-12-25T10:01:00.000Z') }).tokens, 120100)
 * assert.equal(botMainContext(t, 'QA', names, { now: new Date('2026-12-25T10:01:00.000Z') }).state, 'unknown')
 * ```
 */
export function botMainContext(tdb: DatabaseSync | null | undefined, bot: string, agentNames: Map<string, string>, o: { now: Date; staleMs?: number }): ContextMeasure {
  return conversationContext(tdb, mainConversationId(bot, agentNames), o);
}
