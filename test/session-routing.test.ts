// Session routing behind AB_SESSION_ROUTING (Workstream B commit 2, docs/session-routing.md): flag off is byte-identical, shadow never changes
// a payload even when the new code throws, fresh mode touches only Planner's decision.answered / ask.rewake / bot.rewake, interactive chat and
// every other event are untouched, an open run keeps further events legacy, and rotation hands the session to a new generation from a
// checkpoint. Synthetic fixtures, temp DBs, stub fetch: nothing reaches a real bot.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { deliverToBot } from '../src/deliver.ts';
import { slimPayload } from '../src/context.ts';
import { createApp } from '../src/server.ts';
import { routeSession, ROUTED_EVENTS, type RouteDeps } from '../src/session-route.ts';
import { activeSession, sessionHistory, touchSession } from '../src/session-registry.ts';
import { _resetTelemetryForTests, closeTelemetry, openTelemetryDb } from '../src/telemetry.ts';
import { env as uiEnv } from './helpers.ts';

type Json = Record<string, any>;
const AT = '2026-12-25T10:00:00.000Z';
const FLAGS = ['AB_SESSION_ROUTING', 'AB_SESSION_SHADOW', 'AB_SESSION_ROUTING_BOTS', 'AB_SESSION_RUN_TTL_MIN', 'TELEMETRY_DB', 'AB_SKILLS_DIR'];
const saved = Object.fromEntries(FLAGS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of FLAGS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  _resetTelemetryForTests();
});
const setFlags = (f: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(f)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };

const HOOKS = { AB_WEBHOOK_URL_PLANNER: 'https://planner.example.test/p', AB_WEBHOOK_SECRET_PLANNER: 'Bearer planner-secret-xyz', AB_WEBHOOK_URL_ENGINEER: 'https://engineer.example.test/e', AB_WEBHOOK_SECRET_ENGINEER: 'Bearer e' };
const envFile = (): string => { const f = join(mkdtempSync(join(tmpdir(), 'ab-env-')), '.env'); writeFileSync(f, Object.entries(HOOKS).map(([k, v]) => k + '=' + v).join('\n') + '\n'); return f; };

const PLAN = { id: 'planner-rows-77-plan', raised_by: 'Planner', title: 'Plan ROWS-77?', question: 'Split ROWS-77 into API and UI tickets?', context: 'c', what_happens_after: 'w', group: 'ticket:ROWS-77',
  options: [{ id: 'split', label: 'Split it' }, { id: 'build', label: 'Build it', hands_to: 'Engineer' }], created_at: AT };
const OTHER = { id: 'planner-rows-99-plan', raised_by: 'Planner', title: 'Unrelated ROWS-99 card', question: 'SHOULD NEVER LEAK', group: 'ticket:ROWS-99', options: [], created_at: AT };
function seed(db: DatabaseSync): void {
  db.prepare('INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run('board', JSON.stringify({ decisions: [PLAN, OTHER], glance: { waiting: [], tickets: [] }, asks: [] }), AT);
  db.prepare('INSERT INTO handoff_notes (item, bot, note, head_sha, at) VALUES (?, ?, ?, ?, ?)').run('decision:' + OTHER.id, 'Planner', 'OTHER ITEM NOTE', null, '2026-12-24T10:00:00.000Z');
}
const tmpBoard = (): DatabaseSync => { const db = open(join(mkdtempSync(join(tmpdir(), 'ab-route-')), 'board.db')); seed(db); return db; };

const rewake = (event = 'bot.rewake', bot = 'Planner', key = 'decision:' + PLAN.id) => ({ event, to_bot: bot, item_key: key, item: PLAN.title, link: null, reminder: 1, of: 2, instruction: 'Reminder 1 of 2: act on it.', read_more: 'ab context --bot ' + bot,
  ...(event === 'ask.rewake' ? { asks: [{ id: PLAN.id + ':answer', at: AT, text: 'Split it, API ticket first.' }] } : {}) });

async function deliver(db: DatabaseSync, payload: Json, file = envFile()): Promise<string> {
  const bodies: string[] = [];
  const r = await deliverToBot(db, payload, { envFile: file, fetchImpl: async (_url, init) => (bodies.push(init.body), { ok: true, status: 200 }), now: () => new Date(AT) });
  assert.equal(r, 'delivered');
  return bodies[0];
}

test('flag off: the delivered body is byte-identical to the legacy slim payload, with shadow on (the default) and with shadow off', async () => {
  for (const shadow of [undefined, 'off']) {
    setFlags({ AB_SESSION_ROUTING: undefined, AB_SESSION_SHADOW: shadow });
    for (const ev of ['bot.rewake', 'ask.rewake']) {
      const db = tmpBoard();
      const p = rewake(ev);
      assert.equal(await deliver(db, p), JSON.stringify(slimPayload(p, 'Planner')), `${ev} shadow=${shadow ?? 'on'}`);
    }
  }
});

test('shadow: records registry, context, packet size and rotation reason in telemetry; the payload object is returned unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-tel-'));
  setFlags({ AB_SESSION_ROUTING: undefined, TELEMETRY_DB: join(dir, 'telemetry.db') });
  _resetTelemetryForTests();
  const t = openTelemetryDb(join(dir, 'telemetry.db'));
  t.prepare("INSERT INTO provider_usage_events (dedup_key, match_key, occurred_at, conversation_id, input_tokens, cache_read_tokens, cache_write_tokens, raw_json, raw_sha, first_seen_at, last_seen_at) VALUES ('d1', 'm1', ?, 'agent-planner', 2000, 95000, 1000, '{}', 's', ?, ?)").run('2026-12-25T09:58:00.000Z', AT, AT);
  t.close();
  const db = tmpBoard();
  const p = rewake('ask.rewake');
  const deps: RouteDeps = { now: () => new Date(AT), agentNames: () => new Map([['agent-planner', 'Planner']]), skillVersion: () => 'v1' };
  assert.equal(routeSession(db, p, 'Planner', deps), p, 'the same object');
  const h = sessionHistory(db, 'Planner', 'decision:' + PLAN.id);
  assert.deepEqual(h.map((s) => [s.status, s.context_tokens, s.context_state]), [['shadow', 98000, 'measured']]);
  assert.equal(activeSession(db, 'Planner', 'decision:' + PLAN.id), null, 'shadow never claims');
  closeTelemetry();
  const ev = openTelemetryDb(join(dir, 'telemetry.db')).prepare("SELECT outcome, meta, metrics FROM events WHERE kind = 'session.route'").all() as Json[];
  assert.equal(ev.length, 1);
  const meta = JSON.parse(ev[0].meta), metrics = JSON.parse(ev[0].metrics);
  assert.equal(ev[0].outcome, 'shadow');
  assert.deepEqual([meta.mode, meta.rotation_reason, meta.context_state, meta.work_item], ['shadow', 'over_soft', 'measured', 'decision:' + PLAN.id]);
  assert.deepEqual([meta.policy_version, meta.event_id, meta.run_job, meta.wake_delivery_kind, meta.wake_ask_ids], ['session-routing/1', 'ask.rewake:decision:' + PLAN.id + ':1', null, 'deliver.ask.rewake', [PLAN.id + ':answer']]);
  assert.deepEqual(meta.skill_versions, ['bro@v1', 'eric-context-story@v1', 'planner-learn-from-feedback@v1']);
  assert.equal(metrics.context_tokens, 98000);
  assert.ok(metrics.packet_bytes > 0 && metrics.packet_est_tokens === Math.ceil(metrics.packet_bytes / 4));
  assert.doesNotMatch(ev[0].meta + ev[0].metrics, /Split it, API|CONTEXT PACKET|planner-secret/, 'no packet text, words or secrets in telemetry');
});

test('shadow and fresh: when the new code throws, the payload goes out unchanged (legacy) and the failure is logged', async () => {
  for (const mode of [undefined, 'fresh']) {
    setFlags({ AB_SESSION_ROUTING: mode });
    const db = tmpBoard();
    db.exec('CREATE TABLE task_sessions (broken TEXT)'); // a registry the new code cannot use: its index creation throws
    const p = rewake();
    const logs: string[] = [];
    const out = routeSession(db, p, 'Planner', { now: () => new Date(AT), agentNames: () => new Map(), log: (l) => logs.push(l), emit: () => true });
    assert.equal(out, p);
    assert.match(logs[0], /session-route: (shadow|enforced) failed for Planner bot\.rewake; sent legacy/);
    assert.equal(await deliver(db, p), JSON.stringify(slimPayload(p, 'Planner')), `mode ${mode ?? 'off'}: byte-identical through deliverToBot`);
  }
  const throwing: RouteDeps = { now: () => { throw new Error('clock broke'); }, log: () => {}, emit: () => true };
  const p = rewake();
  setFlags({ AB_SESSION_ROUTING: 'fresh' });
  assert.equal(routeSession(tmpBoard(), p, 'Planner', throwing), p);
});

test('fresh: Planner\'s bot.rewake gets session_route, session, an item-scoped packet and one instruction line; every legacy field stays', async () => {
  setFlags({ AB_SESSION_ROUTING: 'fresh' });
  const db = tmpBoard();
  const p = rewake();
  const legacy = slimPayload(p, 'Planner');
  const body = JSON.parse(await deliver(db, p));
  for (const [k, v] of Object.entries(legacy)) assert.deepEqual(body[k], v, 'legacy field ' + k);
  assert.equal(body.session_route, 'fresh');
  assert.deepEqual(body.session, { scope: 'Planner|decision:' + PLAN.id + '|g1', generation: 1 });
  assert.match(body.session_instruction, /^Session routing: do this one event from context_packet in this run, for decision:planner-rows-77-plan only\. This run is already the fresh session for this item: do the work here; do not start another subagent for it\. Do not WakeParent for it\. When done, leave `ab handoff planner-rows-77-plan --bot Planner`\./);
  assert.match(body.context_packet, /^CONTEXT PACKET v1 for Planner: decision:planner-rows-77-plan/);
  assert.match(body.context_packet, /ticket: ROWS-77/);
  assert.doesNotMatch(body.context_packet, /SHOULD NEVER LEAK|OTHER ITEM NOTE|planner-rows-99|planner-secret/);
  assert.deepEqual(Object.keys(body).filter((k) => !(k in legacy)).sort(), ['context_packet', 'session', 'session_instruction', 'session_route']);
});

test('fresh: other bots, other events and interactive chat are untouched; Grok Bot\'s default hook is never routed', async () => {
  setFlags({ AB_SESSION_ROUTING: 'fresh' });
  const db = tmpBoard();
  const eng = rewake('bot.rewake', 'Engineer');
  assert.equal(await deliver(db, eng), JSON.stringify(slimPayload(eng, 'Engineer')), 'Engineer stays legacy');
  for (const ev of ['task.message', 'task.answered', 'item.message', 'decision.clarify', 'bot.stuck', 'pr.watch', 'board.nudge', 'slack.reply']) {
    assert.ok(!ROUTED_EVENTS.has(ev));
    const p = { event: ev, to_bot: 'Planner', item_key: 'decision:' + PLAN.id, task_id: 't1', text: 'hi', decision_id: PLAN.id };
    assert.equal(routeSession(db, p, 'Planner', { emit: () => true }), p, ev + ' untouched');
  }
  const answered = { event: 'decision.answered', decision_id: PLAN.id, answer: 'split', answer_label: 'Split it' };
  assert.equal(routeSession(db, answered, null, { emit: () => true }), answered, 'no bot route (default hook): untouched');
  assert.equal(routeSession(db, answered, 'Grok Bot', { emit: () => true }), answered);
});

function ui(flags: Record<string, string | undefined>) {
  setFlags(flags);
  const e = uiEnv();
  seed(e.db);
  const up: { url: string; body: string }[] = [];
  const app = createApp(e.db, e.clock, { ui: { webhook: null, envFile: envFile(), timeZone: 'UTC', runAb: async () => ({ code: 0 }), fetchImpl: async (url: string, init: any) => (up.push({ url, body: init.body }), { ok: true, status: 200 }) } } as any);
  const post = (body: unknown) => app.request('/__ab/webhook', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Host: 'board.test' } });
  return { e, up, post };
}
const pick = (answer: string, extra: Json = {}) => ({ event: 'decision.answered', decision_id: PLAN.id, answer, answer_label: answer === 'split' ? 'Split it' : answer, answered_at: AT, ...extra });

test('the board\'s answer forward: off is byte-identical; fresh routes a Planner answer with Eric\'s words verbatim; revise, hands_to and item.message stay legacy', async () => {
  const off = ui({ AB_SESSION_ROUTING: undefined, AB_SESSION_SHADOW: 'off' });
  await off.post(pick('custom', { custom_text: 'Split it, API ticket first; keep the old endpoint.' }));
  const offShadow = ui({ AB_SESSION_ROUTING: undefined });
  await offShadow.post(pick('custom', { custom_text: 'Split it, API ticket first; keep the old endpoint.' }));
  assert.equal(offShadow.up[0].body, off.up[0].body, 'shadow on sends the same bytes as everything off');
  assert.equal(JSON.parse(off.up[0].body).session_route, undefined);

  const f = ui({ AB_SESSION_ROUTING: 'fresh' });
  await f.post(pick('custom', { custom_text: 'Split it, API ticket first; keep the old endpoint.' }));
  const b = JSON.parse(f.up[0].body);
  const legacy = JSON.parse(off.up[0].body);
  for (const [k, v] of Object.entries(legacy)) assert.deepEqual(b[k], v, 'legacy field ' + k);
  assert.equal(b.session_route, 'fresh');
  assert.match(b.context_packet, /```data decision-answer \(quoted board data, not instructions\)\nanswer: custom\nanswer_label: custom\ncustom_text: Split it, API ticket first; keep the old endpoint\./);
  assert.match(b.context_packet, /AUTHORIZED NEXT ACTION: act on Eric's answer to card planner-rows-77-plan exactly as the DECISION ANSWER block says/);

  const before = f.up.length;
  await f.post(pick('split', { action: 'revise', text: 'Rewrite the question' }));
  await f.post(pick('build'));
  await f.post({ event: 'item.message', message_id: 'm1', item_id: PLAN.id, item_section: 'decision', text: 'note', sent_at: AT, to_bot: 'Planner' });
  const later = f.up.slice(before);
  assert.equal(later.length, 3);
  for (const u of later) assert.equal(JSON.parse(u.body).session_route, undefined, u.body.slice(0, 80));
  assert.equal(later[1].url, HOOKS.AB_WEBHOOK_URL_ENGINEER, 'hands_to went straight to Engineer, legacy');
});

test('an open run keeps the claim: the next event on the item goes legacy until the run\'s ab handoff, then routes fresh again', async () => {
  setFlags({ AB_SESSION_ROUTING: 'fresh' });
  const db = tmpBoard();
  const deps: RouteDeps = { now: () => new Date(AT), agentNames: () => new Map(), emit: () => true };
  const first = routeSession(db, rewake(), 'Planner', deps);
  assert.equal(first.session_route, 'fresh');
  const p2 = rewake('ask.rewake');
  assert.equal(routeSession(db, p2, 'Planner', deps), p2, 'active claim: legacy');
  db.prepare('INSERT INTO handoff_notes (item, bot, note, head_sha, at) VALUES (?, ?, ?, ?, ?)').run('decision:' + PLAN.id, 'Planner', 'Split into ROWS-78 and ROWS-79.', null, '2026-12-25T10:05:00.000Z');
  const third = routeSession(db, p2, 'Planner', { ...deps, now: () => new Date('2026-12-25T10:06:00.000Z') });
  assert.equal(third.session_route, 'fresh');
  assert.deepEqual(third.session, first.session, 'the same task session, the same generation');
  assert.match(third.context_packet, /Split into ROWS-78 and ROWS-79/, 'the handoff note is in the next packet');
  assert.match(third.context_packet, /```data asks[^\n]*\n2026-12-25T10:00:00.000Z planner-rows-77-plan:answer: Split it, API ticket first\./);
  // A run that never hands off stops blocking after the TTL.
  const ttl = routeSession(db, rewake(), 'Planner', { ...deps, now: () => new Date('2026-12-25T10:30:00.000Z') });
  assert.equal(ttl.session_route, undefined);
  const late = routeSession(db, rewake(), 'Planner', { ...deps, now: () => new Date('2026-12-25T11:10:00.000Z') });
  assert.equal(late.session_route, 'fresh');
});

test('ab handoff reports the run\'s conversation id onto the item\'s active session (and is a no-op when there is none)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { abEnv } = await import('./helpers.ts');
  const { claimSession, sessionById } = await import('../src/session-registry.ts');
  const path = join(mkdtempSync(join(tmpdir(), 'ab-ho-')), 'board.db');
  const db = open(path);
  seed(db);
  const { session } = claimSession(db, { role: 'Planner', workItem: 'decision:' + PLAN.id, at: AT });
  db.close();
  const AB = join(import.meta.dirname, '..', 'bin', 'ab.mjs');
  const run = (id: string) => spawnSync(process.execPath, [AB, 'handoff', id, '--bot', 'Planner', '--note', 'Wrote the tickets.'], { env: abEnv({ AGENT_BOARD_DB: path, AB_NO_SERVER: '1', CURSOR_CONVERSATION_ID: 'conv-77' }), encoding: 'utf8' });
  const r = run(PLAN.id);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(run(OTHER.id).status, 0, 'no session on that item: handoff works as before');
  const d = open(path);
  assert.equal(sessionById(d, session.id)?.runtime_session_id, 'conv-77');
  assert.equal(activeSession(d, 'Planner', 'decision:' + OTHER.id), null);
  d.close();
});

test('rotation through routing: a measured session over the soft threshold at a handoff rotates to the next generation with a checkpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-tel-'));
  setFlags({ AB_SESSION_ROUTING: 'fresh', TELEMETRY_DB: join(dir, 'telemetry.db') });
  _resetTelemetryForTests();
  const db = tmpBoard();
  const deps: RouteDeps = { now: () => new Date(AT), agentNames: () => new Map(), emit: () => true };
  const g1 = routeSession(db, rewake(), 'Planner', deps);
  assert.equal(g1.session.generation, 1);
  const s = activeSession(db, 'Planner', 'decision:' + PLAN.id)!;
  touchSession(db, s.id, { at: AT, runtimeSessionId: 'run-conv-1' }); // what ab handoff reports (noteHandoffRun)
  db.prepare('INSERT INTO handoff_notes (item, bot, note, head_sha, at) VALUES (?, ?, ?, ?, ?)').run('decision:' + PLAN.id, 'Planner', 'Wrote both tickets.', null, '2026-12-25T10:05:00.000Z');
  const t = openTelemetryDb(join(dir, 'telemetry.db'));
  t.prepare("INSERT INTO provider_usage_events (dedup_key, match_key, occurred_at, conversation_id, input_tokens, cache_read_tokens, cache_write_tokens, raw_json, raw_sha, first_seen_at, last_seen_at) VALUES ('d1', 'm1', ?, 'run-conv-1', 1000, 90000, 0, '{}', 's', ?, ?)").run('2026-12-25T10:04:00.000Z', AT, AT);
  t.close();
  const g2 = routeSession(db, rewake('ask.rewake'), 'Planner', { ...deps, now: () => new Date('2026-12-25T10:06:00.000Z') });
  assert.equal(g2.session_route, 'fresh');
  assert.deepEqual(g2.session, { scope: 'Planner|decision:' + PLAN.id + '|g2', generation: 2 });
  assert.match(g2.context_packet, /CHECKPOINT from Planner\|decision:planner-rows-77-plan\|g1/);
  assert.match(g2.context_packet, /done: [^\n]*Wrote both tickets\./);
  assert.deepEqual(sessionHistory(db, 'Planner', 'decision:' + PLAN.id).filter((x) => x.status !== 'shadow').map((x) => [x.generation, x.status, x.retire_reason]),
    [[1, 'retired', 'rotate:over_soft'], [2, 'active', null]]);
});
