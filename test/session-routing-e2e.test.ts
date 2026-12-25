// The controlled end-to-end test of session routing (bin/session-routing-e2e.mjs, docs/session-routing.md) runs as part of npm test: every
// check passes in its own temp data dir against a fake 127.0.0.1 Planner webhook, and the script refuses the live data dir and non-empty dirs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dirname, '..', 'bin', 'session-routing-e2e.mjs');
const run = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, AB_WEBHOOK_URL_PLANNER: 'https://must-never-be-used.example.test/p' } });

test('session-routing e2e: every check passes in a temp data dir; packets are sized; the temp dir is removed', () => {
  const r = run(['--json']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.passed, out.total);
  assert.equal(out.total, 7);
  assert.equal(out.data_dir, 'temp (removed)');
  const fresh = out.rows.filter((x: any) => x.route === 'fresh');
  assert.equal(fresh.length, 2);
  for (const f of fresh) assert.ok(f.packet_bytes > 0 && f.est_tokens === Math.ceil(f.packet_bytes / 4), JSON.stringify(f));
  assert.doesNotMatch(r.stdout, /must-never-be-used/);
});

test('session-routing e2e: refuses the live data dir and a non-empty dir, and writes nothing there', () => {
  const live = run(['--data-dir', '/workspace/agent-board-data']);
  assert.equal(live.status, 2);
  assert.match(live.stderr, /refused: .*live data dir/);
  const sub = run(['--data-dir', '/workspace/agent-board-data/e2e-sub']);
  assert.equal(sub.status, 2);
  assert.equal(existsSync('/workspace/agent-board-data/e2e-sub'), false);
  const full = mkdtempSync(join(tmpdir(), 'ab-e2e-full-'));
  writeFileSync(join(full, 'board.db'), '');
  const nonEmpty = run(['--data-dir', full]);
  assert.equal(nonEmpty.status, 2);
  assert.match(nonEmpty.stderr, /not empty/);
});

test('session-routing e2e: --baseline on a fixture telemetry.db prints the main chat and the fresh-run distribution, read-only', async () => {
  const { openTelemetryDb } = await import('../src/telemetry.ts');
  const dir = mkdtempSync(join(tmpdir(), 'ab-e2e-base-'));
  const t = openTelemetryDb(join(dir, 'telemetry.db'));
  const at = (s: number) => new Date(Date.now() - 3_600_000 + s * 1000).toISOString();
  t.prepare("INSERT INTO events (event_uid, occurred_at, source, kind, outcome, bot, meta, value_kind) VALUES ('d1', ?, 'webhook', 'deliver.bot.rewake', 'delivered', 'Planner', '{\"event\":\"bot.rewake\"}', 'measured')").run(at(0));
  const step = t.prepare("INSERT INTO provider_usage_events (dedup_key, match_key, occurred_at, conversation_id, input_tokens, cache_read_tokens, cache_write_tokens, raw_json, raw_sha, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, 0, '{}', 's', ?, ?)");
  step.run('s1', 's1', at(8), 'fresh-run-1', 1000, 26000, at(8), at(8));
  step.run('s2', 's2', at(20), 'fresh-run-1', 1000, 28000, at(20), at(20));
  t.close();
  const r = run(['--json', '--baseline', join(dir, 'telemetry.db')]);
  assert.equal(r.status, 0, r.stderr);
  const b = JSON.parse(r.stdout).baseline;
  assert.deepEqual([b.planner_deliveries, b.fresh_first_step_tokens], [1, { n: 1, min: 27000, median: 27000, max: 27000 }]);
  assert.ok('agent_uuid' in b.planner_main && 'tokens' in b.planner_main);
});
