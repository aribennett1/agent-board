// Disposition telemetry (PRD section 5; src/disposition-telemetry.ts, docs/telemetry.md "Wake dispositions"): the per-disposition fields,
// wake / turn / cost / deliverable correlation, the dedup rule (same event and state counted once; avoided wakes counted per wake, never per
// item), estimated vs measured, continuation outcomes, failure events, secret / body exclusion, and the hourly export carrying it all with no
// eric-skills change. Synthetic data in temp dirs: never the live board.db or telemetry.db.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open as openDb } from '../src/db.ts';
import { ensureWorkLedger } from '../src/work-ledger.ts';
import { flushHeldWakes, wakeBot, type WakeEntry } from '../src/bot-wake.ts';
import { dispositionSeams, ensureDispositionLog, shadowBegin, shadowFinish } from '../src/disposition-log.ts';
import { claimRow, processDispositions, queueSeams } from '../src/disposition-queue.ts';
import { setContinuationOutcome } from '../src/disposition-telemetry.ts';
import type { DispositionState } from '../src/disposition.ts';
import { _resetTelemetryForTests, closeTelemetry } from '../src/telemetry.ts';
import { runReport } from '../src/telemetry-reports.ts';

type Json = Record<string, any>;
const T0 = '2026-12-25T12:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const A = 'a'.repeat(40);
const SEAMS = { ...dispositionSeams };
const QSEAMS = { ...queueSeams };
// Secret-shaped and body-shaped strings that must never reach telemetry (fake values, built at runtime).
const SECRETS = ['ghp_' + 'Z'.repeat(36), 'sk-ant-' + 'q'.repeat(40), 'xoxb-' + '1'.repeat(12) + '-' + 'k'.repeat(24), 'AKIA' + 'Q'.repeat(16)];
const BODIES = ['Please fix the flaky login test before merge', 'diff --git a/app.php', 'https://github.com/acme/app/pull/7#discussion', 'Judge the result.'];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ab-disp-tel-'));
  const prevDb = process.env.TELEMETRY_DB, prevRuns = process.env.CLAUDE_RUNS_DIR;
  process.env.TELEMETRY_DB = join(dir, 'telemetry.db');
  process.env.CLAUDE_RUNS_DIR = join(dir, 'runs');
  _resetTelemetryForTests();
  const db = openDb(join(dir, 'board.db'));
  ensureWorkLedger(db);
  ensureDispositionLog(db);
  const sent: Json[] = [];
  const send = async (p: Json) => { sent.push(p); return true; };
  const events = (where = "source = 'disposition'"): Json[] => {
    closeTelemetry();
    const t = new DatabaseSync(join(dir, 'telemetry.db'));
    try { return t.prepare(`SELECT * FROM events WHERE ${where} ORDER BY id`).all().map((r: any) => ({ ...r, meta: r.meta ? JSON.parse(r.meta) : null, metrics: r.metrics ? JSON.parse(r.metrics) : null })); } finally { t.close(); }
  };
  const rows = () => db.prepare('SELECT * FROM wake_dispositions ORDER BY id').all().map((r) => ({ ...r })) as Json[];
  const done = () => {
    closeTelemetry();
    if (prevDb === undefined) delete process.env.TELEMETRY_DB; else process.env.TELEMETRY_DB = prevDb;
    if (prevRuns === undefined) delete process.env.CLAUDE_RUNS_DIR; else process.env.CLAUDE_RUNS_DIR = prevRuns;
    _resetTelemetryForTests();
    Object.assign(dispositionSeams, SEAMS); Object.assign(queueSeams, QSEAMS);
  };
  return { dir, db, sent, send, events, rows, done };
}

/** Make the rules say "would avoid" (SUPPRESS) for these item keys, everything else as the real rules decide. */
const avoidFor = (keys: string[]) => {
  dispositionSeams.decide = (ev, s, p) => {
    const d = SEAMS.decide(ev, s, p);
    return keys.includes(String(ev.workItemId)) ? { ...d, disposition: 'SUPPRESS', reason: 'batch_unchanged', avoidsWake: true } : d;
  };
};
const ciItem = (key: string, extra: Partial<WakeEntry> = {}): WakeEntry => ({ key, kind: 'failed_check', ref: key, link: null, pr: 'rows-backend#7', sha: A, ...extra });

test('each disposition carries the PRD fields and correlates to the wake_outbox row the flow wake.delivered event names', async () => {
  const e = setup();
  try {
    avoidFor(['chk:rows-backend/7:lint']);
    const item = ciItem('chk:rows-backend/7:lint');
    assert.equal(await wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: e.send, task: 'pr-watch', at: at(0), refs: [item.key], items: [item], payload: { to_bot: 'Engineer', event: 'pr.watch' }, okLine: 'ok', failLine: 'no' }), true);
    assert.equal(e.sent.length, 1, 'shadow: the wake still went out');
    const outboxId = (e.db.prepare('SELECT id FROM wake_outbox').get() as Json).id;
    const [row] = e.events("kind = 'wake.disposition'");
    assert.deepEqual([row.outcome, row.trigger, row.pr, row.value_kind, row.correlation_id], ['SUPPRESS', 'pr-watch', 'rows-backend#7', 'estimated', e.rows()[0].event_id]);
    const m = row.meta;
    assert.deepEqual([m.family, m.reason, m.mode, m.work_item_id, m.continuation_outcome, m.avoided_basis, m.wake_id, m.wake_id_attribution, m.deliverable_key, m.route_failure],
      ['ci', 'batch_unchanged', 'shadow', 'chk:rows-backend/7:lint', null, 'estimated', outboxId, 'correlated', 'rows-backend#7', null]);
    assert.match(m.policy_version, /^a2-/);
    assert.match(m.event_id, /^[0-9a-f]{16}$/);
    assert.equal(m.count_key, e.rows()[0].idem_key);
    assert.deepEqual(row.metrics, { avoids_wake: 1, woke: 1, would_avoid: 1, counted: 1 });
    const [w] = e.events("kind = 'disposition.wake'");
    assert.deepEqual([w.outcome, w.correlation_id, w.value_kind, w.metrics.avoided_wakes_est, w.metrics.items], ['would_avoid', `wake:${outboxId}`, 'estimated', 1, 1]);
    const [flow] = e.events("source = 'flow' AND kind = 'wake.delivered'");
    assert.equal(flow.meta.wake_id, outboxId, 'same wake id as the flow event, so turn_attribution.wake_id joins it');
    assert.equal(flow.correlation_id, w.correlation_id);
  } finally { e.done(); }
});

test('dedup: the same event and state is counted once; the same event at a new state is a duplicate row with counted 0 and no avoided wake', () => {
  const e = setup();
  try {
    let attempts = 0;
    dispositionSeams.gather = () => ({ unknown: [], ci: { headSha: A, resolved: false, requiredPending: false, approvalsMissing: false, attempts, failureClass: 'code' } }) as DispositionState;
    const cb = (when: string) => shadowFinish(shadowBegin({ db: e.db, task: 'ci-wait', bot: 'engineer', at: when, event: 'ci.result', status: 'pending',
      items: [{ key: 'ci:rows-backend#7', kind: 'ci_result', pr: 'rows-backend#7', sha: A, state: 'pending' }] }), { outcome: 'sent', items: new Map() }, true);
    cb(at(0));
    cb(at(1)); // same event, same state: seen + 1, no new event
    attempts = 1;
    cb(at(2)); // same event, new state: a duplicate row
    assert.deepEqual(e.rows().map((r) => [r.seen, r.proc_state]), [[2, 'pending'], [1, 'duplicate']]);
    const rows = e.events("kind = 'wake.disposition'");
    assert.deepEqual(rows.map((r) => r.metrics.counted), [1, 0]);
    const wakes = e.events("kind = 'disposition.wake'");
    assert.deepEqual(wakes.map((w) => w.metrics.avoided_wakes_est), [1, 0], 'the duplicate re-send adds no avoided wake');
    const rep = report(e);
    assert.equal(rep('avoided_wakes'), 1);
    assert.equal(rep('dispositions', 'ci/DEFER/ci_pending'), 1);
    assert.equal(rep('duplicate_rows', 'ci'), 1);
    assert.equal(rep('items_would_avoid', 'ci'), 1, 'item-level counter counts the event once too');
  } finally { e.done(); }
});

test('a multi-item wake is avoided only when every item it carried would be; one wake is one count however many items', async () => {
  const e = setup();
  try {
    const a = ciItem('chk:rows-backend/7:a'), b = ciItem('chk:rows-backend/7:b'), c = ciItem('chk:rows-backend/8:c', { pr: 'rows-backend#8' }), d = ciItem('chk:rows-backend/8:d', { pr: 'rows-backend#8' });
    avoidFor([a.key, c.key, d.key]);
    const w = (items: WakeEntry[], when: string) => wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: e.send, task: 'pr-watch', at: when, refs: items.map((i) => i.key), items, payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'no' });
    await w([a, b], at(0));
    await w([c, d], at(1));
    const wakes = e.events("kind = 'disposition.wake'");
    assert.deepEqual(wakes.map((x) => [x.outcome, x.metrics.items, x.metrics.items_would_avoid, x.metrics.avoided_wakes_est]), [['would_wake', 2, 1, 0], ['would_avoid', 2, 2, 1]]);
    assert.equal(report(e)('avoided_wakes'), 1);
    assert.equal(report(e)('items_would_avoid', 'ci'), 3, 'item level is a different counter, never summed with wakes');
  } finally { e.done(); }
});

test('a held wake carries no estimate at admission; its settlement carries it once', async (t) => {
  process.env.AB_WAKE_COALESCE_MS = '180000';
  t.after(() => { delete process.env.AB_WAKE_COALESCE_MS; });
  const e = setup();
  try {
    const x = ciItem('chk:rows-backend/7:x'), y = ciItem('chk:rows-backend/7:y');
    avoidFor([x.key, y.key]);
    const w = (item: WakeEntry, when: string) => wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: e.send, task: 'pr-watch', at: when, refs: [item.key], items: [item], payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'no' });
    await w(x, at(0));
    await w(y, at(1)); // inside the burst window: held
    assert.equal(e.rows()[1].legacy, 'held');
    assert.equal(await flushHeldWakes(e.db, at(10), { send: e.send }), 1);
    assert.equal(await flushHeldWakes(e.db, at(11), { send: e.send }), 0);
    const wakes = e.events("kind = 'disposition.wake'");
    assert.deepEqual(wakes.map((v) => [v.outcome, v.meta.held_settlement, v.metrics.avoided_wakes_est ?? null]), [['would_avoid', false, 1], ['held', false, null], ['would_avoid', true, 1]]);
    assert.equal(report(e)('avoided_wakes'), 2);
  } finally { e.done(); }
});

test('cost: estimated avoided cost (turns of avoided wakes, each turn once) is kept apart from measured cost, and Cursor and Claude never summed', () => {
  const e = setup();
  try {
    dispositionSeams.gather = () => ({ unknown: [], ci: { headSha: A, resolved: false, requiredPending: false, approvalsMissing: false, attempts: 0, failureClass: 'code' } }) as DispositionState;
    const ins = e.db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, refs, payload, state, attempts, created_at, updated_at) VALUES (?, 'ci-wait', 'engineer', '[]', '{}', 'done', 1, ?, ?)");
    const cb = (key: string, when: string, status: string) => {
      ins.run('k' + key, when, when);
      shadowFinish(shadowBegin({ db: e.db, task: 'ci-wait', bot: 'engineer', at: when, event: 'ci.result', status, items: [{ key, kind: 'ci_result', pr: 'rows-backend#7', sha: A, state: status }] }), { outcome: 'sent', items: new Map() }, true);
    };
    cb('ci:rows-backend#7:one', at(0), 'pending'); // DEFER: would avoid
    cb('ci:rows-backend#7:two', at(1), 'pending'); // DEFER: would avoid, coalesced into the SAME turn as one
    cb('ci:rows-backend#7:three', at(2), 'failure'); // EXECUTE: needed
    const ids = (e.db.prepare('SELECT id FROM wake_outbox ORDER BY id').all() as Json[]).map((r) => r.id);
    assert.deepEqual(e.events("kind = 'disposition.wake'").map((w) => [w.meta.wake_id, w.metrics.avoided_wakes_est]), [[ids[0], 1], [ids[1], 1], [ids[2], 0]]);
    closeTelemetry();
    const t = new DatabaseSync(join(e.dir, 'telemetry.db'));
    const turn = t.prepare(`INSERT INTO turn_attribution (turn_id, bot, session_kind, root_turn_id, trigger_source, trigger_mechanism, trigger_attribution, root_trigger_source, root_trigger_mechanism,
      work_category, outcome, started_at, rules_version, row_sha, computed_at, cost_cents, claude_cost_usd, wake_id, deliverable_key)
      VALUES (?, 'Engineer', ?, ?, 'webhook', 'board_wake:ci-wait', 'correlated', 'webhook', 'board_wake:ci-wait', 'product_dev', 'waiting', ?, 1, 'x', ?, ?, ?, ?, 'rows-backend#7')`);
    turn.run(1, 'main', 1, at(0), at(0), 40, 1.5, ids[0]); // wake 1 started turn 1 (40 c) ...
    turn.run(2, 'subagent', 1, at(0), at(0), 10, 0, null); // ... with a subagent (10 c)
    turn.run(3, 'main', 3, at(2), at(2), 70, 0, ids[2]);   // wake 3 (needed) started turn 3
    t.prepare('UPDATE turn_attribution SET wake_id = ? WHERE turn_id = 2').run(ids[1]); // wake 2 is attributed to the same tree (subagent row)
    t.close();
    const rep = report(e);
    assert.equal(rep('avoided_wakes'), 2);
    assert.equal(rep('avoided_turns'), 1, 'two avoided wakes, one turn tree: counted once');
    assert.equal(rep('est_avoided_cost_cents', 'cursor'), 50, 'tree cost once (40 + 10), not per wake');
    assert.equal(rep('est_avoided_claude_usd', 'claude_code'), 1.5, 'Claude Code cost on its own row');
    assert.equal(rep('woken_cost_cents', 'cursor'), 120, 'measured (provider-reported) cost of every woken turn tree, each once');
    assert.equal(basis(e, 'est_avoided_cost_cents'), 'estimated');
    assert.equal(basis(e, 'woken_cost_cents'), 'provider_reported');
  } finally { e.done(); }
});

test('continuation outcome: nullable until set; set once per row and outcome; duplicates and free text refused', () => {
  const e = setup();
  try {
    let attempts = 0;
    dispositionSeams.gather = () => ({ unknown: [], ci: { headSha: A, resolved: false, requiredPending: false, approvalsMissing: false, attempts, failureClass: 'code' } }) as DispositionState;
    const cb = (when: string) => shadowFinish(shadowBegin({ db: e.db, task: 'ci-wait', bot: 'engineer', at: when, event: 'ci.result', status: 'success',
      items: [{ key: 'ci:rows-backend#7', kind: 'ci_result', pr: 'rows-backend#7', sha: A, state: 'success' }] }), { outcome: 'sent', items: new Map() }, true);
    cb(at(0)); attempts = 1; cb(at(1)); // second row is a duplicate
    const [r1, r2] = e.rows();
    assert.equal(r1.continuation_outcome, null);
    assert.equal(setContinuationOutcome(e.db, { eventId: r1.event_id, workItemId: 'ci:rows-backend#7', outcome: 'succeeded', workflow: 'php-check', at: at(3) }), 1);
    assert.equal(setContinuationOutcome(e.db, { eventId: r1.event_id, workItemId: 'ci:rows-backend#7', outcome: 'succeeded', workflow: 'php-check', at: at(4) }), 1);
    assert.equal(setContinuationOutcome(e.db, { eventId: r1.event_id, outcome: 'see https://x.test and run rm -rf', at: at(5) }), 0);
    assert.equal(setContinuationOutcome(e.db, { eventId: r1.event_id, outcome: 'ran', workflow: 'Run This Shell', at: at(5) }), 0);
    const [a1, a2] = e.rows();
    assert.deepEqual([a1.continuation_outcome, a1.continuation_workflow, a2.continuation_outcome], ['succeeded', 'php-check', null]);
    assert.equal(r2.proc_state, 'duplicate');
    const c = e.events("kind = 'disposition.continuation'");
    assert.equal(c.length, 1, 'the same outcome recorded twice is one event');
    assert.deepEqual([c[0].outcome, c[0].meta.workflow, c[0].meta.family, c[0].value_kind], ['succeeded', 'php-check', 'ci', 'measured']);
    assert.equal(report(e)('continuations', 'ci/succeeded'), 1);
  } finally { e.done(); }
});

test('failures: a processing error, an interrupted claim and retries exhausted are disposition.failure events with an error kind, never a message', () => {
  const e = setup();
  try {
    dispositionSeams.gather = () => ({ unknown: [], ci: { headSha: A, resolved: false, requiredPending: false, approvalsMissing: false, attempts: 0, failureClass: 'code' } }) as DispositionState;
    shadowFinish(shadowBegin({ db: e.db, task: 'ci-wait', bot: 'engineer', at: at(0), event: 'ci.result', status: 'pending',
      items: [{ key: 'ci:rows-backend#7', kind: 'ci_result', pr: 'rows-backend#7', sha: A, state: 'pending' }] }), { outcome: 'sent', items: new Map() }, true);
    const id = e.rows()[0].id;
    dispositionSeams.gather = () => { throw new TypeError('token ' + SECRETS[0] + ' leaked in a message'); };
    const p = processDispositions(e.db, at(10));
    assert.equal(p.repended, 1);
    assert.ok(claimRow(e.db, id, at(30)));
    processDispositions(e.db, at(60)); // reconciles the expired claim first
    processDispositions(e.db, at(75)); // 15 min backoff
    processDispositions(e.db, at(135)); // 60 min backoff: the last allowed attempt
    processDispositions(e.db, at(300)); // nothing left to do: no further event
    const f = e.events("kind = 'disposition.failure'");
    assert.deepEqual(f.map((x) => [x.outcome, x.metrics.attempt]), [['process_error', 1], ['claim_interrupted', 2], ['process_error', 3], ['process_error', 4], ['retries_exhausted', 5]]);
    assert.equal(e.rows()[0].proc_state, 'failed');
    assert.ok(f.some((x) => x.outcome === 'process_error' && x.meta.error_kind === 'TypeError'));
    assert.ok(f.some((x) => x.outcome === 'claim_interrupted'));
    assert.ok(!JSON.stringify(f).includes(SECRETS[0]) && !JSON.stringify(f).includes('leaked'));
    assert.ok(report(e)('failures', 'process_error') >= 1);
  } finally { e.done(); }
});

test('a wake that could not be routed is a route failure on its disposition', async () => {
  const e = setup();
  try {
    const item = ciItem('chk:rows-backend/7:z');
    assert.equal(await wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: async () => false, task: 'pr-watch', at: at(0), refs: [item.key], items: [item], payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'no' }), false);
    const [row] = e.events("kind = 'wake.disposition'");
    assert.equal(row.meta.route_failure, 'not_sent');
    assert.equal(report(e)('route_failures', 'not_sent'), 1);
    assert.equal(e.events("kind = 'disposition.wake'")[0].metrics.avoided_wakes_est, 0, 'no wake reached the bot: nothing avoided');
  } finally { e.done(); }
});

test('secret and body exclusion: payload text, labels, links and secret-shaped values never reach disposition telemetry', async () => {
  const e = setup();
  try {
    const item: WakeEntry = { key: 'chk:rows-backend/7:secret', kind: 'failed_check', ref: BODIES[0] + ' ' + SECRETS[0], link: BODIES[2], label: BODIES[0] + ' ' + SECRETS[1], pr: 'rows-backend#7', sha: A };
    await wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: e.send, task: 'pr-watch', at: at(0), refs: [item.key], items: [item],
      payload: { to_bot: 'Engineer', event: 'pr.watch', status: SECRETS[2], message: BODIES[0], summary: BODIES[3], diff: BODIES[1], token: SECRETS[3], instruction: SECRETS.join(' ') }, okLine: 'ok', failLine: 'no' });
    const r = e.rows()[0];
    setContinuationOutcome(e.db, { eventId: r.event_id, outcome: 'ran', at: at(1) });
    setContinuationOutcome(e.db, { eventId: r.event_id, outcome: SECRETS[0], at: at(1) });
    const dump = JSON.stringify(e.events());
    assert.ok(e.events().length >= 3);
    for (const s of [...SECRETS, ...BODIES, 'https://']) assert.ok(!dump.includes(s), 'leaked: ' + s.slice(0, 12));
  } finally { e.done(); }
});

test('telemetry never blocks a wake: an unwritable telemetry DB leaves the wake and the board row as they were', async () => {
  const e = setup();
  try {
    process.env.TELEMETRY_DB = '/proc/forbidden/telemetry.db';
    _resetTelemetryForTests();
    const item = ciItem('chk:rows-backend/7:q');
    assert.equal(await wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: e.send, task: 'pr-watch', at: at(0), refs: [item.key], items: [item], payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'no' }), true);
    assert.equal(e.sent.length, 1);
    assert.equal(e.rows().length, 1);
    assert.equal(setContinuationOutcome(e.db, { eventId: e.rows()[0].event_id, outcome: 'ran', at: at(1) }), 1, 'the board record stands without telemetry');
  } finally { e.done(); }
});

// The hourly GitHub export (eric-skills ops/telemetry-export.js, read-only here) carries every column of `events`, so the new fields need no
// exporter change. Runs the real exporter into a temp dir against a temp DB; skipped when the sibling checkout is not on this box.
const EXPORTER = join(process.env.ERIC_SKILLS_OPS ?? '/workspace/eric-skills/ops', 'telemetry-export.js');
test('the hourly export carries wake.disposition, disposition.wake, continuation and failure events with every PRD field, secret-scanned', { skip: !existsSync(EXPORTER) && 'eric-skills ops/telemetry-export.js not on this box' }, async () => {
  const e = setup();
  try {
    avoidFor(['chk:rows-backend/7:exp']);
    const item = ciItem('chk:rows-backend/7:exp', { label: BODIES[0] });
    await wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: e.send, task: 'pr-watch', at: at(0), refs: [item.key], items: [item], payload: { to_bot: 'Engineer', message: BODIES[0], token: SECRETS[0] }, okLine: 'ok', failLine: 'no' });
    setContinuationOutcome(e.db, { eventId: e.rows()[0].event_id, outcome: 'not_registered', at: at(1) });
    closeTelemetry();
    process.env.TELEMETRY_SCHEMA = new URL('../telemetry-schema.sql', import.meta.url).pathname; // manifest copies this repo's docs/telemetry.md
    const { exportTelemetry, verifyExport } = await import(EXPORTER);
    const out = join(e.dir, 'export');
    const stats = exportTelemetry({ db: join(e.dir, 'telemetry.db'), out, envPath: join(e.dir, 'no.env'), now: Date.now() + 2 * 3_600_000 });
    assert.deepEqual(stats.blocked, [], 'secret scan passed');
    assert.ok(stats.files >= 1);
    assert.equal(verifyExport(out).ok, true);
    const lines: Json[] = [];
    const walk = (d: string) => { for (const f of readdirSync(d, { withFileTypes: true })) { const p = join(d, f.name); if (f.isDirectory() && f.name !== 'schema') walk(p); else if (f.name.endsWith('.ndjson') && f.name !== 'index.ndjson') lines.push(...readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))); } };
    walk(out);
    const ev = lines.filter((l) => l.table === 'events' && l.source === 'disposition');
    const kinds = new Set(ev.map((l) => l.kind));
    for (const k of ['wake.disposition', 'disposition.wake', 'disposition.continuation']) assert.ok(kinds.has(k), k);
    const d = ev.find((l) => l.kind === 'wake.disposition')!;
    const meta = JSON.parse(d.meta);
    for (const f of ['family', 'reason', 'policy_version', 'event_id', 'work_item_id', 'mode', 'continuation_outcome', 'wake_id', 'avoided_basis', 'count_key', 'deliverable_key', 'route_failure']) assert.ok(f in meta, f);
    assert.deepEqual(JSON.parse(d.metrics), { avoids_wake: 1, woke: 1, would_avoid: 1, counted: 1 });
    assert.equal(JSON.parse(ev.find((l) => l.kind === 'disposition.wake')!.metrics).avoided_wakes_est, 1);
    const all = JSON.stringify(lines);
    for (const s of [...SECRETS, BODIES[0]]) assert.ok(!all.includes(s), 'exported: ' + s.slice(0, 12));
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    assert.ok(!manifest.excluded_columns.events, 'no events column is left out');
    assert.ok(readFileSync(join(out, 'schema', 'telemetry.md'), 'utf8').includes('disposition.wake'), 'the export ships the definitions');
  } finally { delete process.env.TELEMETRY_SCHEMA; e.done(); }
});

function report(e: { dir: string }) {
  closeTelemetry();
  const t = new DatabaseSync(join(e.dir, 'telemetry.db'), { readOnly: true });
  try {
    const rows = runReport(t, 'disposition-telemetry', '2026-01-01T00:00:00.000Z') as Json[];
    return (metric: string, key?: string): number => rows.filter((r) => r.metric === metric && (key === undefined || r.key === key)).reduce((s, r) => s + Number(r.n ?? 0), 0);
  } finally { t.close(); }
}
function basis(e: { dir: string }, metric: string): string | undefined {
  closeTelemetry();
  const t = new DatabaseSync(join(e.dir, 'telemetry.db'), { readOnly: true });
  try { return (runReport(t, 'disposition-telemetry', '2026-01-01T00:00:00.000Z') as Json[]).find((r) => r.metric === metric)?.basis as string | undefined; } finally { t.close(); }
}
