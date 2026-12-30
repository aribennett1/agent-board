// Context guardrail (src/context-guard.ts, cost audit Dec 29 2026 proposal 1): the hourly collector pass reports a main conversation over
// 300K prompt tokens once, again only per further 150K, records compactions, never reports subagents, and only writes an activity line
// (the reportContext hook here; `ab notify` with no question in production). Synthetic data only, timestamps before 2024.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { _resetTelemetryForTests, closeTelemetry } from '../src/telemetry.ts';
import { COLLECTOR, getState, openCollectorDb, runPass } from '../src/usage-collector.ts';

let db: DatabaseSync;
let n = 0;
const T0 = Date.parse('2023-06-01T12:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const names = new Map([['<eng-main>', 'Engineer']]);

/** One provider step of `conv` at minute `min`, ingested at minute `seen` (the collector's first_seen_at). */
function step(conv: string, min: number, prompt: number, seen = min + 5) {
  db.prepare(`INSERT INTO provider_usage_events (dedup_key, match_key, occurred_at, conversation_id, input_tokens, output_tokens, cache_read_tokens,
    cache_write_tokens, charged_cents, raw_json, raw_sha, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, 1000, 10, ?, 0, 1, '{}', 's', ?, ?)`)
    .run(`<s-${++n}>`, `<m-${n}>`, at(min), conv, prompt - 1000, at(seen), at(seen));
}
function pass(min: number, reports: string[]) {
  for (const ep of ['quota', 'detail']) db.prepare("INSERT INTO collector_state (collector, endpoint, last_attempt_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET last_attempt_at = excluded.last_attempt_at").run(COLLECTOR, ep, at(min));
  return runPass({ due: true }, { db, now: () => T0 + min * 60_000, agentNames: () => names, reportContext: (t) => { reports.push(t); return true; },
    fetchImpl: (async () => { throw new Error('no network in this test'); }) as any });
}
const events = (kind: string) => db.prepare('SELECT outcome, bot, session_id, metrics FROM events WHERE kind = ? ORDER BY occurred_at').all(kind) as any[];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'context-guard-'));
  process.env.TELEMETRY_DB = join(dir, 'telemetry.db');
  _resetTelemetryForTests();
  db = openCollectorDb(process.env.TELEMETRY_DB);
});
afterEach(() => { db.close(); closeTelemetry(); });

test('a main conversation over 300K is reported once; further growth per 150K; a compaction is recorded and re-arms; subagents never', async () => {
  const reports: string[] = [];
  step('<eng-main>', 10, 250_000); step('<eng-main>', 20, 320_000); step('<eng-main>', 30, 340_000);
  step('sand-subagent-x', 25, 900_000); // not a main conversation: ignored
  const r1 = await pass(60, reports);
  assert.ok(r1.ran.includes('context_guard'));
  assert.equal(reports.length, 1);
  assert.match(reports[0], /^Context guardrail: Engineer's main conversation reached 320K prompt tokens .*alert threshold 300K\)\..*Next report at 450K.*No bot was woken for this\./);
  assert.deepEqual(events('context.alert').map((e) => [e.outcome, e.bot, e.session_id, JSON.parse(e.metrics).tokens]), [['over_threshold', 'Engineer', '<eng-main>', 320_000]]);

  step('<eng-main>', 70, 360_000);
  await pass(120, reports);
  assert.equal(reports.length, 1, 'same level an hour later: not reported again');

  step('<eng-main>', 130, 470_000); step('<eng-main>', 140, 60_000); step('<eng-main>', 150, 90_000);
  await pass(180, reports);
  assert.equal(reports.length, 2);
  assert.match(reports[1], /grew to 470K prompt tokens/);
  assert.deepEqual(events('context.compaction').map((e) => [JSON.parse(e.metrics).from_tokens, JSON.parse(e.metrics).to_tokens]), [[470_000, 60_000]]);
  assert.equal(getState(db, 'context_guard').extra.convs['<eng-main>'].level, 0, 're-armed by the compaction');

  step('<eng-main>', 100, 999_000, 200); // a late provider row (older than what was folded in): neither an alert nor a compaction
  step('<eng-main>', 190, 310_000, 200);
  await pass(240, reports);
  assert.equal(reports.length, 3, 'over the threshold again after the compaction');
  assert.match(reports[2], /reached 310K/);
  assert.equal(events('context.alert').length, 3);
  const again = await pass(241, reports);
  assert.ok(!again.ran.includes('context_guard'), 'hourly');
});

test('the first pass looks back two hours only, and a failing report is recorded on the event without retry storms', async () => {
  step('<eng-main>', 0, 600_000, 1); // ingested 4 h before the first pass: history, never reported
  step('<eng-main>', 200, 330_000, 230);
  const reports: string[] = [];
  db.prepare("INSERT INTO collector_state (collector, endpoint, last_attempt_at) VALUES (?, 'quota', ?), (?, 'detail', ?)").run(COLLECTOR, at(240), COLLECTOR, at(240));
  await runPass({ due: true }, { db, now: () => T0 + 240 * 60_000, agentNames: () => names, reportContext: (t) => { reports.push(t); return false; }, fetchImpl: (async () => { throw new Error('x'); }) as any });
  assert.equal(reports.length, 1);
  assert.match(reports[0], /reached 330K/);
  assert.equal(JSON.parse((db.prepare("SELECT meta FROM events WHERE kind = 'context.alert'").get() as any).meta).reported, false);
});
