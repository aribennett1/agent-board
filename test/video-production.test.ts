// Planner video production telemetry (eric-skills ops/planner-video writes one `video.production` event per job through bin/telemetry-emit).
// Synthetic data only (public repo): placeholder ids and timestamps before 2024.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _resetTelemetryForTests, closeTelemetry, openTelemetryDb } from '../src/telemetry.ts';
import { listReports, openReadOnly, runReport } from '../src/telemetry-reports.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'video-prod-'));
  process.env.TELEMETRY_DB = join(dir, 'telemetry.db');
  _resetTelemetryForTests();
});
afterEach(() => { closeTelemetry(); rmSync(dir, { recursive: true, force: true }); });

const emit = (events: object[]) =>
  spawnSync('node', ['bin/telemetry-emit', '--stdin-jsonl'], { input: events.map((e) => JSON.stringify(e)).join('\n'), env: process.env, encoding: 'utf8' });

const job = (n: number, day: string, outcome: string, metrics: Record<string, number | null>, meta: Record<string, unknown> = {}) => ({
  source: 'subprocess', kind: 'video.production', event_uid: `<pv-${n}>`, occurred_at: `${day}T12:00:00.000Z`, outcome, duration_ms: 20_000, bot: 'Planner', ticket: 'DEMO-1',
  workflow: 'planner_video', invocation_id: `<inv-${n}>`, attribution: 'exact', metrics: { slides: 3, narration_chars: 300, attempts: 1, tts_requests: 3, ...metrics },
  meta: { presentation_id: `demo-${n}`, validation: 'pass', ...meta },
});

test('the video-production report is listed and runs on an empty store', () => {
  openTelemetryDb();
  assert.ok(listReports().includes('30-video-production'));
  assert.deepEqual(runReport(openReadOnly(), 'video-production', '2000-01-01T00:00:00Z'), []);
});

test('jobs the script emits land in the existing store and the report separates success, Planner interventions and infrastructure failures', () => {
  openTelemetryDb();
  emit([
    job(1, '2023-06-01', 'published', { success: 1, planner_intervention: 0, video_cached: 0, tts_retries: 2, tts_failures: 0, tts_cache_hits: 0, tts_regenerated: 3, visual_cache_hits: 0, visual_regenerated: 3, render_ms: 400, tts_ms: 5000, assembly_ms: 5000, validate_ms: 3500, publish_ms: 800 }),
    job(2, '2023-06-01', 'built', { success: 1, planner_intervention: 0, video_cached: 1, tts_retries: 0, tts_cache_hits: 3, tts_regenerated: 0, visual_cache_hits: 3, visual_regenerated: 0, render_ms: 0, tts_ms: 0, assembly_ms: 0 }),
    job(3, '2023-06-01', 'publish_refused', { success: 0, planner_intervention: 1 }, { planner_intervention_reason: 'card_long_paragraph' }),
    job(4, '2023-06-02', 'failed_infra', { success: 0, planner_intervention: 0, attempts: 3, tts_failures: 1, tts_requests: 15, tts_retries: 12 }),
    { source: 'subprocess', kind: 'video.production.start', event_uid: '<pv-5-start>', occurred_at: '2023-06-02T12:00:00.000Z', outcome: 'started' },
  ]);
  const rows = runReport(openReadOnly(), 'video-production', '2000-01-01T00:00:00Z') as any[];
  assert.equal(rows.length, 2, 'one row per day; the start marker is not a job');
  const d2 = rows.find((r) => r.day === '2023-06-02'), d1 = rows.find((r) => r.day === '2023-06-01');
  assert.deepEqual([d1.jobs, d1.succeeded, d1.planner_interventions, d1.infrastructure_failures, d1.unchanged_resubmits], [3, 2, 1, 0, 1]);
  assert.deepEqual([d1.tts_retries, d1.tts_cache_hits, d1.tts_regenerated, d1.visual_cache_hits, d1.visual_regenerated], [2, 3, 3, 3, 3]);
  assert.deepEqual([d2.jobs, d2.succeeded, d2.infrastructure_failures, d2.tts_failures, d2.mean_attempts], [1, 0, 1, 1, 3]);
  assert.equal(d1.planner_provider_day_value, null, 'no provider usage recorded: no number is invented');
});

test('Planner provider usage for the day is shown beside the videos, not attributed to them', () => {
  const db = openTelemetryDb();
  emit([job(1, '2023-06-01', 'built', { success: 1 })]);
  db.prepare(`INSERT INTO provider_usage_breakdown (unit, period_start, day, dimension, dim_key, bot_name, value, raw_json, raw_sha, first_seen_at, last_seen_at) VALUES ('billed_cents', '2023-05-29', '2023-06-01', 'bot', '<bot-1>', 'Planner', 125, '{}', 's', '2023-06-01T13:00:00Z', '2023-06-01T13:00:00Z')`).run();
  const [row] = runReport(openReadOnly(), 'video-production', '2000-01-01T00:00:00Z') as any[];
  assert.deepEqual([row.planner_provider_day_value, row.planner_provider_unit], [125, 'billed_cents']);
});
