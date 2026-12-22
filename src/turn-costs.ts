// Per-turn token cost (docs/telemetry.md "Turn costs"). Deterministic, no AI, no network: it joins provider usage rows the
// collector already stored (provider_usage_events, one row per model step) to bot turns (bot_turns, one row per bot +
// CURSOR_REQUEST_ID, built from ab calls) and writes bot_turn_costs. Re-running a window replaces its rows (idempotent).
//
// The join: a step belongs to the session whose CURSOR_CONVERSATION_ID equals its provider conversation_id. Inside that
// session, the bot's ab calls (events source 'ab_cli') are ordered by time and each step goes to:
//   - the turn of the ab calls on both sides of it, when both are the same turn and less than GAP_MS apart;
//   - else the turn of the ab call just before it, when that call is at most TAIL_MS earlier (the turn's closing steps);
//   - else the turn of the ab call just after it, when that call is at most LEAD_MS later (steps before a turn's first ab call);
//   - else nothing: the step stays unassigned (a turn with no ab call at all, or a long silent stretch).
// GAP_MS keeps a reused run id (one CURSOR_REQUEST_ID seen over hours or days) from swallowing every step in between.
// When one run id carries ab calls for several bots in one session, its cost goes to one bot_turns row only: the session
// owner's (a bot's own conversation id, else the bot with the most ab calls in the session), else the row with the most
// calls. The other rows get 0 and shared_request = 1, so a step is never counted twice.
import type { DatabaseSync } from 'node:sqlite';

export const LEAD_MS = 10 * 60_000;
export const TAIL_MS = 2 * 60_000;
export const GAP_MS = 30 * 60_000;

type Call = { t: number; inv: string; bot: string };
type Step = { id: number; t: number; at: string; conv: string; model: string | null; input: number; output: number; cacheRead: number; cacheWrite: number; cents: number };
export type TurnCostSummary = { since: string; until: string; turns: number; costed_turns: number; steps: number; steps_assigned: number; session_cents: number; assigned_cents: number; all_cents: number };

const ms = (s: string) => Date.parse(s);
const iso = (n: number) => new Date(n).toISOString();

/** Which turn (run id) a step at time t belongs to, given the session's ab calls sorted by time; null when none. */
export function pickInvocation(calls: Call[], t: number): string | null {
  let lo = 0, hi = calls.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (calls[mid].t <= t) lo = mid + 1; else hi = mid; }
  const prev = lo > 0 ? calls[lo - 1] : undefined;
  const next = lo < calls.length ? calls[lo] : undefined;
  if (prev && next && prev.inv === next.inv && next.t - prev.t <= GAP_MS) return prev.inv;
  if (prev && t - prev.t <= TAIL_MS) return prev.inv;
  if (next && next.t - t <= LEAD_MS) return next.inv;
  return null;
}

/**
 * Recompute bot_turn_costs for turns that started in [since, until). Steps are read with a LEAD/TAIL margin so turns at the
 * window edges get their steps. agentNames maps a bot's own conversation id to its board name (profile.json), for ownership.
 */
export function computeTurnCosts(db: DatabaseSync, opts: { since: string; until: string; agentNames?: Map<string, string>; now?: () => number }): TurnCostSummary {
  const { since, until } = opts;
  const names = opts.agentNames ?? new Map<string, string>();
  const lo = iso(ms(since) - GAP_MS - LEAD_MS), hi = iso(ms(until) + GAP_MS + LEAD_MS);
  const turns = db.prepare('SELECT id, bot, session_id, invocation_id, calls FROM bot_turns WHERE started_at >= ? AND started_at < ? AND session_id IS NOT NULL')
    .all(since, until) as { id: number; bot: string; session_id: string; invocation_id: string; calls: number }[];
  const sessions = new Set(turns.map((t) => t.session_id));

  const callsBySession = new Map<string, Call[]>();
  const botCalls = new Map<string, Map<string, number>>();
  for (const r of db.prepare("SELECT session_id, invocation_id, bot, occurred_at FROM events WHERE source = 'ab_cli' AND occurred_at >= ? AND occurred_at < ? AND session_id IS NOT NULL AND invocation_id IS NOT NULL AND bot IS NOT NULL")
    .all(lo, hi) as { session_id: string; invocation_id: string; bot: string; occurred_at: string }[]) {
    if (!sessions.has(r.session_id)) continue;
    const list = callsBySession.get(r.session_id) ?? [];
    list.push({ t: ms(r.occurred_at), inv: r.invocation_id, bot: r.bot });
    callsBySession.set(r.session_id, list);
    const bc = botCalls.get(r.session_id) ?? new Map<string, number>();
    bc.set(r.bot, (bc.get(r.bot) ?? 0) + 1);
    botCalls.set(r.session_id, bc);
  }
  for (const l of callsBySession.values()) l.sort((a, b) => a.t - b.t);
  const owner = (session: string): string | null => {
    if (names.has(session)) return names.get(session)!;
    const bc = [...(botCalls.get(session) ?? new Map()).entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    return bc[0]?.[0] ?? null;
  };

  // The one bot_turns row per (session, run id) that carries the cost.
  const carrier = new Map<string, number>();
  const bySessInv = new Map<string, typeof turns>();
  for (const t of turns) { const k = `${t.session_id}\0${t.invocation_id}`; bySessInv.set(k, [...(bySessInv.get(k) ?? []), t]); }
  for (const [k, rows] of bySessInv) {
    const own = owner(rows[0].session_id);
    const pick = rows.find((r) => r.bot === own) ?? [...rows].sort((a, b) => b.calls - a.calls || a.id - b.id)[0];
    carrier.set(k, pick.id);
  }

  const steps = (db.prepare('SELECT id, occurred_at, conversation_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, charged_cents FROM provider_usage_events WHERE occurred_at >= ? AND occurred_at < ?')
    .all(lo, hi) as any[]).map((r): Step => ({ id: r.id, t: ms(r.occurred_at), at: r.occurred_at, conv: r.conversation_id ?? '', model: r.model ?? null, input: r.input_tokens ?? 0, output: r.output_tokens ?? 0, cacheRead: r.cache_read_tokens ?? 0, cacheWrite: r.cache_write_tokens ?? 0, cents: r.charged_cents ?? 0 }));

  type Acc = { steps: number; input: number; output: number; cacheRead: number; cacheWrite: number; cents: number; first: string | null; last: string | null; peak: number; models: Map<string, number> };
  const acc = new Map<number, Acc>();
  const inWin = (t: number) => t >= ms(since) && t < ms(until);
  let nSteps = 0, nAssigned = 0, sessionCents = 0, assignedCents = 0, allCents = 0;
  for (const s of steps) {
    const counts = inWin(s.t);
    if (counts) { nSteps++; allCents += s.cents; }
    const calls = callsBySession.get(s.conv);
    if (!calls) continue;
    if (counts) sessionCents += s.cents;
    const inv = pickInvocation(calls, s.t);
    const id = inv === null ? undefined : carrier.get(`${s.conv}\0${inv}`);
    if (id === undefined) continue;
    if (counts) { nAssigned++; assignedCents += s.cents; }
    const a = acc.get(id) ?? { steps: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cents: 0, first: null, last: null, peak: 0, models: new Map<string, number>() };
    a.peak = Math.max(a.peak, s.input + s.cacheRead + s.cacheWrite);
    if (s.model) a.models.set(s.model, (a.models.get(s.model) ?? 0) + 1);
    a.steps++; a.input += s.input; a.output += s.output; a.cacheRead += s.cacheRead; a.cacheWrite += s.cacheWrite; a.cents += s.cents;
    if (!a.first || s.at < a.first) a.first = s.at;
    if (!a.last || s.at > a.last) a.last = s.at;
    acc.set(id, a);
  }

  const now = iso((opts.now ?? Date.now)());
  const carriers = new Set(carrier.values());
  db.exec('BEGIN IMMEDIATE');
  try {
    // Upsert: computed_at moves only when a value changed, so the hourly export (keyed on computed_at) re-sends changed rows only.
    const keep = turns.map((t) => t.id);
    db.prepare(`DELETE FROM bot_turn_costs WHERE turn_id IN (SELECT id FROM bot_turns WHERE started_at >= ? AND started_at < ?)
      AND turn_id NOT IN (SELECT value FROM json_each(?))`).run(since, until, JSON.stringify(keep));
    const ins = db.prepare(`INSERT INTO bot_turn_costs (turn_id, bot, session_id, invocation_id, steps, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cost_cents, first_step_at, last_step_at, shared_request, computed_at, model, context_peak_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(turn_id) DO UPDATE SET bot = excluded.bot, session_id = excluded.session_id, invocation_id = excluded.invocation_id, steps = excluded.steps,
        input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens,
        cache_write_tokens = excluded.cache_write_tokens, cost_cents = excluded.cost_cents, first_step_at = excluded.first_step_at,
        last_step_at = excluded.last_step_at, shared_request = excluded.shared_request, computed_at = excluded.computed_at, model = excluded.model, context_peak_tokens = excluded.context_peak_tokens
      WHERE (bot, session_id, invocation_id, steps, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_cents, first_step_at, last_step_at, shared_request, model, context_peak_tokens)
        IS NOT (excluded.bot, excluded.session_id, excluded.invocation_id, excluded.steps, excluded.input_tokens, excluded.output_tokens, excluded.cache_read_tokens,
        excluded.cache_write_tokens, excluded.cost_cents, excluded.first_step_at, excluded.last_step_at, excluded.shared_request, excluded.model, excluded.context_peak_tokens)`);
    for (const t of turns) {
      const a = acc.get(t.id);
      ins.run(t.id, t.bot, t.session_id, t.invocation_id, a?.steps ?? 0, a?.input ?? 0, a?.output ?? 0, a?.cacheRead ?? 0, a?.cacheWrite ?? 0,
        Math.round((a?.cents ?? 0) * 1000) / 1000, a?.first ?? null, a?.last ?? null, carriers.has(t.id) ? 0 : 1, now,
        [...(a?.models ?? [])].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]?.[0] ?? null, a ? a.peak : null);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  return { since, until, turns: turns.length, costed_turns: acc.size, steps: nSteps, steps_assigned: nAssigned, session_cents: r3(sessionCents), assigned_cents: r3(assignedCents), all_cents: r3(allCents) };
}
