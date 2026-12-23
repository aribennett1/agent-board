import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { openTelemetryDb, closeTelemetry } from '../src/telemetry.ts';
import { runPrOpenedWatch, type OpenedPayload } from '../src/pr-opened-watch.ts';
import { runPrReadyWatch, type ReadyPayload } from '../src/pr-ready-watch.ts';
import { checkWakePickup } from '../src/wake-pickup.ts';
import { reconcileReviewWork, getWork } from '../src/work-ledger.ts';
import { writeCard } from '../src/card-write.ts';

// The three coordination bugs from the Dec 23 2026 check (Grok Bot, ask-zjon5a).
type Json = Record<string, any>;
const cfg = loadReviewPushConfig({});
const MIN = 60_000;
const GREEN = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }];

// ── 1. work-ledger ready card loop (#2684) ──────────────────────────────────────
test('#2684: QA already raised qa-pr-2684-ready (commit in its sha field): the ledger links that card instead of raising qa-2684-ready-<sha> and being refused', async () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const head = '6dc45cea6cca8a2ec36a2319181c519a625da54e';
  const url = 'https://github.com/ROWSHR/rows-backend/pull/2684';
  const req = [{ number: 2684, url, title: 'ROWS-5269: Add remote punch email actions', sha: head }];
  const deps = { send: async () => true, lastCall: () => null, qaRecords: () => [{ sha: head, verdict: 'approve' }], drafted: () => new Set<number>() };
  const t0 = Date.parse('2026-12-23T03:09:09.000Z');
  const w = writeCard(db, {
    id: 'qa-pr-2684-ready', raised_by: 'QA', priority: 'medium', tier: 'quick', group: '#2684', card_ref: url, sha: head,
    title: '[#2684](' + url + ') looks ready', context: 'QA passed #2684 and has nothing left to fix.', question: 'Look over #2684 yourself?', what_happens_after: 'You look over the PR yourself and decide.',
    options: [{ id: 'look', label: "I'll look it over" }, { id: 'not-yet', label: 'Not yet' }],
  }, new Date(t0));
  assert.equal(w.ok, true, JSON.stringify(w));
  for (let i = 2; i < 6; i++) await reconcileReviewWork(db, 'rows-backend', req, new Date(t0 + i * MIN), deps);
  const item = getWork(db, 'review:rows-backend/2684')!;
  assert.deepEqual([item.state, item.waiting_on, item.card_id], ['blocked', 'eric_card', 'qa-pr-2684-ready']);
  const ids = (JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions as Json[]).map((d) => d.id);
  assert.deepEqual(ids.filter((id) => /^qa-(pr-)?2684-ready/.test(id)), ['qa-pr-2684-ready'], 'no second ready card');
});

test('a qa-pr-<n>-ready-<sha> card for another commit does not cover this head: the board still raises its own ready card', async () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const url = 'https://github.com/ROWSHR/rows-backend/pull/90';
  writeCard(db, { id: 'qa-pr-90-ready-1111111', raised_by: 'QA', priority: 'medium', tier: 'quick', group: '#90', card_ref: url, sha: '1111111',
    title: 'old', context: 'QA passed an earlier head.', question: 'Look?', what_happens_after: 'You look over the PR yourself and decide.', options: [{ id: 'look', label: 'Look' }] }, new Date('2026-12-23T03:00:00Z'));
  const req = [{ number: 90, url, title: 'PR 90', sha: 'abcdef1234'.padEnd(40, '0') }];
  const deps = { send: async () => true, lastCall: () => null, qaRecords: () => [{ sha: 'abcdef1', verdict: 'approve' }], drafted: () => new Set<number>() };
  await reconcileReviewWork(db, 'rows-backend', req, new Date('2026-12-23T03:10:00Z'), deps);
  await reconcileReviewWork(db, 'rows-backend', req, new Date('2026-12-23T03:30:00Z'), deps);
  const item = getWork(db, 'review:rows-backend/90')!;
  assert.notEqual(item.card_id, 'qa-pr-90-ready-1111111');
});

// ── 2. pr-opened-watch + pr-ready-watch double wake ─────────────────────────────
function ghLists(open_: Record<string, Json[]>, merged: Record<string, Json[]> = {}, byHead: Record<string, Json[]> = {}) {
  return async (args: string[]) => {
    if (args[0] === 'api') return '2026-12-20T00:00:00Z\n';
    if (args.includes('--head')) return JSON.stringify(byHead[args[args.indexOf('--head') + 1]] ?? []);
    const a = args[args.indexOf('--author') + 1];
    return JSON.stringify((args[args.indexOf('--state') + 1] === 'merged' ? merged[a] : open_[a]) ?? []);
  };
}
const draft = (number: number, sha: string, o: Json = {}): Json => ({
  number, url: 'https://github.com/ROWSHR/rows-backend/pull/' + number, title: 'PR ' + number, headRefOid: sha, headRefName: 'eric/pr-' + number, baseRefName: 'dev', isDraft: true,
  author: { login: 'aribennett1' }, mergeable: 'MERGEABLE', statusCheckRollup: GREEN, ...o,
});
const outboxRow = (db: ReturnType<typeof open>, task: string, refs: string[], state = 'completed') =>
  db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, state, created_at, updated_at, completed_at) VALUES (?, ?, 'qa', 'act', ?, ?, 'x', 'x', ?)")
    .run(task + refs.join() + state, task, JSON.stringify(refs), state, state === 'held' ? null : 'x');

test('#2659: a stacked draft retargeted to dev wakes QA once when pr-opened-watch ran first: pr-ready-watch records base_merged without waking again', async () => {
  const db = open(':memory:');
  const lists: Record<string, Json[]> = { aribennett1: [] };
  const merged: Record<string, Json[]> = { aribennett1: [] };
  const gh = ghLists(lists, merged);
  const opened: OpenedPayload[] = [], ready: ReadyPayload[] = [];
  const proof = new Set<number>();
  const runOpened = () => runPrOpenedWatch(db, { gh, send: async (p) => (opened.push(p), true), config: cfg, hasProof: async (_r, n) => proof.has(n) });
  const runReady = () => runPrReadyWatch(db, { gh, send: async (p) => (ready.push(p), true), config: cfg, qaRecords: () => [] });
  await runOpened(); // seed
  // stacked on its parent: neither watcher wakes QA, pr-opened-watch records it as stacked
  lists.aribennett1 = [draft(2659, 'e66c48285d10cf5b2234a5f09da83e1cd5a710bd', { baseRefName: 'vlad/parent' })];
  await runReady(); await runOpened();
  assert.deepEqual([opened.length, ready.length], [0, 0]);
  assert.deepEqual({ ...(db.prepare('SELECT state, how FROM pr_opened_seen WHERE pr = 2659').get() as Json) }, { state: 'open', how: 'stacked' });
  // parent merged, GitHub retargeted the draft to dev
  merged.aribennett1 = [{ number: 2650, headRefName: 'vlad/parent', mergedAt: '2026-12-23T12:00:00Z' }];
  lists.aribennett1 = [draft(2659, 'e66c48285d10cf5b2234a5f09da83e1cd5a710bd', { baseRefName: 'dev' })];
  await runOpened();
  assert.deepEqual(opened.map((p) => [p.prs[0].number, p.prs[0].reason]), [[2659, 'opened']]);
  await runReady();
  assert.equal(ready.filter((p) => p.prs[0].reason === 'base_merged').length, 0, 'QA already got the opened wake for this head');
  assert.ok(db.prepare("SELECT 1 FROM pr_ready_seen WHERE pr = 2659 AND reason = 'base_merged'").get(), 'base_merged recorded, so it is not retried');
  await runReady(); await runOpened();
  assert.equal(opened.length + ready.filter((p) => p.prs[0].reason === 'base_merged').length, 1, 'one wake in all');
});

test('#2664: pr-ready-watch ran first (base_merged held for coalescing): pr-opened-watch records the draft without waking QA again', async () => {
  const db = open(':memory:');
  const lists: Record<string, Json[]> = { aribennett1: [] };
  const gh = ghLists(lists);
  const opened: OpenedPayload[] = [];
  const runOpened = () => runPrOpenedWatch(db, { gh, send: async (p) => (opened.push(p), true), config: cfg, hasProof: async () => false });
  await runOpened();
  lists.aribennett1 = [draft(2664, '9b5698200be41848069364d59859b6990f4fe5b6', { baseRefName: 'ericb/parent' })];
  await runOpened();
  outboxRow(db, 'pr-ready-watch', ['#2383@4809630:base_merged', '#2664@9b56982:base_merged'], 'held');
  lists.aribennett1 = [draft(2664, '9b5698200be41848069364d59859b6990f4fe5b6', { baseRefName: 'dev' })];
  await runOpened();
  assert.equal(opened.length, 0);
  assert.deepEqual({ ...(db.prepare('SELECT state, how FROM pr_opened_seen WHERE pr = 2664').get() as Json) }, { state: 'open', how: 'opened' });
});

test('a stacked non-draft PR moved to dev still wakes QA as opened (no pr-ready-watch wake for non-drafts)', async () => {
  const db = open(':memory:');
  const lists: Record<string, Json[]> = { aribennett1: [] };
  const gh = ghLists(lists);
  const opened: OpenedPayload[] = [];
  const runOpened = () => runPrOpenedWatch(db, { gh, send: async (p) => (opened.push(p), true), config: cfg, hasProof: async () => false });
  await runOpened();
  lists.aribennett1 = [draft(9, 'd9', { isDraft: false, baseRefName: 'ericb/parent' })];
  await runOpened();
  lists.aribennett1 = [draft(9, 'd9', { isDraft: false, baseRefName: 'dev' })];
  await runOpened();
  assert.deepEqual(opened.map((p) => [p.prs[0].number, p.prs[0].reason]), [[9, 'opened']]);
});

test('#2664: an opened or reopened PR QA already reviewed at its head does not wake QA', async () => {
  const db = open(':memory:');
  const lists: Record<string, Json[]> = { aribennett1: [] };
  const gh = ghLists(lists);
  const opened: OpenedPayload[] = [];
  const proof = new Set<number>();
  const runOpened = () => runPrOpenedWatch(db, { gh, send: async (p) => (opened.push(p), true), config: cfg, hasProof: async (_r, n) => proof.has(n) });
  await runOpened();
  proof.add(2664);
  lists.aribennett1 = [draft(2664, '9b56982', { baseRefName: 'dev' }), draft(12, 'aaa', { baseRefName: 'dev' })];
  await runOpened();
  assert.deepEqual(opened.map((p) => p.prs[0].number), [12], 'the reviewed head is not woken; the unreviewed PR is');
  await runOpened();
  assert.equal(opened.length, 1, 'the reviewed PR was recorded, not retried');
});

test('base_merged does not wake QA when QA already reviewed that head (pass or fail)', async () => {
  const db = open(':memory:');
  const lists: Record<string, Json[]> = { aribennett1: [draft(2664, '9b5698200', { baseRefName: 'ericb/parent' })] };
  const gh = ghLists(lists);
  const ready: ReadyPayload[] = [];
  const reviewed: { sha: string }[] = [];
  const runReady = () => runPrReadyWatch(db, { gh, send: async (p) => (ready.push(p), true), config: cfg, qaRecords: () => reviewed });
  await runReady();
  reviewed.push({ sha: '9b5698200be41848069364d59859b6990f4fe5b6' });
  lists.aribennett1 = [draft(2664, '9b5698200be41848069364d59859b6990f4fe5b6', { baseRefName: 'dev' })];
  await runReady();
  assert.deepEqual(ready, []);
});

// ── 3. pickup-main and untracked wakes ─────────────────────────────────────────
let tel = '';
beforeEach(() => {
  closeTelemetry();
  tel = join(mkdtempSync(join(tmpdir(), 'coord-dec23-')), 'telemetry.db');
  process.env.TELEMETRY_DB = tel;
  delete process.env.AB_TELEMETRY_DISABLE;
  openTelemetryDb(tel);
});
function outbox(db: ReturnType<typeof open>, id: number, task: string, at: string, targets: string | null, bot = 'planner') {
  db.prepare("INSERT INTO wake_outbox (id, idem_key, task, bot, kind, refs, targets, state, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, 'act', '[]', ?, 'completed', ?, ?, ?)")
    .run(id, 'k' + id, task, bot, targets, at, at, at);
}
const tracked = JSON.stringify([{ kind: 'ask', item_key: 'decision:x' }]);

test('pickup-main ignores untracked planner-video wakes and a coalesced wake made only of them (Dec 22 2026 5:59 PM ET, wakes 2918/2919)', async () => {
  const db = open(':memory:');
  const sent: Json[] = [];
  outbox(db, 2918, 'wake-coalesce', '2026-12-22T21:02:07.477Z', null);
  outbox(db, 2919, 'planner-video', '2026-12-22T21:05:07.493Z', null);
  await checkWakePickup(db, new Date('2026-12-22T22:59:13.835Z'), async (p) => (sent.push(p), true));
  assert.equal(sent.length, 0);
});

test('pickup-main still follows a tracked wake, and a coalesced wake that carries tracked targets', async () => {
  const db = open(':memory:');
  const sent: Json[] = [];
  outbox(db, 2919, 'planner-video', '2026-12-22T21:05:07.493Z', null);
  outbox(db, 2920, 'wake-coalesce', '2026-12-22T21:06:00.000Z', tracked);
  await checkWakePickup(db, new Date('2026-12-22T21:30:00.000Z'), async (p) => (sent.push(p), true));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to_bot, 'Planner');
  assert.deepEqual(sent[0].wake_outbox_ids, [2920]);
});
