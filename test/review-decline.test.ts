import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { _resetTelemetryForTests, closeTelemetry } from '../src/telemetry.ts';
import { runReport, telemetryHealthJson } from '../src/telemetry-reports.ts';
import { declinedHit } from '../src/review-rows.ts';
import { env, abEnv } from './helpers.ts';

// Synthetic fixtures only; the QA webhook is a mock and telemetry goes to a temp db.
type Json = Record<string, any>;
const HOOK = { url: 'https://hooks.example.test/qa', auth: 'Bearer test' };
const PATH = 'app/Services/OrderService.php';
const BODY = 'What do you think about pulling this lookup into a helper?';
const BODY2 = 'What do you think about a guard clause here?';
const BODY3 = 'A third, unrelated question about naming.';
let tick = Date.now();
const nextAt = () => new Date((tick += 1000)).toISOString();

const row = (id: string, extra: Json = {}) => ({ id, severity: 'low', path: PATH, line: 20, context: 'Why this matters.', body: BODY, status: 'pending', ...extra });
const board = (comments: Json[], withCard = false) => ({
  updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] },
  reviews: [{ repo: 'rows-backend', pr: 2001, verdict: 'x', comments }],
  decisions: withCard ? [{
    id: 'qa-2001-drafts', title: 'Drafts', group: '#2001', sha: 'abc123def456', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2001',
    question: 'Which comments should be posted inline on #2001?', options: [],
    post_comments: comments.map((c, i) => ({ label: `#${i + 1} ${c.id}`, n: i + 1, review: c.id })),
  }] : [],
});

function setup(b: Json) {
  const dir = mkdtempSync(join(tmpdir(), 'decline-'));
  const dbPath = join(dir, 'board.db');
  const e = env();
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(b));
  const qa: Json[] = [];
  const app = createApp(db, e.clock, { ui: { dbPath, webhook: HOOK, fetchImpl: async (_u, init) => (qa.push(JSON.parse(init.body)), { ok: true, status: 200 }), autoPost: { env: { AUTO_POST_REVIEWS: '0' }, gh: async () => { throw new Error('no gh in tests'); } } } });
  const stored = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const send = (p: Json) => app.request('/__ab/webhook', { method: 'POST', body: JSON.stringify(p), headers: { 'Content-Type': 'application/json' } });
  const rowTap = (id: string, action = 'skip', extra: Json = {}): Json => ({ event: 'review.answer', decision_id: `review:rows-backend#2001:${id}`, repo: 'rows-backend', pr: 2001, comment_id: id, action, answered_at: nextAt(), ...extra });
  const cardTap = (n: number | 'all', action = 'skip', extra: Json = {}): Json => ({
    event: 'review.answer', decision_id: `qa-2001-drafts:${n}`, card_id: 'qa-2001-drafts', repo: 'rows-backend', pr: 2001, pr_link: 'https://github.com/ROWSHR/rows-backend/pull/2001',
    comment_id: n === 'all' ? 'all' : String(n), ...(n === 'all' ? {} : { finding: n }), action, answered_at: nextAt(), ...extra,
  });
  const rowOf = (id: string) => stored().reviews[0].comments.find((c: Json) => c.id === id);
  return { db, dbPath, app, qa, stored, send, rowTap, cardTap, rowOf };
}

async function withTelemetry<T>(fn: (path: string) => Promise<T> | T): Promise<T> {
  const telPath = join(mkdtempSync(join(tmpdir(), 'decline-tel-')), 'telemetry.db');
  const saved = process.env.TELEMETRY_DB;
  process.env.TELEMETRY_DB = telPath;
  _resetTelemetryForTests();
  try { return await fn(telPath); } finally {
    closeTelemetry();
    if (saved === undefined) delete process.env.TELEMETRY_DB; else process.env.TELEMETRY_DB = saved;
    _resetTelemetryForTests();
  }
}
const decisions = (telPath: string) => { closeTelemetry(); const db = new DatabaseSync(telPath); const r = db.prepare('SELECT * FROM review_decisions ORDER BY id').all() as Json[]; db.close(); return r; };

test("a bare Don't post on a Reviews row declines it and sends nothing to any bot", () => withTelemetry(async (tel) => {
  const e = setup(board([row('c1'), row('c2', { body: BODY2, line: 90 })]));
  const tap = e.rowTap('c1');
  const r = await e.send(tap);
  assert.equal(r.status, 200);
  assert.equal(e.qa.length, 0, 'no webhook fetch');
  const c = e.rowOf('c1');
  assert.equal(c.status, 'skipped');
  assert.deepEqual(c.declined, { at: tap.answered_at, by: 'Eric' });
  assert.equal(e.rowOf('c2').status, 'pending');
  const rows = decisions(tel);
  assert.deepEqual(rows.map((x) => [x.row_id, x.decision, x.has_note, x.bot_wake_avoided, x.card_id]), [['c1', 'declined', 0, 1, null]]);
  assert.doesNotMatch(JSON.stringify(rows), /pulling this lookup/);
}));

test("a bare Don't post on a card finding closes the row and the card finding alike, with no wake", async () => {
  const e = setup(board([row('c1'), row('c2', { body: BODY2, line: 90 })], true));
  await e.send(e.cardTap(1));
  assert.equal(e.qa.length, 0);
  assert.equal(e.rowOf('c1').status, 'skipped');
  assert.equal(e.rowOf('c1').declined.by, 'Eric');
  assert.equal(e.rowOf('c2').status, 'pending');
});

test("Don't post any on a card declines every open finding, wakes nobody, and leaves a posted one alone", () => withTelemetry(async (tel) => {
  const e = setup(board([row('c1'), row('c2', { body: BODY2, line: 90 }), row('c3', { body: BODY3, line: 300, status: 'posted', url: 'https://github.com/x/y/pull/1#r1' })], true));
  await e.send(e.cardTap('all'));
  assert.equal(e.qa.length, 0);
  assert.deepEqual(['c1', 'c2', 'c3'].map((id) => e.rowOf(id).status), ['skipped', 'skipped', 'posted']);
  assert.equal(e.rowOf('c3').declined, undefined);
  assert.deepEqual(decisions(tel).map((x) => [x.row_id, x.bot_wake_avoided]), [['c1', 1], ['c2', 1]]);
}));

test("Don't post with a note wakes QA with the note, and the row is declined with it", () => withTelemetry(async (tel) => {
  const e = setup(board([row('c1')]));
  const r = await e.send(e.rowTap('c1', 'skip', { text: 'Alex already switched it' }));
  assert.equal(r.status, 200);
  assert.equal(e.qa.length, 1);
  assert.equal(e.qa[0].action, 'skip');
  assert.match(JSON.stringify(e.qa[0]), /Alex already switched it/);
  assert.equal(e.rowOf('c1').status, 'skipped');
  assert.equal(e.rowOf('c1').declined.note, 'Alex already switched it');
  assert.deepEqual(decisions(tel).map((x) => [x.decision, x.has_note, x.bot_wake_avoided]), [['declined', 1, 0]]);
  assert.doesNotMatch(JSON.stringify(decisions(tel)), /Alex/);
}));

test('a note on its own and a Post still go to QA as before', async () => {
  const e = setup(board([row('c1'), row('c2', { body: BODY2, line: 90 })]));
  await e.send(e.rowTap('c1', 'note', { text: 'soften this' }));
  await e.send(e.rowTap('c2', 'post'));
  assert.deepEqual(e.qa.map((q) => q.action), ['note', 'post']);
  assert.equal(e.rowOf('c2').status, 'pending');
});

test("telemetry stays off the live db: without TELEMETRY_DB a decline writes nothing and still works", async () => {
  const e = setup(board([row('c1')]));
  assert.equal((await e.send(e.rowTap('c1'))).status, 200);
  assert.equal(e.rowOf('c1').status, 'skipped');
});

// ab CLI on a temp board.
function cli(dbPath: string) {
  // The telemetry tests name a temp TELEMETRY_DB and read what the child wrote to it; every other test keeps telemetry off.
  const childEnv = { ...abEnv(process.env.TELEMETRY_DB ? { AB_TELEMETRY_DISABLE: undefined } : {}), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  return (args: string[], input?: unknown) => {
    const r = spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: childEnv, encoding: 'utf8', ...(input ? { input: JSON.stringify(input) } : {}) });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
}
const draft = (comments: Json[]) => [{ repo: 'rows-backend', pr: 2001, verdict: 'v', comments }];
const pend = (id: string, extra: Json = {}) => ({ id, severity: 'low', path: PATH, line: 20, context: 'Why this matters.', body: BODY, status: 'pending', ...extra });

async function declinedSetup(withCard = false) {
  const e = setup(board([row('c1'), row('c2', { body: BODY2, line: 90 })], withCard));
  await e.send(withCard ? e.cardTap(1, 'skip', { text: '' }) : e.rowTap('c1'));
  assert.equal(e.rowOf('c1').status, 'skipped');
  return { e, ab: cli(e.dbPath) };
}

test('ab reviews: re-sending a declined comment (same id, or moved line with the same body) keeps it declined and says so', () => withTelemetry(async (tel) => {
  const { e, ab } = await declinedSetup();
  const before = e.rowOf('c1');
  let r = ab(['reviews', '-'], draft([pend('c1'), pend('c2', { body: BODY2, line: 90 })]));
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /skipped: declined by Eric \(rows-backend#2001 c1\)/);
  assert.deepEqual(e.rowOf('c1'), before);
  // New id, body unchanged, line moved far.
  r = ab(['reviews', '-'], draft([pend('c7', { line: 400 }), pend('c2', { body: BODY2, line: 90 })]));
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.err, /skipped: declined by Eric \(rows-backend#2001 c1\)/);
  let comments = e.stored().reviews[0].comments;
  assert.deepEqual(comments.map((c: Json) => [c.id, c.status]), [['c1', 'skipped'], ['c2', 'pending']]);
  assert.equal(comments[0].declined.by, 'Eric');
  // Different body and id, same line.
  r = ab(['reviews', '-'], draft([pend('c8', { line: before.line, body: BODY3 }), pend('c2', { body: BODY2, line: 90 })]));
  assert.match(r.err, /declined by Eric/);
  // The pass leaves the declined row out entirely: it is kept.
  r = ab(['reviews', '-'], draft([pend('c2', { body: BODY2, line: 90 })]));
  comments = e.stored().reviews[0].comments;
  assert.deepEqual(comments.map((c: Json) => [c.id, c.status]), [['c2', 'pending'], ['c1', 'skipped']]);
  assert.equal(decisions(tel).filter((x) => x.decision === 'reraise_suppressed').length, 3);
}));

test('ab reviews: a genuinely new comment on the same PR still raises, even with a declined id taken', async () => {
  const { e, ab } = await declinedSetup();
  const r = ab(['reviews', '-'], draft([pend('c1', { path: 'app/Other.php', line: 5, body: BODY3 }), pend('c2', { body: BODY2, line: 90 }), pend('c9', { line: 200, body: BODY3 })]));
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /declined by Eric \(rows-backend#2001 c9\)/);
  const comments = e.stored().reviews[0].comments;
  const byBody = (b: string) => comments.filter((c: Json) => c.body === b);
  assert.equal(byBody(BODY3).length, 2);
  assert.ok(byBody(BODY3).every((c: Json) => c.status === 'pending'));
  assert.equal(new Set(comments.map((c: Json) => c.id)).size, comments.length, 'ids stay unique');
  assert.equal(comments.find((c: Json) => c.id === 'c1').status, 'skipped');
});

test('ab reviews: a posted row is not touched by the decline rule', async () => {
  const e = setup(board([row('c1', { status: 'posted', url: 'https://github.com/x/y/pull/1#r1' })]));
  const ab = cli(e.dbPath);
  const r = ab(['reviews', '-'], draft([pend('c1', { status: 'posted', url: 'https://github.com/x/y/pull/1#r1' })]));
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /declined/);
});

test('ab raise: a re-raise of the card with a declined comment folded into the review keeps the row declined', async () => {
  const { e, ab } = await declinedSetup(true);
  const card = {
    id: 'qa-2001-drafts', title: 'Order service drafts for rows-backend #2001', priority: 'medium', group: 'rows-backend#2001', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2001', sha: 'abc123def456',
    context: 'Two review comments on the order service are drafted and waiting for a yes or a no.', question: 'Which comments should be posted inline on #2001?', options: [], what_happens_after: 'The picked comments are posted on the pull request.',
    post_comments: [
      { label: '#1', path: PATH, line: 26, severity: 'low', context: 'Why.', body: BODY, status: 'pending' },
      { label: '#2 c2', n: 2, path: PATH, line: 90, severity: 'low', context: 'Why.', body: BODY2, status: 'pending' },
    ],
  };
  const r = ab(['raise', '--bot', 'QA', '-'], card);
  assert.match(r.err + r.out, /skipped: declined by Eric \(rows-backend#2001 c1\)/);
  const s = e.stored();
  assert.equal(s.reviews[0].comments.length, 2, 'no new row for the declined comment');
  assert.equal(s.reviews[0].comments.find((c: Json) => c.id === 'c1').status, 'skipped');
});

test('ab reviews --pr N shows every row, with the decline and its note', async () => {
  const { e, ab } = await declinedSetup();
  await e.send(e.rowTap('c2', 'skip', { text: 'Not worth the churn' }));
  const r = ab(['reviews', '--pr', '2001']);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.trim().split('\n');
  assert.match(lines[0], /^rows-backend#2001 /);
  assert.match(lines[1], /^  c1 declined by Eric \d{4}-\d\d-\d\dT[\d:.]+Z app\/Services\/OrderService\.php:20 /);
  assert.match(lines[2], /^  c2 declined by Eric .* note: "Not worth the churn"/);
  assert.equal(ab(['reviews', '--pr', '999']).code, 5);
});

test('ab context --bot QA still works with declined rows on the board', async () => {
  const { ab } = await declinedSetup(true);
  const r = ab(['context', '--bot', 'QA', '--no-mark']);
  assert.equal(r.code, 0, r.err);
});

test('declinedHit: the rule in one place', () => {
  const rows = [{ id: 'c1', path: PATH, line: 20, body: BODY, status: 'skipped', declined: { at: 'x', by: 'Eric' } }, { id: 'c2', path: PATH, line: 100, body: BODY2, status: 'pending' }];
  const hit = (f: Json) => declinedHit(rows, f)?.id;
  assert.equal(hit({ id: 'c1', path: PATH, line: 30, body: 'other' }), 'c1', 'same id, moved 10 lines');
  assert.equal(hit({ id: 'c1', path: PATH, line: 500, body: 'other' }), undefined, 'same id far away is a new finding');
  assert.equal(hit({ id: 'c5', path: PATH, line: 500, body: BODY }), 'c1', 'same body, line moved');
  assert.equal(hit({ id: 'c5', path: PATH, line: 20, body: 'other' }), 'c1', 'same line');
  assert.equal(hit({ id: 'c5', path: PATH, line: 25, body: 'other' }), undefined, 'a new finding nearby still raises');
  assert.equal(hit({ id: 'c5', path: 'app/Other.php', line: 20, body: BODY }), undefined, 'other file');
  assert.equal(hit({ id: 'c2', path: PATH, line: 22, body: 'x' }), undefined, 'an open row of its own is an update');
});

test('telemetry: report and health count declines, wakes avoided and suppressed re-raises', () => withTelemetry(async (tel) => {
  const { e, ab } = await declinedSetup();
  await e.send(e.rowTap('c2', 'skip', { text: 'why not' }));
  ab(['reviews', '-'], draft([pend('c1')]));
  closeTelemetry();
  const ro = new DatabaseSync(tel, { readOnly: true });
  const rep = runReport(ro, 'review-decisions', '2000-01-01T00:00:00Z');
  ro.close();
  const n = (m: string) => rep.find((r) => r.metric === m)?.n;
  assert.deepEqual([n('declines'), n('declines_with_note'), n('decline_wakes_avoided'), n('reraises_suppressed')], [2, 1, 1, 1]);
  const h = telemetryHealthJson(tel) as Json;
  assert.deepEqual([h.declines_7d, h.decline_wakes_avoided_7d, h.reraises_suppressed_7d], [2, 1, 1]);
}));
