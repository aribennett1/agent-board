// Billing counter vs usage records: separate measures, late records reconcile, what stays apart is reported. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCollectorDb } from '../src/usage-collector.ts';
import { reconcileBilling, SETTLE_MS } from '../src/billing-reconcile.ts';
import { runReport } from '../src/telemetry-reports.ts';

const H = 3_600_000, T0 = Date.parse('2023-06-02T00:00:00.000Z');
const at = (h: number) => new Date(T0 + h * H).toISOString();

test('a late record turns a pending gap into reconciled; a gap that stays is a discrepancy; nothing is counted twice', () => {
  const db = openCollectorDb(join(mkdtempSync(join(tmpdir(), 'billing-')), 'telemetry.db'));
  const snap = db.prepare("INSERT INTO provider_period_usage (captured_at, billing_cycle_start, on_demand_used_cents, raw_json, raw_sha) VALUES (?, ?, ?, '{}', 's')");
  for (const [h, used] of [[1, 100], [10, 400], [20, 1100], [34, 1600]]) snap.run(at(h), at(0), used);
  const rec = (k: string, h: number, cents: number, seenH = h, conv = '<bot>') => db.prepare(`INSERT INTO provider_usage_events (dedup_key, match_key, occurred_at, usage_type, conversation_id,
    charged_cents, raw_json, raw_sha, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'on-demand', ?, ?, '{}', 's', ?, ?)`).run(k, k, at(h), conv, cents, at(seenH), at(seenH));
  db.prepare(`INSERT INTO bot_turns (bot, session_id, invocation_id, started_at, last_seen_at, calls, start_hash, end_hash, start_cards_hash, start_heads_hash,
    start_ci_hash, end_cards_hash, end_heads_hash, end_ci_hash, changed_in_turn, changed_since_prev_turn) VALUES ('Engineer', '<bot>', '<i>', ?, ?, 1, 'h','h','h','h','h','h','h','h', 0, 0)`).run(at(2), at(3));
  const rows = () => db.prepare('SELECT day, counter_delta_cents AS counter, records_cents AS records, attributed_cents AS attributed, late_records AS late, state FROM provider_billing_deltas ORDER BY day').all().map((r) => ({ ...r }));
  rec('a', 5, 600);
  rec('c', 30, 100, 30, '<someone>');
  assert.deepEqual(reconcileBilling(db, T0 + 35 * H), { days: 2, discrepancies: 0 });
  assert.deepEqual(rows(), [
    { day: '2023-06-02', counter: 1000, records: 600, attributed: 600, late: 0, state: 'pending' },
    { day: '2023-06-03', counter: 500, records: 100, attributed: 0, late: 0, state: 'pending' },
  ]);
  rec('b', 15, 400, 36); // arrives after its window closed
  assert.equal(reconcileBilling(db, T0 + 34 * H + SETTLE_MS).discrepancies, 1);
  assert.deepEqual(rows().map((r: any) => [r.records, r.late, r.state]), [[1000, 1, 'reconciled'], [100, 0, 'discrepancy']]);
  assert.equal((runReport(db, 'billing-deltas', at(0))[0] as any).state, 'discrepancy');
  db.close();
});
