import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { sendWake } from '../src/bot-wake.ts';
import { addTask, checkin } from '../src/board.ts';
import { refreshFeed, type Gh } from '../src/feed.ts';
import { backfillTicketEvents, ticketsIn, readTimeline, recordEvent } from '../src/ticket-events.ts';
import { env, abEnv } from './helpers.ts';

type Json = Record<string, any>;
const kinds = (db: ReturnType<typeof open>, t: string) => readTimeline(db, t).map((e) => `${e.bot ?? '-'}:${e.kind}`);

test('ticketsIn pulls ROWS-n out of ids, groups, keys, titles, links and branches, upper case, once', () => {
  assert.deepEqual(ticketsIn('planner-ROWS-9001-q', 'ticket:rows-9002', 'https://linear.example.test/rows/issue/ROWS-9003/x', 'feat/rows-9004-thing', ['ROWS-9001'], null, 7), ['ROWS-9001', 'ROWS-9002', 'ROWS-9003', 'ROWS-9004']);
  assert.deepEqual(ticketsIn('NOTROWS-5', 'rows-12_x', 'ROWS-5.'), ['ROWS-12', 'ROWS-5']);
  assert.deepEqual(ticketsIn(), []);
});

test('recordEvent dedups on source_key, writes one row per ticket, and never throws', () => {
  const db = open(':memory:');
  const e = { ticket: ['ROWS-9001', 'rows-9002'], bot: 'planner', kind: 'bot.reply', at: '2026-11-26T10:00:00.000Z', detail: { text: 'hi' }, source_key: 'k1' };
  recordEvent(db, e);
  recordEvent(db, e);
  assert.deepEqual(readTimeline(db, 'ROWS-9001').map((x) => [x.bot, x.kind, x.detail]), [['Planner', 'bot.reply', { text: 'hi' }]]);
  assert.equal(readTimeline(db, 'ROWS-9002').length, 1);
  recordEvent(db, { ticket: 'ROWS-9001', kind: 'a', at: 'x' });
  recordEvent(db, { ticket: 'ROWS-9001', kind: 'a', at: 'x' });
  assert.equal(readTimeline(db, 'ROWS-9001').length, 3); // no key: never deduped
  recordEvent(db, { ticket: 'no ticket here', kind: 'a', at: 'x' });
  assert.equal((db.prepare('SELECT count(*) AS n FROM ticket_events').get() as Json).n, 4);
  db.exec('DROP TABLE ticket_events');
  assert.doesNotThrow(() => recordEvent(db, e));
});

test('ab log() records raise, reply, notify, clear and answer on the ticket, by the bot that ran them', () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-ledger-')), 'board.db');
  open(dbPath).close();
  const ab = (bot: string, ...args: string[]) => execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '', AGENT_BOT: bot }, encoding: 'utf8' });
  const card = { id: 'planner-rows-9001-q', title: 'Checkout image compression', context: 'The checkout page is slow because it loads every product image at full size before the page can be used.', question: 'Should we compress the images?', what_happens_after: 'The assistant starts compressing them.', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'Hold' }], priority: 'medium', group: 'ROWS-9001', card_ref: 'https://linear.app/rows/issue/ROWS-9001/checkout-images' };
  ab('Planner', 'raise', '--bot', 'Planner', JSON.stringify(card));
  ab('Planner', 'reply', 'decision:planner-rows-9001-q', 'Working on it now');
  ab('Planner', 'notify', '--bot', 'Planner', '--text', 'Plan is ready for review', '--link', 'https://linear.app/rows/issue/ROWS-9001/checkout-images');
  ab('Planner', 'answer', 'planner-rows-9001-q', 'a', '--by', 'chat');
  ab('Planner', 'clear', 'planner-rows-9001-q', '--reason', 'done');
  const db = open(dbPath);
  const t = readTimeline(db, 'ROWS-9001');
  assert.deepEqual(t.map((e) => `${e.bot}:${e.kind}`).sort(), ['Eric:eric.answered', 'Planner:bot.activity', 'Planner:bot.reply', 'Planner:card.cleared', 'Planner:card.raised'].sort());
  assert.equal(t.find((e) => e.kind === 'bot.reply')!.detail.text, 'Working on it now');
  assert.equal(t.find((e) => e.kind === 'card.raised')!.detail.card, 'planner-rows-9001-q');
  // A notify that answers no question of Eric's is an activity row (src/notices.ts), still on the ticket's timeline.
  assert.equal(t.find((e) => e.kind === 'bot.activity')!.detail.link, 'https://linear.app/rows/issue/ROWS-9001/checkout-images');
});

test('sendWake records wake.sent on every ticket the wake names, ok or not', async () => {
  const db = open(':memory:');
  const base = { db, task: 'pr-watch', bot: 'engineer', refs: ['ROWS-9001', '#12'], okLine: 'ok', failLine: 'fail', payload: { item_key: 'ticket:ROWS-9002' } };
  console.error = () => {};
  await sendWake({ ...base, send: async () => true, at: '2026-11-26T10:00:00.000Z', targets: [{ kind: 'pr', bot: 'Engineer', item_key: 'pr:rows-backend/12', pr: 'rows-backend#12', label: 'rows-backend #12', link: 'https://github.com/ROWSHR/rows-backend/pull/12' }] });
  await sendWake({ ...base, send: async () => false, at: '2026-11-26T10:05:00.000Z' });
  assert.deepEqual(readTimeline(db, 'ROWS-9001').map((e) => [e.bot, e.kind, e.detail.ok, e.detail.task]), [['Engineer', 'wake.sent', true, 'pr-watch'], ['Engineer', 'wake.sent', false, 'pr-watch']]);
  assert.equal(readTimeline(db, 'ROWS-9002').length, 2);
});

test('the answer route records eric.answered (clipped to 500) and answer.delivered with http and the bot', async () => {
  const e = env();
  const dir = mkdtempSync(join(tmpdir(), 'ab-route-'));
  const envFile = join(dir, '.env');
  await import('node:fs').then((fs) => fs.writeFileSync(envFile, 'AB_WEBHOOK_URL_PLANNER=https://planner.example.test/hook\n'));
  const app = createApp(e.db, e.clock, { ui: { envFile, webhook: { url: 'https://hooks.example.test/x', auth: 'Bearer x' }, fetchImpl: async () => ({ ok: true, status: 200 }), runAb: async () => ({ code: 0 }) } });
  e.db.prepare('INSERT INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run('board', JSON.stringify({ updated_at: 'x', decisions: [{ id: 'planner-ROWS-9001-q', title: 'Go?', raised_by: 'Planner', group: 'ROWS-9001', question: 'Go?', options: [{ id: 'a', label: 'A' }] }], glance: { waiting: [], tickets: [] }, asks: [] }), 'now');
  const long = 'Ship the export first. '.repeat(60);
  const r = await app.request('/__ab/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', Host: 'board.test' }, body: JSON.stringify({ event: 'decision.answered', decision_id: 'planner-ROWS-9001-q', answer: 'custom', answer_label: long, custom_text: long, answered_at: '2026-11-26T10:00:00.000Z' }) });
  assert.equal(r.status, 200);
  const t = readTimeline(e.db, 'ROWS-9001');
  const said = t.find((x) => x.kind === 'eric.answered')!;
  assert.deepEqual([said.bot, said.at, said.detail.card, said.detail.text.length], ['Eric', '2026-11-26T10:00:00.000Z', 'planner-ROWS-9001-q', 500]);
  const got = t.find((x) => x.kind === 'answer.delivered')!;
  assert.deepEqual([got.bot, got.detail.http, got.detail.ok], ['Planner', 200, true]);
  // the same answer again records nothing new
  await app.request('/__ab/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', Host: 'board.test' }, body: JSON.stringify({ event: 'decision.answered', decision_id: 'planner-ROWS-9001-q', answer: 'custom', answer_label: long, custom_text: long, answered_at: '2026-11-26T10:00:00.000Z' }) });
  assert.equal(readTimeline(e.db, 'ROWS-9001').filter((x) => x.kind === 'eric.answered').length, 1);
});

test('a bot check-in records wake.acked on the task ticket; the wake itself records wake.sent', () => {
  const e = env();
  addTask(e.db, { id: 'T1', title: 'Export', ticket: 'ROWS-9001', state: 'building' }, e.clock);
  const r = e.db.prepare("INSERT INTO wakes (task_id, bot, reason, cycle, sent_at) VALUES ('T1', 'engineer', 'x', 1, ?)").run('2026-11-26T10:00:00.000Z');
  checkin(e.db, 'T1', 'engineer', e.clock);
  assert.deepEqual(kinds(e.db, 'ROWS-9001'), ['Engineer:wake.sent', 'Engineer:wake.acked']);
  assert.equal(readTimeline(e.db, 'ROWS-9001')[1].detail.wake, Number(r.lastInsertRowid));
});

const prNode = (n: number, extra: Json = {}) => ({
  number: n, title: `ROWS-9001 export ${n}`, url: `https://github.com/ROWSHR/rows-backend/pull/${n}`, isDraft: false, body: '', additions: 1, deletions: 1, changedFiles: 1,
  reviewDecision: null, mergeable: 'MERGEABLE', createdAt: '2026-11-26T09:00:00Z', updatedAt: '2026-11-26T12:00:00Z', headRefName: 'feat/export', baseRefName: 'dev', headRefOid: 'sha1',
  repository: { nameWithOwner: 'ROWSHR/rows-backend', name: 'rows-backend' }, author: { login: 'aribennett1' }, labels: { nodes: [] }, comments: { totalCount: 0 }, reviews: { totalCount: 0 },
  reviewThreads: { nodes: [] }, reviewRequests: { nodes: [] }, latestReviews: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', conclusion: 'SUCCESS', status: 'COMPLETED' }] } } } }] },
  ...extra,
});
const failing = { commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ __typename: 'CheckRun', name: 'lint', conclusion: 'FAILURE', status: 'COMPLETED' }] } } } }] } };

test('the feed records pr.opened (created_at), checks changes per head sha, pr.commit, and pr.merged when GitHub says merged', async () => {
  const e = env();
  let mine: Json[] = [prNode(7)];
  let state = 'MERGED';
  const gh: Gh = async (args) => {
    if (args[1] === 'user') return 'aribennett1\n';
    if (args.some((a) => a.includes('mergedAt'))) return JSON.stringify({ data: { repository: { pullRequest: { state, mergedAt: '2026-11-26T15:00:00Z' } } } });
    const q = args.find((a) => a.startsWith('q='))!;
    return JSON.stringify({ data: { search: { nodes: q.includes('-author') ? [] : mine } } });
  };
  const run = (at: string) => refreshFeed(e.db, { gh, now: () => new Date(at), linearKey: '' });
  await run('2026-11-26T10:00:00Z');
  await run('2026-11-26T10:02:00Z'); // nothing changed: nothing new
  mine = [prNode(7, { headRefOid: 'sha2', ...failing })];
  await run('2026-11-26T11:00:00Z');
  mine = [prNode(7, { headRefOid: 'sha2' })];
  await run('2026-11-26T11:30:00Z');
  const seen = () => readTimeline(e.db, 'ROWS-9001').map((x) => [x.kind, x.at]);
  assert.deepEqual(seen(), [
    ['pr.opened', '2026-11-26T09:00:00Z'], ['checks.passed', '2026-11-26T10:00:00.000Z'], ['pr.commit', '2026-11-26T11:00:00.000Z'], ['checks.failed', '2026-11-26T11:00:00.000Z'], ['checks.passed', '2026-11-26T11:30:00.000Z'],
  ].sort((a, b) => a[1].localeCompare(b[1])));
  mine = [];
  await run('2026-11-26T12:00:00Z');
  assert.ok(seen().some(([k, at]) => k === 'pr.merged' && at === '2026-11-26T15:00:00Z'));
  state = 'CLOSED';
});

test('backfill fills the ledger from what the board kept, once, and a second run changes nothing', () => {
  const db = open(':memory:');
  const put = (sql: string, ...a: any[]) => db.prepare(sql).run(...a);
  put('INSERT INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)', 'board', JSON.stringify({
    decisions: [{ id: 'planner-ROWS-9001-q', title: 'Go?', raised_by: 'Planner', group: 'ROWS-9001', created_at: '2026-11-26T09:00:00.000Z', answer: { answer: 'a', answer_label: 'Yes, ship', answered_at: '2026-11-26T09:30:00.000Z' } }],
    asks: [{ id: 'planner-ROWS-9001-q:answer', at: '2026-11-26T09:30:00.000Z', item_key: 'decision:planner-ROWS-9001-q', label: 'Go?', kind: 'answer', text: 'Yes, ship' }],
    details: { 'decision:planner-ROWS-9001-q': { thread: [{ at: '2026-11-26T09:40:00.000Z', from: 'bot', text: 'On it' }, { at: '2026-11-26T09:41:00.000Z', from: 'human', text: 'ok' }] } },
  }), 'now');
  put('INSERT INTO ui_log (json) VALUES (?)', JSON.stringify({ at: '2026-11-26T09:00:01.000Z', bot: 'Planner', op: 'raise', id: 'planner-ROWS-9001-q' }));
  put('INSERT INTO ui_log (json) VALUES (?)', JSON.stringify({ at: '2026-11-26T09:50:00.000Z', bot: 'Planner', op: 'plan', key: 'ticket:ROWS-9001', file: 'plan.md' }));
  put('INSERT INTO bot_wake_log (task, bot, at, ok, refs) VALUES (?, ?, ?, ?, ?)', 'board-nudge', 'qa', '2026-11-26T10:00:00.000Z', 1, JSON.stringify(['ROWS-9001', 'nudge', 'QA']));
  put('INSERT INTO ui_ask_delivered (ask_id, delivered_at) VALUES (?, ?)', 'planner-ROWS-9001-q:answer', '2026-11-26T09:30:02.000Z');
  put('INSERT INTO ui_notifications (bot, text, link, created_at) VALUES (?, ?, ?, ?)', 'Planner', 'Plan ready', 'https://linear.app/rows/issue/ROWS-9001/x', '2026-11-26T09:55:00.000Z');
  put('INSERT INTO archive_ui_notifications (id, bot, text, link, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?)', 99, 'QA', 'Reviewed ROWS-9001', null, '2026-11-25T09:55:00.000Z', 'x');
  put('INSERT INTO archive_cards (card_id, json, archived_at) VALUES (?, ?, ?)', 'qa-ROWS-9001-old', JSON.stringify({ id: 'qa-ROWS-9001-old', title: 'Old', group: 'ROWS-9001', created_at: '2026-11-24T09:00:00.000Z' }), 'x');
  put("INSERT INTO tasks (id, title, ticket, state) VALUES ('T1', 'Export', 'ROWS-9001', 'building')");
  put("INSERT INTO wakes (task_id, bot, reason, cycle, sent_at, send_ok, checkin_at) VALUES ('T1', 'engineer', 'x', 1, '2026-11-26T11:00:00.000Z', 1, '2026-11-26T11:02:00.000Z')");
  put("INSERT INTO wake_targets (key, kind, bot, item_key, label, woken_at, state, updated_at) VALUES ('ask:QA:ticket:ROWS-9001', 'ask', 'QA', 'ticket:ROWS-9001', 'ROWS-9001', '2026-11-26T10:00:00.000Z', 'acted', '2026-11-26T10:20:00.000Z')");
  backfillTicketEvents(db, true);
  const first = readTimeline(db, 'ROWS-9001').map((x) => `${x.at} ${x.bot ?? '-'} ${x.kind}`);
  assert.deepEqual(first, [
    '2026-11-24T09:00:00.000Z QA card.raised', '2026-11-25T09:55:00.000Z QA bot.notify', '2026-11-26T09:00:01.000Z Planner card.raised', '2026-11-26T09:30:00.000Z Eric eric.answered',
    '2026-11-26T09:30:02.000Z Planner answer.delivered', '2026-11-26T09:40:00.000Z Planner bot.reply', '2026-11-26T09:50:00.000Z Planner plan.written', '2026-11-26T09:55:00.000Z Planner bot.notify',
    '2026-11-26T10:00:00.000Z QA wake.sent', '2026-11-26T10:20:00.000Z QA bot.acted', '2026-11-26T11:00:00.000Z Engineer wake.sent', '2026-11-26T11:02:00.000Z Engineer wake.acked',
  ]);
  backfillTicketEvents(db, true);
  assert.deepEqual(readTimeline(db, 'ROWS-9001').map((x) => `${x.at} ${x.bot ?? '-'} ${x.kind}`), first);
  // without force the meta key stops a second pass
  db.prepare("DELETE FROM ticket_events WHERE kind = 'bot.reply'").run();
  backfillTicketEvents(db);
  assert.equal(readTimeline(db, 'ROWS-9001').filter((x) => x.kind === 'bot.reply').length, 0);
});

// ---- timeline: a named bot on every event, one row per reply ----
import { resolveBot, repairEventBots } from '../src/ticket-events.ts';
import { ticketProgress } from '../src/ticket-progress.ts';

test('resolveBot: AGENT_BOT, then raised_by, then the card id prefix; script stays script; pr and checks stay unknown', () => {
  assert.equal(resolveBot('bot.reply', 'qa', { raised_by: 'Planner' }), 'QA');
  assert.equal(resolveBot('card.raised', null, { raised_by: 'Engineer' }, 'planner-rows-9001-q'), 'Engineer');
  for (const [id, bot] of [['planner-rows-9001-q', 'Planner'], ['qa-x', 'QA'], ['engineer-x', 'Engineer'], ['grok-x', 'Grok Bot'], ['eggbot-x', 'dr eggbot']]) assert.equal(resolveBot('bot.reply', null, `decision:${id}`), bot);
  assert.equal(resolveBot('bot.notify', 'script'), 'script');
  assert.equal(resolveBot('bot.reply', null, 'decision:whatever'), null);
  assert.equal(resolveBot('pr.opened', null, 'planner-rows-9001-q'), null);
});

test('recordEvent fills a missing bot from the card; backfill names the recipient of an answer.delivered; script notices are script', () => {
  const db = open(':memory:');
  recordEvent(db, { ticket: 'ROWS-9001', kind: 'bot.reply', at: '2026-11-26T10:00:00.000Z', detail: { key: 'decision:qa-rows-9001-q' } });
  recordEvent(db, { ticket: 'ROWS-9001', kind: 'pr.opened', at: '2026-11-26T10:01:00.000Z', detail: { card: 'planner-rows-9001-q' } });
  assert.deepEqual(kinds(db, 'ROWS-9001'), ['QA:bot.reply', '-:pr.opened']);
  db.prepare("INSERT INTO ui_delivery_log (json) VALUES (?)").run(JSON.stringify({ at: '2026-11-26T10:02:00.000Z', event: 'decision.answered', http: 200, item_key: 'decision:planner-rows-9002-q' }));
  db.prepare("INSERT INTO ui_notifications (bot, text, link, created_at) VALUES ('Planner', ?, NULL, ?)").run('ROWS-9002 nightly report (scheduled script, not a bot)', '2026-11-26T10:03:00.000Z');
  backfillTicketEvents(db, true);
  assert.deepEqual(kinds(db, 'ROWS-9002'), ['Planner:answer.delivered', 'script:bot.notify']);
});

test('repairEventBots re-resolves NULL bots once, under its own meta key, and leaves pr rows alone', () => {
  const db = open(':memory:');
  const raw = db.prepare('INSERT INTO ticket_events (ticket, bot, kind, at, detail, source_key) VALUES (?, NULL, ?, ?, ?, ?)');
  raw.run('ROWS-9003', 'bot.reply', '2026-11-26T10:00:00.000Z', JSON.stringify({ key: 'decision:engineer-rows-9003-q' }), null);
  raw.run('ROWS-9003', 'answer.delivered', '2026-11-26T10:01:00.000Z', '{"http":200}', 'dlog:decision.answered:2026-11-26T10:01:00.000Z:decision:qa-rows-9003-q|ROWS-9003');
  raw.run('ROWS-9003', 'answer.delivered', '2026-11-26T10:02:00.000Z', '{"ask":"grok-rows-9003-q:1"}', 'deliv:grok-rows-9003-q:1|ROWS-9003');
  raw.run('ROWS-9003', 'checks.failed', '2026-11-26T10:03:00.000Z', '{}', null);
  db.prepare("DELETE FROM ticket_events_meta WHERE key = 'bots-resolved'").run();
  repairEventBots(db);
  assert.deepEqual((db.prepare('SELECT bot FROM ticket_events ORDER BY id').all() as Json[]).map((r) => r.bot), ['Engineer', 'QA', 'Grok Bot', null]);
  assert.ok(db.prepare("SELECT 1 FROM ticket_events_meta WHERE key = 'bots-resolved'").get());
  raw.run('ROWS-9003', 'bot.reply', '2026-11-26T10:04:00.000Z', JSON.stringify({ key: 'decision:qa-x' }), null);
  repairEventBots(db); // already ran: the new NULL is left to readTimeline's own resolution, not rewritten
  assert.equal((db.prepare('SELECT bot FROM ticket_events ORDER BY id DESC LIMIT 1').get() as Json).bot, null);
});

test('readTimeline shows one row for the same reply logged twice, keeping the one with bot and text; nothing is deleted', () => {
  const db = open(':memory:');
  const key = 'decision:planner-rows-9004-q';
  const at = (s: number) => new Date(Date.parse('2026-11-26T10:00:00.000Z') + s * 1000).toISOString();
  db.prepare('INSERT INTO ticket_events (ticket, bot, kind, at, detail) VALUES (?, NULL, ?, ?, ?)').run('ROWS-9004', 'bot.reply', at(0), JSON.stringify({ key, card: 'planner-rows-9004-q' }));
  db.prepare('INSERT INTO ticket_events (ticket, bot, kind, at, detail) VALUES (?, ?, ?, ?, ?)').run('ROWS-9004', 'Planner', 'bot.reply', at(0.4), JSON.stringify({ key, text: 'On it' }));
  db.prepare('INSERT INTO ticket_events (ticket, bot, kind, at, detail) VALUES (?, ?, ?, ?, ?)').run('ROWS-9004', 'Planner', 'bot.reply', at(30), JSON.stringify({ key, text: 'Done' }));
  db.prepare('INSERT INTO ticket_events (ticket, bot, kind, at, detail) VALUES (?, ?, ?, ?, ?)').run('ROWS-9004', 'Planner', 'bot.reply', at(31), JSON.stringify({ key, text: 'Also done' }));
  db.prepare('INSERT INTO ticket_events (ticket, bot, kind, at, detail) VALUES (?, ?, ?, ?, ?)').run('ROWS-9004', 'Planner', 'bot.reply', at(32), JSON.stringify({ key, text: 'Different text, 1s later' }));
  assert.deepEqual(readTimeline(db, 'ROWS-9004').map((e) => [e.bot, e.detail.text]), [['Planner', 'On it'], ['Planner', 'Done'], ['Planner', 'Also done'], ['Planner', 'Different text, 1s later']]);
  assert.equal((db.prepare('SELECT count(*) AS n FROM ticket_events').get() as Json).n, 5);
});

test('the step strip and the timeline use the same resolved bot', () => {
  const db = open(':memory:');
  const raw = db.prepare('INSERT INTO ticket_events (ticket, bot, kind, at, detail) VALUES (?, NULL, ?, ?, ?)');
  raw.run('ROWS-9005', 'wake.sent', '2026-11-26T10:00:00.000Z', '{}');
  raw.run('ROWS-9005', 'bot.notify', '2026-11-26T10:05:00.000Z', JSON.stringify({ key: 'decision:qa-rows-9005-v', text: 'QA approves the plan' }));
  const events = readTimeline(db, 'ROWS-9005');
  assert.equal(events[1].bot, 'QA');
  const marks = ticketProgress(events).steps.flatMap((s) => s.marks.map((m) => m.label));
  assert.ok(marks.includes('QA verdict'), marks.join());
});
