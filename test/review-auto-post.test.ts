import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { GhApiError } from '../src/gh.ts';
import { clearFailedPostOnReanchor } from '../src/review-rows.ts';
import { anchorOf, autoPostEnabled, classify, commentRequest, type GhRunner } from '../src/review-auto-post.ts';
import { _resetTelemetryForTests, closeTelemetry } from '../src/telemetry.ts';
import { runReport, telemetryHealthJson } from '../src/telemetry-reports.ts';
import { spawnSync } from 'node:child_process';
import { abEnv, env } from './helpers.ts';

// Synthetic fixtures only; gh and the QA webhook are mocks. Nothing here reaches GitHub or the live databases.
const HOOK = { url: 'https://hooks.example.test/qa', auth: 'Bearer test' };
const URL1 = 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r777';
const BODY = 'What do you think about `saveQuietly()` here — naïve café 🚀?\n\n```suggestion\n        $order->saveQuietly();\n```\n';
const BODY2 = 'What do you think about a guard clause here?';
const PATH = 'app/Services/OrderService.php';
let tick = Date.now();
const nextAt = () => new Date((tick += 1000)).toISOString();

type Call = { args: string[]; input?: string };
// Default file: the same text at every commit, so a head that moved changes nothing for the older tests.
const defaultFile = Array.from({ length: 60 }, (_, i) => `    $value${i} = compute(${i}); // line ${i + 1}`).join('\n');
function mockGh(o: { existing?: Json[]; head?: string; fail?: (c: Call) => Error | null; file?: (ref: string) => string | null } = {}) {
  const calls: Call[] = [];
  const state = { existing: o.existing ?? [], posts: 0 };
  const gh: GhRunner = async (args, input) => {
    const c = { args, input };
    calls.push(c);
    const err = o.fail?.(c);
    if (err) throw err;
    if (args[0] === 'api' && args[1] === 'user') return 'eric-gh\n';
    if (args.includes('Accept: application/vnd.github.raw')) {
      const text = (o.file ?? (() => defaultFile))(/\?ref=([^&]+)/.exec(args[args.length - 1])![1]);
      if (text === null) throw new GhApiError('HTTP 404 Not Found', 404);
      return text;
    }
    if (args[0] === 'pr') return `${o.head ?? 'abc123def456'}\n`;
    if (args.includes('--paginate')) return JSON.stringify([state.existing]);
    if (args.includes('POST')) {
      state.posts++;
      const n = 776 + state.posts;
      const to = /comments\/(\d+)\/replies/.exec(args.join(' '))?.[1];
      return JSON.stringify({ id: n, html_url: `https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r${n}`, ...(to ? { in_reply_to_id: Number(to) } : {}) });
    }
    throw new Error(`unexpected gh call ${args.join(' ')}`);
  };
  return { gh, calls, state, posts: () => calls.filter((c) => c.args.includes('POST')) };
}
type Json = Record<string, any>;

const rowBoard = (comments: Json[]) => ({
  updated_at: 'x', asks: [], decisions: [], glance: { waiting: [], tickets: [], others: [], mine: [] },
  reviews: [{ repo: 'rows-backend', pr: 2001, verdict: 'x', comments }],
});
const row = (id: string, extra: Json = {}) => ({ id, severity: 'low', path: PATH, line: 20, context: 'Why this matters.', body: BODY, status: 'pending', ...extra });
const cardBoard = (comments: Json[]) => ({
  updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] },
  reviews: [{ repo: 'rows-backend', pr: 2001, verdict: 'x', comments: comments.map((c, i) => row(`c${i + 1}`, c)) }],
  decisions: [{
    id: 'qa-2001-drafts', title: 'Drafts', group: '#2001', sha: 'abc123def456', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2001',
    question: 'Which comments should be posted inline on #2001?', options: [],
    post_comments: comments.map((c, i) => ({ label: `#${i + 1} c${i + 1}`, n: i + 1, path: c.path ?? PATH, line: c.line ?? 20, severity: 'low', context: 'Why.', body: c.body ?? BODY, status: 'pending' })),
  }],
});

function setup(board: Json, o: { gh?: ReturnType<typeof mockGh>; flag?: string; wake?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'auto-post-'));
  const dbPath = join(dir, 'board.db');
  const e = env();
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board));
  const g = o.gh ?? mockGh();
  const qa: Json[] = [];
  const app = createApp(db, e.clock, {
    ui: {
      dbPath, webhook: HOOK, fetchImpl: async (_u, init) => (qa.push(JSON.parse(init.body)), { ok: true, status: 200 }),
      autoPost: { gh: g.gh, env: { AUTO_POST_REVIEWS: o.flag }, netRetryMs: [1, 1] },
    },
  });
  const stored = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const send = (p: Json) => app.request('/__ab/webhook', { method: 'POST', body: JSON.stringify(p), headers: { 'Content-Type': 'application/json' } });
  const rowTap = (id: string, action = 'post', at = nextAt()): Json => ({ event: 'review.answer', decision_id: `review:rows-backend#2001:${id}`, repo: 'rows-backend', pr: 2001, comment_id: id, action, answered_at: at });
  const cardTap = (n: number | 'all', action = 'post', at = nextAt()): Json => ({
    event: 'review.answer', decision_id: `qa-2001-drafts:${n}`, card_id: 'qa-2001-drafts', repo: 'rows-backend', pr: 2001, pr_link: 'https://github.com/ROWSHR/rows-backend/pull/2001',
    comment_id: n === 'all' ? 'all' : String(n), ...(n === 'all' ? {} : { finding: n }), action, answered_at: at,
  });
  const tap = async (p: Json) => { const r = await send(p); await app.autoPost.idle(); return r; };
  const rowOf = (id: string) => stored().reviews[0].comments.find((c: Json) => c.id === id);
  // Make every queued row due now (its backoff is up) and run the 60 s sweep.
  const sweep = async () => {
    const b = stored();
    for (const c of b.reviews[0].comments) if (c.auto_post) Object.assign(c.auto_post, { at: '2000-01-01T00:00:00.000Z', ...(c.auto_post.next_at ? { next_at: '2000-01-01T00:00:00.000Z' } : {}) });
    db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b));
    await app.autoPost.sweep(); await app.autoPost.idle();
  };
  const notices = () => (db.prepare('SELECT text FROM activity_log').all() as { text: string }[]).map((n) => n.text);
  return { ...e, db, dbPath, app, gh: g, qa, stored, send, tap, rowTap, cardTap, rowOf, sweep, notices };
}

test('a Post on a Reviews row posts the stored body byte for byte as one inline comment and does not wake QA', async () => {
  const e = setup(rowBoard([row('c1')]));
  const r = await e.tap(e.rowTap('c1'));
  assert.equal(r.status, 200);
  const [post] = e.gh.posts();
  assert.deepEqual(post.args, ['api', '--method', 'POST', 'repos/ROWSHR/rows-backend/pulls/2001/comments', '--input', '-']);
  const sent = JSON.parse(post.input!);
  assert.equal(sent.body, BODY);
  assert.equal(Buffer.from(sent.body).equals(Buffer.from(BODY)), true);
  const { body: _b, ...rest } = sent;
  assert.deepEqual(rest, { commit_id: 'abc123def456', path: PATH, line: 20, side: 'RIGHT' });
  assert.ok(!post.args.some((a) => a.includes('suggestion') || a.includes('Quietly')), 'the text is never on argv');
  const c = e.rowOf('c1');
  assert.equal(c.status, 'posted');
  assert.equal(c.url, URL1.replace('r777', 'r777'));
  assert.equal(c.posted_comment_id, '777');
  assert.equal(c.auto_post.state, 'posted');
  assert.equal(c.auto_post.attempt, 1);
  assert.equal(e.qa.length, 0);
});

test('the comment call is the inline pulls endpoint only; no review, no issue comment', async () => {
  const e = setup(rowBoard([row('c1')]));
  await e.tap(e.rowTap('c1'));
  const writes = e.gh.calls.filter((c) => c.input !== undefined);
  assert.equal(writes.length, 1);
  for (const c of e.gh.calls) assert.doesNotMatch(c.args.join(' '), /reviews|issues\//);
});

test('a multi-line anchor sends start_line and start_side; start_line equal to line is left out', async () => {
  const e = setup(rowBoard([row('c1', { start_line: 15, line: 20 }), row('c2', { start_line: 30, line: 30, body: BODY2 })]));
  await e.tap(e.rowTap('c1'));
  await e.tap(e.rowTap('c2'));
  const [a, b] = e.gh.posts().map((p) => JSON.parse(p.input!));
  assert.deepEqual([a.start_line, a.start_side, a.line], [15, 'RIGHT', 20]);
  assert.equal('start_line' in b, false);
  assert.equal('start_side' in b, false);
});

test('the current head is used as commit_id, even when the row was drafted at an older head', async () => {
  const e = setup(rowBoard([row('c1', { head: '0000000aaaa' })]), { gh: mockGh({ head: 'feedface1234' }) });
  await e.tap(e.rowTap('c1'));
  assert.equal(JSON.parse(e.gh.posts()[0].input!).commit_id, 'feedface1234');
});

test('QA comments on a PR wait for every answer: one Post holds, the last answer posts each Post comment as its own comment, and QA is not woken', async () => {
  const e = setup(cardBoard([{}, { body: BODY2, line: 40 }]));
  await e.tap(e.cardTap(1));
  assert.equal(e.gh.posts().length, 0, 'nothing posts while #2 still waits on Eric');
  assert.equal(e.rowOf('c1').status, 'pending');
  assert.deepEqual([e.rowOf('c1').auto_post.state, e.rowOf('c1').auto_post.reason], ['holding', 'awaiting_group']);
  await e.sweep();
  assert.equal(e.gh.posts().length, 0, 'the sweep holds it too');
  await e.tap(e.cardTap(2));
  const posts = e.gh.posts();
  assert.deepEqual(posts.map((p) => p.args[3]), ['repos/ROWSHR/rows-backend/pulls/2001/comments', 'repos/ROWSHR/rows-backend/pulls/2001/comments'], 'each comment as itself, no combined review');
  assert.deepEqual(posts.map((p) => JSON.parse(p.input!).line), [20, 40]);
  assert.equal(e.rowOf('c1').status, 'posted');
  assert.equal(e.rowOf('c2').status, 'posted');
  const feed = await (await e.app.request('/__ab/board')).json();
  const f = feed.decisions.find((d: Json) => d.id === 'qa-2001-drafts').post_comments;
  assert.equal(f[0].status, 'posted');
  assert.match(f[0].posted_url, /discussion_r77\d$/);
  assert.equal(e.qa.length, 0);
});

test("only the comments marked Post go up, and a Don't post as the last answer releases them", async () => {
  const BODY3 = 'Could this query use the existing index?';
  const e = setup(cardBoard([{}, { body: BODY2, line: 40 }, { body: BODY3, line: 50 }]));
  await e.tap(e.cardTap(1));
  await e.tap(e.cardTap(3));
  assert.equal(e.gh.posts().length, 0);
  await e.tap(e.cardTap(2, 'skip'));
  assert.deepEqual(e.gh.posts().map((p) => JSON.parse(p.input!).body), [BODY, BODY3]);
  assert.equal(e.rowOf('c2').status, 'skipped');
  assert.equal(e.qa.length, 0);
});

test("a card where every comment is Don't post posts nothing", async () => {
  const e = setup(cardBoard([{}, { body: BODY2, line: 40 }]));
  await e.tap(e.cardTap(1, 'skip'));
  await e.tap(e.cardTap(2, 'skip'));
  await e.sweep();
  assert.equal(e.gh.calls.filter((c) => c.input !== undefined).length, 0);
  assert.deepEqual([e.rowOf('c1').status, e.rowOf('c2').status], ['skipped', 'skipped']);
});

test('an answer older than the card it is on is never posted, and the card asks again (rows-backend#2153)', async () => {
  // Eric's Dec 13 Post on c1 (its post failed); QA raised a NEW card on Dec 14 that holds c1. The old answer must not post as Eric.
  const b = cardBoard([{ body: BODY2, line: 40 }]);
  Object.assign(b.reviews[0].comments[0], { answered: { at: '2026-12-13T22:23:25.059Z', action: 'post' }, auto_post: { state: 'posting', at: '2026-12-13T22:24:00.000Z', attempt: 1, for: '2026-12-13T22:23:25.059Z', next_at: '2026-12-13T22:24:00.000Z' } });
  Object.assign(b.decisions[0], { id: 'qa-2001-drafts-5e339cd', raised_by: 'QA', created_at: '2026-12-14T06:30:31.762Z', post_comments: [{ label: '#1 c1', n: 1, review: 'c1' }] });
  const e = setup(b);
  await e.sweep();
  assert.equal(e.gh.calls.filter((c) => c.input !== undefined).length, 0, 'nothing is posted');
  const feed = await (await e.app.request('/__ab/board')).json();
  const f = feed.decisions.find((d: Json) => d.id === 'qa-2001-drafts-5e339cd').post_comments[0];
  assert.equal(f.answered, undefined, 'the card shows it unanswered');
  assert.equal(f.status, 'pending');
  // His fresh Post on the new card does post.
  await e.tap({ ...e.cardTap(1), decision_id: 'qa-2001-drafts-5e339cd:1', card_id: 'qa-2001-drafts-5e339cd', answered_at: '2026-12-14T07:00:00.000Z' });
  assert.equal(e.gh.posts().length, 1);
  assert.equal(e.rowOf('c1').status, 'posted');
});

test('a QA re-raise that rewrites an answered comment drops the old answer', async () => {
  const b = rowBoard([row('c1', { answered: { at: '2026-12-13T22:23:25.059Z', action: 'post' }, auto_post: { state: 'failed', at: '2026-12-13T22:24:00.000Z', attempt: 1, for: '2026-12-13T22:23:25.059Z', reason: 'unknown' } })]);
  const { storeRows, hydrateRows } = await import('../src/review-rows.ts');
  hydrateRows(b);
  (b as Json).decisions = [{ id: 'qa-2001-drafts-new', raised_by: 'QA', group: '#2001', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2001', created_at: '2026-12-14T06:30:00.000Z', options: [],
    post_comments: [{ label: '#1 c1: rewritten', n: 1, path: PATH, line: 20, severity: 'low', context: 'Why.', body: 'What do you think about a different fix here?', status: 'pending' }] }];
  storeRows(b);
  const c = (b as Json).reviews[0].comments[0];
  assert.equal(c.body, 'What do you think about a different fix here?');
  assert.equal(c.answered, undefined);
  assert.equal(c.auto_post, undefined);
});

test("'all' posts every pending comment, one call each", async () => {
  const e = setup(cardBoard([{}, { body: BODY2, line: 40 }]));
  await e.tap(e.cardTap('all'));
  assert.deepEqual(e.gh.posts().map((p) => JSON.parse(p.input!).line), [20, 40]);
  assert.deepEqual([e.rowOf('c1').status, e.rowOf('c2').status], ['posted', 'posted']);
  assert.equal(e.qa.length, 0);
});

test("one failing comment of 'all' wakes QA for that comment only", async () => {
  const gh = mockGh({ fail: (c) => (c.input && JSON.parse(c.input).line === 40 ? new GhApiError('gh: Unprocessable Entity (HTTP 422) {"message":"Validation Failed","errors":[{"field":"line","message":"could not be resolved"}]}', 422) : null) });
  const e = setup(cardBoard([{}, { body: BODY2, line: 40 }]), { gh });
  await e.tap(e.cardTap('all'));
  assert.equal(e.rowOf('c1').status, 'posted');
  assert.equal(e.rowOf('c2').status, 'pending');
  assert.equal(e.qa.length, 1);
  assert.equal(e.qa[0].comment_id, '2');
  assert.equal(e.qa[0].finding, 2);
  assert.equal(e.qa[0].body, BODY2);
  assert.equal(e.qa[0].auto_post_failed.reason, 'line_not_in_diff');
});

test('a 422 for a line outside the diff leaves the row unposted and wakes QA with auto_post_failed', async () => {
  const gh = mockGh({ fail: (c) => (c.args.includes('POST') ? new GhApiError('gh: Unprocessable Entity (HTTP 422) {"message":"Validation Failed","errors":[{"field":"pull_request_review_thread.line","message":"could not be resolved"}]}', 422) : null) });
  const e = setup(rowBoard([row('c1')]), { gh });
  const r = await e.tap(e.rowTap('c1'));
  assert.equal(r.status, 200);
  const c = e.rowOf('c1');
  assert.equal(c.status, 'pending');
  assert.equal(c.url, undefined);
  assert.equal(c.auto_post.state, 'failed');
  assert.equal(c.auto_post.reason, 'line_not_in_diff');
  assert.equal(e.qa.length, 1);
  const w = e.qa[0];
  assert.equal(w.event, 'review.answer');
  assert.equal(w.action, 'post');
  assert.equal(w.comment_id, 'c1');
  assert.match(w.body, /saveQuietly/); // QA's copy goes through the usual slimming
  assert.equal(w.auto_post_failed.reason, 'line_not_in_diff');
  assert.ok(w.auto_post_failed.detail.length > 0 && w.auto_post_failed.detail.length <= 200);
});

test('a network timeout on the POST is tried again: it posts once and QA is not woken (rows-backend#2024, Dec 10 2026)', async () => {
  let blips = 1;
  const gh = mockGh({ fail: (c) => (c.args.includes('POST') && blips-- > 0 ? new Error('Post "https://api.github.com/...": dial tcp 198.18.0.1:443: i/o timeout') : null) });
  const e = setup(rowBoard([row('c1')]), { gh });
  await e.tap(e.rowTap('c1'));
  assert.equal(e.rowOf('c1').status, 'posted');
  assert.equal(gh.state.posts, 1);
  assert.equal(e.qa.length, 0);
});

test('a POST that landed despite the timeout is adopted on the retry, never posted twice', async () => {
  const gh = mockGh({ fail: (c) => (c.args.includes('POST') ? (gh.state.existing.push({ id: 900, html_url: 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r900', user: { login: 'eric-gh' }, body: BODY, path: PATH }), new Error('dial tcp 198.18.0.1:443: i/o timeout')) : null) });
  const e = setup(rowBoard([row('c1')]), { gh });
  await e.tap(e.rowTap('c1'));
  assert.equal(gh.posts().length, 1);
  assert.equal(e.rowOf('c1').posted_comment_id, '900');
  assert.equal(e.qa.length, 0);
});

// Post is Eric's approval (Eric, Dec 10 2026 12:08 PM ET): an outage keeps the comment queued with backoff, never a QA wake or a card for him.
test('a network outage that outlasts the quick retries stays queued and posts once GitHub is back; QA is not woken', async () => {
  let down = true;
  const gh = mockGh({ fail: (c) => (down && c.args.includes('POST') ? new Error('dial tcp 198.18.0.1:443: i/o timeout') : null) });
  const e = setup(rowBoard([row('c1')]), { gh });
  await e.tap(e.rowTap('c1'));
  assert.equal(gh.posts().length, 3);
  let c = e.rowOf('c1');
  assert.equal(c.auto_post.state, 'posting');
  assert.equal(c.auto_post.reason, 'network');
  assert.ok(Date.parse(c.auto_post.next_at) > 0);
  assert.equal(e.qa.length, 0);
  for (let i = 0; i < 4; i++) await e.sweep();
  c = e.rowOf('c1');
  assert.equal(c.auto_post.state, 'posting', 'still queued after a long outage');
  assert.equal(c.status, 'pending');
  assert.equal(e.qa.length, 0);
  assert.deepEqual(e.notices(), []);
  down = false;
  await e.sweep();
  assert.equal(e.rowOf('c1').status, 'posted');
  assert.equal(e.qa.length, 0);
});

test('a 503 then success: queued, then posted by the sweep, once', async () => {
  let fails = 3;
  const gh = mockGh({ fail: (c) => (c.args.includes('POST') && fails-- > 0 ? new GhApiError('HTTP 503 Service Unavailable', 503) : null) });
  const e = setup(rowBoard([row('c1')]), { gh });
  await e.tap(e.rowTap('c1'));
  assert.equal(e.rowOf('c1').auto_post.state, 'posting');
  await e.sweep();
  assert.equal(e.rowOf('c1').status, 'posted');
  await e.sweep();
  assert.equal(gh.state.posts, 1, 'posted once');
  assert.equal(e.qa.length, 0);
});

test('a body with an unfilled placeholder like {commit} is never posted; it is held for the commit and the bot hears it once', async () => {
  const e = setup(rowBoard([row('c1', { body: 'Fixed in {commit}: added the period-edge test.' })]));
  await e.tap(e.rowTap('c1'));
  assert.equal(e.gh.posts().length, 0);
  assert.equal(e.rowOf('c1').auto_post.state, 'holding');
  assert.equal(e.rowOf('c1').auto_post.reason, 'needs_sha');
  assert.equal(e.qa.length, 1);
  await e.sweep();
  assert.equal(e.gh.posts().length, 0);
  assert.equal(e.qa.length, 1);
});

test('an auth failure stays queued, wakes nobody, and leaves one notice however many retries fail', async () => {
  let down = true;
  const gh = mockGh({ fail: (c) => (down && c.args[1] === 'user' ? new GhApiError('To get started with GitHub CLI, please run: gh auth login', null) : null) });
  const e = setup(rowBoard([row('c1')]), { gh });
  await e.tap(e.rowTap('c1'));
  assert.equal(e.rowOf('c1').auto_post.state, 'posting');
  assert.equal(e.rowOf('c1').auto_post.reason, 'auth');
  await e.sweep();
  await e.sweep();
  assert.equal(e.qa.length, 0);
  assert.equal(e.notices().length, 1);
  assert.match(e.notices()[0], /^GitHub sign-in needed:/);
  assert.equal(e.gh.posts().length, 0);
  down = false;
  await e.sweep();
  assert.equal(e.rowOf('c1').status, 'posted');
});

test('on deploy, rows that already failed are moved into the outbox: a {commit} reply holds for its commit, a network failure is retried', async () => {
  const at = '2026-11-26T09:00:00.000Z';
  const failed = (reason: string) => ({ state: 'failed', at, for: at, attempt: 1, reason });
  const e = setup(rowBoard([
    row('c1', { body: 'Fixed in {commit}: added the test.', answered: { at, action: 'post' }, auto_post: failed('unprocessable') }),
    row('c2', { answered: { at, action: 'post' }, auto_post: failed('network') }),
    row('c3', { body: BODY2, answered: { at, action: 'post' }, auto_post: failed('line_not_in_diff') }),
  ]));
  await e.sweep();
  assert.equal(e.rowOf('c1').auto_post.state, 'holding');
  assert.equal(e.rowOf('c1').auto_post.reason, 'needs_sha');
  assert.equal(e.rowOf('c2').status, 'posted');
  assert.equal(e.rowOf('c3').auto_post.state, 'failed', 'a refusal that went back to its bot is not looped');
  assert.equal(e.gh.posts().length, 1, 'only the network one is posted; the {commit} text never');
  assert.equal(e.qa.length, 0);
});

test('a body that opens a context section is refused: nothing posted, QA woken with context_in_body', async () => {
  const e = setup(rowBoard([row('c1', { body: '**What this PR adds.** A queue.\n\nWhat do you think about x?' })]));
  await e.tap(e.rowTap('c1'));
  assert.equal(e.gh.calls.length, 0);
  assert.equal(e.rowOf('c1').auto_post.reason, 'context_in_body');
  assert.equal(e.qa[0].auto_post_failed.reason, 'context_in_body');
});

test('a row with no line is refused as missing_anchor', async () => {
  const e = setup(rowBoard([row('c1', { line: null })]));
  await e.tap(e.rowTap('c1'));
  assert.equal(e.gh.calls.length, 0);
  assert.equal(e.qa[0].auto_post_failed.reason, 'missing_anchor');
});

test('a double tap posts once and never wakes QA', async () => {
  const e = setup(rowBoard([row('c1')]));
  const p = e.rowTap('c1');
  await Promise.all([e.send(p), e.send(p)]);
  await e.app.autoPost.idle();
  await e.tap(p); // a browser re-send after it finished
  assert.equal(e.gh.posts().length, 1);
  assert.equal(e.qa.length, 0);
  assert.equal(e.rowOf('c1').status, 'posted');
});

test('after a failure a second Post of the same answer does not wake QA again; a newer Post tries again', async () => {
  let down = true;
  const gh = mockGh({ fail: (c) => (down && c.args.includes('POST') ? new GhApiError('gh: Unprocessable Entity (HTTP 422) line is not part of the diff', 422) : null) });
  const e = setup(rowBoard([row('c1')]), { gh });
  const p = e.rowTap('c1');
  await e.tap(p);
  await e.tap(p);
  assert.equal(e.qa.length, 1);
  down = false;
  await e.tap(e.rowTap('c1'));
  assert.equal(e.rowOf('c1').status, 'posted');
  assert.equal(e.rowOf('c1').auto_post.attempt, 1, 'attempts count per answer');
  assert.equal(e.qa.length, 1);
});

test('after a refusal, a re-anchor by the bot re-queues his approved Post at the new line; Eric never taps again', async () => {
  let down = true;
  const gh = mockGh({ fail: (c) => (down && c.args.includes('POST') ? new GhApiError('gh: Unprocessable Entity (HTTP 422) line is not part of the diff', 422) : null) });
  const e = setup(rowBoard([row('c1')]), { gh });
  await e.tap(e.rowTap('c1'));
  assert.equal(e.rowOf('c1').auto_post.state, 'failed');
  assert.equal(e.qa.length, 1);
  // QA moves the anchor (review-status --line): his answer is kept and the post is queued again.
  const b = e.stored();
  const c = b.reviews[0].comments[0];
  const next = { ...c, line: 21 };
  assert.equal(clearFailedPostOnReanchor(c, next), true);
  assert.deepEqual(next.answered, c.answered);
  assert.equal(next.auto_post.state, 'posting');
  b.reviews[0].comments[0] = next;
  e.db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b));
  down = false;
  await e.sweep();
  assert.equal(e.rowOf('c1').status, 'posted');
  assert.equal(gh.posts().filter((x) => x.input?.includes('"line":21') || x.args.join(' ').includes('line=21')).length, 1);
  assert.equal(e.qa.length, 1, 'QA is not woken again');
});

test("a crash that left 'posting': the sweep adopts the comment already on GitHub and posts nothing", async () => {
  const at = new Date(Date.parse('2026-11-26T10:00:00.000Z') - 5 * 60_000).toISOString();
  const b = rowBoard([row('c1', { answered: { at, action: 'post' }, auto_post: { state: 'posting', at, attempt: 1 } })]);
  const gh = mockGh({ existing: [{ id: 555, html_url: 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r555', user: { login: 'eric-gh' }, body: BODY, path: PATH }] });
  const e = setup(b, { gh });
  assert.equal(await e.app.autoPost.sweep(), 1);
  assert.equal(e.gh.posts().length, 0);
  const c = e.rowOf('c1');
  assert.deepEqual([c.status, c.posted_comment_id, c.url, c.auto_post.state], ['posted', '555', 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r555', 'posted']);
  assert.equal(e.qa.length, 0);
  assert.equal(await e.app.autoPost.sweep(), 0);
});

test('a same-looking comment by someone else, or on another path, is not adopted', async () => {
  const at = new Date(Date.parse('2026-11-26T10:00:00.000Z') - 5 * 60_000).toISOString();
  const b = rowBoard([row('c1', { answered: { at, action: 'post' }, auto_post: { state: 'posting', at, attempt: 1 } })]);
  const gh = mockGh({ existing: [
    { id: 1, html_url: 'u1', user: { login: 'someone-else' }, body: BODY, path: PATH },
    { id: 2, html_url: 'u2', user: { login: 'eric-gh' }, body: BODY, path: 'other.php' },
  ] });
  const e = setup(b, { gh });
  await e.app.autoPost.sweep();
  assert.equal(e.gh.posts().length, 1);
});

test('a comment with the same text but different indentation or line endings is adopted; a different body still posts', async () => {
  const at = new Date(Date.parse('2026-11-26T10:00:00.000Z') - 5 * 60_000).toISOString();
  const answered = { answered: { at, action: 'post' }, auto_post: { state: 'posting', at, attempt: 1 } };
  const reindented = BODY.replace('        $order', '    $order').replace(/\n/g, '\r\n');
  const gh = mockGh({ existing: [{ id: 556, html_url: 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r556', user: { login: 'eric-gh' }, body: reindented, path: PATH }] });
  const e = setup(rowBoard([row('c1', answered)]), { gh });
  assert.equal(await e.app.autoPost.sweep(), 1);
  assert.equal(e.gh.posts().length, 0);
  const c = e.rowOf('c1');
  assert.deepEqual([c.status, c.posted_comment_id], ['posted', '556']);
  const other = mockGh({ existing: [{ id: 557, html_url: 'u', user: { login: 'eric-gh' }, body: BODY.replace('saveQuietly', 'save'), path: PATH }] });
  const e2 = setup(rowBoard([row('c1', answered)]), { gh: other });
  await e2.app.autoPost.sweep();
  assert.equal(e2.gh.posts().length, 1);
});

test('the sweep leaves every answer with no state alone (it went to QA)', async () => {
  const t0 = Date.parse('2026-11-26T10:00:00.000Z');
  const old = new Date(t0 - 3 * 3600_000).toISOString();
  const fresh = new Date(t0 - 10_000).toISOString();
  const recent = new Date(Date.now() - 5 * 60_000).toISOString(); // already sent to QA before deploy
  const e = setup(rowBoard([row('c1', { answered: { at: old, action: 'post' } }), row('c2', { answered: { at: fresh, action: 'post' } }), row('c3', { answered: { at: recent, action: 'post' } })]));
  assert.equal(await e.app.autoPost.sweep(), 0);
  assert.equal(e.gh.calls.length, 0);
});

test("Don't post wakes nobody and a note still goes to QA; nothing is posted", async () => {
  const e = setup(rowBoard([row('c1')]));
  await e.tap(e.rowTap('c1', 'skip'));
  await e.tap({ ...e.rowTap('c1', 'note'), text: 'soften this' });
  assert.equal(e.gh.calls.length, 0);
  assert.deepEqual(e.qa.map((q) => q.action), ['note']);
  assert.equal(e.qa.some((q) => 'auto_post_failed' in q), false);
});

const EDITED = 'What do you think about my own wording here?\n\n```suggestion\n        $order->save();\n```';

test('an edited Post saves his text on the row and the board posts exactly that text; QA is not woken', async () => {
  const e = setup(rowBoard([row('c1')]));
  const r = await e.tap({ ...e.rowTap('c1'), text: EDITED, edited: true });
  assert.equal(r.status, 200);
  const [post] = e.gh.posts();
  assert.equal(JSON.parse(post.input!).body, EDITED);
  const c = e.rowOf('c1');
  assert.equal(c.body, EDITED, 'the row now holds the approved text');
  assert.equal(c.status, 'posted');
  assert.equal(c.answered.action, 'post');
  assert.equal(c.answered.edited, true);
  assert.equal(c.answered.final_text, true);
  assert.equal(c.answered.from, BODY, "QA's draft is kept as the original");
  assert.equal(e.qa.length, 0);
});

test('an edited Post on a card finding is the same row and posts the same way', async () => {
  const e = setup(cardBoard([{}]));
  await e.tap({ ...e.cardTap(1), text: EDITED, edited: true });
  assert.equal(JSON.parse(e.gh.posts()[0].input!).body, EDITED);
  assert.equal(e.rowOf('c1').body, EDITED);
  assert.equal(e.rowOf('c1').status, 'posted');
  assert.equal(e.qa.length, 0);
});

test('a failed edited post wakes QA with the edited text; the saved row keeps it for a retry', async () => {
  const e = setup(rowBoard([row('c1')]), { gh: mockGh({ fail: (c) => (c.args.includes('POST') ? new GhApiError('HTTP 422 line not in diff', 422) : null) }) });
  await e.tap({ ...e.rowTap('c1'), text: EDITED, edited: true });
  assert.equal(e.qa.length, 1);
  assert.equal(e.qa[0].body, EDITED);
  assert.equal(e.qa[0].auto_post_failed.reason, 'line_not_in_diff');
});

test('an edited answer from before the row kept his text (no final_text) stays with QA: the sweep never posts the old body', async () => {
  const old = new Date(Date.now() - 5 * 60_000).toISOString();
  const e = setup(rowBoard([row('c1', { answered: { at: old, action: 'post', edited: true }, auto_post: { state: 'posting', at: old, attempt: 1 } })]));
  assert.equal(await e.app.autoPost.sweep(), 0);
  await e.app.autoPost.idle();
  assert.equal(e.gh.posts().length, 0);
  assert.equal(e.rowOf('c1').status, 'pending');
  // A tap payload for such a row (no text saved) is QA's, as before.
  const legacy = setup(rowBoard([row('c1', { answered: { at: old, action: 'post', edited: true } })]));
  await legacy.tap({ ...legacy.rowTap('c1', 'post', new Date(Date.parse(old) - 1000).toISOString()), edited: true });
  assert.equal(legacy.gh.posts().length, 0);
});

test('after an edited Post, a QA pass that re-sends its original draft is the same answered comment, not a new unanswered one', async () => {
  const e = setup(rowBoard([row('c1', { body: BODY2 })]));
  await e.tap({ ...e.rowTap('c1'), text: EDITED, edited: true });
  const ab = spawnSync(process.execPath, ['bin/ab.mjs', 'reviews', JSON.stringify([{ repo: 'rows-backend', pr: 2001, verdict: 'x', comments: [row('c1', { body: BODY2 })] }]), '--no-gh'], { env: { ...abEnv(), AGENT_BOARD_DB: e.dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' }, encoding: 'utf8' });
  assert.equal(ab.status, 0, ab.stderr);
  const c = e.rowOf('c1');
  assert.equal(c.body, EDITED);
  assert.equal(c.status, 'posted');
  assert.equal(c.answered.final_text, true);
  assert.equal(e.stored().reviews[0].comments.length, 1);
  // A re-raised card finding with the original body also lands on that row instead of adding one.
  const board = e.stored();
  board.decisions = [{ id: 'qa-2001-drafts', title: 'Drafts', group: '#2001', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2001', question: 'Which?', options: [], post_comments: [{ label: '#1', n: 1, path: PATH, line: 20, severity: 'low', body: BODY2, status: 'pending' }] }];
  const { storeRows } = await import('../src/review-rows.ts');
  storeRows(board);
  assert.equal(board.reviews[0].comments.length, 1);
  assert.equal(board.reviews[0].comments[0].body, EDITED);
  assert.equal(board.reviews[0].comments[0].status, 'posted');
});

test('AUTO_POST_REVIEWS=0 falls back to waking QA with the answer, as before', async () => {
  const e = setup(rowBoard([row('c1')]), { flag: '0' });
  await e.tap(e.rowTap('c1'));
  assert.equal(e.gh.calls.length, 0);
  assert.equal(e.qa.length, 1);
  assert.equal(e.qa[0].action, 'post');
  assert.equal('auto_post_failed' in e.qa[0], false);
  assert.equal(e.rowOf('c1').auto_post, undefined);
  assert.equal(autoPostEnabled({}), true);
  assert.equal(autoPostEnabled({ AUTO_POST_REVIEWS: '0' }), false);
  assert.equal(autoPostEnabled({ AUTO_POST_REVIEWS: '1' }), true);
});

test('a Post the board did not manage to record is still sent to QA', async () => {
  const e = setup(rowBoard([row('c1')]));
  const r = await e.send({ ...e.rowTap('c1'), comment_id: 'c-unknown' });
  await e.app.autoPost.idle();
  assert.equal(r.status, 200);
  assert.equal(e.gh.calls.length, 0);
  assert.equal(e.qa.length, 1);
});

test('failure reasons map to the stable codes', () => {
  const c = (message: string, status: number | null, timedOut = false) => classify(new GhApiError(message, status, timedOut)).reason;
  assert.equal(c('HTTP 422 line must be part of the diff', 422), 'line_not_in_diff');
  assert.equal(c('HTTP 422 position is invalid', 422), 'line_not_in_diff');
  assert.equal(c('HTTP 422 Validation Failed commit_id is not part of the pull request', 422), 'unprocessable');
  assert.equal(c('HTTP 401 Bad credentials', 401), 'auth');
  assert.equal(c('HTTP 403 Resource protected by organization SAML enforcement', 403), 'auth');
  assert.equal(c('gh auth login required', null), 'auth');
  assert.equal(c('HTTP 404 Not Found', 404), 'not_found');
  assert.equal(c('HTTP 403 API rate limit exceeded', 403), 'rate_limited');
  assert.equal(c('HTTP 429', 429), 'rate_limited');
  assert.equal(c('error connecting to api.github.com', null, true), 'network');
  assert.equal(c('dial tcp: lookup api.github.com: no such host', null), 'network');
  assert.equal(c('something odd', 500), 'unknown');
  assert.equal(classify(new Error('boom')).reason, 'unknown');
});

test('the request carries only the stored text and anchor', () => {
  assert.deepEqual(commentRequest({ body: BODY, path: PATH, line: 9, severity: 'high', context: 'x', title: 'y', note: 'z' }, 'abc1234'), { body: BODY, commit_id: 'abc1234', path: PATH, line: 9, side: 'RIGHT' });
});

test('telemetry: attempted and finished rows go to a temp db with no bodies, and the report and health count them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-post-tel-'));
  const telPath = join(dir, 'telemetry.db');
  const saved = process.env.TELEMETRY_DB;
  process.env.TELEMETRY_DB = telPath;
  _resetTelemetryForTests();
  try {
    const gh = mockGh({ fail: (c) => (c.input && JSON.parse(c.input).line === 40 ? new GhApiError('HTTP 422 line could not be resolved', 422) : null) });
    const e = setup(cardBoard([{}, { body: BODY2, line: 40 }]), { gh });
    await e.tap(e.cardTap('all'));
    closeTelemetry();
    const db = new DatabaseSync(telPath);
    const rows = db.prepare('SELECT * FROM review_auto_posts ORDER BY id').all() as Json[];
    db.close();
    assert.deepEqual(rows.map((r) => [r.row_id, r.outcome, r.reason_code, r.http_status, r.bot_wake_avoided, r.card_id]), [
      ['c1', 'attempted', null, null, 0, 'qa-2001-drafts'],
      ['c1', 'succeeded', null, null, 1, 'qa-2001-drafts'],
      ['c2', 'attempted', null, null, 0, 'qa-2001-drafts'],
      ['c2', 'failed', 'line_not_in_diff', 422, 0, 'qa-2001-drafts'],
    ]);
    assert.match(rows[1].url, /discussion_r777$/);
    assert.ok(rows.every((r) => Number.isInteger(r.latency_ms)));
    assert.doesNotMatch(JSON.stringify(rows), /saveQuietly|guard clause/);
    const ro = new DatabaseSync(telPath, { readOnly: true });
    const rep = runReport(ro, 'auto-posts', '2000-01-01T00:00:00Z');
    ro.close();
    const n = (metric: string) => rep.find((r) => r.metric === metric && r.key === 'all')?.n;
    assert.deepEqual([n('auto_posts'), n('auto_post_failures'), n('wakes_avoided')], [2, 1, 1]);
    assert.deepEqual(JSON.parse(JSON.stringify(rep.filter((r) => r.metric === 'failures_by_reason'))), [{ metric: 'failures_by_reason', key: 'line_not_in_diff', n: 1 }]);
    const health = telemetryHealthJson(telPath) as Json;
    assert.deepEqual([health.auto_posts_7d, health.auto_post_failures_7d, health.wakes_avoided_7d], [2, 1, 1]);
  } finally {
    closeTelemetry();
    if (saved === undefined) delete process.env.TELEMETRY_DB; else process.env.TELEMETRY_DB = saved;
    _resetTelemetryForTests();
  }
});

test('an adopted comment is counted as adopted_existing and avoids a wake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-post-tel-'));
  const telPath = join(dir, 'telemetry.db');
  const saved = process.env.TELEMETRY_DB;
  process.env.TELEMETRY_DB = telPath;
  _resetTelemetryForTests();
  try {
    const gh = mockGh({ existing: [{ id: 9, html_url: 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r9', user: { login: 'eric-gh' }, body: BODY, path: PATH }] });
    const e = setup(rowBoard([row('c1')]), { gh });
    await e.tap(e.rowTap('c1'));
    closeTelemetry();
    const db = new DatabaseSync(telPath);
    const rows = db.prepare('SELECT outcome, bot_wake_avoided, comment_id FROM review_auto_posts ORDER BY id').all() as Json[];
    db.close();
    assert.deepEqual(rows.map((r) => ({ ...r })), [{ outcome: 'attempted', bot_wake_avoided: 0, comment_id: null }, { outcome: 'adopted_existing', bot_wake_avoided: 1, comment_id: '9' }]);
    assert.equal(e.gh.posts().length, 0);
  } finally {
    closeTelemetry();
    if (saved === undefined) delete process.env.TELEMETRY_DB; else process.env.TELEMETRY_DB = saved;
    _resetTelemetryForTests();
  }
});

test('under node --test with no TELEMETRY_DB nothing is written to a telemetry db', async () => {
  const saved = process.env.TELEMETRY_DB;
  delete process.env.TELEMETRY_DB;
  _resetTelemetryForTests();
  try {
    const e = setup(rowBoard([row('c1')]));
    await e.tap(e.rowTap('c1'));
    assert.equal(e.rowOf('c1').status, 'posted');
  } finally {
    if (saved !== undefined) process.env.TELEMETRY_DB = saved;
  }
});

test('anchorOf: an older row takes its range from the note when the note names this line', () => {
  const base = { path: 'a.php', line: 12, body: 'What do you think about x?' };
  assert.deepEqual(anchorOf({ ...base, note: 'Anchor lines 10-12 (post with start_line=10, line=12).' }), { path: 'a.php', line: 12, start_line: 10 });
  assert.deepEqual(anchorOf({ ...base, note: 'post with start_line=12, line=12' }), { path: 'a.php', line: 12 });
  assert.equal(anchorOf({ ...base, note: 'post with start_line=3, line=9' }), null);
  assert.deepEqual(anchorOf({ ...base, start_line: 11, note: 'post with start_line=10, line=12' }), { path: 'a.php', line: 12, start_line: 11 });
});

test('anchorOf: a start_line set by review-status wins over an older note, and a moved line is not blocked by it', () => {
  const base = { path: 'a.php', line: 14, body: 'What do you think about x?', note: 'post with start_line=3, line=9' };
  assert.deepEqual(anchorOf({ ...base, start_line: 11 }), { path: 'a.php', line: 14, start_line: 11 });
  assert.deepEqual(commentRequest({ ...base, start_line: 11 }, 'abc'), { body: base.body, commit_id: 'abc', path: 'a.php', line: 14, side: 'RIGHT', start_line: 11, start_side: 'RIGHT' });
});

// --- relocation when the PR head moved ---
const CODE = ['    $order->recalculateTotals();', '    $order->applyDiscount($coupon);', '    $order->saveQuietly();'];
const filler = (n: number) => Array.from({ length: n }, (_, i) => `// filler ${i} of unrelated code`);
const OLD_FILE = [...filler(9), ...CODE, ...filler(5)].join('\n'); // CODE at lines 10-12
const fileAtRefs = (newer: string) => (ref: string) => (ref.startsWith('0000') ? OLD_FILE : newer);
const moveRow = (extra: Json = {}) => row('c1', { line: 12, start_line: 10, head: '0000000aaaa', ...extra });

test('code that shifted is posted once at the new lines with the exact body, the row is updated and a notice is written', async () => {
  const gh = mockGh({ head: 'feedface1234', file: fileAtRefs([...filler(20), ...CODE, ...filler(2)].join('\n')) });
  const e = setup(rowBoard([moveRow()]), { gh });
  await e.tap(e.rowTap('c1'));
  const posts = gh.posts().map((p) => JSON.parse(p.input!));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body, BODY);
  assert.deepEqual([posts[0].start_line, posts[0].line, posts[0].commit_id], [21, 23, 'feedface1234']);
  const c = e.rowOf('c1');
  assert.deepEqual([c.status, c.line, c.start_line], ['posted', 23, 21]);
  assert.equal(e.qa.length, 0);
  const [n] = e.db.prepare("SELECT bot, text, json_extract(data, '$.link') AS link FROM activity_log WHERE kind = 'auto_post'").all() as Json[];
  assert.equal(n.bot, 'Grok Bot');
  assert.match(n.text, /Moved a review comment on rows-backend#2001 from lines 10-12 to lines 21-23/);
  assert.match(n.text, /scheduled script/);
  assert.equal(n.link, c.url);
});

test('a single-line anchor that moved clears start_line', async () => {
  const gh = mockGh({ head: 'feedface1234', file: fileAtRefs([...filler(20), ...CODE].join('\n')) });
  const e = setup(rowBoard([moveRow({ line: 11, start_line: undefined })]), { gh });
  await e.tap(e.rowTap('c1'));
  const [p] = gh.posts().map((x) => JSON.parse(x.input!));
  assert.deepEqual([p.line, 'start_line' in p], [22, false]);
  assert.equal('start_line' in e.rowOf('c1'), false);
});

test('code that changed is not posted: QA is woken with anchor_changed and a notice says so', async () => {
  const gh = mockGh({ head: 'feedface1234', file: fileAtRefs([...filler(20), '    $order->somethingElse();'].join('\n')) });
  const e = setup(rowBoard([moveRow()]), { gh });
  const tapP = e.rowTap('c1');
  await e.tap(tapP);
  assert.equal(gh.posts().length, 0);
  assert.equal(e.qa.length, 1);
  assert.equal(e.qa[0].auto_post_failed.reason, 'anchor_changed');
  assert.match(e.qa[0].auto_post_failed.detail, /re-raise a new card/i);
  assert.equal(e.rowOf('c1').auto_post.state, 'failed');
  const notes = e.db.prepare("SELECT text FROM activity_log WHERE text LIKE 'Did not post%'").all() as Json[];
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /did not post .*code .* changed.*re-raise/i);
  await e.tap(tapP); // the same answer again adds nothing
  assert.equal((e.db.prepare("SELECT count(*) n FROM activity_log WHERE text LIKE 'Did not post%'").get() as Json).n, 1);
});

test('a file missing at either commit is not posted', async () => {
  const gh = mockGh({ head: 'feedface1234', file: (ref) => (ref.startsWith('0000') ? OLD_FILE : null) });
  const e = setup(rowBoard([moveRow()]), { gh });
  await e.tap(e.rowTap('c1'));
  assert.equal(gh.posts().length, 0);
  assert.equal(e.qa[0].auto_post_failed.reason, 'anchor_changed');
});

test('never wrong lines: equally near matches and a too-weak block post nothing', async () => {
  const twice = mockGh({ head: 'feedface1234', file: fileAtRefs([...filler(6), CODE[2], ...filler(9), CODE[2]].join('\n')) }); // saveQuietly at 7 and 17; original 12: both 5 away
  const e1 = setup(rowBoard([moveRow({ start_line: 12, line: 12, body: BODY2 })]), { gh: twice });
  await e1.tap(e1.rowTap('c1'));
  assert.equal(twice.posts().length, 0, 'a single-line block that appears twice at equal distance is not posted');
  const weakOld = ['x = 1;', ...filler(8), '}', ...filler(3)].join('\n');
  const weak = mockGh({ head: 'feedface1234', file: (ref) => (ref.startsWith('0000') ? weakOld : ['', 'x = 1;', '}', ...filler(3)].join('\n')) });
  const e2 = setup(rowBoard([moveRow({ start_line: 10, line: 10 })]), { gh: weak });
  await e2.tap(e2.rowTap('c1'));
  assert.equal(weak.posts().length, 0);
  assert.equal(e2.qa[0].auto_post_failed.reason, 'anchor_changed');
});

test('identical code at the original range posts at the original lines; without row.head nothing is fetched', async () => {
  const gh = mockGh({ head: 'feedface1234', file: () => OLD_FILE });
  const e = setup(rowBoard([moveRow()]), { gh });
  await e.tap(e.rowTap('c1'));
  assert.deepEqual(gh.posts().map((p) => [JSON.parse(p.input!).start_line, JSON.parse(p.input!).line]), [[10, 12]]);
  assert.equal((e.db.prepare('SELECT count(*) n FROM activity_log').get() as Json).n, 0);
  const g2 = mockGh({ head: 'feedface1234', file: () => { throw new Error('not fetched'); } });
  const e2 = setup(rowBoard([row('c1')]), { gh: g2 });
  await e2.tap(e2.rowTap('c1'));
  assert.equal(g2.posts().length, 1);
  assert.equal(g2.calls.some((c) => c.args.includes('Accept: application/vnd.github.raw')), false);
});

// rows-backend#2024 (Dec 10 2026): two Engineer reply findings (url ...#discussion_r4874911938 / r4874911949) landed as new threads on their lines.
const threadCard = (extra: Json = {}) => {
  const b = cardBoard([{ body: BODY2 }]);
  Object.assign(b.decisions[0].post_comments[0], { url: 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r4242' }, extra);
  return b;
};

test('a card finding whose url names a review thread is posted as a reply in that thread, not a new comment on its line', async () => {
  const e = setup(threadCard());
  await e.tap(e.cardTap(1));
  const [post] = e.gh.posts();
  assert.deepEqual(post.args, ['api', '--method', 'POST', 'repos/ROWSHR/rows-backend/pulls/2001/comments/4242/replies', '--input', '-']);
  assert.deepEqual(JSON.parse(post.input!), { body: BODY2 });
  assert.equal(e.gh.posts().length, 1);
  assert.equal(e.rowOf('c1').status, 'posted');
  assert.equal(e.qa.length, 0);
});

test('a reply already in that thread is adopted; the same text as a separate thread is not', async () => {
  const strayTop = { id: 901, html_url: 'u901', user: { login: 'eric-gh' }, body: BODY2, path: PATH, in_reply_to_id: null };
  const e = setup(threadCard(), { gh: mockGh({ existing: [strayTop] }) });
  await e.tap(e.cardTap(1));
  assert.equal(e.gh.posts().length, 1, 'a top-level copy is not the reply');
  const inThread = { ...strayTop, id: 902, html_url: 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r902', in_reply_to_id: 4242 };
  const f = setup(threadCard(), { gh: mockGh({ existing: [inThread] }) });
  await f.tap(f.cardTap(1));
  assert.equal(f.gh.posts().length, 0);
  const feed = await (await f.app.request('/__ab/board')).json();
  assert.equal(feed.decisions.find((d: Json) => d.id === 'qa-2001-drafts').post_comments[0].posted_url, inThread.html_url);
});

// rows-backend#2024 (Dec 10 2026 4:38 PM ET): two prc cards on one PR, each with finding #1. The first reply went up as a new line comment
// instead of a reply in its thread, and the second card was marked posted with that same comment id. Each must reply under its own comment
// and be marked with the id GitHub returned for its own reply.
const prcCard = (id: string, comment: number, extra: Json = {}) => ({
  id, title: `Reply on ${comment}`, raised_by: 'Engineer', group: '#2001', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2001', question: 'Post the reply?', options: [],
  post_comments: [{ n: 1, label: '#1 reply', path: PATH, line: 20, severity: 'low', url: `https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r${comment}`, body: `This is intended, see the plan (${comment}).`,
    answered: { at: '2026-12-10T16:44:15.382Z', action: 'post' }, auto_post: { state: 'posting', at: '2000-01-01T00:00:00.000Z', attempt: 1, for: '2026-12-10T16:44:15.382Z', next_at: '2000-01-01T00:00:00.000Z' }, ...extra }],
});
const prcBoard = (...cards: Json[]) => ({ updated_at: 'x', asks: cards.map((d) => ({ id: `${d.id}:1:post:2026-12-10T16:44:15.382Z`, at: '2026-12-10T16:44:15.382Z', item_key: `decision:${d.id}`, label: d.title, kind: 'review', text: 'Finding #1: Post', ref: `${d.id}:1` })), glance: { waiting: [], tickets: [], others: [], mine: [] }, reviews: [], decisions: cards });
function replyGh(o: { under?: (to: number) => number } = {}) {
  const g = mockGh();
  const inner = g.gh;
  let n = 0;
  const gh: GhRunner = async (args, input) => {
    const to = /comments\/(\d+)\/replies/.exec(args.join(' '))?.[1];
    if (!args.includes('POST') || !to) return inner(args, input);
    g.calls.push({ args, input });
    const id = 9900 + ++n;
    return JSON.stringify({ id, html_url: `https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r${id}`, in_reply_to_id: (o.under ?? ((x) => x))(Number(to)), body: JSON.parse(input!).body });
  };
  return { ...g, gh };
}
const finding = (e: { stored: () => Json }, id: string) => e.stored().decisions.find((d: Json) => d.id === id).post_comments[0];

test('two prc cards in one pass: each posts as a reply under its own comment and is marked with its own reply id, never a new line comment', async () => {
  const g = replyGh();
  const e = setup(prcBoard(prcCard('engineer-prc-2001-501-2', 501), prcCard('engineer-prc-2001-502-2', 502)), { gh: g });
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  const posts = g.posts();
  assert.deepEqual(posts.map((p) => p.args[3]), ['repos/ROWSHR/rows-backend/pulls/2001/comments/501/replies', 'repos/ROWSHR/rows-backend/pulls/2001/comments/502/replies']);
  assert.deepEqual(posts.map((p) => JSON.parse(p.input!)), [{ body: 'This is intended, see the plan (501).' }, { body: 'This is intended, see the plan (502).' }]);
  const [a, b] = [finding(e, 'engineer-prc-2001-501-2'), finding(e, 'engineer-prc-2001-502-2')];
  assert.equal(a.status, 'posted');
  assert.equal(b.status, 'posted');
  assert.notEqual(a.posted_comment_id, b.posted_comment_id);
  assert.deepEqual([a.posted_comment_id, b.posted_comment_id].sort(), ['9901', '9902']);
  assert.equal(e.qa.length, 0);
});

test('a reply GitHub put under another comment is not marked posted; it goes back to the bot', async () => {
  const g = replyGh({ under: () => 123 });
  const e = setup(prcBoard(prcCard('engineer-prc-2001-501-2', 501)), { gh: g });
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  const f = finding(e, 'engineer-prc-2001-501-2');
  assert.notEqual(f.status, 'posted');
  assert.equal(f.posted_comment_id, undefined);
  assert.equal(f.auto_post.state, 'failed');
  assert.equal(e.qa.length, 1);
});

test('a prc finding whose comment is not a review-thread comment is refused, never posted as a new line comment', async () => {
  const g = replyGh();
  const e = setup(prcBoard(prcCard('engineer-prc-2001-501-2', 501, { url: 'https://github.com/ROWSHR/rows-backend/pull/2001#issuecomment-501' })), { gh: g });
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  assert.equal(g.posts().length, 0);
  assert.equal(finding(e, 'engineer-prc-2001-501-2').auto_post.reason, 'missing_anchor');
});

test('a prc finding that names its thread only as in_reply_to (number or string) is posted as a reply under it', async () => {
  for (const to of [501, '501']) {
    const g = replyGh();
    const e = setup(prcBoard(prcCard('engineer-prc-2001-501-2', 501, { url: undefined, in_reply_to: to })), { gh: g });
    await e.app.autoPost.sweep(); await e.app.autoPost.idle();
    assert.deepEqual(g.posts().map((p) => p.args[3]), ['repos/ROWSHR/rows-backend/pulls/2001/comments/501/replies'], String(to));
    const f = finding(e, 'engineer-prc-2001-501-2');
    assert.equal(f.status, 'posted');
    assert.equal(f.posted_comment_id, '9901');
    assert.equal(e.qa.length, 0);
  }
});

test('a prc finding with no url and no in_reply_to is refused missing_anchor, never posted as a new line comment', async () => {
  const g = replyGh();
  const e = setup(prcBoard(prcCard('engineer-prc-2001-501-2', 501, { url: undefined })), { gh: g });
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  assert.equal(g.posts().length, 0);
  assert.equal(finding(e, 'engineer-prc-2001-501-2').auto_post.reason, 'missing_anchor');
});

test('ab review-status refuses a finding number that two cards share unless --card names one', () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'review-status-card-')), 'board.db');
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(prcBoard(prcCard('engineer-prc-2001-501-2', 501), prcCard('engineer-prc-2001-502-2', 502))));
  db.close();
  const ab = (...a: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', 'review-status', 'rows-backend#2001', '1', 'posted', '--url', 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r9901', ...a], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' }, encoding: 'utf8' });
  const refused = ab();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /--card/);
  const ok = ab('--card', 'engineer-prc-2001-502-2');
  assert.equal(ok.status, 0, ok.stderr);
  const b = JSON.parse((new DatabaseSync(dbPath).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  assert.equal(b.decisions[0].post_comments[0].status, undefined);
  assert.equal(b.decisions[1].post_comments[0].status, 'posted');
  assert.equal(b.decisions[1].post_comments[0].posted_comment_id, '9901');
});

test('a prc reply needs only its body: a finding with no path or line still posts as a reply in its thread', async () => {
  const g = replyGh();
  const card = prcCard('engineer-prc-2001-501-2', 501);
  const { path: _p, line: _l, ...bare } = card.post_comments[0]; card.post_comments[0] = bare as typeof card.post_comments[0];
  const e = setup(prcBoard(card), { gh: g });
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  assert.equal(g.posts().length, 1);
  assert.ok(g.posts()[0].args.includes('repos/ROWSHR/rows-backend/pulls/2001/comments/501/replies'));
  assert.equal(finding(e, 'engineer-prc-2001-501-2').status, 'posted');
});

test('an identical reply already in that thread is adopted; the same text as a top-level comment is not', async () => {
  const mine = { user: { login: 'eric-gh' }, body: 'This is intended, see the plan (501).', html_url: 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r88' };
  const adopted = replyGh(); adopted.state.existing = [{ ...mine, id: 88, in_reply_to_id: 501 }];
  const a = setup(prcBoard(prcCard('engineer-prc-2001-501-2', 501)), { gh: adopted });
  await a.app.autoPost.sweep(); await a.app.autoPost.idle();
  assert.equal(adopted.posts().length, 0);
  assert.equal(finding(a, 'engineer-prc-2001-501-2').posted_comment_id, '88');
  const stray = replyGh(); stray.state.existing = [{ ...mine, id: 89, in_reply_to_id: null, path: PATH }];
  const b = setup(prcBoard(prcCard('engineer-prc-2001-501-2', 501)), { gh: stray });
  await b.app.autoPost.sweep(); await b.app.autoPost.idle();
  assert.equal(stray.posts().length, 1);
});

// rows-backend#2027 (Dec 14 2026 2:36 PM ET): every card on a PR has a finding #1. His Post on one card's #1 was posted as an older card's still-open #1
// (the key was the PR and the number), so the older card's reply was "adopted" and his own thread got nothing.
test('a Post on finding #1 of one card posts that card\'s reply in its own thread, never another card\'s open finding #1', async () => {
  const g = replyGh();
  const older = prcCard('engineer-prc-2001-501-2', 501, { auto_post: undefined, answered: { at: '2026-12-10T16:44:15.382Z', action: 'post' } });
  const mine = prcCard('engineer-prc-2001-502-2', 502, { answered: undefined, auto_post: undefined });
  const e = setup(prcBoard(older, mine), { gh: g });
  const at = '2026-12-14T19:36:11.731Z';
  const r = await e.tap({ event: 'review.answer', decision_id: 'engineer-prc-2001-502-2:1', card_id: 'engineer-prc-2001-502-2', repo: 'rows-backend', pr: 2001, comment_id: '1', finding: 1, action: 'post', answered_at: at });
  assert.equal(r.status, 200);
  assert.deepEqual(g.posts().map((p) => [p.args[3], JSON.parse(p.input!).body]), [['repos/ROWSHR/rows-backend/pulls/2001/comments/502/replies', 'This is intended, see the plan (502).']]);
  assert.equal(finding(e, 'engineer-prc-2001-502-2').status, 'posted');
  assert.equal(finding(e, 'engineer-prc-2001-501-2').status, undefined);
  const keys = (e.db.prepare('SELECT card_id FROM message_approvals').all() as { card_id: string }[]).map((a) => a.card_id);
  assert.deepEqual(keys, [`review:rows-backend#2001:engineer-prc-2001-502-2:1:${at}`]);
});

test('a recorded tap the board lost is put back by the sweep: it posts once in its own thread and never again', async () => {
  const id = 'engineer-prc-2027-blk-resolved-unfixed-d34fa34', at = '2026-12-14T19:36:11.731Z';
  const card = { ...prcCard(id, 4730441461), group: '#2027', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2027' };
  card.post_comments = [{ ...card.post_comments[0], url: 'https://github.com/ROWSHR/rows-backend/pull/2027#discussion_r4730441461', body: 'This is intended, see the plan.', answered: undefined, auto_post: undefined } as any];
  const g = replyGh();
  const e = setup({ ...prcBoard(card), asks: [{ id: `${id}:1:post:${at}`, at, item_key: `decision:${id}`, label: card.title, kind: 'review', text: 'Finding #1: Post', ref: `${id}:1` }] }, { gh: g });
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  assert.deepEqual(g.posts().map((p) => [p.args[3], JSON.parse(p.input!).body]), [['repos/ROWSHR/rows-backend/pulls/2027/comments/4730441461/replies', 'This is intended, see the plan.']]);
  const f = finding(e, id);
  assert.deepEqual([f.status, f.answered.at], ['posted', at]);
  const b = e.stored(); b.decisions[0].post_comments[0] = { ...card.post_comments[0] }; // a re-raise wiped the row
  e.db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b));
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  assert.equal(g.posts().length, 1);
});

// rows-backend#2360 (Dec 14 2026 2:55 PM ET): a reply to comment 501, a later comment of a thread whose root is 500, comes back in_reply_to 500 (GitHub always
// threads under the root). The board called that misplaced, did not mark it posted, and a retry would have posted it twice.
test('a reply to a later comment of a thread lands under the thread root: it is marked posted, and a retry adopts it instead of posting again', async () => {
  const g = replyGh({ under: () => 500 });
  g.state.existing = [{ id: 501, in_reply_to_id: 500, user: { login: 'zedatrix' }, body: 'question' }, { id: 500, user: { login: 'zedatrix' }, body: 'root' }];
  const e = setup(prcBoard(prcCard('engineer-prc-2001-501-2', 501)), { gh: g });
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  assert.equal(g.posts().length, 1);
  assert.equal(finding(e, 'engineer-prc-2001-501-2').status, 'posted');
  const again = replyGh(); again.state.existing = [...g.state.existing, { id: 9, in_reply_to_id: 500, user: { login: 'eric-gh' }, body: 'This is intended, see the plan (501).', html_url: 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r9' }];
  const f = setup(prcBoard(prcCard('engineer-prc-2001-501-2', 501)), { gh: again });
  await f.app.autoPost.sweep(); await f.app.autoPost.idle();
  assert.equal(again.posts().length, 0);
  assert.equal(finding(f, 'engineer-prc-2001-501-2').posted_comment_id, '9');
});


// rows-backend#2027 (Dec 11 2026 2:36 AM ET): his five Posts in 9 seconds hit the PR-and-number key bug. 497 posted 467's text into 467's thread (r4884625986) and was
// marked posted, 505 adopted that reply, 449 and 484 were skipped as in flight with no state, and 467 was never marked. REPLAY_TAPS replays the four lost taps
// (and marks 467 with its own reply): each posts once in its own thread with his approved text, and a later sweep posts nothing.
test('the Dec 11 #2027 taps replay: dropped and wrongly marked rows post once in their own threads, the misplaced reply is adopted by its own card, and the bad approvals are superseded', async () => {
  const PR = 'https://github.com/ROWSHR/rows-backend/pull/2027';
  const WRONG = '4884625986';
  const taps: [string, number, string][] = [
    ['engineer-prc-2027-4846073467-r2', 4846073467, '2026-12-11T07:36:31.958Z'],
    ['engineer-prc-2027-4846073497-r2', 4846073497, '2026-12-11T07:36:34.275Z'],
    ['engineer-prc-2027-4846073449-r2', 4846073449, '2026-12-11T07:36:36.075Z'],
    ['engineer-prc-2027-4846073505-r3', 4846073505, '2026-12-11T07:36:38.487Z'],
    ['engineer-prc-2027-4846073484-r2', 4846073484, '2026-12-11T07:36:40.753Z'],
  ];
  const wrongly = new Set([4846073497, 4846073505]);
  const cards = taps.map(([id, comment, at]) => {
    const d = { ...prcCard(id, comment), group: '#2027', card_ref: PR };
    d.post_comments = [{ ...d.post_comments[0], url: `${PR}#discussion_r${comment}`, body: `Reply for ${comment}.`, answered: { at, action: 'post' },
      auto_post: wrongly.has(comment) ? { state: 'posted', at, attempt: 1, for: at } : undefined,
      ...(wrongly.has(comment) ? { status: 'posted', posted_url: `${PR}#discussion_r${WRONG}`, posted_comment_id: WRONG } : {}) } as any];
    return d;
  });
  const g = replyGh();
  g.state.existing = [
    ...taps.map(([, comment]) => ({ id: comment, user: { login: 'alexmglover' }, body: 'root' })),
    { id: Number(WRONG), in_reply_to_id: 4846073467, user: { login: 'eric-gh' }, body: 'Reply for 4846073467.', html_url: `${PR}#discussion_r${WRONG}` },
  ];
  const asks = taps.map(([id, , at]) => ({ id: `${id}:1:post:${at}`, at, item_key: `decision:${id}`, label: 'x', kind: 'review', text: 'Finding #1: Post', ref: `${id}:1` }));
  const e = setup({ ...prcBoard(...cards), asks }, { gh: g });
  const bad = (id: string) => e.db.prepare("INSERT INTO message_approvals (card_id, destination, content_sha256, text, approved_at, status, attempts, delivered_url, delivered_at) VALUES (?, 'github:rows-backend#2027', 'x', 'Reply for 4846073467.', ?, 'delivered', 1, ?, ?)")
    .run(`review:rows-backend#2027:${id}:1:2026-12-11T07:36:31.958Z`, taps[0][2], `${PR}#discussion_r${WRONG}`, taps[0][2]);
  bad('engineer-prc-2027-4846073497-r2'); bad('engineer-prc-2027-4846073505-r3');
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  const sent = g.posts().map((p) => [p.args[3].replace('repos/ROWSHR/rows-backend/pulls/2027/comments/', ''), JSON.parse(p.input!).body]).sort();
  assert.deepEqual(sent, [4846073449, 4846073484, 4846073497, 4846073505].map((c) => [`${c}/replies`, `Reply for ${c}.`]));
  const f = (id: string) => finding(e, id);
  assert.deepEqual([f(taps[0][0]).status, f(taps[0][0]).posted_comment_id], ['posted', WRONG]);
  const ids = taps.slice(1).map(([id]) => f(id));
  for (const x of ids) assert.equal(x.status, 'posted');
  assert.equal(new Set(ids.map((x) => x.posted_comment_id)).size, 4);
  assert.ok(!ids.some((x) => x.posted_comment_id === WRONG));
  const st = (k: string) => (e.db.prepare('SELECT status FROM message_approvals WHERE card_id = ?').get(k) as { status: string }).status;
  assert.equal(st('review:rows-backend#2027:engineer-prc-2027-4846073497-r2:1:2026-12-11T07:36:31.958Z'), 'superseded');
  assert.equal(st('review:rows-backend#2027:engineer-prc-2027-4846073505-r3:1:2026-12-11T07:36:31.958Z'), 'superseded');
  for (const [id, , at] of taps.slice(1)) assert.equal(st(`review:rows-backend#2027:${id}:1:${at}`), 'delivered');
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  assert.equal(g.posts().length, 4);
});

// rows-backend#2027 (Dec 11 2026): a Post that landed while a post of that comment was running was skipped as in flight and kept no state, so nothing ever
// posted it. It is queued now: once the running post ends without handling his newer answer, the row is queued for the sweep.
test('a Post tapped while that comment is posting is queued after it, never dropped', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const g = replyGh();
  const inner = g.gh;
  let n = 0;
  const gh: GhRunner = async (args, input) => {
    if (args.includes('POST') && ++n === 1) { g.calls.push({ args, input }); await gate; throw new GhApiError('HTTP 422: Validation Failed (pull_request_review_thread.line must be part of the diff)', 422); }
    return inner(args, input);
  };
  const id = 'engineer-prc-2001-501-2';
  const e = setup(prcBoard(prcCard(id, 501, { answered: undefined, auto_post: undefined })), { gh: { ...g, gh } });
  const tap = (at: string) => ({ event: 'review.answer', decision_id: `${id}:1`, card_id: id, repo: 'rows-backend', pr: 2001, comment_id: '1', finding: 1, action: 'post', answered_at: at });
  const T1 = '2026-12-14T10:00:00.000Z', T2 = '2026-12-14T10:00:05.000Z';
  await e.send(tap(T1));
  for (let i = 0; i < 200 && n === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(n, 1, 'the first post is running');
  await e.send(tap(T2));
  release();
  await e.app.autoPost.idle();
  const queued = finding(e, id);
  assert.deepEqual([queued.answered.at, queued.auto_post.state], [T2, 'posting']);
  await e.app.autoPost.sweep(); await e.app.autoPost.idle();
  assert.equal(g.posts().length, 2);
  assert.equal(finding(e, id).status, 'posted');
  const keys = (e.db.prepare('SELECT card_id FROM message_approvals ORDER BY id').all() as { card_id: string }[]).map((a) => a.card_id);
  assert.deepEqual(keys, [`review:rows-backend#2001:${id}:1:${T1}`, `review:rows-backend#2001:${id}:1:${T2}`]);
});
