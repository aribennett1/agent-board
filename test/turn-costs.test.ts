// Per-turn token cost (src/turn-costs.ts). Synthetic data only (public repo): placeholder ids, timestamps before 2024.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { _resetTelemetryForTests, closeTelemetry } from '../src/telemetry.ts';
import { COLLECTOR, openCollectorDb, runPass, getState } from '../src/usage-collector.ts';
import { computeTurnCosts, pickInvocation } from '../src/turn-costs.ts';
import { runReport } from '../src/telemetry-reports.ts';

let db: DatabaseSync;
const T0 = Date.parse('2023-06-01T12:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const names = new Map([['<bot-1>', 'Engineer']]);
let n = 0;

function turn(bot: string, session: string, inv: string, startMin: number, csp: number | null, calls = 1): number {
  const h = 'h';
  const r = db.prepare(`INSERT INTO bot_turns (bot, session_id, invocation_id, started_at, last_seen_at, calls, start_hash, end_hash,
    start_cards_hash, start_heads_hash, start_ci_hash, end_cards_hash, end_heads_hash, end_ci_hash, changed_since_prev_turn)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(bot, session, inv, at(startMin), at(startMin), calls, h, h, h, h, h, h, h, h, csp);
  return Number(r.lastInsertRowid);
}
function abCall(bot: string, session: string, inv: string, min: number) {
  db.prepare("INSERT INTO events (event_uid, occurred_at, source, kind, bot, session_id, invocation_id) VALUES (?, ?, 'ab_cli', 'ab.call', ?, ?, ?)")
    .run(`<ev-${++n}>`, at(min), bot, session, inv);
}
function step(conv: string, min: number, cents: number, cacheRead = 1000) {
  db.prepare(`INSERT INTO provider_usage_events (dedup_key, match_key, occurred_at, conversation_id, input_tokens, output_tokens, cache_read_tokens,
    cache_write_tokens, charged_cents, raw_json, raw_sha, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, 10, 5, ?, 0, ?, '{}', 's', ?, ?)`)
    .run(`<step-${++n}>`, `<m-${n}>`, at(min), conv, cacheRead, cents, at(min), at(min));
}
const cost = (id: number) => db.prepare('SELECT * FROM bot_turn_costs WHERE turn_id = ?').get(id) as any;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-costs-'));
  process.env.TELEMETRY_DB = join(dir, 'telemetry.db');
  _resetTelemetryForTests();
  db = openCollectorDb(process.env.TELEMETRY_DB);
});
afterEach(() => { db.close(); closeTelemetry(); });

test('pickInvocation: inside a turn, closing steps, steps before the first ab call, and long silent gaps', () => {
  const calls = [{ t: 0, inv: 'a', bot: 'X' }, { t: 5 * 60_000, inv: 'a', bot: 'X' }, { t: 120 * 60_000, inv: 'b', bot: 'X' }];
  assert.equal(pickInvocation(calls, 60_000), 'a', 'between two calls of the same turn');
  assert.equal(pickInvocation(calls, 6 * 60_000), 'a', 'within 2 min after the last call');
  assert.equal(pickInvocation(calls, 115 * 60_000), 'b', 'within 10 min before the next turn');
  assert.equal(pickInvocation(calls, 60 * 60_000), null, 'nowhere near an ab call');
  const reused = [{ t: 0, inv: 'r', bot: 'X' }, { t: 600 * 60_000, inv: 'r', bot: 'X' }];
  assert.equal(pickInvocation(reused, 300 * 60_000), null, 'a reused run id does not soak up hours of steps');
});

test('steps join to turns by session and time; empty-turn cost shows in the report; rerun is idempotent', () => {
  const t1 = turn('Engineer', '<bot-1>', '<inv-1>', 0, null);
  abCall('Engineer', '<bot-1>', '<inv-1>', 0); abCall('Engineer', '<bot-1>', '<inv-1>', 4);
  const t2 = turn('Engineer', '<bot-1>', '<inv-2>', 60, 0);
  abCall('Engineer', '<bot-1>', '<inv-2>', 60);
  const t3 = turn('QA', '<sub-1>', '<inv-3>', 30, 1);
  abCall('QA', '<sub-1>', '<inv-3>', 30); abCall('QA', '<sub-1>', '<inv-3>', 40);
  step('<bot-1>', -1, 3); step('<bot-1>', 2, 4); step('<bot-1>', 5, 1);   // turn 1: lead, inside, tail
  step('<bot-1>', 59, 2); step('<bot-1>', 61, 2);                        // turn 2 (empty)
  step('<bot-1>', 30, 50);                                               // bot session, no turn nearby: unassigned
  step('<sub-1>', 35, 7);                                                // sub-agent session
  step('<other-1>', 35, 9);                                              // not a bot session
  const sum = computeTurnCosts(db, { since: at(-10), until: at(120), agentNames: names });
  assert.equal(cost(t1).steps, 3); assert.equal(cost(t1).cost_cents, 8);
  assert.equal(cost(t2).cost_cents, 4); assert.equal(cost(t2).first_step_at, at(59));
  assert.equal(cost(t3).cost_cents, 7);
  assert.equal(cost(t1).cache_read_tokens, 3000);
  assert.deepEqual([sum.turns, sum.steps, sum.steps_assigned, sum.session_cents, sum.assigned_cents, sum.all_cents], [3, 8, 6, 69, 19, 78]);

  const stamp = cost(t1).computed_at;
  const again = computeTurnCosts(db, { since: at(-10), until: at(120), agentNames: names, now: () => T0 + 86_400_000 });
  assert.deepEqual(again, sum);
  assert.equal(cost(t1).computed_at, stamp, 'unchanged rows keep computed_at (the export re-sends changed rows only)');
  assert.equal((db.prepare('SELECT count(*) n FROM bot_turn_costs').get() as any).n, 3);

  const all = runReport(db, 'turn-costs', at(-10)).find((r) => r.bot === '(all)')!;
  assert.equal(all.turns, 3); assert.equal(all.empty_turns, 1); assert.equal(all.first_turns, 1);
  assert.equal(all.empty_cents, 4); assert.equal(all.changed_cents, 7); assert.equal(all.cents, 19);
  step('<bot-1>', 3, 1);
  computeTurnCosts(db, { since: at(-10), until: at(120), agentNames: names, now: () => T0 + 86_400_000 });
  assert.equal(cost(t1).cost_cents, 9); assert.equal(cost(t1).computed_at, new Date(T0 + 86_400_000).toISOString());
  assert.equal(cost(t2).computed_at, stamp);
  assert.equal(all.pct_cents_empty, 21.1);
  assert.equal(all.idle_turns, 1); assert.equal(all.idle_cents, 4);
});

test('a run id shared by two bots in one session is costed once, on the session owner', () => {
  const own = turn('Engineer', '<sub-2>', '<inv-9>', 0, 0, 2);
  const other = turn('QA', '<sub-2>', '<inv-9>', 1, 0, 5);
  abCall('Engineer', '<sub-2>', '<inv-9>', 0); abCall('Engineer', '<sub-2>', '<inv-9>', 1);
  abCall('Engineer', '<sub-2>', '<inv-9>', 2);
  abCall('QA', '<sub-2>', '<inv-9>', 1); abCall('QA', '<sub-2>', '<inv-9>', 3);
  step('<sub-2>', 2, 6);
  computeTurnCosts(db, { since: at(-10), until: at(60), agentNames: names });
  assert.equal(cost(own).cost_cents, 6); assert.equal(cost(own).shared_request, 0);
  assert.equal(cost(other).cost_cents, 0); assert.equal(cost(other).shared_request, 1);
});

test('collector: the hourly due pass recomputes turn costs from stored rows without any API call', async () => {
  const now = T0 + 60 * 60_000;
  const t1 = turn('Engineer', '<bot-1>', '<inv-1>', 0, 0);
  abCall('Engineer', '<bot-1>', '<inv-1>', 0);
  step('<bot-1>', 1, 5);
  // quota/detail look due on a fresh DB; mark them recent so only the local jobs run
  for (const ep of ['quota', 'detail']) db.prepare("INSERT INTO collector_state (collector, endpoint, last_attempt_at) VALUES (?, ?, ?)").run(COLLECTOR, ep, new Date(now).toISOString());
  let fetched = 0;
  const r = await runPass({ due: true }, { db, localJobs: false, now: () => now, agentNames: () => names, fetchImpl: (async () => { fetched++; throw new Error('no network in this test'); }) as any });
  assert.equal(fetched, 0);
  assert.ok(r.ran.includes('turn_costs'));
  assert.equal(cost(t1).cost_cents, 5);
  assert.equal(getState(db, 'turn_costs').extra.last.assigned_cents, 5);
  const r2 = await runPass({ due: true }, { db, localJobs: false, now: () => now + 60_000, agentNames: () => names, fetchImpl: (async () => { fetched++; throw new Error('x'); }) as any });
  assert.ok(!r2.ran.includes('turn_costs'), 'not due again within the hour');
});

test('collector: a slow pass does not push the next hourly turn-cost run past its slot (Dec 29 21:50 UTC skip)', async () => {
  const start = T0 + 60 * 60_000;
  for (const ep of ['quota', 'detail']) db.prepare("INSERT INTO collector_state (collector, endpoint, last_attempt_at) VALUES (?, ?, ?)").run(COLLECTOR, ep, new Date(start + 7200_000).toISOString());
  // Every clock read inside the pass advances 5.3 s, like the slow API phase before turn costs on Dec 29 20:50 UTC.
  let t = start;
  const slow = () => { const v = t; t += 5300; return v; };
  const r1 = await runPass({ due: true }, { db, localJobs: false, now: slow, agentNames: () => names });
  assert.ok(r1.ran.includes('turn_costs'));
  assert.equal(getState(db, 'turn_costs').last_attempt_at, new Date(start).toISOString(), 'stamped at the pass start');
  const lastSuccess = getState(db, 'turn_costs').last_success_at;
  assert.ok(lastSuccess !== null, 'success time recorded');
  assert.ok(Date.parse(lastSuccess) > start, 'success keeps the finish time');
  const r2 = await runPass({ due: true }, { db, localJobs: false, now: () => start + 3600_000, agentNames: () => names });
  assert.ok(r2.ran.includes('turn_costs'), 'the next pass one hour after the slow pass start still runs');
});
