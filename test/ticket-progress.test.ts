import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nudgeEmphasized, ticketProgress } from '../src/ticket-progress.ts';
import type { TicketEvent } from '../src/ticket-events.ts';

const T = (m: number) => new Date(Date.parse('2026-11-26T21:00:00.000Z') + m * 60_000).toISOString();
let n = 0;
const ev = (m: number, bot: string | null, kind: string, detail: Record<string, any> = {}): TicketEvent => ({ id: ++n, ticket: 'ROWS-9001', bot, kind, at: T(m), detail });
const NOW = new Date(T(120));
const states = (events: TicketEvent[], row = {}) => Object.fromEntries(ticketProgress(events, row, NOW).steps.map((s) => [s.key, s.state]));

test('no events: every step is not reached', () => {
  assert.deepEqual(Object.values(states([])), Array(8).fill('pending'));
  assert.equal(ticketProgress([], {}, NOW).current, null);
});

test('QA plan review is current with its elapsed time, and shows each handoff with its time', () => {
  const events = [
    ev(0, 'Planner', 'plan.written'),
    ev(5, 'Planner', 'card.raised', { card: 'planner-rows-9001-approve', title: 'Approve the plan?' }),
    ev(30, 'Eric', 'eric.answered', { card: 'planner-rows-9001-approve', text: 'Yes, send to QA' }),
    ev(31, null, 'answer.delivered'),
    ev(32, 'Planner', 'bot.reply', { text: 'Sending it to QA' }),
    ev(48, 'QA', 'wake.sent', { ok: true }),
    ev(50, 'QA', 'wake.acked'),
  ];
  const p = ticketProgress(events, {}, NOW);
  assert.deepEqual(p.steps.map((s) => s.state), ['done', 'done', 'done', 'current', 'pending', 'pending', 'pending', 'pending']);
  assert.equal(p.current, 'qa');
  const qa = p.steps[3];
  assert.equal(qa.at, T(30));
  assert.equal(qa.elapsed_ms, 90 * 60_000);
  assert.deepEqual(qa.marks.map((m) => [m.label, m.at]), [['Sent to QA', T(30)], ['QA woken', T(48)], ['QA received', T(50)]]);
  assert.equal(p.steps[2].at, T(5)); // first mark of the decisions step: the question raised
});

test("a QA verdict from Planner closes QA and is labelled 'reported by Planner'; a plain Eric 'no QA' is not a send", () => {
  const events = [ev(0, 'Planner', 'plan.written'), ev(10, 'Eric', 'eric.answered', { card: 'planner-rows-9001-approve', text: 'Do not send to QA' }), ev(20, 'Planner', 'bot.notify', { text: 'QA approved the plan' })];
  const s = ticketProgress(events, {}, NOW).steps.find((x) => x.key === 'qa')!;
  assert.equal(s.state, 'done');
  assert.deepEqual(s.marks.map((m) => m.label), ['QA verdict (reported by Planner)']);
});

test('UNKNOWN: a later step is evidenced but an earlier one has no recorded event, never guessed', () => {
  const events = [ev(0, 'Engineer', 'wake.sent', { ok: true }), ev(3, 'Engineer', 'wake.acked'), ev(40, null, 'pr.opened', { pr: 'rows-backend#12' }), ev(50, null, 'checks.failed')];
  const p = ticketProgress(events, {}, NOW);
  assert.deepEqual(p.steps.map((s) => [s.key, s.state]), [['received', 'unknown'], ['drafted', 'unknown'], ['decisions', 'unknown'], ['qa', 'unknown'], ['engineer', 'done'], ['pr', 'done'], ['checks', 'current'], ['merged', 'pending']]);
  assert.equal(p.steps[0].at, null);
  assert.equal(p.steps[6].elapsed_ms, 70 * 60_000);
});

test('a step that started but never recorded finishing is unknown once a later step shows it was passed', () => {
  const events = [ev(0, 'Planner', 'plan.written'), ev(10, 'Eric', 'eric.answered', { card: 'planner-rows-9001-approve', text: 'send to QA' }), ev(20, 'QA', 'wake.acked'), ev(60, 'Engineer', 'wake.sent', { ok: true })];
  const p = ticketProgress(events, {}, NOW);
  const qa = p.steps.find((s) => s.key === 'qa')!;
  assert.equal(qa.state, 'unknown');
  assert.equal(qa.marks.length, 2); // what was recorded is still shown
  assert.equal(p.current, 'engineer');
});

test('checks passed then merged: everything through Merged is done', () => {
  const events = [ev(0, 'Planner', 'plan.written'), ev(1, 'Eric', 'eric.answered', { card: 'x', text: 'ok' }), ev(5, 'Planner', 'bot.notify', { text: 'QA approved' }), ev(6, 'Engineer', 'wake.acked'), ev(7, null, 'pr.opened'), ev(8, null, 'checks.failed'), ev(9, null, 'checks.passed'), ev(10, null, 'pr.merged')];
  const s = states(events);
  assert.equal(s.checks, 'done');
  assert.equal(s.merged, 'done');
  assert.equal(ticketProgress(events, {}, NOW).current, null);
});

test('the Eric step stays current while a card still waits on him', () => {
  const events = [ev(0, 'Planner', 'plan.written'), ev(5, 'Planner', 'card.raised', { card: 'q1' }), ev(9, 'Eric', 'eric.answered', { card: 'q0', text: 'a' })];
  assert.equal(states(events, { blockers: ['Waiting on you'] }).decisions, 'current');
  assert.equal(states(events, { blockers: [] }).decisions, 'done');
});

test('nudge emphasis: an unanswered wake after 10 min, a quiet bot-held ticket after 30, or stalled', () => {
  const row = { stalled: false, nudge: { kind: 'nudge' } };
  const woke = ev(100, 'QA', 'wake.sent', { ok: true });
  const at = (m: number) => new Date(T(m));
  assert.equal(nudgeEmphasized([woke], row, at(105)), false);
  assert.equal(nudgeEmphasized([woke], row, at(111)), true);
  assert.equal(nudgeEmphasized([woke, ev(103, 'QA', 'wake.acked')], row, at(125)), false);
  assert.equal(nudgeEmphasized([woke, ev(103, 'QA', 'nudge.requested')], { stalled: false, nudge: null }, at(125)), true, 'a nudge is not the bot acting');
  assert.equal(nudgeEmphasized([ev(0, 'Planner', 'bot.reply')], row, at(29)), false);
  assert.equal(nudgeEmphasized([ev(0, 'Planner', 'bot.reply')], row, at(31)), true);
  assert.equal(nudgeEmphasized([ev(0, 'Planner', 'bot.reply')], { stalled: false, nudge: { kind: 'start' } }, at(31)), false);
  assert.equal(nudgeEmphasized([ev(0, 'Planner', 'bot.reply')], { stalled: false, nudge: null }, at(31)), false, 'waiting on Eric: not quiet-on-a-bot');
  assert.equal(nudgeEmphasized([], { stalled: true }, at(1)), true);
});
