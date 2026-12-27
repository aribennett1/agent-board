// Capability evidence for task-scoped sessions (docs/session-routing.md, bin/session-capability-check.mjs): does a webhook delivery start a
// NEW short conversation (a routine run with a fresh context) rather than continue the bot's long main chat? From recorded data only:
// deliveries (board.db wake_outbox acked rows, telemetry webhook events) and provider_usage_events steps. A delivery "starts a fresh run"
// when a conversation whose FIRST step lands within windowMs after it has a first-step prompt in [minTokens, maxTokens] and at most maxSteps
// steps. Conversations that are a bot's main agent id are never counted. Pure: same rows, same report.

export type Delivery = { at: string; bot: string | null; event: string | null; source: 'wake_outbox' | 'telemetry' };
export type Step = { conversation_id: string; occurred_at: string; input_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null };
export type CapabilityOpts = { windowMs: number; minTokens: number; maxTokens: number; maxSteps: number; mainIds?: Set<string> };
export type CapabilityReport = {
  deliveries: number;
  followed_by_fresh_run: number;
  ratio: number | null;
  by_bot: Record<string, { deliveries: number; followed: number }>;
  short_conversations: number;
  short_conversations_unmatched: number;
  /** One row per delivery that was followed by a fresh run: the run's conversation, its first-step prompt tokens and step count. */
  matches: { bot: string; event: string | null; delivery_at: string; conversation_id: string; first_step_at: string; first_step_tokens: number; steps: number }[];
  opts: { window_ms: number; min_tokens: number; max_tokens: number; max_steps: number };
};

export const DEFAULT_CAPABILITY_OPTS: CapabilityOpts = { windowMs: 20_000, minTokens: 24_000, maxTokens: 31_000, maxSteps: 8 };

const ms = (s: string) => Date.parse(s);

/**
 * Deliveries from two sources, de-duplicated: a telemetry row within 2 s of a wake_outbox row for the same bot (case-insensitive) is the same
 * delivery. Rows with an unparseable time are dropped; the result is sorted by time, then bot.
 * @example
 * ```ts
 * import { mergeDeliveries } from './session-capability.ts'
 * const a = [{ at: '2026-12-25T10:00:00.000Z', bot: 'Planner', event: null, source: 'wake_outbox' }]
 * const b = [{ at: '2026-12-25T10:00:01.000Z', bot: 'Planner', event: 'bot.rewake', source: 'telemetry' }, { at: '2026-12-25T11:00:00.000Z', bot: 'QA', event: 'pr.watch', source: 'telemetry' }]
 * assert.equal(mergeDeliveries(a, b).length, 2)
 * ```
 */
export function mergeDeliveries(outbox: Delivery[], telemetry: Delivery[]): Delivery[] {
  const out = [...outbox];
  for (const t of telemetry) {
    if (!outbox.some((o) => (o.bot ?? '').toLowerCase() === (t.bot ?? '').toLowerCase() && Math.abs(ms(o.at) - ms(t.at)) <= 2000)) out.push(t);
  }
  return out.filter((d) => Number.isFinite(ms(d.at))).sort((x, y) => ms(x.at) - ms(y.at) || String(x.bot).localeCompare(String(y.bot)));
}

/**
 * Report how many deliveries were followed within windowMs by a new short conversation (see the top of this file).
 * @example
 * ```ts
 * import { freshRunReport, DEFAULT_CAPABILITY_OPTS } from './session-capability.ts'
 * const deliveries = [{ at: '2026-12-25T10:00:00.000Z', bot: 'Planner', event: 'bot.rewake', source: 'telemetry' }, { at: '2026-12-25T11:00:00.000Z', bot: 'Planner', event: 'bot.rewake', source: 'telemetry' }]
 * const step = (c, at, cr) => ({ conversation_id: c, occurred_at: at, input_tokens: 1000, cache_read_tokens: cr, cache_write_tokens: 0 })
 * const steps = [step('fresh-1', '2026-12-25T10:00:08.000Z', 26000), step('fresh-1', '2026-12-25T10:00:20.000Z', 29000), step('main', '2026-12-25T11:00:05.000Z', 26000)]
 * const r = freshRunReport(deliveries, steps, { ...DEFAULT_CAPABILITY_OPTS, mainIds: new Set(['main']) })
 * assert.deepEqual([r.deliveries, r.followed_by_fresh_run, r.ratio, r.short_conversations], [2, 1, 0.5, 1])
 * assert.deepEqual(r.matches, [{ bot: 'Planner', event: 'bot.rewake', delivery_at: '2026-12-25T10:00:00.000Z', conversation_id: 'fresh-1', first_step_at: '2026-12-25T10:00:08.000Z', first_step_tokens: 27000, steps: 2 }])
 * ```
 */
export function freshRunReport(deliveries: Delivery[], steps: Step[], o: CapabilityOpts = DEFAULT_CAPABILITY_OPTS): CapabilityReport {
  const convs = new Map<string, Step[]>();
  for (const s of steps) {
    if (!s.conversation_id || !Number.isFinite(ms(s.occurred_at)) || o.mainIds?.has(s.conversation_id)) continue;
    convs.set(s.conversation_id, [...(convs.get(s.conversation_id) ?? []), s]);
  }
  const short: { id: string; first: number; first_at: string; tokens: number; steps: number }[] = [];
  for (const [id, xs] of [...convs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    xs.sort((a, b) => ms(a.occurred_at) - ms(b.occurred_at));
    const f = xs[0];
    const prompt = (f.input_tokens ?? 0) + (f.cache_read_tokens ?? 0) + (f.cache_write_tokens ?? 0);
    if (xs.length <= o.maxSteps && prompt >= o.minTokens && prompt <= o.maxTokens) short.push({ id, first: ms(f.occurred_at), first_at: f.occurred_at, tokens: prompt, steps: xs.length });
  }
  const used = new Set<string>();
  const by_bot: CapabilityReport['by_bot'] = {};
  let followed = 0;
  const matches: CapabilityReport['matches'] = [];
  for (const d of deliveries) {
    const t = ms(d.at);
    const bot = d.bot ?? 'unknown';
    by_bot[bot] ??= { deliveries: 0, followed: 0 };
    by_bot[bot].deliveries++;
    const hit = short.filter((c) => !used.has(c.id) && c.first >= t && c.first - t <= o.windowMs).sort((a, b) => a.first - b.first)[0];
    if (hit) {
      used.add(hit.id); followed++; by_bot[bot].followed++;
      matches.push({ bot, event: d.event, delivery_at: d.at, conversation_id: hit.id, first_step_at: hit.first_at, first_step_tokens: hit.tokens, steps: hit.steps });
    }
  }
  return {
    deliveries: deliveries.length, followed_by_fresh_run: followed, ratio: deliveries.length ? Math.round((followed / deliveries.length) * 1000) / 1000 : null,
    by_bot, short_conversations: short.length, short_conversations_unmatched: short.length - used.size, matches,
    opts: { window_ms: o.windowMs, min_tokens: o.minTokens, max_tokens: o.maxTokens, max_steps: o.maxSteps },
  };
}

/**
 * The probe body: a clearly labelled no-op a routine must not act on.
 * @example
 * ```ts
 * import { probePayload } from './session-capability.ts'
 * const p = probePayload('2026-12-25T10:00:00.000Z')
 * assert.deepEqual([p.event, p.noop, p.wake], ['session.capability_probe', true, 'fyi'])
 * ```
 */
export function probePayload(at: string): Record<string, unknown> {
  return {
    event: 'session.capability_probe', noop: true, wake: 'fyi', sent_at: at,
    instruction: 'NO-OP capability probe from bin/session-capability-check.mjs: do nothing, do not reply, do not write to the board. It only measures whether this webhook starts a fresh run.',
  };
}
