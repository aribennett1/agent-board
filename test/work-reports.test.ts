// Track B telemetry reports (sql/reports/40-46) over synthetic events written by the real code paths. Public repo: placeholder data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _resetTelemetryForTests, closeTelemetry, emit } from '../src/telemetry.ts';
import { runReport, listReports } from '../src/telemetry-reports.ts';
import { open } from '../src/db.ts';
import { automationOp, observeWork, reconcileReviewWork, resolveWork, setWork } from '../src/work-ledger.ts';
import { deployFacts } from '../src/deploy-record.ts';

const SINCE = '2026-12-01T00:00:00.000Z';
const T = (min: number) => new Date(Date.parse('2026-12-07T15:00:00.000Z') + min * 60_000);

test('reports 40-46 run on events the ledger, review coverage, pollers and deploys write, and count what they should', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'work-reports-'));
  process.env.TELEMETRY_DB = join(dir, 'telemetry.db');
  _resetTelemetryForTests();
  try {
    const db = open(':memory:');
    db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
    observeWork(db, { id: 'ci:rows-backend/9:test', kind: 'failed_check', pr: 'rows-backend#9', sha: 'a1', owner: 'Engineer', detail: { check: 'test' } }, T(0).toISOString());
    setWork(db, 'ci:rows-backend/9:test', { state: 'assigned' }, 'dispatched', T(2).toISOString());
    resolveWork(db, 'ci:rows-backend/9:test', 'github: "test" passed at a1', T(30).toISOString());
    observeWork(db, { id: 'conflict:rows-backend/10', kind: 'conflict', pr: 'rows-backend#10', sha: 'b1', owner: 'Engineer' }, T(0).toISOString());
    automationOp({ op: 'ci_rerun', item: 'ci:rows-backend/9:test', pr: 'rows-backend#9', sha: 'a1', startedAt: T(1).getTime(), outcome: 'ok', ai: false });
    await reconcileReviewWork(db, 'rows-backend', [{ number: 70, url: 'https://github.com/ROWSHR/rows-backend/pull/70', title: 'T', sha: 'f'.repeat(40) }], T(0), { send: async () => true, lastCall: () => null, qaRecords: () => [], drafted: () => new Set() });
    for (const m of [0, 1, 9]) emit({ source: 'poller', kind: 'poller.run', occurred_at: T(m).toISOString(), duration_ms: 500, outcome: m === 9 ? 'failed' : 'ok', meta: { poller: 'pr-watch' } });
    emit({ source: 'deploy', kind: 'deploy.start', occurred_at: T(0).toISOString(), outcome: 'ok', meta: { sha: 'deadbee', switches: {} } });
    closeTelemetry();
    const tdb = new DatabaseSync(process.env.TELEMETRY_DB!, { readOnly: true });
    for (const r of ['work-ownership', 'poller-reliability', 'review-coverage', 'abandoned-work', 'automation-effectiveness', 'ai-usage-per-item', 'attribution-coverage']) {
      assert.ok(listReports().some((f) => f.endsWith(r)), r);
      assert.doesNotThrow(() => runReport(tdb, r, SINCE), r);
    }
    const own = runReport(tdb, 'work-ownership', SINCE) as any[];
    const ci = own.find((r) => r.item_kind === 'failed_check');
    assert.deepEqual([ci.items, ci.resolved_by_github, ci.open], [1, 1, 0]);
    assert.equal(ci.avg_min_to_dispatch, 2);
    assert.equal(own.find((r) => r.item_kind === 'conflict').open_unowned, 1, 'a conflict nobody took is counted as unowned');
    const poll = (runReport(tdb, 'poller-reliability', SINCE) as any[])[0];
    assert.deepEqual([poll.poller, poll.passes, poll.failed, poll.max_gap_min, poll.deployed_sha], ['pr-watch', 3, 1, 8, 'deadbee']);
    const rev = (runReport(tdb, 'review-coverage', SINCE) as any[])[0];
    assert.deepEqual([rev.request, rev.recovered, rev.dispatches], ['review:rows-backend/70', 1, 1]);
    const auto = runReport(tdb, 'automation-effectiveness', SINCE) as any[];
    assert.ok(auto.some((r) => r.op === 'ci_rerun' && r.runs === 1 && r.ai_involved === 0));
    assert.ok(auto.some((r) => r.op === 'dispatch' && r.ai_involved === 1));
    tdb.close();
  } finally { closeTelemetry(); delete process.env.TELEMETRY_DB; _resetTelemetryForTests(); }
});

test('deployFacts reads only AB_* switches and never a secret, token, auth or URL name', () => {
  const f = deployFacts({ AB_LEGACY_REWAKE: '1', AB_PR_WATCH: '0', AB_WEBHOOK_SECRET_QA: 'x', AB_WEBHOOK_URL_QA: 'x', SLACK_USER_TOKEN: 'x', AB_HUMAN_GATES: 'review-gate' } as any);
  assert.deepEqual(f.switches, { AB_LEGACY_REWAKE: '1', AB_PR_WATCH: '0', AB_HUMAN_GATES: 'review-gate' });
});
