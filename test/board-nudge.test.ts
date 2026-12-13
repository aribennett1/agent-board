import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { runRewakes } from '../src/rewake.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { readTimeline } from '../src/ticket-events.ts';

// These tests cover the reminder mechanics, kept behind AB_LEGACY_REWAKE=1 (rollback). The default is no re-wakes: test/ecost-admin.test.ts.
process.env.AB_LEGACY_REWAKE ??= '1';

type Json = Record<string, any>;
const MIN = 60_000;
let now = new Date('2026-11-26T23:00:00.000Z'); // Thursday 6:00 PM ET
const iso = (m: number) => new Date(now.getTime() + m * MIN).toISOString();
const LONG = 'Yes, ship the export first. '.repeat(120); // over 2000 chars, must arrive whole

function setup(status = 200) {
  now = new Date('2026-11-26T23:00:00.000Z');
  const dir = mkdtempSync(join(tmpdir(), 'ab-nudge-'));
  const env = join(dir, '.env');
  writeFileSync(env, ['Planner', 'QA', 'Engineer'].map((b) => `AB_WEBHOOK_URL_${b.toUpperCase()}=https://${b.toLowerCase()}.example.test/hook`).join('\n') + '\n');
  const planner = { routedFile: join(dir, 'routed.txt'), plansDir: join(dir, 'plans'), openTicketsFile: join(dir, 'open.json') };
  writeFileSync(planner.routedFile, 'ROWS-9001\nROWS-9003\nROWS-9004\n');
  writeFileSync(planner.openTicketsFile, JSON.stringify([{ id: 'ROWS-9002', title: 'Unsent', state: 'To Do', url: 'https://linear.example.test/ROWS-9002' }]));
  const db = open(':memory:');
  const up: { url: string; body: Json }[] = [];
  const app = createApp(db, { now: () => now }, { ui: { planner, envFile: env, fetchImpl: async (url, init) => (up.push({ url, body: JSON.parse(init.body) }), { ok: status < 400, status }), runAb: async () => ({ code: 0 }) } });
  const put = (decisions: Json[]) => db.prepare('INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run('board', JSON.stringify({ updated_at: 'x', decisions, asks: [] }), 'now');
  const nudge = async (ticket: string, bot?: string) => { const r = await app.request('/__ab/tickets/nudge', { method: 'POST', body: JSON.stringify({ ticket, ...(bot ? { bot } : {}) }), headers: { 'Content-Type': 'application/json', Host: 'board.test' } }); return { status: r.status, body: (await r.json()) as Json }; };
  const row = (id: string) => (boardFeed(db, planner, now).glance.planner as Json[]).find((r) => r.id === id)!;
  const answered = (id: string, text: string, at: string, extra: Json = {}): Json => ({ id, title: id, question: 'Go?', options: [], created_at: iso(-600), raised_by: 'Planner', answer: { custom_text: text, answered_at: at }, ...extra });
  return { db, up, nudge, row, put, answered, planner, app };
}

test('stalled row: Planner is nudged with Eric\'s verbatim answer, a wake log row and a wake target', async () => {
  const e = setup();
  e.put([e.answered('planner-ROWS-9001-q', LONG, iso(-40))]);
  assert.deepEqual(e.row('ROWS-9001').nudge, { bot: 'Planner', kind: 'nudge', emphasized: true });
  const r = await e.nudge('ROWS-9001');
  assert.equal(r.status, 200);
  assert.equal(e.up.length, 1);
  assert.match(e.up[0].url, /planner\.example/);
  const p = e.up[0].body;
  assert.equal(p.eric_answer, LONG);
  assert.ok(p.eric_answer.length > 2000);
  assert.equal(p.event, 'board.nudge');
  assert.equal(p.item_key, 'ticket:ROWS-9001');
  assert.match(p.instruction, /Eric nudged you from the board: ROWS-9001 is Planning \(You answered .*no Planner action since\)\. Act on it now/);
  assert.equal(p.read_more, 'ab context --bot Planner');
  const log = e.db.prepare('SELECT task, bot, ok, refs FROM bot_wake_log').all() as Json[];
  assert.deepEqual(log.map((l) => [l.task, l.bot, l.ok, JSON.parse(l.refs)]), [['board-nudge', 'planner', 1, ['ROWS-9001', 'nudge', 'Planner']]]);
  assert.equal((e.db.prepare("SELECT count(*) AS n FROM wake_targets WHERE key = 'ask:Planner:ticket:ROWS-9001'").get() as Json).n, 1);
  const row = e.row('ROWS-9001');
  assert.equal(row.nudged_at, now.toISOString());
  assert.equal(row.nudge_ready_at, iso(10));
});

test('an answer the bot already acted on is not sent', async () => {
  const e = setup();
  e.put([e.answered('planner-ROWS-9001-q', 'old answer', iso(-90)), e.answered('planner-ROWS-9001-r', 'newest', iso(-40))]);
  e.db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ at: iso(-60), op: 'raise', id: 'planner-ROWS-9001-q', bot: 'Planner' }));
  await e.nudge('ROWS-9001');
  assert.equal(e.up[0].body.eric_answer, 'newest');
});

test('Not sent to Planner row gets kind start', async () => {
  const e = setup();
  e.put([]);
  assert.deepEqual(e.row('ROWS-9002').nudge, { bot: 'Planner', kind: 'start', emphasized: false });
  assert.equal((await e.nudge('ROWS-9002')).status, 200);
  assert.equal(e.up[0].body.kind, 'start');
  assert.ok(e.up[0].body.instruction.startsWith('ACTION REQUIRED in this run: this is not an FYI. Work each item below before ending; staying silent is a failure.\n- ticket:ROWS-9002'));
  assert.ok(e.up[0].body.instruction.endsWith('Eric sent ROWS-9002 to you from the board. Start planning it the usual way.'));
});

test('Waiting on QA goes to QA; waiting on you or a moving row gets 409', async () => {
  const e = setup();
  e.put([e.answered('planner-ROWS-9003-approve', 'Send to QA', iso(-5)), { id: 'planner-ROWS-9004-q', title: 'q', question: 'Go?', options: [], created_at: iso(-5), raised_by: 'Planner' }]);
  assert.deepEqual(e.row('ROWS-9003').nudge, { bot: 'QA', kind: 'nudge', emphasized: false });
  assert.equal(e.row('ROWS-9004').nudge, null);
  assert.equal((await e.nudge('ROWS-9004')).status, 409);
  assert.equal((await e.nudge('ROWS-9003')).status, 200);
  assert.match(e.up[0].url, /qa\.example/);
  assert.equal(e.up[0].body.to_bot, 'QA');
  assert.equal((await e.nudge('ROWS-1234')).status, 404);
  assert.equal(e.up.length, 1);
});

test('429 inside the 10 minute cooldown, per ticket and bot', async () => {
  const e = setup();
  e.put([e.answered('planner-ROWS-9001-q', 'go', iso(-40))]);
  await e.nudge('ROWS-9001');
  now = new Date(now.getTime() + 5 * MIN);
  const r = await e.nudge('ROWS-9001');
  assert.equal(r.status, 429);
  assert.equal(r.body.retry_at, iso(5));
  assert.match(r.body.error, /again at/);
  assert.equal(e.up.length, 1);
  now = new Date(now.getTime() + 6 * MIN);
  assert.equal((await e.nudge('ROWS-9001')).status, 200);
});

test('502 when the webhook refuses, and the attempt is still logged', async () => {
  const e = setup(500);
  e.put([e.answered('planner-ROWS-9001-q', 'go', iso(-40))]);
  const r = await e.nudge('ROWS-9001');
  assert.equal(r.status, 502);
  assert.ok(r.body.error);
  assert.deepEqual((e.db.prepare('SELECT task, ok FROM bot_wake_log').all() as Json[]).map((l) => [l.task, l.ok]), [['board-nudge', 0]]);
  assert.equal(e.row('ROWS-9001').nudged_at, null);
});

// No Shabbos lock (Eric, Dec 12 2026 8:59 PM ET: "Lift the whole thing").
test('nudges go out on Friday afternoon and Saturday like any day', async () => {
  for (const at of ['2026-11-27T19:00:00.000Z', '2026-11-28T15:00:00.000Z']) { // Friday 2 PM ET, Saturday 10 AM ET
    const e = setup();
    e.put([e.answered('planner-ROWS-9001-q', 'go', iso(-40))]);
    now = new Date(at);
    const r = await e.nudge('ROWS-9001');
    assert.notEqual(r.status, 423, at);
    assert.equal(e.up.length, 1, at);
  }
});

test('a nudge ignored for 30 minutes shows Stalled with the bot named, and the backstop follows the ticket', async () => {
  const e = setup();
  e.put([e.answered('planner-ROWS-9003-approve', 'Send to QA', iso(-5))]);
  await e.nudge('ROWS-9003');
  now = new Date(now.getTime() + 31 * MIN);
  const row = e.row('ROWS-9003');
  assert.equal(row.nudge_unanswered, true);
  assert.equal(row.stalled, true);
  assert.match(row.stalled_reason, /QA was nudged .* ET and hasn't replied$/);
  assert.deepEqual(row.nudge, { bot: 'QA', kind: 'nudge', emphasized: true });
  assert.equal(row.nudged_at, iso(-31));
  // the backstop wakes QA again; a QA write on the ticket's card ends the target
  const sent: Json[] = [];
  await runRewakes(e.db, now, async (p) => (sent.push(p), true));
  assert.deepEqual(sent.map((p) => [p.event, p.to_bot, p.item_key]), [['bot.rewake', 'QA', 'ticket:ROWS-9003']]);
  e.db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ at: iso(1), op: 'reply', key: 'decision:planner-ROWS-9003-approve', bot: 'QA' }));
  now = new Date(now.getTime() + 2 * MIN);
  await runRewakes(e.db, now, async () => true);
  assert.equal((e.db.prepare("SELECT state FROM wake_targets WHERE item_key = 'ticket:ROWS-9003'").get() as Json).state, 'acted');
  assert.deepEqual(readTimeline(e.db, 'ROWS-9003').filter((x) => x.kind === 'bot.acted').map((x) => x.bot), ['QA']);
});

test('a picked bot is nudged on any row: a row waiting on Eric is refused only without a pick', async () => {
  const e = setup();
  e.put([{ id: 'planner-ROWS-9004-q', title: 'q', question: 'Go?', options: [], created_at: iso(-5), raised_by: 'Planner' }]);
  assert.equal(e.row('ROWS-9004').nudge, null);
  assert.equal((await e.nudge('ROWS-9004')).status, 409);
  assert.equal((await e.nudge('ROWS-9004', 'Robot')).status, 400);
  const r = await e.nudge('ROWS-9004', 'Engineer');
  assert.deepEqual([r.status, r.body.bot, r.body.kind], [200, 'Engineer', 'nudge']);
  assert.match(e.up[0].url, /engineer\.example/);
  assert.equal(e.up[0].body.to_bot, 'Engineer');
  assert.equal(e.up[0].body.item_key, 'ticket:ROWS-9004');
  assert.match(e.up[0].body.instruction, /Eric nudged you from the board: ROWS-9004 is Waiting on Eric/);
  assert.deepEqual(readTimeline(e.db, 'ROWS-9004').filter((x) => x.kind === 'nudge.requested').map((x) => [x.bot, x.at, x.detail.ok, x.detail.picked]), [['Engineer', now.toISOString(), true, true]]);
  assert.deepEqual(e.row('ROWS-9004').nudged, { Engineer: now.toISOString() });
});

test('the cooldown is per ticket and bot; the picked bot overrides the row bot; Send to Planner keeps kind start', async () => {
  const e = setup();
  e.put([e.answered('planner-ROWS-9001-q', 'go', iso(-40))]);
  assert.equal((await e.nudge('ROWS-9001')).status, 200); // Planner, the row's bot
  assert.equal((await e.nudge('ROWS-9001', 'Planner')).status, 429);
  assert.equal((await e.nudge('ROWS-9001', 'QA')).status, 200);
  assert.equal((await e.nudge('ROWS-9001', 'QA')).status, 429);
  assert.deepEqual(e.up.map((u) => u.body.to_bot), ['Planner', 'QA']);
  assert.deepEqual(Object.keys(e.row('ROWS-9001').nudged).sort(), ['Planner', 'QA']);
  const s = setup();
  s.put([]);
  assert.equal((await s.nudge('ROWS-9002', 'Planner')).body.kind, 'start');
  const q = setup();
  q.put([]);
  assert.equal((await q.nudge('ROWS-9002', 'QA')).body.kind, 'nudge');
});

test('the payload names the stage, the current step with how long it has run, and the reason', async () => {
  const e = setup();
  e.put([e.answered('planner-ROWS-9003-approve', 'Send to QA', iso(-5), { group: 'ROWS-9003' })]);
  e.db.prepare("INSERT INTO ticket_events (ticket, bot, kind, at, detail) VALUES ('ROWS-9003', 'Eric', 'eric.answered', ?, ?)").run(iso(-75), JSON.stringify({ card: 'planner-ROWS-9003-approve', text: 'Send to QA' }));
  const cur = e.row('ROWS-9003').progress.steps.find((x: Json) => x.state === 'current');
  assert.equal(cur.key, 'qa');
  await e.nudge('ROWS-9003');
  const p = e.up[0].body;
  assert.deepEqual([p.stage, p.step, p.reason], ['QA plan review', { label: 'QA plan review', elapsed: '1h 15m' }, 'QA plan review']);
  assert.match(p.instruction, /at "QA plan review" for 1h 15m/);
});

test('emphasized comes from the ledger: a wake nobody answered for 10 minutes, then calm after a bot event', async () => {
  const e = setup();
  e.put([e.answered('planner-ROWS-9003-approve', 'Send to QA', iso(-30))]);
  const add = (m: number, bot: string, kind: string, detail: Json = {}) => e.db.prepare('INSERT INTO ticket_events (ticket, bot, kind, at, detail) VALUES (?, ?, ?, ?, ?)').run('ROWS-9003', bot, kind, iso(m), JSON.stringify(detail));
  add(-4, 'QA', 'wake.sent', { ok: true });
  assert.equal(e.row('ROWS-9003').nudge.emphasized, false);
  add(-12, 'QA', 'wake.sent', { ok: true });
  e.db.prepare("DELETE FROM ticket_events WHERE at = ?").run(iso(-4));
  assert.equal(e.row('ROWS-9003').nudge.emphasized, true);
  add(-6, 'QA', 'wake.acked');
  assert.equal(e.row('ROWS-9003').nudge.emphasized, false);
});

test('GET /__ab/tickets/:id/events returns the ledger oldest first', async () => {
  const e = setup();
  e.put([]);
  e.db.prepare("INSERT INTO ticket_events (ticket, bot, kind, at, detail) VALUES ('ROWS-9001', 'QA', 'wake.acked', ?, '{}'), ('ROWS-9001', 'Planner', 'plan.written', ?, '{}')").run(iso(-1), iso(-9));
  const j = (await (await e.app.request('/__ab/tickets/rows-9001/events', { headers: { Host: 'board.test' } })).json()) as Json;
  assert.deepEqual(j.events.map((x: Json) => x.kind), ['plan.written', 'wake.acked']);
});

// The Home In flight Nudge box (nudgeTask): Eric's text, sent as written, to a stuck row's bot.
const taskNudge = async (e: ReturnType<typeof setup>, id: string, text: unknown) => {
  const r = await e.app.request('/__ab/tasks/nudge', { method: 'POST', body: JSON.stringify({ id, text }), headers: { 'Content-Type': 'application/json', Host: 'board.test' } });
  return { status: r.status, body: (await r.json()) as Json };
};
const stuckWake = (e: ReturnType<typeof setup>) => e.db.prepare(`INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, link, woken_at, retries, state, updated_at, wake_kind, item_kind)
  VALUES ('pr:Engineer:pr:rows-backend/2095', 'pr', 'Engineer', 'pr:rows-backend/2095', 'rows-backend#2095', '#2095 review', 'https://github.com/o/rows-backend/pull/2095', ?, 1, 'waiting', ?, 'act', 'pr')`).run(iso(-600), iso(-600));
const taskRow = (e: ReturnType<typeof setup>, id: string) => (boardFeed(e.db, e.planner, now).task_table as Json[]).find((r) => r.id === id);

test('In flight Nudge: a stuck wake row wakes its bot with exactly Eric\'s text and re-arms the same wake target', async () => {
  const e = setup();
  e.put([]);
  stuckWake(e);
  const id = 'wake:pr:Engineer:pr:rows-backend/2095';
  assert.equal(taskRow(e, id)?.state, 'stuck');
  const text = 'Engineer: #2095 review — my own edited words.\nSecond line.';
  const r = await taskNudge(e, id, text);
  assert.deepEqual([r.status, r.body.bot, r.body.nudged_at], [200, 'Engineer', now.toISOString()]);
  assert.equal(e.up.length, 1);
  assert.match(e.up[0].url, /engineer\.example/);
  const p = e.up[0].body;
  assert.equal(p.event, 'board.nudge');
  assert.equal(p.item_key, 'pr:rows-backend/2095');
  assert.ok(p.instruction.startsWith('ACTION REQUIRED in this run: this is not an FYI. Work each item below before ending; staying silent is a failure.\n- pr:rows-backend/2095'));
  assert.ok(p.instruction.endsWith(`\n${text}`));
  const t = e.db.prepare("SELECT retries, woken_at FROM wake_targets WHERE key = 'pr:Engineer:pr:rows-backend/2095'").get() as Json;
  assert.deepEqual([t.retries, t.woken_at], [0, now.toISOString()]);
  const row = taskRow(e, id)!;
  assert.equal(row.nudged_at, now.toISOString());
  assert.deepEqual(JSON.parse((e.db.prepare("SELECT refs FROM bot_wake_log ORDER BY id DESC").get() as Json).refs), [id, 'nudge', 'Engineer', '#2095']);
  now = new Date(now.getTime() + 5 * MIN);
  e.db.prepare("UPDATE wake_targets SET retries = 1").run();
  assert.equal((await taskNudge(e, id, 'again')).status, 429);
  assert.equal(e.up.length, 1);
  // The nudged time follows the row by bot and ref once the nudge un-sticks it and a merged row (e.g. My PRs) takes over the id.
  e.db.prepare("UPDATE bot_wake_log SET refs = json_set(refs, '$[0]', 'wake:pr:Engineer:pr:other')").run();
  assert.equal(taskRow(e, id)!.nudged_at, iso(-5));
});

test('In flight Nudge: a stalled ticket row goes through the Planner nudge with Eric\'s text, and the Planner tab sees it', async () => {
  const e = setup();
  e.put([e.answered('planner-ROWS-9001-q', 'go', iso(-40))]);
  assert.equal(taskRow(e, 'ticket:ROWS-9001')?.state, 'stuck');
  const r = await taskNudge(e, 'ticket:ROWS-9001', 'Planner: ROWS-9001, please pick this back up.');
  assert.equal(r.status, 200);
  assert.ok(e.up[0].body.instruction.endsWith('\nPlanner: ROWS-9001, please pick this back up.'));
  assert.equal(e.up[0].body.item_key, 'ticket:ROWS-9001');
  assert.equal(e.row('ROWS-9001').nudged['Planner'], now.toISOString());
  assert.equal(taskRow(e, 'ticket:ROWS-9001')?.nudged_at, now.toISOString());
});

test('In flight Nudge refuses empty text, unknown rows and rows that are not stuck', async () => {
  const e = setup();
  e.put([]);
  stuckWake(e);
  assert.equal((await taskNudge(e, 'wake:pr:Engineer:pr:rows-backend/2095', '  ')).status, 400);
  assert.equal((await taskNudge(e, 'wake:pr:Engineer:pr:rows-backend/2095', 'x'.repeat(4001))).status, 400);
  assert.equal((await taskNudge(e, 'wake:nope', 'hi')).status, 404);
  assert.equal(e.up.length, 0);
  e.db.prepare("UPDATE wake_targets SET retries = 0").run();
  assert.equal(taskRow(e, 'wake:pr:Engineer:pr:rows-backend/2095')?.state, 'working');
  assert.equal((await taskNudge(e, 'wake:pr:Engineer:pr:rows-backend/2095', 'hi')).status, 200);
  assert.equal(e.up.length, 1);
});

test('In flight Nudge: once the bot has handled the item its wake row is gone, auto-nudge skips it and a nudge is 404', async () => {
  const e = setup();
  e.put([]);
  stuckWake(e);
  e.db.prepare("UPDATE wake_targets SET retries = 0").run();
  const id = 'wake:pr:Engineer:pr:rows-backend/2095';
  assert.match(String(taskRow(e, id)?.progress), /No reply since the wake/);
  const doc = { updated_at: 'x', decisions: [], asks: [], details: { 'pr:rows-backend/2095': { thread: [{ from: 'bot', text: 'on it', status: 'working', at: iso(-5) }] } } };
  e.db.prepare('INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run('board', JSON.stringify(doc), 'now');
  assert.equal(taskRow(e, id), undefined);
  assert.equal((await taskNudge(e, id, 'hi')).status, 404);
  const sent: unknown[] = [];
  await runRewakes(e.db, now, async (p) => (sent.push(p), true));
  assert.equal(sent.length, 0);
  assert.equal(e.up.length, 0);
});
