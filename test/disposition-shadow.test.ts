// Shadow disposition logging (src/disposition-log.ts) at the wake choke points: one wake_dispositions row per logical event, next to what the
// legacy path did, and NO change to what wakes, when, or what it says, even when the new code throws. Synthetic data; fixtures are sanitized
// shapes of real events (test/fixtures/disposition/events.json, every id faked).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open as openDb } from '../src/db.ts';
import { ensureWorkLedger } from '../src/work-ledger.ts';
import { flushHeldWakes, wakeBot, type WakeEntry } from '../src/bot-wake.ts';
import { dispositionSeams, ensureDispositionLog, ENFORCEMENT_HOOKS } from '../src/disposition-log.ts';
import { loadDispositionModes } from '../src/config.ts';
import { createApp } from '../src/server.ts';
import { addTask } from '../src/board.ts';
import { runReviewPushWatch } from '../src/review-push-watch.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { env } from './helpers.ts';

type Json = Record<string, any>;
const FX = JSON.parse(readFileSync(new URL('./fixtures/disposition/events.json', import.meta.url), 'utf8'));
const T0 = '2026-12-25T12:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const SEAMS = { ...dispositionSeams };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ab-disp-'));
  process.env.CLAUDE_RUNS_DIR = join(dir, 'runs');
  process.env.TOOLING_SYNC_STATE = join(dir, 'tooling-sync-state.json');
  const db = openDb(join(dir, 'board.db'));
  ensureWorkLedger(db);
  const sent: Json[] = [];
  const send = async (p: Json) => { sent.push(p); return true; };
  /** Wakes like ops/wake-bot.mjs does with a fixture request. */
  const wake = (req: Json, when = at(0)) => wakeBot({ db, kind: req.kind ?? 'act', bot: String(req.bot).toLowerCase(), send, task: req.task, at: when,
    refs: req.items.map((i: Json) => i.key), items: req.items, payload: { ...req.payload, to_bot: req.bot }, track: req.track !== false, okLine: 'ok', failLine: 'no' });
  const rows = () => { ensureDispositionLog(db); return db.prepare('SELECT * FROM wake_dispositions ORDER BY id').all().map((r) => ({ ...r })) as Json[]; };
  return { dir, db, sent, send, wake, rows };
}
const restore = () => Object.assign(dispositionSeams, SEAMS);

test('fixtures through wakeBot: one row per item with family, rule outcome, versions and what the legacy path did', async () => {
  const e = setup();
  mkdirSync(join(e.dir, 'runs', 'fx-launch-0001'), { recursive: true });
  writeFileSync(join(e.dir, 'runs', 'fx-launch-0001', 'result.json'), JSON.stringify(FX.claude_result_ok));
  writeFileSync(join(e.dir, 'runs', 'fx-launch-0001', 'meta.json'), JSON.stringify({ status: 'ok', ended_at: at(-1), pr: 9001 }));
  writeFileSync(process.env.TOOLING_SYNC_STATE!, JSON.stringify({ repos: { 'agent-board': { push_failures: 0, alerts: {} } } }));
  for (const k of ['claude_finished', 'ci_failed', 'tooling_conflict', 'review_push']) assert.equal(await e.wake(FX[k]), true, k);
  assert.equal(e.sent.length, 4, 'every legacy wake still went out');
  const got = e.rows().map((r) => [r.task, r.family, r.disposition, r.reason, r.woke, r.legacy, r.mode, r.requested_mode]);
  assert.deepEqual(got, [
    ['claude-launch', 'claude_lifecycle', 'EXECUTE', 'completion_needs_review', 1, 'sent', 'shadow', 'shadow'],
    ['ci-wait', 'ci', 'EXECUTE', 'unknown_state', 1, 'sent', 'shadow', 'shadow'], // no cached PR in the feed: current state unknown, so the legacy wake
    ['tooling-sync', 'tooling_sync', 'ESCALATE', 'tooling_sync_conflict', 1, 'sent', 'shadow', 'shadow'],
    ['review-push-watch', 'pr_update', 'EXECUTE', 'pr_comparison_unknown', 1, 'sent', 'shadow', 'shadow'],
  ]);
  for (const r of e.rows()) {
    assert.match(r.event_id, /^[0-9a-f]{16}$/);
    assert.match(r.state_version, /^[0-9a-f]{16}$/);
    assert.ok(r.policy_version);
    assert.equal(r.would_avoid, 0);
  }
  // Never a body, summary, prompt or link: only ids, codes and versions.
  const dump = JSON.stringify(e.rows());
  for (const secretish of ['Done.', 'merge conflict in', 'Judge the result', 'Implemented the fake change', 'https://']) assert.ok(!dump.includes(secretish), secretish);
});

test('claude completion: exit code 0 with no structured outcome escalates; a missing result.json escalates', async () => {
  const e = setup();
  mkdirSync(join(e.dir, 'runs', 'fx-launch-0002'), { recursive: true });
  writeFileSync(join(e.dir, 'runs', 'fx-launch-0002', 'result.json'), JSON.stringify(FX.claude_result_exit0_no_outcome));
  const req = (id: string) => ({ ...FX.claude_finished, items: [{ ...FX.claude_finished.items[0], key: 'claude:' + id }] });
  await e.wake(req('fx-launch-0002'));
  await e.wake(req('fx-launch-0003'));
  assert.deepEqual(e.rows().map((r) => [r.disposition, r.reason]), [['ESCALATE', 'completion_result_ambiguous'], ['ESCALATE', 'completion_result_missing']]);
  assert.equal(e.sent.length, 2);
});

test('CI with a cached PR: a failure at a head the feed has moved past escalates (changed head); legacy still wakes', async () => {
  const e = setup();
  e.db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ mine: [{ repo: 'rows-backend', repo_full: 'ROWSHR/rows-backend', number: 9002, head_sha: '7'.repeat(40), ci: 'failing', checks: { pending: 0 }, review_decision: 'APPROVED' }] }), T0);
  await e.wake(FX.ci_failed);
  const [r] = e.rows();
  assert.deepEqual([r.family, r.disposition, r.reason, r.woke], ['ci', 'ESCALATE', 'ci_head_changed', 1]);
});

test('legacy dedup and handled items: rows say what the legacy path did (deduped / handled), and the rules agree it is not news', async () => {
  const e = setup();
  const item: WakeEntry = { key: 'chk:rows-backend/7:test', kind: 'failed_check', ref: 'x', link: null, pr: 'rows-backend#7', sha: 'a'.repeat(40) };
  const w = (when: string) => wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: e.send, task: 'pr-watch', at: when, refs: [item.key], items: [item], payload: { to_bot: 'Engineer', event: 'pr.watch' }, okLine: 'ok', failLine: 'no' });
  assert.equal(await w(at(0)), true);
  assert.equal(await w(at(1)), true, 'deduped wake still reports delivered to its caller');
  assert.equal(e.sent.length, 1);
  const [first, second] = e.rows();
  assert.deepEqual([first.legacy, first.woke], ['sent', 1]);
  assert.deepEqual([second.legacy, second.woke, second.disposition, second.reason, second.would_avoid], ['deduped', 0, 'SUPPRESS', 'batch_unchanged', 0]);
  assert.equal(first.event_id, second.event_id, 'same logical event');

  e.db.prepare("INSERT INTO work_items (id, kind, pr, sha, owner, state, attempts, wake_key, first_seen_at, updated_at, resolved_at) VALUES ('w1', 'failed_check', 'rows-backend#7', ?, 'Engineer', 'resolved', 0, ?, ?, ?, ?)")
    .run('a'.repeat(40), 'chk:rows-backend/7:lint', at(0), at(5), at(5));
  const lint = { ...item, key: 'chk:rows-backend/7:lint' };
  await wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: e.send, task: 'work-ledger', at: at(2), refs: [lint.key], items: [lint], payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'no' });
  const h = e.rows().at(-1)!;
  assert.deepEqual([h.legacy, h.woke, h.disposition, h.reason], ['handled:work_resolved', 0, 'SUPPRESS', 'ci_already_resolved']);
});

test('a held burst wake is logged woke NULL, then settled when the flush sends it', async (t) => {
  process.env.AB_WAKE_COALESCE_MS = '180000';
  t.after(() => { delete process.env.AB_WAKE_COALESCE_MS; });
  const e = setup();
  await e.wake(FX.tooling_conflict, at(0));
  await e.wake({ ...FX.ci_failed, bot: 'Grok Bot' }, at(1));
  const held = e.rows()[1];
  assert.deepEqual([held.legacy, held.woke], ['held', null]);
  assert.equal(await flushHeldWakes(e.db, at(10), { send: e.send }), 1);
  const after = e.rows()[1];
  assert.deepEqual([after.legacy, after.woke], ['held:sent', 1]);
});

test('reminder DEFER carries the durable deadline (first wake + policy) in the row', async () => {
  const e = setup();
  const key = 'chk:rows-backend/7:test';
  e.db.prepare("INSERT INTO work_items (id, kind, pr, sha, owner, state, waiting_on, attempts, wake_key, first_seen_at, updated_at) VALUES ('w1', 'failed_check', 'rows-backend#7', 'x', 'Engineer', 'waiting', 'ci_running', 1, ?, ?, ?)").run(key, T0, T0);
  e.db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, woken_at, retries, state, updated_at, wake_kind) VALUES (?, 'pr', 'Engineer', ?, 'rows-backend#7', 'l', ?, 0, 'waiting', ?, 'act')").run('pr:Engineer:' + key, key, T0, T0);
  const item: WakeEntry = { key, kind: 'failed_check', ref: 'x', link: null, pr: 'rows-backend#7' };
  const remind = (when: string) => wakeBot({ db: e.db, kind: 'act', bot: 'engineer', send: e.send, task: 'rewake', at: when, refs: [key, when], items: [item], payload: { to_bot: 'Engineer', event: 'bot.rewake' }, track: false, okLine: 'ok', failLine: 'no' });
  await remind(at(10));
  await remind(at(20));
  const [a, b] = e.rows();
  assert.equal(a.reason, 'unknown_state', 'the first reminder has no earlier dependency to compare: legacy wake');
  assert.deepEqual([b.disposition, b.reason, b.defer_until, b.woke, b.would_avoid], ['DEFER', 'reminder_dependency_unchanged', at(60), 1, 1]);
  assert.equal(e.sent.length, 2, 'shadow: both reminders still went out');
});

test('SHADOW CHANGES NOTHING: same webhook calls, payloads and return values with the new code throwing at every seam', async (t) => {
  t.after(restore);
  const run = async () => {
    const e = setup();
    const results = [];
    for (const k of ['claude_finished', 'ci_failed', 'tooling_conflict', 'review_push', 'ci_failed']) results.push(await e.wake(FX[k], at(results.length)));
    return { results, sent: e.sent, rows: e.rows().length };
  };
  restore();
  const baseline = await run();
  assert.ok(baseline.rows > 0);
  for (const seam of ['gather', 'decide', 'modes', 'policy'] as const) {
    restore();
    (dispositionSeams as any)[seam] = () => { throw new Error('injected ' + seam + ' failure'); };
    const broken = await run();
    assert.deepEqual(broken.results, baseline.results, seam + ': return values');
    assert.deepEqual(broken.sent, baseline.sent, seam + ': webhook payloads, byte for byte');
  }
  // A DB the shadow cannot write (table blocked by a view of the same name) still wakes.
  restore();
  const e = setup();
  e.db.exec('CREATE VIEW wake_dispositions AS SELECT 1 AS x');
  assert.equal(await e.wake(FX.ci_failed), true);
  assert.equal(e.sent.length, 1);
});

test('kill switch and per-family flags: off logs nothing, enforce is inert (still shadow, still wakes)', async (t) => {
  t.after(() => { delete process.env.AB_DISPOSITION; delete process.env.AB_DISPOSITION_CI; delete process.env.AB_DISPOSITION_TOOLING_SYNC; });
  assert.equal(ENFORCEMENT_HOOKS.size, 0, 'no family enforces in this build');
  process.env.AB_DISPOSITION = 'off';
  let e = setup();
  await e.wake(FX.ci_failed);
  assert.equal(e.sent.length, 1);
  assert.equal(e.rows().length, 0);
  delete process.env.AB_DISPOSITION;
  // The kill file next to the board DB is the same switch, for every process (ops/wake-bot.mjs runs in its own).
  const killFile = join(e.dir, 'disposition.off');
  process.env.AB_DISPOSITION_KILL_FILE = killFile;
  writeFileSync(killFile, '');
  await e.wake(FX.tooling_conflict);
  assert.equal(e.sent.length, 2);
  assert.equal(e.rows().length, 0);
  delete process.env.AB_DISPOSITION_KILL_FILE;
  process.env.AB_DISPOSITION_CI = 'off';
  process.env.AB_DISPOSITION_TOOLING_SYNC = 'enforce';
  e = setup();
  await e.wake(FX.ci_failed);
  await e.wake(FX.tooling_conflict);
  assert.equal(e.sent.length, 2);
  assert.deepEqual(e.rows().map((r) => [r.family, r.mode, r.requested_mode]), [['tooling_sync', 'shadow', 'enforce']]);
  assert.deepEqual(Object.values(loadDispositionModes({}).families), ['shadow', 'shadow', 'shadow', 'shadow', 'shadow', 'shadow', 'shadow']);
});

test("Eric's answer through the forward is logged as decision_answer -> scoped agent session, delivered unchanged", async () => {
  const e = setup();
  e.db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ decisions: [{ id: 'fx-decision-1', title: 'T', question: 'Q?', raised_by: 'Engineer', status: 'open', created_at: T0, options: [{ id: 'approve', label: 'Approve' }] }] }), T0);
  const up: Json[] = [];
  const app = createApp(e.db, env().clock, { ui: { webhook: { url: 'https://hooks.example.test/p', auth: 'Bearer x' }, fetchImpl: async (_u: string, init: any) => (up.push(JSON.parse(init.body)), { ok: true, status: 200 }), runAb: async () => ({ code: 0 }) } as any });
  const res = await app.request('/__ab/webhook', { method: 'POST', body: JSON.stringify(FX.decision_answer), headers: { 'Content-Type': 'application/json', Host: 'board.test' } });
  assert.ok(res.status < 500);
  assert.equal(up.length, 1, 'the answer was forwarded once');
  const r = e.rows().find((x) => x.task === 'forward')!;
  assert.deepEqual([r.family, r.disposition, r.reason, r.woke, r.legacy], ['decision_answer', 'EXECUTE', 'decision_agent_session', 1, 'sent']);
});

test('task answers through notify get one row each, and notify result is unchanged', async () => {
  const e = setup();
  const c = env().clock;
  addTask(e.db, { id: 't1', title: 'T' }, c);
  const app = createApp(e.db, c, { notify: async () => 'sent' });
  const res = await app.request('/api/tasks/t1/message', { method: 'POST', body: JSON.stringify({ text: 'synthetic' }), headers: { 'Content-Type': 'application/json' } });
  assert.equal(res.status, 200);
  const r = e.rows().find((x) => x.task === 'notify')!;
  assert.deepEqual([r.family, r.work_item_id, r.woke, r.legacy], ['decision_answer', 'task:t1', 1, 'sent']);
});

test('review-push pushes the watcher already skipped are logged with woke 0 and the rule outcome', async () => {
  const e = setup();
  const cfg = loadReviewPushConfig({});
  const pr = (sha: string) => ({ number: 9003, url: 'https://github.com/ROWSHR/rows-backend/pull/9003', title: 'PR 9003', headRefOid: sha, baseRefName: 'main', author: { login: 'teammate' } });
  let list = [pr('a'.repeat(40))];
  const gh = async (args: string[]) => (args[0] === 'pr' ? JSON.stringify(list) : /reviews$/.test(args[1]) ? '' : /commits$/.test(args[1]) ? 'p1' : (() => { throw new Error('no compare'); })());
  const run = (noop: any) => runReviewPushWatch(e.db, { gh, send: e.send as any, now: () => new Date(T0), config: cfg, unchangedEdits: () => false, noop: () => noop, mergePass: () => null as any });
  await run(null);
  list = [pr('b'.repeat(40))];
  await run({ reason: 'same_tree', from: 'a'.repeat(40) });
  const skip = e.rows().find((r) => r.legacy === 'noop:same_tree')!;
  assert.deepEqual([skip.family, skip.disposition, skip.reason, skip.woke, skip.would_avoid], ['pr_update', 'SUPPRESS', 'pr_noop_proven', 0, 0]);
});

test('migration is additive and idempotent: an existing DB with rows keeps them across re-opens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-disp-mig-'));
  const db = new DatabaseSync(join(dir, 'b.db'));
  ensureDispositionLog(db);
  db.prepare("INSERT INTO wake_dispositions (event_id, family, disposition, reason, policy_version, state_version, mode, requested_mode, legacy, avoids_wake, bot, task, at) VALUES ('e', 'ci', 'EXECUTE', 'ci_green', 'p', 's', 'shadow', 'shadow', 'sent', 0, 'b', 't', 'now')").run();
  ensureDispositionLog(db);
  ensureDispositionLog(db);
  assert.equal((db.prepare('SELECT count(*) AS n FROM wake_dispositions').get() as { n: number }).n, 1);
});
