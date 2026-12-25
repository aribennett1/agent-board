import type { ContextState } from './session-registry.ts';

// Rotation policy (Workstream B5, docs/session-routing.md): when a task session's context is big enough that a fresh generation started from
// a checkpoint is cheaper than carrying on. Pure: the same facts give the same decision. Thresholds are prompt tokens of the newest step
// (src/session-context.ts). Rules, in order:
//   1. unknown context: stay (never rotate blind). stale context: stay, reason says stale (re-measure first).
//   2. under soft: stay.
//   3. a tool call in flight: defer (rotating now loses its result), soft or urgent alike.
//   4. a documented exception (ROTATION_EXCEPTIONS) and under urgent: stay; the exception only lifts the soft threshold.
//   5. soft..urgent: defer while implementation is in progress or there is no safe checkpoint; else rotate.
//   6. urgent and over: rotate at the next safe checkpoint even mid-implementation; with no safe checkpoint, defer (urgent_waiting_checkpoint).

export const DEFAULT_SOFT_TOKENS = 75_000;
export const DEFAULT_URGENT_TOKENS = 150_000;

/**
 * Work where a big context is the point, so the soft threshold does not apply (urgent still does):
 * - large_investigation: one question answered by reading a large log, diff or data set end to end; splitting it re-reads the same input.
 * - multi_item_plan: a plan that has to hold several related tickets at once to keep them consistent.
 */
export const ROTATION_EXCEPTIONS = ['large_investigation', 'multi_item_plan'] as const;
export type RotationException = (typeof ROTATION_EXCEPTIONS)[number];

export type Thresholds = { soft: number; urgent: number };
export type RotationFacts = {
  context: { tokens: number | null; state: ContextState };
  toolCallInFlight: boolean;
  implementationInProgress: boolean;
  atSafeCheckpoint: boolean;
  exception?: RotationException | null;
};
export type RotationDecision = { action: 'stay' | 'defer' | 'rotate'; reason: string; urgent: boolean };

/**
 * Thresholds from AB_SESSION_SOFT_TOKENS / AB_SESSION_URGENT_TOKENS; a bad or inverted pair falls back to the defaults.
 * @example
 * ```ts
 * import { rotationThresholds } from './session-rotation.ts'
 * assert.deepEqual(rotationThresholds({}), { soft: 75000, urgent: 150000 })
 * assert.deepEqual(rotationThresholds({ AB_SESSION_SOFT_TOKENS: '50000', AB_SESSION_URGENT_TOKENS: '100000' }), { soft: 50000, urgent: 100000 })
 * assert.deepEqual(rotationThresholds({ AB_SESSION_SOFT_TOKENS: '200000' }), { soft: 75000, urgent: 150000 })
 * ```
 */
export function rotationThresholds(env: Record<string, string | undefined> = process.env): Thresholds {
  const num = (v: string | undefined, d: number) => { const n = Number(v?.trim()); return v?.trim() && Number.isFinite(n) && n > 0 ? Math.round(n) : d; };
  const soft = num(env.AB_SESSION_SOFT_TOKENS, DEFAULT_SOFT_TOKENS), urgent = num(env.AB_SESSION_URGENT_TOKENS, DEFAULT_URGENT_TOKENS);
  return soft < urgent ? { soft, urgent } : { soft: DEFAULT_SOFT_TOKENS, urgent: DEFAULT_URGENT_TOKENS };
}

/**
 * Decide whether to rotate (see the rules at the top of this file).
 * @example
 * ```ts
 * import { decideRotation } from './session-rotation.ts'
 * const base = { toolCallInFlight: false, implementationInProgress: false, atSafeCheckpoint: true }
 * assert.deepEqual(decideRotation({ ...base, context: { tokens: 80000, state: 'measured' } }), { action: 'rotate', reason: 'over_soft', urgent: false })
 * assert.deepEqual(decideRotation({ ...base, context: { tokens: null, state: 'unknown' } }), { action: 'stay', reason: 'context_unknown', urgent: false })
 * assert.equal(decideRotation({ ...base, implementationInProgress: true, context: { tokens: 160000, state: 'measured' } }).action, 'rotate')
 * ```
 */
export function decideRotation(f: RotationFacts, t: Thresholds = { soft: DEFAULT_SOFT_TOKENS, urgent: DEFAULT_URGENT_TOKENS }): RotationDecision {
  const { tokens, state } = f.context;
  if (state === 'unknown' || tokens == null) return { action: 'stay', reason: 'context_unknown', urgent: false };
  const urgent = tokens >= t.urgent;
  if (state === 'stale') return { action: 'stay', reason: urgent ? 'context_stale_over_urgent' : 'context_stale', urgent };
  if (tokens < t.soft) return { action: 'stay', reason: 'under_soft', urgent: false };
  if (f.toolCallInFlight) return { action: 'defer', reason: 'tool_call_in_flight', urgent };
  if (!urgent && f.exception && (ROTATION_EXCEPTIONS as readonly string[]).includes(f.exception)) return { action: 'stay', reason: 'exception:' + f.exception, urgent: false };
  if (urgent) return f.atSafeCheckpoint ? { action: 'rotate', reason: 'over_urgent', urgent } : { action: 'defer', reason: 'urgent_waiting_checkpoint', urgent };
  if (f.implementationInProgress) return { action: 'defer', reason: 'implementation_in_progress', urgent };
  if (!f.atSafeCheckpoint) return { action: 'defer', reason: 'no_safe_checkpoint', urgent };
  return { action: 'rotate', reason: 'over_soft', urgent };
}
