// Turn attribution (src/turn-attribution.ts, schema v10). Synthetic data only (public repo): placeholder ids, timestamps before 2024.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { _resetTelemetryForTests, closeTelemetry } from '../src/telemetry.ts';
import { openCollectorDb, runPass, getState } from '../src/usage-collector.ts';
import { classifyDelivery, computeTurnAttribution, normPr, refsFromCard, sessionKind, outcomeOf, emptyFacts } from '../src/turn-attribution.ts';
import { runReport } from '../src/telemetry-reports.ts';

let db: DatabaseSync;
const T0 = Date.parse('2023-06-01T12:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const SINCE = at(-60), UNTIL = at(600);
const owners = new Map([['<eng-main>', 'Engineer'], ['<plan-main>', 'Planner'], ['<egg-main>', 'dr eggbot']]);
let n = 0;

function turn(bot: string, session: string, inv: string, startMin: number, endMin = startMin, o: { cit?: number; cents?: number; legacy?: string } = {}): number {
  const h = 'h';
  const r = db.prepare(`INSERT INTO bot_turns (bot, session_id, invocation_id, started_at, last_seen_at, calls, start_hash, end_hash,
    start_cards_hash, start_heads_hash, start_ci_hash, end_cards_hash, end_heads_hash, end_ci_hash, changed_in_turn, changed_since_prev_turn)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(bot, session, inv, at(startMin), at(endMin), h, h, h, h, h, h, h, h, o.cit ?? 0);
  const id = Number(r.lastInsertRowid);
  db.prepare(`INSERT INTO bot_turn_costs (turn_id, bot, session_id, invocation_id, steps, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
    cost_cents, first_step_at, last_step_at, shared_request, computed_at) VALUES (?, ?, ?, ?, 3, 10, 5, 100, 0, ?, ?, ?, 0, ?)`)
    .run(id, bot, session, inv, o.cents ?? 10, at(startMin), at(endMin), at(endMin));
  ev({ source: 'ab_cli', kind: 'turn.started', bot, session, inv, min: startMin, outcome: o.legacy ?? 'unprompted', uid: `turn:${bot}:${inv}` });
  return id;
}
function ev(e: { source: string; kind: string; min: number; bot?: string | null; session?: string | null; inv?: string | null; outcome?: string | null; pr?: string | null; ticket?: string | null; meta?: object; metrics?: object; uid?: string; parent?: string }) {
  db.prepare(`INSERT INTO events (event_uid, occurred_at, source, kind, outcome, bot, session_id, invocation_id, pr, ticket, meta, metrics, parent_invocation_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(e.uid ?? `<ev-${++n}>`, at(e.min), e.source, e.kind, e.outcome ?? null, e.bot ?? null, e.session ?? null,
    e.inv ?? null, e.pr ?? null, e.ticket ?? null, e.meta ? JSON.stringify(e.meta) : null, e.metrics ? JSON.stringify(e.metrics) : null, e.parent ?? null);
}
const row = (id: number) => db.prepare('SELECT * FROM turn_attribution WHERE turn_id = ?').get(id) as any;
const run = () => computeTurnAttribution(db, { since: SINCE, until: UNTIL, owners, now: () => T0 + 700 * 60_000 });

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-attr-'));
  process.env.TELEMETRY_DB = join(dir, 'telemetry.db');
  _resetTelemetryForTests();
  db = openCollectorDb(process.env.TELEMETRY_DB);
});
afterEach(() => { db.close(); closeTelemetry(); });

test('classifyDelivery: people, worker results, outside events and board timers; undelivered rows start nothing', () => {
  assert.deepEqual(classifyDelivery('webhook', 'forward.decision.answered', 'delivered', { actor: 'human' }), { source: 'human', mechanism: 'board_human:decision.answered', rank: 0 });
  assert.equal(classifyDelivery('webhook', 'deliver.claude_code.result', 'delivered', {})?.mechanism, 'worker_result:claude_code');
  assert.equal(classifyDelivery('webhook', 'deliver.planner_video.result', 'delivered', {})?.mechanism, 'worker_result:video');
  assert.equal(classifyDelivery('webhook', 'deliver.pr.watch', 'delivered', {})?.source, 'webhook');
  assert.equal(classifyDelivery('webhook', 'deliver.ask.rewake', 'delivered', {})?.source, 'scheduler');
  assert.equal(classifyDelivery('wake', 'rewake', 'woken-answered', {})?.source, 'scheduler');
  assert.equal(classifyDelivery('flow', 'wake.delivered', 'delivered', { task: 'pr-watch' })?.mechanism, 'board_wake:pr-watch');
  assert.equal(classifyDelivery('webhook', 'deliver.pr.watch', 'failed', {}), null);
  assert.equal(classifyDelivery('webhook', 'slack.send', 'slack_send', {}), null);
});

test('refs: PR and card-id conventions', () => {
  assert.equal(normPr('2519'), 'rows-backend#2519');
  assert.equal(normPr('rows-backend#2519'), 'rows-backend#2519');
  assert.equal(normPr('ROWSHR/rows-backend#12'), 'rows-backend#12');
  assert.equal(normPr('https://github.com/acme/app/pull/7'), 'app#7');
  assert.equal(normPr('not a pr'), null);
  assert.deepEqual(refsFromCard('planner-rows-7237-intake'), { ticket: 'ROWS-7237', pr: null });
  assert.deepEqual(refsFromCard('qa-pr-2450-review'), { ticket: null, pr: 'rows-backend#2450' });
  assert.equal(sessionKind('sand-subagent-x', 'QA', owners), 'subagent');
  assert.equal(sessionKind('<egg-main>', 'Planner', owners), 'other_bot_session');
});

test('outcome order: made something beats checked something beats a repeat; help-only turns are no-ops', () => {
  const f = emptyFacts(); f.metaReads = 2;
  assert.equal(outcomeOf(f, { repeatOf: null, changedInTurn: 0, triggerSource: 'webhook' }).outcome, 'no_op');
  const g = emptyFacts(); g.artifacts.reviews = 1;
  assert.equal(outcomeOf(g, { repeatOf: 3, changedInTurn: 0, triggerSource: 'webhook' }).outcome, 'verification');
  g.artifacts.commits = 1;
  assert.equal(outcomeOf(g, { repeatOf: 3, changedInTurn: 0, triggerSource: 'webhook' }).outcome, 'implementation');
  const w = emptyFacts(); w.bookkeeping = 1;
  assert.equal(outcomeOf(w, { repeatOf: null, changedInTurn: 0, triggerSource: 'scheduler' }).outcome, 'waiting');
});

test('a card answer logged after the turn began still starts it (webhook round-trip race), not "unprompted"', () => {
  const t = turn('Engineer', '<eng-main>', '<inv-1>', 10, 12);
  ev({ source: 'webhook', kind: 'forward.decision.answered', outcome: 'delivered', bot: 'Engineer', min: 10.3, meta: { actor: 'human', decision_id: 'engineer-pr-12-x' } });
  run();
  const r = row(t);
  assert.equal(r.trigger_source, 'human');
  assert.equal(r.trigger_mechanism, 'board_human:decision.answered');
  assert.ok(r.trigger_lag_ms < 0, 'logged after the first ab call');
  assert.equal(r.legacy_trigger, 'unprompted');
});

test('subagents: linked to the parent turn, charged to its root trigger, inheriting its deliverable', () => {
  ev({ source: 'flow', kind: 'wake.delivered', outcome: 'delivered', bot: 'Planner', min: 19, meta: { task: 'planner-video' } });
  const parent = turn('Planner', '<plan-main>', '<inv-p>', 20, 40);
  ev({ source: 'ab_cli', kind: 'ab.context', outcome: 'ok', bot: 'Planner', session: '<plan-main>', inv: '<inv-p>', min: 20.5, ticket: 'ROWS-7', meta: { args_shape: ['--card', 'planner-rows-7-intake'] } });
  const sub = turn('QA', 'sand-subagent-a', '<inv-s0>', 21, 22); // another bot's subagent: not Planner's child
  const child = turn('Planner', 'sand-subagent-b', '<inv-c>', 22, 35, { cents: 50 });
  ev({ source: 'ab_cli', kind: 'ab.help', outcome: 'ok', bot: 'Planner', session: 'sand-subagent-b', inv: '<inv-c>', min: 23 });
  ev({ source: 'subprocess', kind: 'video.production', outcome: 'built', bot: 'Planner', inv: '<inv-c>', min: 30, ticket: 'ROWS-7', metrics: { render_ms: 60000, tts_ms: 0, assembly_ms: 0, validate_ms: 0 } });
  run();
  const p = row(parent), c = row(child);
  assert.equal(p.trigger_source, 'webhook');
  assert.equal(p.trigger_mechanism, 'board_wake:planner-video');
  assert.equal(c.trigger_source, 'agent');
  assert.equal(c.trigger_mechanism, 'subagent_spawn');
  assert.equal(c.parent_turn_id, parent);
  assert.equal(c.root_turn_id, parent);
  assert.equal(c.root_trigger_mechanism, 'board_wake:planner-video');
  assert.equal(c.deliverable_key, 'ROWS-7');
  assert.equal(c.work_category, 'product_dev');
  assert.equal(c.videos, 1);
  assert.equal(c.video_ms, 60000);
  assert.equal(c.outcome, 'implementation');
  assert.equal(row(sub).parent_turn_id, null);
  const tree = db.prepare('SELECT * FROM turn_trees WHERE root_turn_id = ?').get(parent) as any;
  assert.equal(tree.turns, 2);
  assert.equal(tree.cost_cents, 60);
  assert.equal(tree.videos, 1);
});

// Cost audit Dec 29 2026: Planner's fresh routine run (8618) spawned subagent 8619 and waited for it, but the time heuristic charged both
// to main turn 8590; and Engineer main 8603 spawned 12 committing subagents yet counted as an avoidable no_op.
test('confirmed parentage: a subagent naming its spawner links to it (exact), even a routine run, not the latest main turn', () => {
  const main = turn('Planner', '<plan-main>', '<inv-main>', 0, 2);
  const routine = turn('Planner', 'sand-subagent-routine', '<inv-r>', 30, 45);
  ev({ source: 'ab_cli', kind: 'ab.brief', outcome: 'ok', bot: 'Planner', session: 'sand-subagent-routine', inv: '<inv-r>', min: 30.1, meta: { args_shape: ['planner-rows-7-intake', '--bot', 'Planner'] } });
  const nested = turn('Planner', 'sand-subagent-nested', '<inv-n>', 31, 44, { cents: 90 });
  ev({ source: 'ab_cli', kind: 'ab.context', outcome: 'ok', bot: 'Planner', session: 'sand-subagent-nested', inv: '<inv-n>', min: 31.1, parent: '<inv-r>' });
  const selfNamed = turn('Planner', 'sand-subagent-self', '<inv-x>', 50, 51);
  ev({ source: 'ab_cli', kind: 'ab.help', outcome: 'ok', bot: 'Planner', session: 'sand-subagent-self', inv: '<inv-x>', min: 50.1, parent: '<inv-x>' });
  run();
  const n1 = row(nested), r = row(routine);
  assert.equal(n1.parent_turn_id, routine);
  assert.equal(n1.trigger_mechanism, 'subagent_spawn:confirmed');
  assert.equal(n1.trigger_attribution, 'exact');
  assert.equal(n1.root_turn_id, main, 'the routine run itself is still correlated to the main turn, so the tree roots there');
  assert.equal(n1.depth, 2);
  assert.equal(r.trigger_attribution, 'correlated');
  assert.equal(n1.deliverable_key, 'card:planner-rows-7-intake', 'inherits the routine run\'s deliverable');
  assert.equal(row(selfNamed).trigger_attribution, 'correlated', 'a turn naming itself is not a confirmed child');
});

test('delegation: a parent whose subagents made things is administrative / delegation_productive, never no_op; a late correlated child does not count', () => {
  ev({ source: 'webhook', kind: 'forward.decision.answered', outcome: 'delivered', bot: 'Engineer', min: 9.5, meta: { actor: 'human' } });
  const parent = turn('Engineer', '<eng-main>', '<inv-p>', 10, 14);
  const a = turn('Engineer', 'sand-subagent-a', '<inv-a>', 11, 30);
  ev({ source: 'flow', kind: 'lifecycle.changes_committed', bot: 'Engineer', inv: '<inv-a>', min: 25, metrics: { commits: 3 } });
  const b = turn('Engineer', 'sand-subagent-b', '<inv-b>', 12, 20);
  ev({ source: 'ab_cli', kind: 'ab.help', outcome: 'ok', bot: 'Engineer', session: 'sand-subagent-b', inv: '<inv-b>', min: 12.5, parent: '<inv-p>' });
  const lone = turn('Engineer', '<eng-main>', '<inv-q>', 200, 201);
  const late = turn('Engineer', 'sand-subagent-late', '<inv-l>', 380, 381);
  run();
  assert.deepEqual([row(parent).outcome, row(parent).outcome_basis], ['administrative', 'delegation_productive']);
  assert.equal(row(a).outcome, 'implementation');
  assert.equal(row(b).trigger_attribution, 'exact');
  assert.equal(row(late).parent_turn_id, lone, 'still correlated to the latest main turn within 6 h');
  assert.deepEqual([row(lone).outcome, row(lone).outcome_basis], ['no_op', 'nothing_observed'], 'a child 3 h after the turn ended is not its delegation');
  assert.equal((db.prepare("SELECT spend_class FROM turn_spend WHERE turn_id = ?").get(parent) as any).spend_class, 'overhead');
});

test('repeat_same_trigger needs a real nudge: two parentless routine runs or two worker results on one PR are not repeats; two pr-watch wakes are', () => {
  const pr = (bot: string, sess: string, inv: string, min: number) => ev({ source: 'ab_cli', kind: 'ab.context', outcome: 'ok', bot, session: sess, inv, min, pr: 'rows-backend#45' });
  const g1 = turn('Grok Bot', 'sand-subagent-g1', '<inv-g1>', 0, 2); pr('Grok Bot', 'sand-subagent-g1', '<inv-g1>', 0.5);
  const g2 = turn('Grok Bot', 'sand-subagent-g2', '<inv-g2>', 9, 11); pr('Grok Bot', 'sand-subagent-g2', '<inv-g2>', 9.5);
  ev({ source: 'webhook', kind: 'deliver.claude_code.result', outcome: 'delivered', bot: 'Engineer', min: 99.5 });
  const w1 = turn('Engineer', '<eng-main>', '<inv-w1>', 100, 101); pr('Engineer', '<eng-main>', '<inv-w1>', 100.5);
  ev({ source: 'webhook', kind: 'deliver.claude_code.result', outcome: 'delivered', bot: 'Engineer', min: 119.5 });
  const w2 = turn('Engineer', '<eng-main>', '<inv-w2>', 120, 121); pr('Engineer', '<eng-main>', '<inv-w2>', 120.5);
  ev({ source: 'flow', kind: 'wake.delivered', outcome: 'delivered', bot: 'QA', min: 199.5, meta: { task: 'pr-watch' } });
  const p1 = turn('QA', '<qa-main>', '<inv-p1>', 200, 201); pr('QA', '<qa-main>', '<inv-p1>', 200.5);
  ev({ source: 'flow', kind: 'wake.delivered', outcome: 'delivered', bot: 'QA', min: 219.5, meta: { task: 'pr-watch' } });
  const p2 = turn('QA', '<qa-main>', '<inv-p2>', 220, 221); pr('QA', '<qa-main>', '<inv-p2>', 220.5);
  run();
  assert.equal(row(g2).duplicate_of_turn_id, null, 'parentless routine runs have no nudge identity');
  assert.equal(row(w2).duplicate_of_turn_id, null, 'each worker result is its own event');
  assert.deepEqual([row(p2).outcome, row(p2).outcome_basis, row(p2).duplicate_of_turn_id], ['duplicate', 'repeat_same_trigger', p1]);
  assert.equal(row(g1).outcome, 'investigation'); assert.equal(row(w1).outcome, 'investigation');
});

test('no delivery: a quick follow-up in the same session is a continuation, else unknown (chat or peer message); subagent completion', () => {
  const a = turn('Engineer', '<eng-main>', '<inv-a>', 100, 101);
  const b = turn('Engineer', '<eng-main>', '<inv-b>', 103, 104);
  const s = turn('Engineer', 'sand-subagent-z', '<inv-z>', 150, 160);
  const c = turn('Engineer', '<eng-main>', '<inv-c2>', 140, 141);
  const d = turn('Engineer', '<eng-main>', '<inv-d>', 162, 163);
  run();
  assert.equal(row(a).trigger_source, 'unknown');
  assert.equal(row(a).trigger_mechanism, 'no_board_delivery:chat_or_peer_message');
  assert.equal(row(b).trigger_mechanism, 'session_continuation');
  assert.equal(row(s).parent_turn_id, c);
  assert.equal(row(d).trigger_source, 'native_grokbot');
  assert.equal(row(d).trigger_mechanism, 'subagent_completion');
});

test('artifacts, Claude Code runs by launch id, concurrent duplicates, overlap counts and idempotent reruns', () => {
  const t1 = turn('Engineer', '<eng-main>', '<inv-1>', 200, 230, { cit: 1 });
  ev({ source: 'ab_cli', kind: 'ab.work', outcome: 'ok', bot: 'Engineer', inv: '<inv-1>', min: 201, pr: 'rows-backend#12' });
  ev({ source: 'flow', kind: 'lifecycle.claude_dispatch_requested', bot: 'Engineer', inv: '<inv-1>', min: 202, meta: { launch_id: '<launch-1>' } });
  ev({ source: 'subprocess', kind: 'claude_code.run', outcome: 'ok', min: 220, meta: { launch_id: '<launch-1>' }, metrics: { files_changed: 2, cost_usd: 0.5 } });
  ev({ source: 'flow', kind: 'lifecycle.changes_committed', bot: 'Engineer', inv: '<inv-1>', min: 221, pr: 'rows-backend#12', metrics: { commits: 2 } });
  ev({ source: 'flow', kind: 'lifecycle.changes_pushed', outcome: 'ok', bot: 'Engineer', inv: '<inv-1>', min: 222 });
  const t2 = turn('Engineer', 'sand-subagent-q', '<inv-2>', 205, 210); // child of t1: never its duplicate
  ev({ source: 'ab_cli', kind: 'ab.context', outcome: 'ok', bot: 'Engineer', inv: '<inv-2>', min: 206, pr: '12' });
  const t3 = turn('Engineer', '<eng-main>', '<inv-3>', 215, 218); // another tree, same PR, at the same time, made nothing
  ev({ source: 'ab_cli', kind: 'ab.context', outcome: 'ok', bot: 'Engineer', inv: '<inv-3>', min: 216, pr: 'rows-backend#12' });
  const t4 = turn('QA', '<qa-x>', '<inv-4>', 212, 216);
  ev({ source: 'ab_cli', kind: 'ab.qa-record', outcome: 'ok', bot: 'QA', inv: '<inv-4>', min: 213, pr: 'rows-backend#12' });
  const s1 = run();
  const r1 = row(t1);
  assert.equal(r1.commits, 2);
  assert.equal(r1.pushes, 1);
  assert.equal(r1.claude_runs, 1);
  assert.equal(r1.claude_cost_usd, 0.5);
  assert.equal(r1.outcome, 'implementation');
  assert.equal(r1.deliverable_key, 'rows-backend#12');
  assert.equal(r1.deliverable_kind, 'pr');
  assert.equal(row(t2).duplicate_of_turn_id, null);
  assert.equal(row(t2).root_turn_id, t1);
  assert.equal(row(t3).outcome, 'duplicate');
  assert.equal(row(t3).outcome_basis, 'concurrent_same_deliverable');
  assert.equal(row(t3).duplicate_of_turn_id, t1);
  assert.equal(row(t4).outcome, 'verification');
  assert.equal(row(t4).overlap_same_target, 2, 'QA overlaps the Engineer turn and its duplicate on the same PR');
  assert.equal(row(t1).overlap_same_bot, 1);
  assert.equal(s1.written, 4);
  assert.equal(run().written, 0, 'unchanged rows are not rewritten (the export re-emits only changed rows)');
});

test('each invocation names its wake, work item, session, activity, model and context, or says what is missing', () => {
  const t = turn('Engineer', '<eng-main>', '<inv-w>', 100, 102);
  ev({ source: 'flow', kind: 'wake.delivered', outcome: 'delivered', bot: 'Engineer', min: 99.5, meta: { task: 'pr-watch', wake_id: 7, work_item_ids: ['ci:rows-backend#12'] } });
  ev({ source: 'ab_cli', kind: 'ab.context', outcome: 'ok', bot: 'Engineer', inv: '<inv-w>', min: 101, pr: 'rows-backend#12' });
  db.prepare("UPDATE bot_turn_costs SET model = '<model-a>', context_peak_tokens = 90 WHERE turn_id = ?").run(t);
  const v = turn('Planner', '<plan-main>', '<inv-v>', 200, 204);
  ev({ source: 'subprocess', kind: 'video.production.start', bot: 'Planner', inv: '<inv-v>', min: 201 });
  const sub = turn('Planner', 'sand-subagent-v', '<inv-vs>', 202, 203);
  const bare = turn('QA', '<qa-x>', '<inv-bare>', 400, 401);
  db.prepare('UPDATE bot_turn_costs SET steps = 0 WHERE turn_id = ?').run(bare);
  run();
  const r = row(t);
  assert.deepEqual([r.wake_id, r.work_item, r.session_id, r.activity_class, r.consumption_pool, r.effective_model_id, r.inference_steps, r.context_tokens, r.context_tokens_peak, r.missing_attribution],
    [7, 'ci:rows-backend#12', '<eng-main>', 'investigation', 'engineering', '<model-a>', 3, 110, 90, null]);
  assert.equal(row(v).consumption_pool, 'video_production');
  assert.equal(row(sub).consumption_pool, 'video_production');
  const b = row(bare);
  assert.deepEqual([b.wake_id, b.work_item, b.activity_class, b.consumption_pool, b.effective_model_id, b.inference_steps, b.context_tokens],
    [null, null, 'unattributed', 'unattributed', null, null, null]);
  assert.deepEqual(Object.keys(JSON.parse(b.missing_attribution)).sort(), ['trigger', 'usage', 'wake_id', 'work_item']);
  // v spawned sub while it ran, so v is delegation (routine_coordination) and sub stays unattributed: two rows, two turns in the pool.
  assert.equal(row(v).outcome_basis, 'delegation');
  assert.equal(runReport(db, 'activity-attribution', SINCE).filter((x) => x.consumption_pool === 'video_production').reduce((a, x) => a + Number(x.turns), 0), 2);
});

test('a v10 store gains the v11 columns without losing rows', () => {
  const t = turn('Engineer', '<eng-main>', '<inv-m>', 100);
  const path = process.env.TELEMETRY_DB!;
  run();
  for (const [table, cols] of [['bot_turn_costs', ['model', 'context_peak_tokens']], ['turn_attribution', ['wake_id', 'work_item', 'session_id', 'activity_class', 'consumption_pool', 'effective_model_id', 'inference_steps', 'context_tokens', 'context_tokens_peak', 'missing_attribution']]] as const)
    for (const c of cols) db.exec(`ALTER TABLE ${table} DROP COLUMN ${c}`);
  db.exec("UPDATE turn_attribution SET row_sha = 'v10'; PRAGMA user_version = 10"); // a real upgrade also bumps RULES_VERSION, so old rows are recomputed
  db.close(); closeTelemetry(); _resetTelemetryForTests();
  db = openCollectorDb(path);
  assert.equal(row(t).activity_class, null);
  run();
  assert.equal(row(t).session_id, '<eng-main>');
});

test('reports and the collector pass', async () => {
  const t = turn('Engineer', '<eng-main>', '<inv-r>', 300, 301, { cents: 40, legacy: 'unprompted' });
  ev({ source: 'webhook', kind: 'deliver.pr.watch', outcome: 'delivered', bot: 'Engineer', min: 299.5, meta: {} });
  ev({ source: 'ab_cli', kind: 'ab.help', outcome: 'ok', bot: 'Engineer', session: '<eng-main>', inv: '<inv-r>', min: 300.5 });
  const ins = db.prepare(`INSERT INTO provider_usage_events (dedup_key, match_key, occurred_at, conversation_id, charged_cents, raw_json, raw_sha, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, '{}', 's', ?, ?)`);
  for (const [k, conv, c] of [['<s1>', '<eng-main>', 40], ['<s2>', '<other>', 20]] as const) ins.run(k, k, at(300.6), conv, c, at(300.6), at(300.6));
  const now = T0 + 400 * 60_000;
  const r = await runPass({ turnCosts: { since: SINCE, until: UNTIL } }, { db, localJobs: false, now: () => now, agentNames: () => owners, fetchImpl: (async () => { throw new Error('no network'); }) as any });
  assert.equal(r.turnAttribution?.turns, 1);
  assert.equal(getState(db, 'turn_attribution').extra.last.turns, 1);
  assert.equal(row(t).trigger_mechanism, 'github:pr.watch');
  const all = runReport(db, 'turn-attribution', SINCE).find((x) => x.dimension === '(all)') as any;
  assert.equal(all.turns, 1);
  assert.equal(all.legacy_unprompted_usd, 0.4);
  const av = runReport(db, 'avoidable-spend', SINCE);
  assert.ok(av.some((x) => x.spend_class === 'avoidable' && x.usd === 0.4));
  assert.ok(av.some((x) => x.spend_class === 'unattributed' && x.usd === 0.2));
  assert.ok(Array.isArray(runReport(db, 'cost-per-deliverable', SINCE)));
});
