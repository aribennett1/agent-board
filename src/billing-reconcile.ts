// Provider accounting (docs/telemetry.md "Billing-counter reconciliation"): the billing counter (provider_period_usage snapshots) and
// the individual usage records (provider_usage_events) are two separate measures of the same spend and are never added together.
// One row per billing cycle and UTC day: how much the on-demand counter moved between two snapshots, what the records that happened
// in that same window add up to, and how much of that belongs to a known bot session. Windows are contiguous and never overlap, so no
// cent is counted twice; records arrive late, so every pass recomputes the rows and a gap stays 'pending' until it has had time to.
import type { DatabaseSync } from 'node:sqlite';

export const SETTLE_MS = 48 * 3_600_000;
export const TOLERANCE_CENTS = 50; // or 2% of the counter change, whichever is larger: the counter and records are cut at different instants
export const RECOMPUTE_MS = 40 * 86_400_000; // the current and previous billing cycle

type Snap = { account: string; cycle: string; at: string; used: number };

export function reconcileBilling(db: DatabaseSync, now = Date.now()): { days: number; discrepancies: number } {
  const snaps = db.prepare(`SELECT account, billing_cycle_start AS cycle, captured_at AS at, on_demand_used_cents AS used FROM provider_period_usage
    WHERE billing_cycle_start IS NOT NULL AND on_demand_used_cents IS NOT NULL
      AND billing_cycle_start IN (SELECT DISTINCT billing_cycle_start FROM provider_period_usage WHERE captured_at >= ?)
    ORDER BY account, billing_cycle_start, captured_at, id`).all(new Date(now - RECOMPUTE_MS).toISOString()) as Snap[];
  // Per (account, cycle): the first snapshot, then the last snapshot of each day. Spend before the first snapshot is not reconciled here.
  const series = new Map<string, Snap[]>();
  for (const s of snaps) {
    const list = series.get(s.account + '|' + s.cycle) ?? [];
    if (list.length > 1 && list[list.length - 1].at.slice(0, 10) === s.at.slice(0, 10)) list[list.length - 1] = s;
    else list.push(s);
    series.set(s.account + '|' + s.cycle, list);
  }
  const records = db.prepare(`SELECT count(*) AS n, coalesce(sum(charged_cents), 0) AS cents,
      coalesce(sum(CASE WHEN conversation_id IN (SELECT session_id FROM bot_turns WHERE session_id IS NOT NULL) THEN charged_cents ELSE 0 END), 0) AS attributed,
      coalesce(sum(first_seen_at > :to), 0) AS late
    FROM provider_usage_events WHERE account = :account AND usage_type = 'on-demand' AND occurred_at > :from AND occurred_at <= :to`);
  const upsert = db.prepare(`INSERT INTO provider_billing_deltas (account, billing_cycle_start, day, from_at, to_at, counter_delta_cents, records_cents,
      attributed_cents, gap_cents, record_count, late_records, state, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account, billing_cycle_start, day) DO UPDATE SET from_at = excluded.from_at, to_at = excluded.to_at, counter_delta_cents = excluded.counter_delta_cents,
      records_cents = excluded.records_cents, attributed_cents = excluded.attributed_cents, gap_cents = excluded.gap_cents, record_count = excluded.record_count,
      late_records = excluded.late_records, state = excluded.state, computed_at = excluded.computed_at
    WHERE (from_at, to_at, counter_delta_cents, records_cents, attributed_cents, record_count, late_records, state)
      IS NOT (excluded.from_at, excluded.to_at, excluded.counter_delta_cents, excluded.records_cents, excluded.attributed_cents, excluded.record_count, excluded.late_records, excluded.state)`);
  const cents = (n: number) => Math.round(n * 1000) / 1000;
  let days = 0, discrepancies = 0;
  for (const list of series.values()) {
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], b = list[i];
      // A day's window starts where the previous row ended; the first day's two snapshots share one row.
      const r = records.get({ account: b.account, from: a.at, to: b.at }) as { n: number; cents: number; attributed: number; late: number };
      const delta = cents(b.used - a.used), gap = cents(delta - r.cents);
      const state = Math.abs(gap) <= Math.max(TOLERANCE_CENTS, Math.abs(delta) * 0.02) ? 'reconciled' : now - Date.parse(b.at) < SETTLE_MS ? 'pending' : 'discrepancy';
      upsert.run(b.account, b.cycle, b.at.slice(0, 10), a.at, b.at, delta, cents(r.cents), cents(r.attributed), gap, r.n, r.late, state, new Date(now).toISOString());
      days++;
      if (state === 'discrepancy') discrepancies++;
    }
  }
  return { days, discrepancies };
}
