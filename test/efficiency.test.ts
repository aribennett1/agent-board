// Item 7 and 8 of the cost work (Eric, Dec 17 2026): merged PRs land in telemetry, the efficiency report divides spend by completed work,
// and the daily summary is a compact, idempotent file built from the existing reports. Public repo: placeholder data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _resetTelemetryForTests, closeTelemetry, emit } from '../src/telemetry.ts';
import { runReport } from '../src/telemetry-reports.ts';
import { recordMergedPrs } from '../src/pr-ready-watch.ts';
import { etDay, etDayStart, writeDailySummary } from '../src/telemetry-daily.ts';

const SINCE = '2026-12-01T00:00:00.000Z';

function seed(dir: string): string {
  const path = join(dir, 'telemetry.db');
  process.env.TELEMETRY_DB = path;
  _resetTelemetryForTests();
  const merged = [
    { number: 11, headRefName: 'ROWS-101-thing', mergedAt: '2026-12-10T15:00:00Z' },
    { number: 12, headRefName: 'rows-101-followup', mergedAt: '2026-12-10T16:00:00Z' },
    { number: 13, headRefName: 'chore-no-ticket', mergedAt: '2026-12-11T16:00:00Z' },
    { number: 14, headRefName: 'ROWS-102', mergedAt: null },
  ];
  recordMergedPrs('ORG/rows-backend', merged);
  recordMergedPrs('ORG/rows-backend', merged); // every pass sees them again: still one row each
  emit({ source: 'ab_cli', kind: 'ab.context', occurred_at: '2026-12-10T15:00:00Z', meta: { same_output_as_prev: 1 } });
  emit({ source: 'ab_cli', kind: 'ab.brief', occurred_at: '2026-12-10T15:01:00Z', meta: { read_mode: 'unchanged' }, metrics: { returned_bytes: 100, full_bytes: 4196 } });
  closeTelemetry();
  const w = new DatabaseSync(path);
  const hashes = "'h','h','a','b','c','a','b','c'";
  const turn = (id: number, bot: string, since: number, inTurn: number, cents: number) => {
    w.exec('INSERT INTO bot_turns (id, bot, invocation_id, started_at, last_seen_at, start_hash, end_hash, start_cards_hash, start_heads_hash, start_ci_hash, end_cards_hash, end_heads_hash, end_ci_hash, changed_in_turn, changed_since_prev_turn) VALUES (' +
      id + ", '" + bot + "', 'inv" + id + "', '2026-12-11T15:00:00Z', '2026-12-11T15:05:00Z', " + hashes + ', ' + inTurn + ', ' + since + ')');
    w.exec('INSERT INTO bot_turn_costs (turn_id, bot, invocation_id, cost_cents, computed_at) VALUES (' + id + ", '" + bot + "', 'inv" + id + "', " + cents + ", 'now')");
  };
  turn(1, 'Engineer', 1, 1, 600);
  turn(2, 'Engineer', 0, 0, 100);
  turn(3, 'QA', 1, 0, 300);
  w.exec("INSERT INTO qa_findings (fid, repo, pr, sha7, n, source, recorded_at, updated_at, verify) VALUES ('rows-backend#11:abc1234:1', 'rows-backend', 11, 'abc1234', 1, 'live', '2026-12-10T15:00:00Z', 'now', 'kept')");
  w.exec("INSERT INTO qa_findings (fid, repo, pr, sha7, n, source, recorded_at, updated_at, verify) VALUES ('rows-backend#11:abc1234:2', 'rows-backend', 11, 'abc1234', 2, 'live', '2026-12-10T15:00:00Z', 'now', 'dropped')");
  w.close();
  return path;
}

test('efficiency report: cost per merged PR, completed ticket, valid QA finding and no-op turn, plus repeated context', () => {
  const dir = mkdtempSync(join(tmpdir(), 'efficiency-'));
  const path = seed(dir);
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = Object.fromEntries((runReport(db, 'efficiency', SINCE) as any[]).map((r) => [r.metric, r]));
  assert.equal(db.prepare("SELECT count(*) n FROM events WHERE kind = 'pr.merged'").get()!.n, 3, 'one row per merged PR, unmerged skipped');
  assert.equal(rows.total_spend.usd, 10);
  assert.deepEqual([rows.merged_pr.items, rows.merged_pr.usd_per_item], [3, 3.33]);
  assert.deepEqual([rows.completed_ticket.items, rows.completed_ticket.usd_per_item], [1, 10], 'ROWS-101 on two PRs is one ticket');
  assert.deepEqual([rows.valid_qa_finding.items, rows.valid_qa_finding.usd, rows.valid_qa_finding.usd_per_item], [1, 3, 3], 'QA spend over kept findings only');
  assert.deepEqual([rows.noop_turn.items, rows.noop_turn.usd, rows.noop_turn.share_pct], [1, 1, 10]);
  assert.equal(rows.repeated_context.items, 1);
  assert.equal(rows.avoided_brief_bytes.items, 1);
  assert.match(rows.avoided_brief_bytes.basis, /4\.0 KB/);
  db.close();
});

test('daily summary: ET day window, compact columns, idempotent rewrite', () => {
  assert.equal(etDayStart('2026-12-17'), '2026-12-17T05:00:00.000Z');
  assert.equal(etDayStart('2026-07-04'), '2026-07-04T04:00:00.000Z');
  assert.equal(etDay(new Date('2026-12-18T03:00:00Z')), '2026-12-17');
  const dir = mkdtempSync(join(tmpdir(), 'daily-'));
  const path = seed(dir);
  const out = join(dir, 'daily');
  const p1 = writeDailySummary({ dbPath: path, dir: out, now: new Date('2026-12-11T20:00:00Z') });
  const p2 = writeDailySummary({ dbPath: path, dir: out, now: new Date('2026-12-11T21:00:00Z') });
  assert.equal(p1, p2);
  assert.deepEqual(readdirSync(out).sort(), ['2026-12-11.json', '2026-12-11.md']);
  const j = JSON.parse(readFileSync(p2, 'utf8'));
  assert.equal(j.since, '2026-12-11T05:00:00.000Z');
  assert.equal(j.generated_at, '2026-12-11T21:00:00.000Z');
  assert.equal(j.reports.efficiency.find((r: any) => r.metric === 'merged_pr').items, 1, 'only the merge made on the day');
  assert.deepEqual(Object.keys(j.reports.turn_costs[0]), ['bot', 'turns', 'empty_turns', 'cents', 'empty_cents', 'pct_cents_empty']);
  assert.match(readFileSync(p2.replace(/json$/, 'md'), 'utf8'), /== efficiency/);
});
