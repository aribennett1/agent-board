import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { getWork, handledAtHead, MAX_DISPATCHES, openWork, reconcileReviewWork, escalateWork, observeWork, setWork } from '../src/work-ledger.ts';

// Eric, Dec 11 2026 (card grok-work-escalation-qa-18f3a09862, authorization auth-d6121f4ce693): three fixes to the QA escalation loop.
// All data below is synthetic (made-up PR numbers, authors and shas).

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-09T15:00:00.000Z'); // Wednesday 10 AM ET
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const url = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;
const sha = (c: string) => c.repeat(40);

function setup() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: Json[] = [];
  const records: Record<number, { sha: string; verdict: string | null }[]> = {};
  const deps = { send: async (p: Json) => (sent.push(p), true), lastCall: () => null, qaRecords: (_r: string, n: number) => records[n] ?? [], drafted: () => new Set<number>() };
  const board = (): Json[] => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions;
  const answer = (id: string, a: string, extra: Json = {}) => {
    const doc = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json);
    doc.decisions.find((d: Json) => d.id === id).answer = { answer: a, answered_by: 'app', answered_at: 'now', ...extra };
    db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(doc));
  };
  const escalations = () => board().filter((d) => String(d.id).startsWith('grok-work-escalation-'));
  const pass = (req: { number: number; url: string; title: string; sha: string }[], ms: number) => reconcileReviewWork(db, 'rows-backend', req, at(ms), deps);
  return { db, sent, records, board, answer, escalations, pass };
}

/** Run hourly passes until QA's dispatch budget is spent and the board escalates (no QA record, request still there). */
async function exhaust(e: ReturnType<typeof setup>, req: Parameters<ReturnType<typeof setup>['pass']>[0], from = 0): Promise<number> {
  let t = from;
  for (let i = 0; i < 12 && !e.escalations().length; i++) { e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); await e.pass(req, t); t += 60 * MIN; }
  assert.equal(e.escalations().length, 1, 'budget spent: one escalation card');
  assert.ok(e.sent.length >= MAX_DISPATCHES);
  return t;
}

// ── 1. QA already finished at the current head: a review-ready card for Eric, nothing back to QA ─────────────
test('fix 1 (#2153 / #1821 shape): QA approved at the current head, request addressed to Eric: one review-ready card, no QA wake, no escalation', async () => {
  const e = setup();
  const req = [
    { number: 2153, url: url(2153), title: 'Synthetic: add widget export', sha: sha('a') },
    { number: 1821, url: url(1821), title: 'Synthetic: trim sync batch', sha: sha('b') },
  ];
  e.records[2153] = [{ sha: 'aaaaaaa', verdict: 'approve' }];
  e.records[1821] = [{ sha: 'bbbbbbb', verdict: 'approve' }];
  // QA was woken for both once before the pass was recorded (an older dispatch), then the board saw the record.
  for (let i = 0; i < 40; i++) await e.pass(req, i * 3 * MIN); // a poller pass every 3 minutes for two hours
  assert.equal(e.sent.length, 0, 'never sent back to QA');
  assert.deepEqual(e.escalations(), [], 'never escalated as a QA failure');
  for (const n of [2153, 1821]) {
    const cards = e.board().filter((d) => d.id === `qa-${n}-ready-${n === 2153 ? 'aaaaaaa' : 'bbbbbbb'}`);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].raised_by, 'QA');
    assert.ok(String(cards[0].sha).startsWith(n === 2153 ? 'aaaaaaa' : 'bbbbbbb'));
    assert.deepEqual(cards[0].options.map((o: Json) => o.id), ['look', 'not-yet']);
    assert.equal(cards[0].reraised_at, undefined, 'raised once; later passes leave it alone');
    const w = getWork(e.db, `review:rows-backend/${n}`)!;
    assert.deepEqual([w.state, w.card_id, w.waiting_on], ['blocked', `qa-${n}-ready-${n === 2153 ? 'aaaaaaa' : 'bbbbbbb'}`, 'eric_card']);
  }
});

test('fix 1: an item escalated to Eric earlier is handed over as soon as QA\'s approve at the head shows; an answered ready card is not raised again', async () => {
  const e = setup();
  const req = [{ number: 2153, url: url(2153), title: 'Synthetic: add widget export', sha: sha('a') }];
  await exhaust(e, req);
  assert.equal(getWork(e.db, 'review:rows-backend/2153')!.state, 'escalated');
  const esc = e.escalations()[0].id;
  e.answer(esc, 'retry'); // Eric: hand it to QA again
  e.records[2153] = [{ sha: 'aaaaaaa', verdict: 'approve' }];
  const n = e.sent.length;
  await e.pass(req, 20 * 60 * MIN);
  assert.equal(e.sent.length, n, 'QA is not woken for a head it already passed');
  assert.equal(e.board().filter((d) => d.id === 'qa-2153-ready-aaaaaaa').length, 1);
  e.answer('qa-2153-ready-aaaaaaa', 'look');
  for (let i = 1; i < 10; i++) await e.pass(req, 20 * 60 * MIN + i * 3 * MIN);
  const w = getWork(e.db, 'review:rows-backend/2153')!;
  assert.equal(w.waiting_on, 'eric_final_review');
  assert.equal(e.board().filter((d) => d.id === 'qa-2153-ready-aaaaaaa').length, 1);
  assert.equal(e.sent.length, n);
});

test('fix 1: a new head with a new approve gets its own ready card; an approve at an older head does not count', async () => {
  const e = setup();
  const r1 = [{ number: 1821, url: url(1821), title: 'Synthetic: trim sync batch', sha: sha('b') }];
  e.records[1821] = [{ sha: 'bbbbbbb', verdict: 'approve' }];
  await e.pass(r1, 0);
  e.answer('qa-1821-ready-bbbbbbb', 'not-yet');
  const r2 = [{ ...r1[0], sha: sha('c') }];
  await e.pass(r2, 10 * MIN); // new head, QA has no record there: QA is asked to review it
  assert.equal(e.sent.length, 1);
  assert.match(e.sent[0].text, /review request, no QA review at ccccccc/);
  e.records[1821].push({ sha: 'ccccccc', verdict: 'approve' });
  await e.pass(r2, 20 * MIN);
  const card = e.board().find((d) => d.id === 'qa-1821-ready-ccccccc')!;
  assert.ok(String(card.sha).startsWith('ccccccc'));
  assert.equal(card.answer, undefined, 'a new card for the new head, open');
  assert.equal(e.board().find((d) => d.id === 'qa-1821-ready-bbbbbbb')!.answer.answer, 'not-yet', 'the answered card for the old head is untouched');
  assert.equal(e.sent.length, 1);
});

// ── 2. "I'll handle it" sticks until the PR gets a new commit ───────────────────────────────────────────────
test('fix 2: "I\'ll handle it" is tied to the head sha: no card, no wake on the same head; a new commit wakes QA again', async () => {
  const e = setup();
  const req = [{ number: 2153, url: url(2153), title: 'Synthetic: add widget export', sha: sha('a') }];
  let t = await exhaust(e, req);
  const first = e.escalations()[0].id;
  e.answer(first, 'handle');
  const wakes = e.sent.length;
  for (let i = 0; i < 60; i++) { t += 3 * MIN; e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); await e.pass(req, t); } // three hours of poller passes
  const w = getWork(e.db, 'review:rows-backend/2153')!;
  assert.equal(w.owner, 'Eric');
  assert.equal(w.state, 'blocked');
  assert.ok(handledAtHead(w), 'dismissal recorded against the head sha');
  assert.equal(e.escalations().length, 1, 'no second card');
  assert.equal(e.sent.length, wakes, 'QA is not woken for it');
  // a new commit: back to QA with a fresh budget
  const next = [{ ...req[0], sha: sha('d') }];
  await e.pass(next, t + 3 * MIN);
  const w2 = getWork(e.db, 'review:rows-backend/2153')!;
  assert.equal(w2.owner, 'QA');
  assert.ok(!handledAtHead(w2));
  assert.equal(e.sent.length, wakes + 1, 'woken once for the new head');
});

test('fix 2: a state that flips back (Eric still owns it at the same head) cannot re-escalate it; escalateWork refuses a handled item', () => {
  const e = setup();
  const now = at(0);
  observeWork(e.db, { id: 'review:rows-backend/9', kind: 'review_request', pr: 'rows-backend#9', sha: sha('e'), owner: 'QA' }, now.toISOString());
  const w = getWork(e.db, 'review:rows-backend/9')!;
  setWork(e.db, w.id, { detail: JSON.stringify({ handled_sha: sha('e') }), state: 'finished_unhandled' }, 'test', now.toISOString());
  assert.equal(escalateWork(e.db, 'QA', [getWork(e.db, w.id)!], now, 'x'), null);
  assert.deepEqual(e.escalations(), []);
  setWork(e.db, w.id, { detail: JSON.stringify({ handled_sha: sha('f') }) }, 'test', now.toISOString()); // dismissal was for another head
  assert.ok(escalateWork(e.db, 'QA', [getWork(e.db, w.id)!], now, 'x'));
  assert.equal(e.escalations().length, 1);
});

// ── 3. One escalation card per set of items ─────────────────────────────────────────────────────────────────
test('fix 3: the board does not re-raise an open escalation card every pass (the 4:00-6:10 AM loop)', async () => {
  const e = setup();
  const req = [
    { number: 2153, url: url(2153), title: 'Synthetic: add widget export', sha: sha('a') },
    { number: 1821, url: url(1821), title: 'Synthetic: trim sync batch', sha: sha('b') },
  ];
  let t = await exhaust(e, req);
  const card = e.escalations()[0];
  assert.match(card.context, /rows-backend#2153/);
  assert.match(card.context, /rows-backend#1821/);
  const wakes = e.sent.length;
  for (let i = 0; i < 70; i++) { t += 3 * MIN; e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); await e.pass(req, t); } // 3.5 hours of 3-minute passes
  const after = e.escalations();
  assert.equal(after.length, 1);
  assert.equal(after[0].id, card.id);
  assert.equal(after[0].reraised_at, card.reraised_at, 'the open card was never re-raised');
  assert.equal(after[0].updated_at, card.updated_at, 'and never rewritten');
  assert.equal(e.sent.length, wakes);
  assert.deepEqual(openWork(e.db).map((w) => w.state), ['escalated', 'escalated']);
});

test('fix 3: an escalation card Eric answered with his own words is not asked again at the same head; a new head can be', async () => {
  const e = setup();
  const req = [{ number: 2153, url: url(2153), title: 'Synthetic: add widget export', sha: sha('a') }];
  let t = await exhaust(e, req);
  e.answer(e.escalations()[0].id, 'custom', { custom_text: 'You already asked me about this' });
  const wakes = e.sent.length;
  for (let i = 0; i < 30; i++) { t += 3 * MIN; e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); await e.pass(req, t); }
  assert.equal(e.escalations().length, 1);
  assert.equal(e.sent.length, wakes);
  await e.pass([{ ...req[0], sha: sha('9') }], t + 3 * MIN);
  assert.equal(e.sent.length, wakes + 1, 'a new commit starts the item over');
});

test('fix 3: a new item joins the open card (one re-raise for the changed set), items already on it do not', async () => {
  const e = setup();
  const a = { number: 2153, url: url(2153), title: 'A', sha: sha('a') };
  let t = await exhaust(e, [a]);
  const card = e.escalations()[0];
  const b = { number: 1821, url: url(1821), title: 'B', sha: sha('b') };
  for (let i = 0; i < 12 && !/rows-backend#1821/.test(e.escalations()[0].context); i++) { t += 60 * MIN; e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); await e.pass([a, b], t); }
  assert.equal(e.escalations().length, 1);
  assert.equal(e.escalations()[0].id, card.id);
  assert.match(e.escalations()[0].context, /rows-backend#1821/);
});

test('fix 1: a long real-world PR title still makes a valid ready card (title cap is 60 visible characters)', async () => {
  const e = setup();
  const title = 'Synthetic: make the quarterly accrual rollover job idempotent when a policy changes mid-period and keep balances stable';
  const req = [{ number: 1955, url: url(1955), title, sha: sha('7') }];
  e.records[1955] = [{ sha: '7777777', verdict: 'approve' }];
  await e.pass(req, 0);
  const card = e.board().find((d) => d.id === 'qa-1955-ready-7777777');
  assert.ok(card, 'card written');
  assert.deepEqual([getWork(e.db, 'review:rows-backend/1955')!.state, e.sent.length], ['blocked', 0]);
  assert.match(card!.title, /^\[#1955\]\(.+\) looks ready: Synthetic: make the quarterly/);
});
