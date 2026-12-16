import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { ESCALATION_KIND, getWork, handledAtHead, MAX_DISPATCHES, openWork, reconcileReviewWork, escalateWork, observeWork, setWork } from '../src/work-ledger.ts';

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
  const grok: Json[] = [];
  const grokSend = async (p: Json) => (grok.push(p), true);
  const records: Record<number, { sha: string; verdict: string | null }[]> = {};
  const deps = { send: async (p: Json) => (sent.push(p), true), lastCall: () => null, qaRecords: (_r: string, n: number) => records[n] ?? [], drafted: () => new Set<number>(), grokSend };
  const board = (): Json[] => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions;
  const answer = (id: string, a: string, extra: Json = {}) => {
    const doc = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json);
    if (!doc.decisions.some((d: Json) => d.id === id)) doc.decisions.push({ id }); // an escalation card from before Dec 16 2026, answered on Home
    doc.decisions.find((d: Json) => d.id === id).answer = { answer: a, answered_by: 'app', answered_at: 'now', ...extra };
    db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(doc));
  };
  // Escalations are activity-log lines plus one Grok Bot wake each, never a card on Eric's Home (Eric, Dec 16 2026, grok-work-escalation-engineer-5636c0c5d8).
  const escalations = (): { id: string; text: string }[] => {
    assert.deepEqual(board().filter((d) => String(d.id).startsWith('grok-work-escalation-') && !d.answer), [], 'no escalation card on Eric\'s Home');
    return (db.prepare("SELECT text, json_extract(data, '$.key') AS id FROM activity_log WHERE kind = ? ORDER BY id").all(ESCALATION_KIND) as Json[]).map((r) => ({ id: r.id, text: r.text }));
  };
  const pass = (req: { number: number; url: string; title: string; sha: string }[], ms: number) => reconcileReviewWork(db, 'rows-backend', req, at(ms), deps);
  return { db, sent, grok, grokSend, records, board, answer, escalations, pass };
}

/** Run hourly passes until QA's dispatch budget is spent and the board escalates (no QA record, request still there). */
async function exhaust(e: ReturnType<typeof setup>, req: Parameters<ReturnType<typeof setup>['pass']>[0], from = 0): Promise<number> {
  let t = from;
  for (let i = 0; i < 12 && !e.escalations().length; i++) { e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); await e.pass(req, t); t += 60 * MIN; }
  assert.ok(e.escalations().length >= 1, 'budget spent: an escalation line');
  for (let i = 0; i < 12 && openWork(e.db).some((w) => w.state !== 'escalated'); i++) { e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); await e.pass(req, t); t += 60 * MIN; }
  assert.equal(e.grok.length, e.escalations().length, 'one wake to Grok Bot per line');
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
  e.answer(e.escalations()[0].id, 'retry'); // Eric: hand it to QA again (an old card's answer still counts)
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
  assert.equal(e.escalations().length, 1, 'no second escalation');
  assert.equal(e.sent.length, wakes, 'QA is not woken for it');
  // a new commit: back to QA with a fresh budget
  const next = [{ ...req[0], sha: sha('d') }];
  await e.pass(next, t + 3 * MIN);
  const w2 = getWork(e.db, 'review:rows-backend/2153')!;
  assert.equal(w2.owner, 'QA');
  assert.ok(!handledAtHead(w2));
  assert.equal(e.sent.length, wakes + 1, 'woken once for the new head');
});

test('fix 2: a state that flips back (Eric still owns it at the same head) cannot re-escalate it; escalateWork refuses a handled item', async () => {
  const e = setup();
  const now = at(0);
  observeWork(e.db, { id: 'review:rows-backend/9', kind: 'review_request', pr: 'rows-backend#9', sha: sha('e'), owner: 'QA' }, now.toISOString());
  const w = getWork(e.db, 'review:rows-backend/9')!;
  setWork(e.db, w.id, { detail: JSON.stringify({ handled_sha: sha('e') }), state: 'finished_unhandled' }, 'test', now.toISOString());
  assert.equal(await escalateWork(e.db, 'QA', [getWork(e.db, w.id)!], now, 'x', e.grokSend), null);
  assert.deepEqual(e.escalations(), []);
  setWork(e.db, w.id, { detail: JSON.stringify({ handled_sha: sha('f') }) }, 'test', now.toISOString()); // dismissal was for another head
  assert.ok(await escalateWork(e.db, 'QA', [getWork(e.db, w.id)!], now, 'x', e.grokSend));
  assert.equal(e.escalations().length, 1);
});

// ── 3. One escalation card per set of items ─────────────────────────────────────────────────────────────────
test('fix 3: the board does not escalate the same items again every pass (the 4:00-6:10 AM loop)', async () => {
  const e = setup();
  const req = [
    { number: 2153, url: url(2153), title: 'Synthetic: add widget export', sha: sha('a') },
    { number: 1821, url: url(1821), title: 'Synthetic: trim sync batch', sha: sha('b') },
  ];
  let t = await exhaust(e, req);
  const esc = e.escalations();
  assert.match(esc.map((x) => x.text).join(' '), /rows-backend#2153/);
  assert.match(esc.map((x) => x.text).join(' '), /rows-backend#1821/);
  const wakes = e.sent.length;
  for (let i = 0; i < 70; i++) { t += 3 * MIN; e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); await e.pass(req, t); } // 3.5 hours of 3-minute passes
  assert.deepEqual(e.escalations(), esc, 'never repeated');
  assert.equal(e.grok.length, esc.length, 'Grok Bot is woken once per line');
  assert.equal(e.sent.length, wakes);
  assert.deepEqual(openWork(e.db).map((w) => w.state), ['escalated', 'escalated']);
});

test('fix 3: an escalated item is not escalated again at the same head; a new head starts it over', async () => {
  const e = setup();
  const req = [{ number: 2153, url: url(2153), title: 'Synthetic: add widget export', sha: sha('a') }];
  let t = await exhaust(e, req);
  const wakes = e.sent.length;
  for (let i = 0; i < 30; i++) { t += 3 * MIN; e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); await e.pass(req, t); }
  assert.equal(e.escalations().length, 1);
  assert.equal(e.sent.length, wakes);
  await e.pass([{ ...req[0], sha: sha('9') }], t + 3 * MIN);
  assert.equal(e.sent.length, wakes + 1, 'a new commit starts the item over');
});

test('fix 3: a new item gets its own escalation line and wake; items already escalated are not repeated', async () => {
  const e = setup();
  const a = { number: 2153, url: url(2153), title: 'A', sha: sha('a') };
  let t = await exhaust(e, [a]);
  const b = { number: 1821, url: url(1821), title: 'B', sha: sha('b') };
  for (let i = 0; i < 12 && e.escalations().length < 2; i++) { t += 60 * MIN; e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); await e.pass([a, b], t); }
  const [first, second] = e.escalations();
  assert.equal(e.escalations().length, 2);
  assert.notEqual(second.id, first.id);
  assert.match(second.text, /rows-backend#1821/);
  assert.doesNotMatch(second.text, /rows-backend#2153/);
  assert.equal(e.grok.length, 2);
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
