import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { _resetTelemetryForTests, closeTelemetry } from '../src/telemetry.ts';
import { listReports, runReport } from '../src/telemetry-reports.ts';
import { slimPayload } from '../src/context.ts';
import { attentionOf, attentionPayload, stateKeyOf, watchAttention, ENGINEER_INSTRUCTION, GRACE_MS, type AttentionPayload } from '../src/attention.ts';

let teleDb = '';
beforeEach(() => {
  teleDb = join(mkdtempSync(join(tmpdir(), 'attn-tele-')), 'telemetry.db');
  process.env.TELEMETRY_DB = teleDb;
  delete process.env.AB_ATTENTION_WAKE;
  delete process.env.AB_ATTENTION_ENGINEER_AGENT_ID;
  _resetTelemetryForTests();
});
afterEach(() => {
  closeTelemetry();
  delete process.env.AB_ATTENTION_WAKE;
});
const teleEvents = () => {
  const t = new DatabaseSync(teleDb, { readOnly: true });
  try { return t.prepare("SELECT kind, outcome, bot, repo, pr, sha, ticket, meta FROM events WHERE kind LIKE 'attention.%' ORDER BY rowid").all() as Record<string, any>[]; } finally { t.close(); }
};

const pr = (number: number, extra: Record<string, any> = {}) => ({
  repo_full: 'ROWSHR/rows-backend', repo: 'rows-backend', number, title: `PR ${number}`, link: `https://github.com/ROWSHR/rows-backend/pull/${number}`, head_sha: 'sha1', branch: 'feat', body: '',
  state: 'ready', ci: 'passing', checks: { failing: [] }, unresolved: [], changes_requested_by: [], ...extra,
});
const failing = (n: number, extra: Record<string, any> = {}) => pr(n, { state: 'draft', ci: 'failing', checks: { failing: ['test'] }, ...extra });
const thread = (id: string, author = 'alex') => ({ id, author, path: 'a.php', url: `https://github.com/c/${id}`, body: 'Rename this '.repeat(60) });
const T0 = new Date('2026-11-26T20:00:00Z');
const later = (ms: number) => new Date(T0.getTime() + ms);
const setBoard = (db: ReturnType<typeof open>, decisions: any[]) =>
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x') ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify({ decisions }));
const notes = (db: ReturnType<typeof open>) => db.prepare('SELECT * FROM ui_notifications ORDER BY id').all() as Record<string, any>[];
const ledger = (db: ReturnType<typeof open>) => db.prepare('SELECT * FROM pr_attention_wakes ORDER BY rowid').all() as Record<string, any>[];
const recorder = () => {
  const sent: AttentionPayload[] = [];
  const wake = async (p: AttentionPayload) => { sent.push(p); };
  return { sent, wake };
};

test('a PR that is fine, or only has bot threads, needs nothing', () => {
  assert.equal(attentionOf(pr(1)).sig, '');
  assert.equal(attentionOf(pr(1, { unresolved: [{ author: 'cursor' }, { author: 'claude' }, { author: 'x[bot]' }] })).sig, '');
});

test('changes requested, failing checks and a person\'s open thread each count, with plain reasons and a thread count for the wake', () => {
  const a = attentionOf(pr(1, { state: 'changes requested', ci: 'failing', checks: { failing: ['test'] }, unresolved: [{ author: 'alex' }, { author: 'alex' }, { author: 'cursor' }] }));
  assert.deepEqual(a.reasons, ['changes requested', 'failing checks (test)', 'open threads from alex']);
  assert.deepEqual(a.wakeReasons, ['changes requested', 'failing checks (test)', '1 open human thread']);
});

test('nothing is woken until the PR has stayed uncovered for the grace period; Eric gets no notification', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  const { sent, wake } = recorder();
  assert.deepEqual(await watchAttention(db, [failing(2014)], T0, wake), []);
  assert.deepEqual(await watchAttention(db, [failing(2014)], later(GRACE_MS - 1000), wake), []);
  assert.equal(sent.length, 0);
  assert.deepEqual(await watchAttention(db, [failing(2014)], later(GRACE_MS), wake), [2014]);
  assert.deepEqual(await watchAttention(db, [failing(2014)], later(GRACE_MS * 3), wake), []);
  assert.equal(sent.length, 1);
  assert.equal(notes(db).length, 0);
});

test('an open card that names the PR covers it; a card for the same ticket but not the PR does not', async () => {
  const db = open(':memory:');
  const { sent, wake } = recorder();
  setBoard(db, [{ id: 'engineer-ticket-card', group: 'ROWS-6037', title: 'Ending a reapplied suspension', question: 'Should a manager end it?' }]);
  await watchAttention(db, [failing(2076)], T0, wake);
  assert.deepEqual(await watchAttention(db, [failing(2076)], later(GRACE_MS), wake), [2076]);
  assert.equal(sent.length, 1);
  for (const d of [{ id: 'a', group: 'PR #3001' }, { id: 'b', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/3002' }, { id: 'c', group: 'pr:rows-backend/3003' }, { id: 'd', question: 'Push to #3004?' }]) {
    setBoard(db, [d]);
    const n = Number(/(\d{4})/.exec(JSON.stringify(d))![1]);
    const r = recorder();
    await watchAttention(db, [failing(n)], T0, r.wake);
    assert.deepEqual(await watchAttention(db, [failing(n)], later(GRACE_MS), r.wake), [], `${JSON.stringify(d)} should cover #${n}`);
    assert.equal(r.sent.length, 0, `${JSON.stringify(d)} should not wake Engineer`);
  }
  setBoard(db, [{ id: 'e', group: 'PR #30010' }]);
  const r = recorder();
  await watchAttention(db, [failing(3001)], T0, r.wake);
  assert.deepEqual(await watchAttention(db, [failing(3001)], later(GRACE_MS), r.wake), [3001], '#30010 must not cover #3001');
  assert.equal(r.sent.length, 1);
});

test('an answered card does not cover the PR', async () => {
  const db = open(':memory:');
  setBoard(db, [{ id: 'x', group: 'PR #2014', answer: { answer: 'ok' } }]);
  await watchAttention(db, [failing(2014)], T0, recorder().wake);
  assert.deepEqual(await watchAttention(db, [failing(2014)], later(GRACE_MS), recorder().wake), [2014]);
});

test('open attention notifications from the old watcher are cleared on the next run, and PR bookkeeping goes when the PR does', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  const r = db.prepare("INSERT INTO ui_notifications (bot, text, link, created_at) VALUES ('Grok Bot', 'old', NULL, 'x')").run();
  db.prepare("INSERT INTO pr_attention (pr, sig, first_seen, notification_id, woken_at) VALUES ('ROWSHR/rows-backend#5', 'ci:test', ?, ?, ?)").run(T0.toISOString(), Number(r.lastInsertRowid), T0.toISOString());
  await watchAttention(db, [failing(5)], later(1000), recorder().wake);
  assert.ok(notes(db)[0].cleared_at);
  assert.equal((db.prepare('SELECT notification_id n FROM pr_attention').get() as any).n, null);
  setBoard(db, [{ id: 'c', group: 'PR #5' }]);
  await watchAttention(db, [failing(5)], later(2000), recorder().wake);
  assert.equal((db.prepare('SELECT count(*) c FROM pr_attention').get() as any).c, 0);
  assert.equal(notes(db).length, 1);
});

const worse = (extra: Record<string, any> = {}) => pr(9, { state: 'changes requested', ci: 'failing', checks: { failing: ['test'] }, ...extra });

test('the first wake after grace carries everything Engineer needs; threads are human only, clipped and capped', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  const { sent, wake } = recorder();
  const many = Array.from({ length: 12 }, (_, i) => thread(`T${i}`));
  const item = worse({ title: 'ROWS-6037 fix thing', head_sha: 'deadbeef', changes_requested_by: ['alex'], unresolved: [{ id: 'B', author: 'cursor', path: 'x', url: '', body: 'bot' }, ...many] });
  await watchAttention(db, [item], T0, wake);
  assert.deepEqual(await watchAttention(db, [item], later(GRACE_MS), wake), [9]);
  const p = sent[0];
  assert.equal(p.event, 'pr.attention');
  assert.equal(p.to_bot, 'Engineer');
  assert.equal(p.agent_id, '1814d0ca-75e4-437a-82ec-7ca392aa207c');
  assert.equal(p.repo, 'ROWSHR/rows-backend');
  assert.equal(p.ticket, 'ROWS-6037');
  assert.equal(p.head_sha, 'deadbeef');
  assert.equal(p.review_state, 'changes requested');
  assert.deepEqual(p.changes_requested_by, ['alex']);
  assert.deepEqual(p.failing_checks, ['test']);
  assert.equal(p.threads.length, 10);
  assert.deepEqual([p.threads[0].id, p.threads[0].author, p.threads[0].path], ['T0', 'alex', 'a.php']);
  assert.ok(p.threads[0].body.length <= 300);
  assert.ok(p.instruction.startsWith('ACTION REQUIRED: handle each item below\n- '));
  assert.ok(p.instruction.endsWith(ENGINEER_INSTRUCTION));
  assert.equal(p.wake, 'act');
  const slim = slimPayload(p as any, 'Engineer');
  for (const k of ['agent_id', 'repo', 'title', 'ticket', 'head_sha', 'review_state', 'changes_requested_by', 'failing_checks', 'threads']) assert.deepEqual(slim[k], (p as any)[k], k);
  assert.ok(JSON.stringify(slim).length < 6000);
  process.env.AB_ATTENTION_ENGINEER_AGENT_ID = 'agent-x';
  assert.equal(attentionPayload(item, []).agent_id, 'agent-x');
  assert.equal(attentionPayload(pr(1, { branch: 'eric/rows-77-thing' }), []).ticket, 'ROWS-77');
  assert.equal(attentionPayload(pr(1), []).ticket, null);
});

test('the same state is never woken twice: many ticks, a fresh watcher, the PR leaving and coming back', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  const { sent, wake } = recorder();
  const item = failing(7, { unresolved: [thread('T1')] });
  await watchAttention(db, [item], T0, wake);
  for (let i = 1; i <= 5; i++) await watchAttention(db, [item], later(GRACE_MS * i), wake);
  assert.equal(sent.length, 1);
  await watchAttention(db, [], later(GRACE_MS * 6), wake);
  assert.equal((db.prepare('SELECT count(*) c FROM pr_attention').get() as any).c, 0);
  await watchAttention(db, [item], later(GRACE_MS * 7), wake);
  assert.deepEqual(await watchAttention(db, [item], later(GRACE_MS * 9), wake), []);
  assert.equal(sent.length, 1);
  assert.equal(ledger(db).length, 1);
  assert.equal(ledger(db)[0].state_key, stateKeyOf(item));
});

test('a new head SHA, a new thread, a resolved thread (others remain) or a review change each wake once', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  const { sent, wake } = recorder();
  let t = 0;
  const tick = async (item: any) => { t += GRACE_MS; await watchAttention(db, [item], later(t), wake); await watchAttention(db, [item], later(t + GRACE_MS), wake); t += GRACE_MS; };
  await watchAttention(db, [failing(3, { unresolved: [thread('A'), thread('B')] })], later(t), wake);
  await tick(failing(3, { unresolved: [thread('A'), thread('B')] }));
  assert.equal(sent.length, 1);
  await tick(failing(3, { head_sha: 'sha2', unresolved: [thread('A'), thread('B')] }));
  assert.equal(sent.length, 2);
  await tick(failing(3, { head_sha: 'sha2', unresolved: [thread('A'), thread('B'), thread('C')] }));
  assert.equal(sent.length, 3);
  await tick(failing(3, { head_sha: 'sha2', unresolved: [thread('A'), thread('C')] }));
  assert.equal(sent.length, 4);
  await tick(failing(3, { head_sha: 'sha2', state: 'changes requested', unresolved: [thread('A'), thread('C')] }));
  assert.equal(sent.length, 5);
  assert.equal(new Set(ledger(db).map((r) => r.state_key)).size, 5);
});

test('a failed delivery writes no ledger row and is retried next tick', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  const sent: AttentionPayload[] = [];
  let fail = true;
  const wake = async (p: AttentionPayload) => {
    if (fail) throw new Error('engineer webhook did not accept the wake');
    sent.push(p);
  };
  await watchAttention(db, [failing(2014)], T0, wake);
  assert.deepEqual(await watchAttention(db, [failing(2014)], later(GRACE_MS), wake), []);
  assert.equal(ledger(db).length, 0);
  fail = false;
  assert.deepEqual(await watchAttention(db, [failing(2014)], later(GRACE_MS + 1000), wake), [2014]);
  assert.equal(sent.length, 1);
  assert.equal(ledger(db).length, 1);
  assert.deepEqual(teleEvents().map((e) => [e.kind, e.outcome]), [['attention.wake', 'failed'], ['attention.wake', 'delivered']]);
});

test('during Shabbos nothing is sent and no ledger row is written; the wake goes out after', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  const { sent, wake } = recorder();
  const fri = new Date('2026-11-27T19:00:00Z'); // Friday 14:00 New York
  await watchAttention(db, [failing(4)], fri, wake);
  await watchAttention(db, [failing(4)], new Date(fri.getTime() + GRACE_MS), wake);
  await watchAttention(db, [failing(4)], new Date(fri.getTime() + GRACE_MS * 2), wake);
  assert.equal(sent.length, 0);
  assert.equal(ledger(db).length, 0);
  assert.equal((db.prepare('SELECT count(*) c FROM pr_attention').get() as any).c, 1);
  assert.deepEqual(await watchAttention(db, [failing(4)], new Date('2026-11-29T12:00:00Z'), wake), [4]);
  assert.equal(sent.length, 1);
  assert.deepEqual(teleEvents().map((e) => [e.kind, e.outcome]), [['attention.skip', 'shabbos'], ['attention.wake', 'delivered']]);
});

test('AB_ATTENTION_WAKE=0 sends nothing and records no ledger row', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  const { sent, wake } = recorder();
  process.env.AB_ATTENTION_WAKE = '0';
  await watchAttention(db, [failing(4)], T0, wake);
  await watchAttention(db, [failing(4)], later(GRACE_MS), wake);
  await watchAttention(db, [failing(4)], later(GRACE_MS * 2), wake);
  assert.equal(sent.length, 0);
  assert.equal(ledger(db).length, 0);
  assert.deepEqual(teleEvents().map((e) => [e.kind, e.outcome]), [['attention.skip', 'disabled']]);
  delete process.env.AB_ATTENTION_WAKE;
  assert.deepEqual(await watchAttention(db, [failing(4)], later(GRACE_MS * 3), wake), [4]);
});

test('deploy migration: a PR already woken at its current coarse sig is adopted into the ledger without a wake', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  const { sent, wake } = recorder();
  const item = failing(11, { unresolved: [thread('T1')] });
  const { sig } = attentionOf(item);
  db.prepare("INSERT INTO pr_attention (pr, sig, first_seen, notification_id, woken_at) VALUES ('ROWSHR/rows-backend#11', ?, ?, NULL, ?)").run(sig, T0.toISOString(), T0.toISOString());
  assert.deepEqual(await watchAttention(db, [item], later(GRACE_MS * 2), wake), []);
  assert.deepEqual(await watchAttention(db, [item], later(GRACE_MS * 3), wake), []);
  assert.equal(sent.length, 0);
  assert.deepEqual(ledger(db).map((r) => r.outcome), ['adopted']);
  // a later state change still wakes once
  const next = failing(11, { head_sha: 'sha2', unresolved: [thread('T1')] });
  assert.deepEqual(await watchAttention(db, [next], later(GRACE_MS * 4), wake), [11]);
  assert.deepEqual(ledger(db).map((r) => r.outcome), ['adopted', 'delivered']);
  assert.ok(teleEvents().some((e) => e.kind === 'attention.adopted'));
});

test('telemetry: wake fields, dedupe and covered are emitted once, and report 16 counts them', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  const { wake } = recorder();
  const item = failing(21, { title: 'ROWS-5 thing', head_sha: 'abc' });
  await watchAttention(db, [item], T0, wake);
  for (let i = 1; i <= 4; i++) await watchAttention(db, [item], later(GRACE_MS * i), wake);
  setBoard(db, [{ id: 'c', group: 'PR #21' }]);
  await watchAttention(db, [item], later(GRACE_MS * 6), wake);
  await watchAttention(db, [item], later(GRACE_MS * 7), wake);
  const ev = teleEvents();
  assert.deepEqual(ev.map((e) => `${e.kind}:${e.outcome}`), ['attention.wake:delivered', 'attention.skip:dedupe', 'attention.skip:covered']);
  assert.deepEqual([ev[0].bot, ev[0].repo, ev[0].pr, ev[0].sha, ev[0].ticket], ['engineer', 'ROWSHR/rows-backend', '21', 'abc', 'ROWS-5']);
  assert.equal(JSON.parse(ev[0].meta).state_key, stateKeyOf(item));
  assert.deepEqual(JSON.parse(ev[0].meta).failing_checks, ['test']);
  closeTelemetry();
  const ro = new DatabaseSync(teleDb, { readOnly: true });
  assert.ok(listReports().includes('16-attention-wakes'));
  const rows = runReport(ro, 'attention-wakes', '2000-01-01T00:00:00Z');
  const n = (m: string) => rows.find((r) => r.metric === m && r.key === 'all')?.n;
  assert.deepEqual(['wakes_delivered', 'wake_failures', 'dedupes', 'covered', 'adopted'].map(n), [1, 0, 1, 1, 0]);
  assert.deepEqual(rows.filter((r) => r.metric === 'wakes_by_pr').map((r) => ({ ...r })), [{ metric: 'wakes_by_pr', key: 'ROWSHR/rows-backend#21', n: 1 }]);
  ro.close();
});

test('without a wake function nothing is sent and no ledger row is written', async () => {
  const db = open(':memory:');
  setBoard(db, []);
  await watchAttention(db, [failing(2014)], T0);
  assert.deepEqual(await watchAttention(db, [failing(2014)], later(GRACE_MS)), []);
  assert.equal(ledger(db).length, 0);
});
