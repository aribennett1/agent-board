// Teammate review cards only for PRs into dev (Eric, Dec 29 2026, card qa-pr-2511-ready-9a3d50d: "This is not pointing at Dev I don't want to be
// notified to review any PRS that are not pointing at Dev"; #2511 targets alexg/rows-4232-salaried-standard-hours). src/base-gate.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { getWork, reconcileReviewWork } from '../src/work-ledger.ts';
import { isBaseGateClosed } from '../src/base-gate.ts';
import { abEnv } from './helpers.ts';

type Json = Record<string, any>;
type Db = ReturnType<typeof open>;
const T0 = Date.parse('2026-12-29T15:30:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const N = 2511;
const URL_ = `https://github.com/ROWSHR/rows-backend/pull/${N}`;
const HEAD = '9a3d50d13291fad0e0f669dda79912e1412955d8';
const STACK = 'alexg/rows-4232-salaried-standard-hours';
const ID = 'review:rows-backend/2511';

function board(decisions: Json[] = []): Db {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions, asks: [] }));
  return db;
}
const cards = (db: Db) => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions as Json[];
const card = (db: Db, id: string): Json => {
  const found = cards(db).find((d) => d.id === id);
  assert.ok(found, `card ${id} is on the board`);
  return found;
};
const openReady = (db: Db) => cards(db).filter((d) => d.id.startsWith(`qa-pr-${N}-ready`) && !d.answer && !d.superseded_by);
const req = (base: string | undefined, sha = HEAD) => [{ number: N, url: URL_, title: 'ROWS-6958: BE: Block timecard approval until hours are confirmed', sha, ...(base !== undefined ? { base } : {}) }];
const deps = (sent: Json[] = []) => ({ send: async (p: Json) => (sent.push(p), true), grokSend: async (p: Json) => (sent.push(p), true), lastCall: () => null,
  qaRecords: () => [{ sha: HEAD, verdict: 'approve', at: '2026-12-29T12:35:43Z' }], drafted: () => new Set<number>(), sameEdits: () => false, sameEditsOnBase: () => false });
const readyCard = (id: string, answer?: Json): Json => ({ id, raised_by: 'QA', priority: 'medium', tier: 'quick', group: `#${N}`, card_ref: URL_, sha: HEAD.slice(0, 9),
  title: `[#${N}](${URL_}) looks ready`, question: `Look over [#${N}](${URL_}) yourself?`, options: [{ id: 'look', label: "I'll look it over" }, { id: 'not-yet', label: 'Not yet' }], ...(answer ? { answer } : {}) });
const ERIC = { answer: 'custom', answer_label: "This is not pointing at Dev I don't want to be notified to review any PRS that are not pointing at Dev", answered_by: 'app', answered_at: '2026-12-29T15:25:01.229Z', custom_text: "This is not pointing at Dev I don't want to be notified to review any PRS that are not pointing at Dev" };

test('a QA-passed teammate PR into a non-dev base gets no ready card: the ledger waits on base_not_dev:<base> and QA is not dispatched', async () => {
  const db = board();
  const sent: Json[] = [];
  await reconcileReviewWork(db, 'rows-backend', req(STACK), at(0), deps(sent));
  assert.deepEqual(openReady(db), []);
  const w = getWork(db, ID)!;
  assert.equal(w.state, 'waiting');
  assert.equal(w.waiting_on, `base_not_dev:${STACK}`);
  assert.equal(JSON.parse(w.detail!).base, STACK);
  assert.equal(sent.length, 0);
  // idempotent: a second pass changes nothing
  await reconcileReviewWork(db, 'rows-backend', req(STACK), at(MIN), deps(sent));
  assert.deepEqual(openReady(db), []);
  assert.equal(getWork(db, ID)!.waiting_on, `base_not_dev:${STACK}`);
});

test('the same PR retargeted to dev raises the ready card on the next pass', async () => {
  const db = board();
  await reconcileReviewWork(db, 'rows-backend', req(STACK), at(0), deps());
  await reconcileReviewWork(db, 'rows-backend', req('dev'), at(MIN), deps());
  assert.deepEqual(openReady(db).map((d) => d.id), [`qa-pr-${N}-ready-9a3d50d`]);
  const w = getWork(db, ID)!;
  assert.equal(w.state, 'blocked');
  assert.equal(w.card_id, `qa-pr-${N}-ready-9a3d50d`);
  assert.equal(JSON.parse(w.detail!).base, 'dev');
});

test('a dev base raises the card as before; a request without a base is never gated', async () => {
  for (const base of ['dev', undefined]) {
    const db = board();
    await reconcileReviewWork(db, 'rows-backend', req(base), at(0), deps());
    assert.deepEqual(openReady(db).map((d) => d.id), [`qa-pr-${N}-ready-9a3d50d`], String(base));
  }
});

test('an open ready card on a non-dev base closes as a system closure, and a fresh card comes back on retarget (same head), with no duplicate', async () => {
  const db = board([readyCard(`qa-pr-${N}-ready-9a3d50d`)]);
  await reconcileReviewWork(db, 'rows-backend', req(STACK), at(0), deps());
  const closed = card(db, `qa-pr-${N}-ready-9a3d50d`);
  assert.equal(isBaseGateClosed(closed), true, JSON.stringify(closed.answer));
  assert.match(closed.answer.answer_label, new RegExp(`^base_not_dev: #${N} targets ${STACK}, not dev`));
  assert.deepEqual(JSON.parse(getWork(db, ID)!.detail!).base_gated_cards, [`qa-pr-${N}-ready-9a3d50d`]);
  assert.equal(getWork(db, ID)!.waiting_on, `base_not_dev:${STACK}`);
  await reconcileReviewWork(db, 'rows-backend', req(STACK), at(MIN), deps());
  assert.equal(card(db, `qa-pr-${N}-ready-9a3d50d`).answer.answered_at, closed.answer.answered_at, 'a repeat closes nothing again');
  await reconcileReviewWork(db, 'rows-backend', req('dev'), at(2 * MIN), deps());
  assert.deepEqual(openReady(db).map((d) => d.id), [`qa-pr-${N}-ready-9a3d50d1`]);
  await reconcileReviewWork(db, 'rows-backend', req('dev'), at(3 * MIN), deps());
  assert.deepEqual(openReady(db).map((d) => d.id), [`qa-pr-${N}-ready-9a3d50d1`], 'no duplicate on the next pass');
  assert.equal(getWork(db, ID)!.card_id, `qa-pr-${N}-ready-9a3d50d1`);
});

test("Eric's answered card (#2511) is kept as is; the ledger still waits on base_not_dev, and a retarget to dev raises a fresh card", async () => {
  const db = board([readyCard(`qa-pr-${N}-ready-9a3d50d`, ERIC)]);
  await reconcileReviewWork(db, 'rows-backend', req(STACK), at(0), deps());
  assert.deepEqual(card(db, `qa-pr-${N}-ready-9a3d50d`).answer, ERIC);
  const w = getWork(db, ID)!;
  assert.equal(w.state, 'waiting');
  assert.equal(w.waiting_on, `base_not_dev:${STACK}`);
  assert.deepEqual(openReady(db), []);
  await reconcileReviewWork(db, 'rows-backend', req('dev'), at(MIN), deps());
  assert.deepEqual(card(db, `qa-pr-${N}-ready-9a3d50d`).answer, ERIC, 'never reopened or overwritten');
  assert.deepEqual(openReady(db).map((d) => d.id), [`qa-pr-${N}-ready-9a3d50d1`]);
});

test('an answered ready card on a dev base still counts as his answer (no fresh card)', async () => {
  const db = board([readyCard(`qa-pr-${N}-ready-9a3d50d`, { answer: 'look', answer_label: "I'll look it over", answered_by: 'app', answered_at: '2026-12-29T15:00:00Z' })]);
  await reconcileReviewWork(db, 'rows-backend', req('dev'), at(0), deps());
  assert.deepEqual(openReady(db), []);
  assert.equal(getWork(db, ID)!.waiting_on, 'eric_final_review');
});

// ---- ab raise / ab build --raise ----------------------------------------------------------------------------------------------------------

function cli(feed: Json[]) {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-base-gate-')), 'board.db');
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'now')").run(JSON.stringify({ others: feed.filter((p) => p.author !== 'aribennett1'), mine: feed.filter((p) => p.author === 'aribennett1') }));
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '', AGENT_BOT: 'QA' };
  const run = (input: Json, ...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8', input: JSON.stringify(input) });
  const ids = () => (JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any)?.json ?? '{"decisions":[]}').decisions as Json[]).map((d) => d.id);
  return { db, run, ids };
}
const RAISE = (id: string, n = N): Json => ({ ...readyCard(id), group: `#${n}`, card_ref: `https://github.com/ROWSHR/rows-backend/pull/${n}`, title: `[#${n}](https://github.com/ROWSHR/rows-backend/pull/${n}) looks ready`,
  question: `Look over [#${n}](https://github.com/ROWSHR/rows-backend/pull/${n}) yourself?`, context: `QA reviewed [#${n}](https://github.com/ROWSHR/rows-backend/pull/${n}) at 9a3d50d and found nothing left to fix.`,
  what_happens_after: 'You check the PR yourself and decide. Not yet: the card stays open and QA checks again on the next push.' });

test('ab raise (and --check) refuses a ready card for a teammate PR whose base is not dev, naming the base and the rule; dev and Eric\'s own PRs pass', () => {
  const feed = [{ repo: 'rows-backend', number: N, base: STACK, author: 'alexmglover' }, { repo: 'rows-backend', number: 2600, base: 'dev', author: 'alexmglover' }, { repo: 'rows-backend', number: 2700, base: 'ericb/stack', author: 'aribennett1' }];
  // a fresh board per mode: an identical retry of a refused raise is its own (strike) refusal
  for (const flags of [['--check'], []]) {
    const f = cli(feed);
    const r = f.run(RAISE(`qa-pr-${N}-ready-9a3d50d`), 'raise', '-', '--bot', 'QA', ...flags);
    assert.equal(r.status, flags.length ? 1 : 4, r.stderr); // --check exits 1 on any refusal
    assert.match(r.stderr, new RegExp(`base_not_dev: .*rows-backend#${N}, whose base branch is ${STACK}, not dev.*not pointing at dev`));
    assert.deepEqual(f.ids(), []);
  }
  const e = cli(feed);
  const dev = e.run(RAISE('qa-pr-2600-ready-9a3d50d', 2600), 'raise', '-', '--bot', 'QA');
  assert.equal(dev.status, 0, dev.stderr);
  const own = e.run(RAISE('qa-pr-2700-ready-9a3d50d', 2700), 'raise', '-', '--bot', 'QA');
  assert.equal(own.status, 0, own.stderr);
  assert.deepEqual(e.ids().sort(), ['qa-pr-2600-ready-9a3d50d', 'qa-pr-2700-ready-9a3d50d']);
});

test("ab raise reads the ledger's current base first: a retarget seen by review-push-watch lifts the refusal", async () => {
  const e = cli([{ repo: 'rows-backend', number: N, base: STACK, author: 'alexmglover' }]);
  await reconcileReviewWork(e.db, 'rows-backend', [{ ...req('dev')[0] }], at(0), { ...deps(), qaRecords: () => [] });
  const r = e.run(RAISE(`qa-pr-${N}-ready-9a3d50d`), 'raise', '-', '--bot', 'QA');
  assert.equal(r.status, 0, r.stderr);
});

test('ab build --raise refuses the same card', () => {
  const e = cli([{ repo: 'rows-backend', number: N, base: STACK, author: 'alexmglover' }]);
  const prose = { title: `#${N} looks ready`, context: `QA reviewed [#${N}](${URL_}) at 9a3d50d and found nothing left to fix.`, question: `Look over [#${N}](${URL_}) yourself?`,
    what_happens_after: 'You check the PR yourself and decide. Not yet: the card stays open and QA checks again on the next push.', options: [{ label: "I'll look it over", happens: 'You check the PR yourself' }, { label: 'Not yet', happens: 'The card stays open' }] };
  const r = e.run(prose, 'build', 'decision', '--bot', 'QA', '--pr', String(N), '--id', `qa-pr-${N}-ready-9a3d50d`, '--sha', HEAD.slice(0, 9), '--raise');
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, new RegExp(`base_not_dev: .*whose base branch is ${STACK}, not dev`));
  assert.deepEqual(e.ids(), []);
});
