// Main-session context guardrail (cost audit Dec 29 2026, proposal 1). On Dec 23-25 the bots' main conversations ran at a mean 400K-token
// prompt (peak 910K) and cost $427.57 more than the same steps at the later 167K; nothing on the board noticed. This reads the provider
// steps the collector already stores, deterministically, and:
//   - records a compaction (context.compaction) when a main conversation's prompt drops by more than half between consecutive steps;
//   - alerts (context.alert) once when a main conversation's prompt reaches CONTEXT_ALERT_TOKENS, and again only for each further
//     CONTEXT_GROWTH_STEP of growth; a compaction re-arms it. So a conversation sitting at 320K reports once, not every hour.
// The report is an activity-log line (`ab notify` with no question: never a notification card, never a wake). No AI is involved.
import { type DatabaseSync } from 'node:sqlite';

export const CONTEXT_ALERT_TOKENS = 300_000;
export const CONTEXT_GROWTH_STEP = 150_000;
/** A prompt this fraction of the previous step's or smaller is a compaction (runtime summarization or reset). */
export const COMPACTION_RATIO = 0.5;

export type GuardStep = { conv: string; at: string; tokens: number };
export type GuardConv = { level: number; prev: number; prev_at: string; peak: number };
export type GuardState = Record<string, GuardConv>;
export type ContextAlert = { conv: string; bot: string; at: string; tokens: number; level: number; kind: 'over_threshold' | 'growth'; threshold: number; next: number };
export type Compaction = { conv: string; bot: string; at: string; from: number; to: number };

/**
 * Alert level of a prompt size: 0 under CONTEXT_ALERT_TOKENS, 1 at it, plus one per further CONTEXT_GROWTH_STEP.
 *
 * @example
 * ```ts
 * import { alertLevel } from './context-guard.ts'
 * assert.deepEqual([alertLevel(299_999), alertLevel(300_000), alertLevel(449_999), alertLevel(450_000), alertLevel(910_000)], [0, 1, 1, 2, 5])
 * ```
 */
export function alertLevel(tokens: number): number {
  return tokens < CONTEXT_ALERT_TOKENS ? 0 : 1 + Math.floor((tokens - CONTEXT_ALERT_TOKENS) / CONTEXT_GROWTH_STEP);
}

/**
 * Fold new main-session steps (any order; sorted here by time) into the per-conversation state. Returns the new state, the alerts to report
 * (at most one per conversation per pass: the highest new level) and the compactions seen. Steps of conversations not in `names` (subagents,
 * other runs) are ignored. A step older than the conversation's last seen step (a late provider row) never counts as a compaction.
 *
 * @example
 * ```ts
 * import { contextGuard } from './context-guard.ts'
 * const names = new Map([['m1', 'Engineer']])
 * const s = (at: string, tokens: number) => ({ conv: 'm1', at, tokens })
 * const a = contextGuard([s('2026-12-23T10:00:00Z', 250_000), s('2026-12-23T10:01:00Z', 310_000), s('2026-12-23T10:02:00Z', 330_000)], {}, names)
 * assert.deepEqual(a.alerts.map((x) => [x.kind, x.tokens, x.next]), [['over_threshold', 310_000, 450_000]])
 * const b = contextGuard([s('2026-12-23T11:00:00Z', 340_000)], a.state, names)
 * assert.equal(b.alerts.length, 0, 'still level 1: no repeat')
 * const c = contextGuard([s('2026-12-23T12:00:00Z', 460_000), s('2026-12-23T12:01:00Z', 70_000), s('2026-12-23T12:30:00Z', 305_000)], b.state, names)
 * assert.deepEqual(c.alerts.map((x) => [x.kind, x.level, x.tokens]), [['growth', 2, 460_000]])
 * assert.deepEqual(c.compactions.map((x) => [x.from, x.to]), [[460_000, 70_000]])
 * assert.equal(c.state.m1.level, 1, 'the compaction re-armed it, and 305K is level 1 again, reported next pass at the earliest')
 * ```
 */
export function contextGuard(steps: GuardStep[], state: GuardState, names: Map<string, string>): { state: GuardState; alerts: ContextAlert[]; compactions: Compaction[] } {
  const next: GuardState = JSON.parse(JSON.stringify(state ?? {}));
  const best = new Map<string, ContextAlert>();
  const compactions: Compaction[] = [];
  for (const st of [...steps].sort((a, b) => a.at.localeCompare(b.at) || a.conv.localeCompare(b.conv))) {
    const bot = names.get(st.conv);
    if (!bot || !Number.isFinite(st.tokens) || st.tokens <= 0) continue;
    const c = next[st.conv] ?? { level: 0, prev: 0, prev_at: '', peak: 0 };
    if (st.at < c.prev_at) continue; // a late row older than what was already folded in
    if (c.prev > 0 && st.tokens <= c.prev * COMPACTION_RATIO) {
      compactions.push({ conv: st.conv, bot, at: st.at, from: c.prev, to: st.tokens });
      c.level = 0;
      // A pending alert from before the compaction in this same pass is still reported: it happened.
    }
    const lvl = alertLevel(st.tokens);
    if (lvl > c.level) {
      const prev = best.get(st.conv);
      const alert: ContextAlert = { conv: st.conv, bot, at: st.at, tokens: st.tokens, level: lvl, kind: lvl === 1 ? 'over_threshold' : 'growth',
        threshold: CONTEXT_ALERT_TOKENS, next: CONTEXT_ALERT_TOKENS + lvl * CONTEXT_GROWTH_STEP };
      if (!prev || alert.level > prev.level) best.set(st.conv, alert);
      c.level = lvl;
    }
    c.prev = st.tokens;
    c.prev_at = st.at;
    c.peak = Math.max(c.peak, st.tokens);
    next[st.conv] = c;
  }
  return { state: next, alerts: [...best.values()].sort((a, b) => a.conv.localeCompare(b.conv)), compactions };
}

/**
 * The activity-log text for one alert: who, how big, when (ET), what it costs per step at the fitted cache-read price, and when it reports
 * next. Deterministic for the same alert.
 *
 * @example
 * ```ts
 * import { contextAlertText } from './context-guard.ts'
 * const t = contextAlertText({ conv: 'm1', bot: 'Engineer', at: '2026-12-23T20:10:00.000Z', tokens: 412_000, level: 1, kind: 'over_threshold', threshold: 300_000, next: 450_000 })
 * assert.equal(t, "Context guardrail: Engineer's main conversation reached 412K prompt tokens (step at Dec 23 3:10 PM ET; alert threshold 300K). Every step re-reads it, about 21 cents per step. Next report at 450K or after it compacts and grows back. No bot was woken for this. (This action was performed via scheduled script, not a bot.)")
 * ```
 */
export function contextAlertText(a: ContextAlert): string {
  const k = (n: number) => Math.round(n / 1000) + 'K';
  const when = new Date(a.at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(',', '') + ' ET';
  const cents = Math.round(a.tokens * 0.5e-4); // $0.50 per M cache-read tokens (fit_prices.py, Dec 29 2026)
  return `Context guardrail: ${a.bot}'s main conversation ${a.kind === 'growth' ? 'grew to' : 'reached'} ${k(a.tokens)} prompt tokens (step at ${when}; alert threshold ${k(a.threshold)}). ` +
    `Every step re-reads it, about ${cents} cents per step. Next report at ${k(a.next)} or after it compacts and grows back. No bot was woken for this. (This action was performed via scheduled script, not a bot.)`;
}

/**
 * New provider steps of the given main conversations, by ingestion time (`first_seen_at` after `cursor`, so late rows are still seen once),
 * with each step's prompt size (input + cache read + cache write; the larger of rows stamped the same instant). Also returns the newest
 * ingestion stamp read, the next cursor.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { newMainSteps } from './context-guard.ts'
 * const t = new DatabaseSync(':memory:')
 * t.exec('CREATE TABLE provider_usage_events (conversation_id TEXT, occurred_at TEXT, first_seen_at TEXT, input_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER)')
 * const ins = t.prepare('INSERT INTO provider_usage_events VALUES (?, ?, ?, ?, ?, ?)')
 * ins.run('m1', '2026-12-23T10:00:00Z', '2026-12-23T10:50:00Z', 1, 300000, 0); ins.run('sub', '2026-12-23T10:00:00Z', '2026-12-23T10:50:00Z', 1, 9, 0)
 * assert.deepEqual(newMainSteps(t, ['m1'], '2026-12-23T09:00:00Z'), { steps: [{ conv: 'm1', at: '2026-12-23T10:00:00Z', tokens: 300001 }], cursor: '2026-12-23T10:50:00Z' })
 * assert.deepEqual(newMainSteps(t, ['m1'], '2026-12-23T10:50:00Z'), { steps: [], cursor: '2026-12-23T10:50:00Z' })
 * ```
 */
export function newMainSteps(db: DatabaseSync, convs: string[], cursor: string): { steps: GuardStep[]; cursor: string } {
  if (!convs.length) return { steps: [], cursor };
  const rows = db.prepare(`SELECT conversation_id AS conv, occurred_at AS at, max(coalesce(input_tokens, 0) + coalesce(cache_read_tokens, 0) + coalesce(cache_write_tokens, 0)) AS tokens,
      max(first_seen_at) AS seen FROM provider_usage_events WHERE first_seen_at > ? AND conversation_id IN (${convs.map(() => '?').join(', ')}) AND occurred_at IS NOT NULL
      GROUP BY conversation_id, occurred_at ORDER BY occurred_at`).all(cursor, ...convs) as { conv: string; at: string; tokens: number; seen: string }[];
  let next = cursor;
  for (const r of rows) if (r.seen > next) next = r.seen;
  return { steps: rows.map((r) => ({ conv: r.conv, at: r.at, tokens: Number(r.tokens) })), cursor: next };
}
