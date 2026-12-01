import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { runRewakes } from '../src/rewake.ts';
import { boardFeed } from '../src/ui-routes.ts';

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
  const nudge = async (ticket: string) => { const r = await app.request('/__ab/tickets/nudge', { method: 'POST', body: JSON.stringify({ ticket }), headers: { 'Content-Type': 'application/json', Host: 'board.test' } }); return { status: r.status, body: (await r.json()) as Json }; };
  const row = (id: string) => (boardFeed(db, planner, now).glance.planner as Json[]).find((r) => r.id === id)!;
  const answered = (id: string, text: string, at: string, extra: Json = {}): Json => ({ id, title: id, question: 'Go?', options: [], created_at: iso(-600), raised_by: 'Planner', answer: { custom_text: text, answered_at: at }, ...extra });
  return { db, up, nudge, row, put, answered, planner };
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
  assert.match(p.instruction, /^Eric nudged you from the board: ROWS-9001 is Planning \(You answered .*no Planner action since\)\. Act on it now/);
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
  assert.equal(e.up[0].body.instruction, 'Eric sent ROWS-9002 to you from the board. Start planning it the usual way.');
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

test('423 during Shabbos', async () => {
  const e = setup();
  e.put([e.answered('planner-ROWS-9001-q', 'go', iso(-40))]);
  now = new Date('2026-11-27T19:00:00.000Z'); // Friday 2 PM ET
  const r = await e.nudge('ROWS-9001');
  assert.deepEqual([r.status, r.body.error], [423, 'Shabbos: nudges resume Saturday 9 PM ET']);
  assert.equal(e.up.length, 0);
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
});
