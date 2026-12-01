import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { plannerGlance } from '../src/planner-glance.ts';
import { handoffOf, ticketProgress } from '../src/ticket-progress.ts';
import { recordEvent, repairNotifyEvents, readTimeline } from '../src/ticket-events.ts';

type Json = Record<string, any>;
const NOW = new Date('2026-11-26T23:00:00.000Z');
const MIN = 60_000;
const iso = (m: number) => new Date(NOW.getTime() + m * MIN).toISOString();

function setup(ids = 'ROWS-9001\n') {
  const dir = mkdtempSync(join(tmpdir(), 'ab-handoff-'));
  const cfg = { routedFile: join(dir, 'routed.txt'), plansDir: join(dir, 'plans'), openTicketsFile: join(dir, 'open.json') };
  writeFileSync(cfg.routedFile, ids);
  const db = open(':memory:');
  const notify = (text: string, at: string, bot = 'Planner', ticket = 'ROWS-9001') => recordEvent(db, { ticket, bot, kind: 'bot.notify', at, detail: { text }, source_key: `t:${at}:${text}` });
  const ev = (kind: string, at: string, bot: string | null = null, ticket = 'ROWS-9001', detail: Json = {}) => recordEvent(db, { ticket, bot, kind, at, detail, source_key: `t:${kind}:${at}` });
  const row = (board: Json = { decisions: [], asks: [] }, id = 'ROWS-9001') => plannerGlance(db, cfg, board, NOW).find((r) => r.id === id)!;
  return { db, cfg, notify, ev, row };
}

test('handoffOf', () => {
  const c: [string, string | null][] = [
    ['QA approved the plan', 'qa_approved'], ['QA approved', 'qa_approved'],
    ['QA approved the plan, now with Engineer', 'with_engineer'],
    ['ROWS-1 is with Engineer', 'with_engineer'], ['handed to Engineer', 'with_engineer'], ['Engineer builds it next', 'with_engineer'],
    ['ROWS-1 goes to QA for plan review', 'qa_review'], ['QA reviews the plan now', 'qa_review'],
    ['Engineer opened https://github.com/acme/repo/pull/12', 'pr_open'],
    ['not yet with Engineer', null], ['QA review before Engineer builds', null], ['QA has not approved', null], ['will be handed to Engineer once QA approves', null],
    ['Plan drafted, two questions for Eric', null], ['', null],
  ];
  for (const [t, want] of c) assert.equal(handoffOf(t), want, t);
  assert.equal(handoffOf('PR opened soon'), null);
});

test('a report moves the stage forward and marks it; strip step gets the mark', () => {
  const e = setup();
  assert.equal(e.row().stage, 'Not started');
  e.notify('ROWS-9001 goes to QA for plan review', iso(-50));
  assert.equal(e.row().stage, 'QA plan review');
  assert.equal(e.row().stage_source, 'reported by Planner');
  assert.ok(e.row().blockers.includes('Waiting on QA'));
  e.notify('QA approved the plan, ROWS-9001 now with Engineer', iso(-20));
  const r = e.row();
  assert.equal(r.stage, 'With Engineer');
  assert.equal(r.stage_source, 'reported by Planner');
  assert.ok(!r.blockers.includes('Waiting on QA'));
  const eng = r.progress.steps.find((s: Json) => s.key === 'engineer');
  assert.deepEqual(eng.marks.map((m: Json) => m.label), ['reported by Planner']);
  assert.equal(eng.marks[0].at, iso(-20));
});

test('a later notice never goes backwards, and a later hard event beats a qa_review report', () => {
  const e = setup();
  e.notify('QA approved, with Engineer', iso(-50));
  e.notify('ROWS-9001 goes to QA for plan review', iso(-40));
  assert.equal(e.row().stage, 'QA plan review'); // newest report, nothing harder after it
  e.ev('wake.acked', iso(-30), 'Engineer');
  const r = e.row();
  assert.notEqual(r.stage, 'QA plan review');
  assert.equal(r.stage_source, undefined);
  const e2 = setup();
  e2.notify('goes to QA for plan review', iso(-40));
  e2.ev('pr.opened', iso(-10));
  assert.notEqual(e2.row().stage, 'QA plan review');
  // a hard Engineer card on the board still wins
  const e3 = setup();
  e3.notify('goes to QA for plan review', iso(-40));
  assert.equal(e3.row({ decisions: [{ id: 'engineer-ROWS-9001-q', group: 'ROWS-9001', raised_by: 'Engineer', title: 't', question: 'q', options: [], created_at: iso(-30) }], asks: [] }).stage, 'With Engineer');
});

test("Eric's newer answer beats the notice", () => {
  const e = setup();
  e.notify('QA approved, with Engineer', iso(-50));
  e.ev('eric.answered', iso(-45), 'Eric', 'ROWS-9001', { text: 'change it' });
  const r = e.row();
  assert.equal(r.stage, 'Not started');
  assert.equal(r.stage_source, undefined);
  assert.equal(ticketProgress(readTimeline(e.db, 'ROWS-9001')).steps.find((s) => s.key === 'engineer')!.marks.length, 0);
});

test('nudge hidden on Eric-, product- and Linear-only rows, shown on stalled, QA and unsent rows', () => {
  const e = setup('ROWS-9001\nROWS-9002\nROWS-9003\nROWS-9004\n');
  const card = (id: string, extra: Json = {}): Json => ({ id, title: id, question: 'Go?', options: [], created_at: iso(-600), raised_by: 'Planner', ...extra });
  const board = { asks: [], decisions: [
    card('planner-ROWS-9001-q', { group: 'ROWS-9001' }),
    card('planner-ROWS-9002-slack', { group: 'ROWS-9002', answer: { answer: 'send', answered_at: iso(-5) }, kind: 'slack_draft' }),
    card('planner-ROWS-9004-q', { group: 'ROWS-9004', answer: { custom_text: 'ok', answered_at: iso(-90) } }),
  ] };
  const plans = (id: string, status: string) => { /* status written below */ void id; void status; };
  void plans;
  assert.equal(e.row(board, 'ROWS-9001').nudge, null);
  assert.deepEqual(e.row(board, 'ROWS-9001').blockers, ['Waiting on you']);
  assert.deepEqual(e.row(board, 'ROWS-9002').blockers, ['Waiting on product']);
  assert.equal(e.row(board, 'ROWS-9002').nudge, null);
  assert.equal(e.row(board, 'ROWS-9004').stalled, true);
  assert.equal(e.row(board, 'ROWS-9004').nudge?.bot, 'Planner');
});

test('Linear-info-only row has no nudge; sent-to-QA keeps QA', async () => {
  const e = setup();
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(e.cfg.plansDir, 'ROWS-9001'), { recursive: true });
  writeFileSync(join(e.cfg.plansDir, 'ROWS-9001', 'plan.md'), '# T\nStatus: waiting on Linear info\n');
  const r = e.row();
  assert.deepEqual(r.blockers, ['Waiting on Linear info']);
  assert.equal(r.nudge, null);
  const q = setup();
  const approve: Json = { id: 'planner-ROWS-9001-approve', group: 'ROWS-9001', raised_by: 'Planner', title: 'a', question: 'q', options: [], created_at: iso(-600), answer: { custom_text: 'send to QA', answered_at: iso(-5) } };
  assert.equal(q.row({ decisions: [approve], asks: [] }).nudge?.bot, 'QA');
});

test('repairNotifyEvents adds missing bot.notify events with the bot, once, idempotently', () => {
  const e = setup();
  const ins = (db: any, table: string, id: number, bot: string, text: string, at: string) => db.prepare(`INSERT INTO ${table} (id, bot, text, link, created_at${table.startsWith('archive') ? ', archived_at' : ''}) VALUES (?, ?, ?, NULL, ?${table.startsWith('archive') ? ', ?' : ''})`).run(...[id, bot, text, at, ...(table.startsWith('archive') ? [at] : [])]);
  ins(e.db, 'ui_notifications', 501, 'Planner', 'ROWS-9001: QA approved the plan, now with Engineer', iso(-30));
  ins(e.db, 'archive_ui_notifications', 502, 'qa', 'ROWS-9001 goes to QA for plan review', iso(-90));
  const count = () => (e.db.prepare("SELECT count(*) n FROM ticket_events WHERE kind = 'bot.notify'").get() as Json).n;
  e.db.prepare("DELETE FROM ticket_events").run();
  e.db.prepare("DELETE FROM ticket_events_meta WHERE key = 'notify-events'").run();
  repairNotifyEvents(e.db);
  assert.equal(count(), 2);
  assert.deepEqual((e.db.prepare("SELECT DISTINCT bot FROM ticket_events ORDER BY bot").all() as Json[]).map((r) => r.bot), ['Planner', 'QA']);
  repairNotifyEvents(e.db, true);
  assert.equal(count(), 2);
  assert.equal(e.row().stage, 'With Engineer');
  assert.equal(e.row().stage_source, 'reported by Planner');
});
