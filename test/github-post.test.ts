import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { makeRunAb } from '../src/ui-routes.ts';
import { approveMessage } from '../src/message-approval.ts';
import { GhApiError } from '../src/gh.ts';
import type { GhRunner } from '../src/review-auto-post.ts';
import { spawnSync } from 'node:child_process';
import { abEnv, env } from './helpers.ts';

// Synthetic fixtures only: gh and the bot webhook are mocks. Nothing here reaches GitHub.
type Json = Record<string, any>;
const HOOK = { url: 'https://hooks.example.test/qa', auth: 'Bearer test' };
const BOT_TEXT = 'The status comment was written for the old flow.';
const EDITED = 'Eric rewrote this: please keep the status comment.';
let tick = Date.now();
const nextAt = () => new Date((tick += 1000)).toISOString();

function mockGh(o: { fail?: (args: string[]) => Error | null; existing?: Json[]; respond?: (args: string[]) => string | undefined } = {}) {
  const calls: { args: string[]; input?: string }[] = [];
  const comments: Json[] = o.existing ?? [];
  const gh: GhRunner = async (args, input) => {
    calls.push({ args, input });
    const f = o.fail?.(args);
    if (f) throw f;
    const said = o.respond?.(args);
    if (said !== undefined) return said;
    if (args[0] === 'api' && args[1] === 'user') return 'eric-login\n';
    if (args.includes('--slurp')) return JSON.stringify([comments]);
    if (args.includes('POST')) {
      await new Promise((r) => setTimeout(r, 20));
      const n = comments.length + 1;
      const body = JSON.parse(input!).body;
      const reply = /comments\/(\d+)\/replies/.exec(args.join(' '))?.[1];
      comments.push({ id: 9000 + n, html_url: `https://github.example.test/c/${9000 + n}`, user: { login: 'eric-login' }, body, ...(reply ? { in_reply_to_id: Number(reply) } : {}) });
      return JSON.stringify(comments[comments.length - 1]);
    }
    throw new Error(`unexpected gh call ${args.join(' ')}`);
  };
  return { gh, calls, comments, posts: () => calls.filter((c) => c.args.includes('POST')) };
}

const card = (extra: Json = {}) => ({
  id: 'qa-1917-status-comment', title: 'Status comment on #1917', raised_by: 'QA', group: 'pr:rows-backend/1917', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1917',
  question: 'Post this on #1917?', what_happens_after: 'The board posts it.', created_at: '2026-11-26T10:00:00.000Z',
  options: [{ id: 'post', label: 'Post as written', post_text: BOT_TEXT }, { id: 'edit', label: 'Edit, then post' }, { id: 'skip', label: "Don't post" }],
  ...extra,
});

function setup(o: { gh?: ReturnType<typeof mockGh>; card?: Json; details?: Json; runAb?: (real: RunAb) => RunAb } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'github-post-'));
  const dbPath = join(dir, 'board.db');
  const e = env();
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [o.card ?? card()], ...(o.details ? { details: o.details } : {}) }));
  const g = o.gh ?? mockGh();
  const bot: Json[] = [];
  const runAb = o.runAb ? { runAb: o.runAb(makeRunAb(dbPath)), abRetryDelaysMs: [5, 5] } : {};
  const app = createApp(db, e.clock, { ui: { dbPath, webhook: HOOK, fetchImpl: async (_u, init) => (bot.push(JSON.parse(init.body)), { ok: true, status: 200 }), githubSend: { gh: g.gh, quickRetry: false }, ...runAb } });
  const stored = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const send = (body: Json) => app.request('/__ab/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'decision.answered', decision_id: 'qa-1917-status-comment', answered_at: nextAt(), ...body }) });
  const tap = (text: string | null = EDITED) => send({ answer: 'send', answer_label: 'Post to GitHub', action: 'send', ...(text !== null ? { text } : {}) });
  // Make a queued reply due now (its backoff is up), as the 60 s sweep would find it later.
  const due = () => { const b = stored(); const h = b.decisions[0].post_hold; if (h) h.next_at = '2000-01-01T00:00:00.000Z'; db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b)); };
  const sweep = async () => { due(); return app.githubSend.sweep(); };
  const notices = () => (db.prepare('SELECT text FROM activity_log').all() as { text: string }[]).map((n) => n.text);
  const sendRaw = (body: Json) => app.request('/__ab/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const write = (b: Json) => db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b));
  return { g, bot, tap, send, sendRaw, write, dbPath, db, advance: e.advance, cardNow: () => stored().decisions[0], stored, sweep, sweepNotDue: () => app.githubSend.sweep(), notices };
}
type RunAb = (args: string[], stdin?: string) => Promise<{ code: number | null; timedOut?: boolean }>;

test('Post sends exactly the edited text once as a PR comment, records it on the card, closes it, and wakes nobody', async () => {
  const e = setup();
  const r = await e.tap();
  assert.equal(r.status, 200);
  const posts = e.g.posts();
  assert.equal(posts.length, 1);
  assert.ok(posts[0].args.includes('repos/ROWSHR/rows-backend/issues/1917/comments'));
  assert.deepEqual(JSON.parse(posts[0].input!), { body: EDITED });
  const c = e.cardNow();
  assert.equal(c.posted.via, 'board');
  assert.equal(c.posted.text, EDITED);
  assert.match(c.posted.url, /github\.example\.test/);
  assert.equal(c.send_error, undefined);
  assert.equal(c.answer?.answer_label, 'Post to GitHub');
  assert.ok(e.stored().asks.some((a: Json) => /Post to GitHub|Eric rewrote/.test(a.text ?? '')), 'the ask is recorded');
  assert.equal(e.bot.length, 0, 'no bot is woken');
});

test('a reply in a review thread posts to the replies endpoint', async () => {
  const e = setup({ card: card({ answers_comment: { repo: 'rows-backend', pr: 1917, url: 'https://github.com/ROWSHR/rows-backend/pull/1917#discussion_r5551', author: 'bugbot', body: 'Looks off' } }) });
  assert.equal((await e.tap()).status, 200);
  assert.ok(e.g.posts()[0].args.includes('repos/ROWSHR/rows-backend/pulls/1917/comments/5551/replies'));
  assert.equal(e.bot.length, 0);
});

test('a Post with no text posts the draft; a top-level post_text card is the same flow', async () => {
  const e = setup({ card: card({ options: [{ id: 'post', label: 'Post' }, { id: 'skip', label: "Don't post" }], post_text: BOT_TEXT }) });
  assert.equal((await e.tap(null)).status, 200);
  assert.equal(JSON.parse(e.g.posts()[0].input!).body, BOT_TEXT);
});

test('a second tap does not repost; a concurrent double tap posts once', async () => {
  const e = setup();
  const [a, b] = await Promise.all([e.tap(), e.tap()]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal((await e.tap()).status, 200);
  assert.equal(e.g.posts().length, 1);
  assert.equal(e.bot.length, 0);
});

test('an identical comment already on GitHub is adopted instead of posted again', async () => {
  const g = mockGh({ existing: [{ id: 41, html_url: 'https://github.example.test/c/41', user: { login: 'eric-login' }, body: EDITED }] });
  const e = setup({ gh: g });
  assert.equal((await e.tap()).status, 200);
  assert.equal(g.posts().length, 0);
  assert.equal(e.cardNow().posted.id, '41');
});

// Post is Eric's approval (Eric, Dec 10 2026 12:08 PM ET): after it, a GitHub error never comes back to him as a card, banner or 422.
test('tap with GitHub down: the card leaves his list at once, the reply is queued, and the sweep posts it once GitHub answers', async () => {
  let down = true;
  const g = mockGh({ fail: (args) => (down && args.includes('POST') ? new GhApiError('HTTP 503 Service Unavailable', 503) : null) });
  const e = setup({ gh: g });
  const r = await e.tap();
  assert.equal(r.status, 200, 'never refused back to him');
  const c = e.cardNow();
  assert.equal(c.answer?.answer_label, 'Post to GitHub', 'his Post is recorded, so the card is off his list');
  assert.equal(c.send_error, undefined, 'no error on the card');
  assert.equal(c.post_hold.reason, 'retry');
  assert.equal(c.post_hold.text, EDITED);
  assert.equal(c.post_hold.attempt, 1);
  assert.ok(Date.parse(c.post_hold.next_at) > 0);
  assert.equal(e.bot.length, 0);
  assert.deepEqual(e.notices(), []);
  down = false;
  assert.equal(await e.sweep(), 1);
  assert.equal(e.cardNow().posted.text, EDITED);
  assert.equal(e.cardNow().post_hold, undefined);
  assert.equal(g.comments.length, 1);
});

test('a long outage stays queued: every sweep backs off further, nothing is shown, nobody is woken', async () => {
  const g = mockGh({ fail: (args) => (args.includes('POST') ? new Error('dial tcp 140.82.112.6:443: i/o timeout') : null) });
  const e = setup({ gh: g });
  assert.equal((await e.tap()).status, 200);
  for (let i = 0; i < 6; i++) await e.sweep();
  const c = e.cardNow();
  assert.equal(c.post_hold.reason, 'retry');
  assert.equal(c.post_hold.attempt, 7);
  assert.equal(c.posted, undefined);
  assert.equal(c.send_error, undefined);
  assert.equal(e.bot.length, 0);
  assert.deepEqual(e.notices(), []);
  assert.equal(g.posts().length, 7);
  // Not due yet: a sweep before next_at leaves it alone.
  await e.sweepNotDue();
  assert.equal(g.posts().length, 7);
});

test('a POST that landed despite a timeout is adopted on the retry, never posted twice', async () => {
  let first = true;
  const g = mockGh({ fail: (args) => (args.includes('POST') && first ? ((first = false), g.comments.push({ id: 9100, html_url: 'https://github.example.test/c/9100', user: { login: 'eric-login' }, body: EDITED }), new Error('i/o timeout')) : null) });
  const e = setup({ gh: g });
  await e.tap();
  assert.equal(e.cardNow().post_hold.reason, 'retry');
  await e.sweep();
  assert.equal(g.posts().length, 1, 'one POST only');
  assert.equal(e.cardNow().posted.id, '9100');
  await e.sweep();
  assert.equal(g.posts().length, 1);
});

test('a 422 goes back to the bot that wrote the card once; Eric sees no card, error or notice', async () => {
  const g = mockGh({ fail: (args) => (args.includes('POST') ? new GhApiError('gh: Unprocessable Entity (HTTP 422) {"message":"Validation Failed"}', 422) : null) });
  const e = setup({ gh: g });
  assert.equal((await e.tap()).status, 200);
  const c = e.cardNow();
  assert.equal(c.answer?.answer_label, 'Post to GitHub');
  assert.equal(c.send_error, undefined);
  assert.equal(c.post_hold.reason, 'returned');
  assert.equal(e.bot.length, 1);
  assert.equal(e.bot[0].decision_id, 'qa-1917-status-comment');
  assert.match(e.bot[0].post_failed.detail, /422|Validation/);
  await e.sweep();
  await e.sweep();
  assert.equal(g.posts().length, 1, 'a handed-back reply is not retried');
  assert.equal(e.bot.length, 1, 'handed back once');
  assert.deepEqual(e.notices().filter((n) => /GitHub|post/i.test(n)), [], 'no notice about the post (the test env has no wake link, which has its own notice)');
});

test('an auth failure stays queued and leaves one notice, however many retries fail', async () => {
  let down = true;
  const g = mockGh({ fail: (args) => (down && args.includes('POST') ? new GhApiError('HTTP 401 Bad credentials', 401) : null) });
  const e = setup({ gh: g });
  assert.equal((await e.tap()).status, 200);
  await e.sweep();
  await e.sweep();
  assert.equal(e.cardNow().post_hold.reason, 'retry');
  assert.equal(e.notices().length, 1);
  assert.match(e.notices()[0], /^GitHub sign-in needed:/);
  assert.equal(e.bot.length, 0);
  down = false;
  await e.sweep();
  assert.equal(e.cardNow().posted.via, 'board');
});

test("Don't post is saved on the card and wakes nobody", async () => {
  const e = setup();
  const r = await e.send({ answer: 'decline', answer_label: "Don't post", action: 'decline' });
  assert.equal(r.status, 200);
  assert.equal(e.g.calls.length, 0);
  assert.equal(e.bot.length, 0);
  assert.equal(e.cardNow().answer?.action, 'decline');
});

test('an old-style option answer on such a card still goes to the bot', async () => {
  const e = setup();
  assert.equal((await e.send({ answer: 'skip', answer_label: "Don't post" })).status, 200);
  assert.equal(e.g.calls.length, 0);
  assert.equal(e.bot.length, 1);
});

test('ab raise accepts a GitHub comment card with just a post option, and still accepts the old Post / Edit / Don\'t post card', () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'github-raise-')), 'board.db');
  open(dbPath).close();
  const raise = (id: string, options: Json[], outcomes: Json[], reply = true) => spawnSync(process.execPath, ['bin/ab.mjs', 'raise', '--bot', 'QA', JSON.stringify({
    id, priority: 'low', title: 'Status comment', context: 'QA drafted a status comment for the PR and wants Eric to post it.', question: 'Post this comment on #9?',
    what_happens_after: 'The board posts it on GitHub.', options, post_text: 'Hello there.', group: 'rows-backend#9', tier: 'quick', estimate: '1 min',
    glance: { ticket: { id: 'ROWS-1', summary: 'Status comment for the PR' }, asking: 'Post it?', outcomes }, card_ref: 'https://github.com/ROWSHR/rows-backend/pull/9',
    ...(reply ? { answers_comment: { repo: 'rows-backend', pr: 9, url: 'https://github.com/ROWSHR/rows-backend/pull/9#issuecomment-1', author: 'x', body: 'y' } } : {}),
  })], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' }, encoding: 'utf8' });
  const happens = (id: string) => ({ id, happens: 'The board posts the text you leave in the field.' });
  assert.equal(raise('qa-9-new', [{ id: 'post', label: 'Post', post_text: 'Hello there.' }], [happens('post')]).status, 0);
  const old = raise('qa-9-old', [{ id: 'post', label: 'Post as written', post_text: 'Hello there.' }, { id: 'edit', label: 'Edit, then post' }, { id: 'skip', label: "Don't post" }], [happens('post'), happens('edit'), happens('skip')], false); assert.equal(old.status, 0, old.stderr);
});

test("gh's 'unexpected end of JSON input' (engineer-prc-2374, Dec 10 2026 12:14 PM ET) is transient: queued, retried, never shown", async () => {
  let bad = true;
  const g = mockGh();
  const inner = g.gh;
  const gh: GhRunner = async (args, input) => { if (bad && args.includes('POST')) { bad = false; return ''; } return inner(args, input); };
  const e = setup({ gh: { ...g, gh } });
  assert.equal((await e.tap()).status, 200);
  assert.equal(e.cardNow().post_hold.reason, 'retry');
  assert.equal(e.cardNow().send_error, undefined);
  assert.equal(e.bot.length, 0);
  await e.sweep();
  assert.equal(e.cardNow().posted.via, 'board');
});

// A thread question with post_text (Engineer's ab reply --question on a PR comment item) posts through the same path as a card
// (prc:rows-backend/2365:4865303493, Dec 10 2026 4:35 PM ET: his Post was only forwarded as a message and never posted).
const QKEY = 'prc:rows-backend/1917:5551';
const QTEXT = 'Post the pushback on the bot comment?';
const PUSHBACK = 'This is intended: the checks only judge the first clock-in and the last clock-out.';
const question = (extra: Json = {}) => ({
  id: 'post-the-pushback-q1', text: QTEXT, context: 'No code change.', post_text: PUSHBACK,
  answers_comment: { author: 'bugbot', pr: 1917, url: 'https://github.com/ROWSHR/rows-backend/pull/1917#discussion_r5551', body: 'Looks off' },
  options: [{ id: 'o1', label: 'Post' }, { id: 'o2', label: 'Fix it instead' }], ...extra,
});
function setupQ(o: { gh?: ReturnType<typeof mockGh>; q?: Json } = {}) {
  const e = setup({ gh: o.gh, details: { [QKEY]: { thread: [{ at: '2026-12-10T21:29:58.709Z', from: 'bot', bot: 'Engineer', text: 'Bugbot is wrong here.', question: o.q ?? question() }] } } });
  let n = 0;
  const answer = (words: string) => e.sendRaw({ event: 'item.message', message_id: `00000000-0000-4000-8000-00000000000${++n}`, item_id: QKEY, item_section: 'item', item_title: 'rows-backend/1917:5551', text: `Answer to "${QTEXT}": ${words}`, sent_at: nextAt(), to_bot: 'Engineer' });
  const qNow = () => e.stored().details[QKEY].thread[0].question;
  return { ...e, answer, qNow };
}

test('Post on a thread question with post_text posts it once as a reply in the review thread, marks the question posted, and wakes nobody', async () => {
  const e = setupQ();
  assert.equal((await e.answer('Post')).status, 200);
  const posts = e.g.posts();
  assert.equal(posts.length, 1);
  assert.ok(posts[0].args.includes('repos/ROWSHR/rows-backend/pulls/1917/comments/5551/replies'));
  assert.deepEqual(JSON.parse(posts[0].input!), { body: PUSHBACK });
  assert.equal(e.qNow().posted.via, 'board');
  assert.equal(e.qNow().posted.text, PUSHBACK);
  assert.equal(e.qNow().posted.by, 'Engineer');
  assert.ok(e.stored().asks.some((a: Json) => a.reply_to === 'post-the-pushback-q1' && a.text === 'Post'), 'his answer is recorded on the question');
  assert.equal(e.bot.length, 0, 'no bot is woken');
  assert.equal((await e.answer('Post')).status, 200);
  assert.equal(e.g.posts().length, 1, 'a second Post does not repost');
});

test('any other answer on such a question goes to the bot and posts nothing', async () => {
  const e = setupQ();
  assert.equal((await e.answer('Fix it instead')).status, 200);
  assert.equal(e.g.calls.length, 0);
  assert.equal(e.bot.length, 1);
});

test('a question with no post_text is a plain message to the bot', async () => {
  const e = setupQ({ q: question({ post_text: undefined }) });
  assert.equal((await e.answer('Post')).status, 200);
  assert.equal(e.g.calls.length, 0);
  assert.equal(e.bot.length, 1);
});

test('a question Post with GitHub down is queued on the question and the sweep posts it; an identical reply already there is adopted', async () => {
  let down = true;
  const g = mockGh({ fail: (args) => (down && args.includes('POST') ? new GhApiError('HTTP 503 Service Unavailable', 503) : null) });
  const e = setupQ({ gh: g });
  assert.equal((await e.answer('Post')).status, 200);
  assert.equal(e.qNow().post_hold.reason, 'retry');
  assert.equal(e.bot.length, 0);
  const b = e.stored(); b.details[QKEY].thread[0].question.post_hold.next_at = '2000-01-01T00:00:00.000Z';
  e.write(b);
  down = false;
  assert.equal(await e.sweepNotDue(), 1);
  assert.equal(e.qNow().posted.via, 'board');
  assert.equal(e.qNow().post_hold, undefined);

  const g2 = mockGh({ existing: [{ id: 77, html_url: 'https://github.example.test/c/77', user: { login: 'eric-login' }, body: PUSHBACK, in_reply_to_id: 5551 }] });
  const e2 = setupQ({ gh: g2 });
  assert.equal((await e2.answer('Post')).status, 200);
  assert.equal(g2.posts().length, 0);
  assert.equal(e2.qNow().posted.id, '77');
});

test('a question reply that claims a fix waits for its commit, and ab fix-sha takes the question id', async () => {
  const e = setupQ({ q: question({ post_text: 'Fixed in {commit}.' }) });
  assert.equal((await e.answer('Post')).status, 200);
  assert.equal(e.g.posts().length, 0);
  assert.equal(e.qNow().post_hold.reason, 'needs_sha');
  const r = spawnSync(process.execPath, ['bin/ab.mjs', 'fix-sha', 'post-the-pushback-q1', 'abc1234'], { env: { ...abEnv(), AGENT_BOARD_DB: e.dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(e.qNow().fix_sha, 'abc1234');
});

test('message approval is per exact text: a queued reply whose text changed after his Post is never posted; it goes back to the bot to re-raise', async () => {
  let down = true;
  const g = mockGh({ fail: (args) => (down && args.includes('POST') ? new GhApiError('HTTP 502 Bad gateway', 502) : null) });
  const e = setup({ gh: g });
  assert.equal((await e.tap()).status, 200);
  assert.equal(e.cardNow().post_hold.text, EDITED);
  const b = e.stored();
  b.decisions[0].post_hold.text = `${EDITED} (rewritten by a bot after approval)`;
  e.write(b);
  down = false;
  await e.sweep();
  assert.equal(g.posts().filter((p) => String(p.input).includes('rewritten')).length, 0, 'the changed text is never posted');
  assert.equal(e.cardNow().post_hold.reason, 'returned');
  assert.equal(e.cardNow().posted, undefined);
});

// A single-reply card shaped like engineer-prc-2446-4907238272: one reply in a Cursor review thread, its text says "review", no post_comments.
const REPLY = 'This is on purpose. The ticket names the company that pays hourly.';
const TAP_AT = '2026-12-14T19:01:04.738Z';
const replyCard = (extra: Json = {}) => ({
  id: 'engineer-prc-2446-4907238272', title: 'Security: hourly refusal names a company out of scope', raised_by: 'Engineer', group: '#2446', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2446',
  context: "**Cursor's security review said:** names the company.", question: 'Keep naming the company?', what_happens_after: 'The reply posts.',
  options: [{ id: 'keep', label: 'Keep the name, reply', post_text: REPLY }, { id: 'hide', label: 'Hide it when out of scope' }, { id: 'hold', label: 'Hold, no reply' }],
  answers_comment: { author: 'cursor', pr: 2446, repo: 'ROWSHR/rows-backend', url: 'https://github.com/ROWSHR/rows-backend/pull/2446#discussion_r4907238272', body: 'Security finding' },
  created_at: '2026-12-14T00:56:43.325Z', updated_at: '2026-12-14T08:53:33.055Z',
  ...extra,
});
const reviewAnswer = (action: 'post' | 'skip', extra: Json = {}) => ({ event: 'review.answer', decision_id: 'engineer-prc-2446-4907238272:1', card_id: 'engineer-prc-2446-4907238272', repo: 'rows-backend', pr: 2446, comment_id: '1', finding: 1, action, answered_at: nextAt(), ...extra });
const tapAsk = (id: string, text = 'Finding #1: Post', at = TAP_AT) => ({ id: id + ':1:post:' + at, at, item_key: 'decision:' + id, label: 'x', kind: 'review', text, ref: id + ':1' });
const approvals = (dbPath: string, id: string) => open(dbPath).prepare('SELECT approved_at, status, text FROM message_approvals WHERE card_id = ?').all(id) as { approved_at: string; status: string; text: string }[];

test('a Post tapped as a review finding on a single-reply card posts the reply in its thread once, records it, and wakes nobody', async () => {
  const e = setup({ card: replyCard() });
  assert.equal((await e.sendRaw(reviewAnswer('post'))).status, 200);
  assert.equal(e.g.posts().length, 1);
  assert.ok(e.g.posts()[0].args.includes('repos/ROWSHR/rows-backend/pulls/2446/comments/4907238272/replies'));
  assert.deepEqual(JSON.parse(e.g.posts()[0].input!), { body: REPLY });
  assert.equal(e.cardNow().posted.via, 'board');
  assert.equal(e.bot.length, 0, 'forwarded to nobody');
  assert.equal((await e.sendRaw(reviewAnswer('post'))).status, 200);
  assert.equal(e.g.posts().length, 1, 'a second tap does not repost');
});

test('a prc card with no answers_comment, approved before the fix, posts into its thread under the approval it already has (Dec 30 2026)', async () => {
  const e = setup({ card: replyCard({ answers_comment: undefined, group: '#2446' }), gh: mockGh({ existing: [{ id: 4907238272, user: { login: 'cursor' }, body: 'Security finding' }] }) });
  approveMessage(open(e.dbPath), { cardId: 'engineer-prc-2446-4907238272', destination: 'github', text: REPLY, at: '2026-12-30T20:00:00.000Z' });
  assert.equal((await e.sendRaw(reviewAnswer('post'))).status, 200);
  assert.equal(e.g.posts().length, 1);
  assert.ok(e.g.posts()[0].args.includes('repos/ROWSHR/rows-backend/pulls/2446/comments/4907238272/replies'), e.g.posts()[0].args.join(' '));
  assert.ok(!e.g.posts().some((p) => p.args.some((a) => a.includes('/issues/'))), 'nothing top-level');
  assert.deepEqual(approvals(e.dbPath, 'engineer-prc-2446-4907238272').map((a) => [a.approved_at, a.status]), [['2026-12-30T20:00:00.000Z', 'delivered']]);
});

test("a Don't post tapped as a review finding on a single-reply card posts nothing and wakes nobody", async () => {
  const e = setup({ card: replyCard() });
  assert.equal((await e.sendRaw(reviewAnswer('skip'))).status, 200);
  assert.equal(e.g.calls.length, 0);
  assert.equal(e.bot.length, 0);
});

test('a review.answer Post on a card with post_comments is still the review path, not this poster', async () => {
  const e = setup({ card: replyCard({ options: [], answers_comment: undefined, post_comments: [{ n: 1, label: '#1', path: 'a.php', line: 1, body: 'x' }] }) });
  await e.sendRaw(reviewAnswer('post'));
  assert.equal(e.g.posts().length, 0);
});

test('the sweep posts a recorded Post tap that never posted, approved as of the tap, exactly once', async () => {
  const e = setup({ card: replyCard() });
  e.write({ ...e.stored(), asks: [tapAsk('engineer-prc-2446-4907238272')] });
  assert.equal(await e.sweepNotDue(), 1);
  assert.equal(e.g.posts().length, 1);
  assert.deepEqual(JSON.parse(e.g.posts()[0].input!), { body: REPLY });
  assert.ok(e.g.posts()[0].args.includes('repos/ROWSHR/rows-backend/pulls/2446/comments/4907238272/replies'));
  assert.equal(e.cardNow().posted.via, 'board');
  assert.deepEqual(approvals(e.dbPath, 'engineer-prc-2446-4907238272').map((a) => [a.approved_at, a.status]), [[TAP_AT, 'delivered']]);
  assert.equal(e.bot.length, 0);
  await e.sweepNotDue();
  await e.sweepNotDue();
  assert.equal(e.g.posts().length, 1, 'later sweeps post nothing more');
});

test('the catch-up leaves a tap alone when a later ask followed it, the card was re-asked after it, it is not on the list, or the reply is on GitHub already', async () => {
  const later = setup({ card: replyCard() });
  later.write({ ...later.stored(), asks: [tapAsk('engineer-prc-2446-4907238272'), tapAsk('engineer-prc-2446-4907238272', "Finding #1: Don't post", '2026-12-14T19:05:00.000Z')] });
  const reasked = setup({ card: replyCard({ updated_at: '2026-12-14T19:30:00.000Z' }) });
  reasked.write({ ...reasked.stored(), asks: [tapAsk('engineer-prc-2446-4907238272')] });
  const other = setup({ card: replyCard({ id: 'engineer-prc-2446-1' }) });
  other.write({ ...other.stored(), asks: [tapAsk('engineer-prc-2446-1')] });
  for (const e of [later, reasked, other]) { await e.sweepNotDue(); assert.equal(e.g.posts().length, 0); }
  const there = setup({ card: replyCard(), gh: mockGh({ existing: [{ id: 77, html_url: 'https://github.example.test/c/77', user: { login: 'eric-login' }, body: REPLY, in_reply_to_id: 4907238272 }] }) });
  there.write({ ...there.stored(), asks: [tapAsk('engineer-prc-2446-4907238272')] });
  await there.sweepNotDue();
  assert.equal(there.g.posts().length, 0, 'adopted, not posted twice');
  assert.equal(there.cardNow().posted.url, 'https://github.example.test/c/77');
});

test('a later note that only re-sends the card reply does not hide the Post tap (engineer-prc-2446-4907238264, 2:33 PM resend)', async () => {
  const id = 'engineer-prc-2446-4907238264';
  const e = setup({ card: replyCard({ id, answers_comment: { author: 'cursor', pr: 2446, repo: 'ROWSHR/rows-backend', url: 'https://github.com/ROWSHR/rows-backend/pull/2446#discussion_r4907238264', body: 'Security finding' } }) });
  const note = { id: 'closed:n1', at: '2026-12-14T19:33:48.317Z', item_key: 'decision:' + id, label: 'x', kind: 'note', text: 'ANSWER ON A CLOSED CARD: His words, verbatim:\n' + REPLY };
  e.write({ ...e.stored(), asks: [tapAsk(id), note] });
  assert.equal(await e.sweepNotDue(), 1);
  assert.ok(e.g.posts()[0].args.includes('repos/ROWSHR/rows-backend/pulls/2446/comments/4907238264/replies'));
  const other = setup({ card: replyCard({ id }) });
  other.write({ ...other.stored(), asks: [tapAsk(id), { ...note, text: 'Do not post this' }] });
  await other.sweepNotDue();
  assert.equal(other.g.posts().length, 0, 'any other note still hides the tap');
});

test('the catch-up posts a tapped reply with {commit} as the fix sha it carries, once the commit is on the PR branch (engineer-prc-2024-4912606273-2)', async () => {
  const id = 'engineer-prc-2024-4912606273-2';
  let onBranch = false;
  const g = mockGh();
  const gh: GhRunner = async (args, input) => {
    if (args[1] === 'repos/ROWSHR/rows-backend/pulls/2024') return JSON.stringify({ state: 'open', head: { sha: 'h'.repeat(40) } });
    if (args[1]?.includes('/compare/')) return JSON.stringify({ status: onBranch ? 'ahead' : 'diverged' });
    return g.gh(args, input);
  };
  const e = setup({ gh: { ...g, gh }, card: replyCard({ id, group: '#2024', fix_sha: 'c2aeb9891', options: [{ id: 'post', label: 'Post reply', post_text: 'Updated in {commit}: the docs cover it.' }, { id: 'hold', label: 'Hold' }],
    answers_comment: { author: 'vladutdb', pr: 2024, repo: 'ROWSHR/rows-backend', url: 'https://github.com/ROWSHR/rows-backend/pull/2024#discussion_r4912606273', body: 'Please document it' } }) });
  e.write({ ...e.stored(), asks: [tapAsk(id, 'Finding #1: Post', '2026-12-14T19:02:59.651Z')] });
  await e.sweepNotDue();
  assert.equal(g.posts().length, 0, 'held while the commit is not on the branch');
  onBranch = true;
  await e.sweep();
  assert.equal(g.posts().length, 1);
  assert.deepEqual(JSON.parse(g.posts()[0].input!), { body: 'Updated in c2aeb98: the docs cover it.' });
  assert.ok(g.posts()[0].args.includes('repos/ROWSHR/rows-backend/pulls/2024/comments/4912606273/replies'));
  await e.sweep();
  assert.equal(g.posts().length, 1);
});

// rows-backend#2104 r4919057877 and #2328 r4918955649 (Dec 14 2026): "Thumbs up only" / "Just thumbs up the message" posted nothing. It is a +1 on that comment, once.
const thumbsCard = (id = 'engineer-prc-2104-4919057877') => ({
  id, title: 'Cally confirms the SSN 422s', raised_by: 'Engineer', group: 'pr:rows-backend/2104', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2104',
  question: 'Reply?', post_text: null, created_at: '2026-12-14T19:39:56.914Z',
  answers_comment: { author: 'zedatrix', pr: 2104, url: 'https://github.com/ROWSHR/rows-backend/pull/2104#discussion_r4919057877', body: 'ty ari' },
  options: [{ id: 'only', label: 'Thumbs up only' }, { id: 'skip', label: 'Skip' }],
  answer: { answer: 'only', answer_label: 'Thumbs up only', answered_by: 'app', answered_at: '2026-12-14T19:48:07.756Z' },
});
function reactGh(o: { mine?: boolean; author?: string } = {}) {
  const calls: { args: string[]; input?: string }[] = [];
  const gh: GhRunner = async (args, input) => {
    calls.push({ args, input });
    if (args[0] === 'api' && args[1] === 'user') return 'eric-login\n';
    if (args[1] === 'graphql') return JSON.stringify({ data: { repository: { pullRequest: { author: { login: o.author ?? 'someone' }, reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'T1', isResolved: false, comments: { nodes: [{ databaseId: 4919057877, author: { login: 'zedatrix' } }] } }] } } } }, ...(args.includes('--input') ? { data: { resolveReviewThread: { thread: { isResolved: true } } } } : {}) });
    if (args.includes('--slurp')) return JSON.stringify([o.mine ? [{ user: { login: 'eric-login' }, content: '+1' }] : []]);
    if (args.includes('POST')) return JSON.stringify({ id: 1, content: '+1' });
    throw new Error(`unexpected gh call ${args.join(' ')}`);
  };
  return { gh, calls, posts: () => calls.filter((c) => c.args.includes('POST')), mutations: () => calls.filter((c) => c.args[1] === 'graphql' && c.args.includes('--input')) };
}

test('an answer of Thumbs up only adds one +1 to that review comment, once; his thread is resolved only on his own PR', async () => {
  for (const [author, resolves] of [['someone', 0], ['aribennett1', 1]] as const) {
    const g = reactGh({ author });
    const e = setup({ card: thumbsCard(), gh: g as any });
    await e.sweepNotDue(); await e.sweepNotDue();
    assert.deepEqual(g.posts().map((p) => [p.args.find((a) => a.startsWith('repos/')), p.input]), [['repos/ROWSHR/rows-backend/pulls/comments/4919057877/reactions', '{"content":"+1"}']]);
    assert.equal(g.mutations().length, resolves, author);
  }
});

test('a +1 of his already on the comment is adopted: nothing is posted, and a skip answer reacts to nothing', async () => {
  const g = reactGh({ mine: true });
  await setup({ card: thumbsCard(), gh: g as any }).sweepNotDue();
  assert.equal(g.posts().length, 0);
  const s = reactGh();
  await setup({ card: { ...thumbsCard(), answer: { answer: 'skip', answer_label: 'Skip', answered_by: 'app', answered_at: '2026-12-14T19:48:07.756Z' } }, gh: s as any }).sweepNotDue();
  assert.equal(s.calls.length, 0);
});

test('Post from the thread question post block posts the text Eric left in the field, even when no option is labelled Post, and records his answer as Post', async () => {
  const e = setupQ({ q: question({ options: [{ id: 'o1', label: 'Post the reply only' }, { id: 'o2', label: 'Hold for now' }] }) });
  assert.equal((await e.answer('Post\nEric rewrote the pushback.')).status, 200);
  const posts = e.g.posts();
  assert.equal(posts.length, 1);
  assert.ok(posts[0].args.includes('repos/ROWSHR/rows-backend/pulls/1917/comments/5551/replies'));
  assert.deepEqual(JSON.parse(posts[0].input!), { body: 'Eric rewrote the pushback.' });
  assert.equal(e.qNow().posted.text, 'Eric rewrote the pushback.');
  assert.ok(e.stored().asks.some((a: Json) => a.reply_to === 'post-the-pushback-q1' && a.text === 'Post'), 'the answer is recorded as Post');
  assert.equal(e.bot.length, 0, 'no bot is woken');
});

test("Don't post from the thread question post block posts nothing", async () => {
  const e = setupQ();
  assert.equal((await e.answer("Don't post")).status, 200);
  assert.equal(e.g.posts().length, 0);
});

// engineer-prc-2745-5090556215 (Dec 29 2026 3:22 PM ET): "Just thumbs up" typed on a card with a draft reply added no +1. A typed thumbs-up is the reaction, never a reply.
const draftThumbsCard = (answer?: Json) => ({
  id: 'engineer-prc-2745-5090556215', title: 'Cally on the payroll check', raised_by: 'Engineer', group: 'pr:rows-backend/2745', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2745',
  question: 'Reply to Cally?', created_at: '2026-12-29T19:50:00.000Z',
  answers_comment: { author: 'cally', pr: 2745, url: 'https://github.com/ROWSHR/rows-backend/pull/2745#discussion_r5090556215', body: 'nice' },
  options: [{ id: 'post', label: 'Post', post_text: 'Thanks, done.' }, { id: 'skip', label: "Don't post" }],
  ...(answer ? { answer } : {}),
});
const customAt = (text: string, at = '2026-12-29T20:22:59.000Z') => ({ answer: 'custom', answer_label: text, custom_text: text, answered_by: 'app', answered_at: at });
const reactionPosts = (g: ReturnType<typeof reactGh>) => g.posts().map((p) => [p.args.find((a) => a.startsWith('repos/')), p.input]);
const R2745 = [['repos/ROWSHR/rows-backend/pulls/comments/5090556215/reactions', '{"content":"+1"}']];

test('#2745: custom "Just thumbs up" on a card with a draft reply adds exactly one +1 to that review comment and posts no reply', async () => {
  const g = reactGh();
  const e = setup({ card: draftThumbsCard(), gh: g as any });
  // Through the webhook, as his app sends it: nothing is posted as a reply.
  assert.equal((await e.send({ decision_id: 'engineer-prc-2745-5090556215', answer: 'custom', answer_label: 'Just thumbs up', custom_text: 'Just thumbs up', answered_at: '2026-12-29T20:22:59.000Z' })).status, 200);
  assert.equal(g.posts().length, 0, 'the custom text is not posted');
  assert.equal(e.cardNow().answer?.answer, 'custom');
  await e.sweepNotDue(); await e.sweepNotDue();
  assert.deepEqual(reactionPosts(g), R2745);
  assert.equal(e.cardNow().posted, undefined);
});

test('custom 👍, 👍🏻 and "+1" react; text that says more, or an answer before Dec 29 2026 3 PM ET, does not', async () => {
  for (const text of ['👍', '👍🏻', '+1', ' just +1. ', 'Thumbs up only!', 'just a thumbs up']) {
    const g = reactGh();
    await setup({ card: draftThumbsCard(customAt(text)), gh: g as any }).sweepNotDue();
    assert.deepEqual(reactionPosts(g), R2745, text);
  }
  for (const text of ["Nope, thumbs up as a reaction, don't post it like that", 'thumbs up but change X', "don't thumbs up", 'no thumbs up', 'Post it']) {
    const g = reactGh();
    await setup({ card: draftThumbsCard(customAt(text)), gh: g as any }).sweepNotDue();
    assert.equal(g.posts().length, 0, text);
  }
  const old = reactGh();
  await setup({ card: draftThumbsCard(customAt('Just thumbs up', '2026-12-16T15:00:00.000Z')), gh: old as any }).sweepNotDue();
  assert.equal(old.calls.length, 0, 'an old custom answer is never newly reacted to');
});

test('a thumbs-up option on a card with a draft reacts from the cutoff on; his own +1 already there is not posted again', async () => {
  const opts = [{ id: 'post', label: 'Post', post_text: 'Thanks, done.' }, { id: 'up', label: 'Thumbs up' }, { id: 'skip', label: "Don't post" }];
  const g = reactGh();
  await setup({ card: { ...draftThumbsCard({ answer: 'up', answer_label: 'Thumbs up', answered_by: 'app', answered_at: '2026-12-29T20:30:00.000Z' }), options: opts }, gh: g as any }).sweepNotDue();
  assert.deepEqual(reactionPosts(g), R2745);
  const old = reactGh();
  await setup({ card: { ...draftThumbsCard({ answer: 'up', answer_label: 'Thumbs up', answered_by: 'app', answered_at: '2026-12-16T15:00:00.000Z' }), options: opts }, gh: old as any }).sweepNotDue();
  assert.equal(old.calls.length, 0);
  const mine = reactGh({ mine: true });
  const e = setup({ card: draftThumbsCard(customAt('Just thumbs up')), gh: mine as any });
  await e.sweepNotDue(); await e.sweepNotDue();
  assert.equal(mine.posts().length, 0, 'his +1 already on the comment is adopted');
  assert.equal(mine.calls.filter((c) => c.args.includes('--slurp')).length, 1, 'adopted once, then the approval is delivered');
});

test('a thread question on a PR comment item answered "Just thumbs up" adds the +1 and posts no reply', async () => {
  const g = reactGh();
  const e = setupQ({ gh: g as any });
  const ask = { id: 'post-the-pushback-q1:a', at: '2026-12-29T20:40:00.000Z', item_key: QKEY, kind: 'answer', reply_to: 'post-the-pushback-q1', text: 'Just thumbs up' };
  e.write({ ...e.stored(), asks: [ask] });
  await e.sweepNotDue(); await e.sweepNotDue();
  assert.deepEqual(reactionPosts(g), [['repos/ROWSHR/rows-backend/pulls/comments/5551/reactions', '{"content":"+1"}']]);
  const old = reactGh();
  const o = setupQ({ gh: old as any });
  o.write({ ...o.stored(), asks: [{ ...ask, at: '2026-12-20T10:00:00.000Z' }] });
  await o.sweepNotDue();
  assert.equal(old.posts().length, 0);
});

// GB-340: engineer-prc-2745-5090545589 (Dec 29 2026 3:22 PM ET). His Post was approved, but `ab post-hold` and the `ab ask` that stores his answer both
// exited 5 (board locked by another ab), so the card had no post_hold (the sweep never saw it) and no answer (it read as waiting on him). Nothing posted.
const LOCKED_ID = 'engineer-prc-2745-5090545589';
const FIX_TEXT = 'Good catch, the check now runs before the payroll lock. Fixed in {commit}.';
const lockedCard = (extra: Json = {}) => ({
  id: LOCKED_ID, title: 'Cally on the payroll check', raised_by: 'Engineer', group: 'pr:rows-backend/2745', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2745',
  question: 'Reply to Cally?', created_at: '2026-11-26T09:00:00.000Z',
  answers_comment: { author: 'cally', pr: 2745, url: 'https://github.com/ROWSHR/rows-backend/pull/2745#discussion_r5090545589', body: 'Should this check run before the lock?' },
  options: [{ id: 'post', label: 'Fix and post the reply', post_text: FIX_TEXT }, { id: 'skip', label: "Don't post" }],
  ...extra,
});
/** An ab runner whose commands exit 5 (board locked) while `down` says so, counting every call per command. */
function lockedAb(down: (cmd: string, n: number) => boolean) {
  const calls: Record<string, number> = {};
  const wrap = (real: RunAb): RunAb => async (args, stdin) => {
    const n = (calls[args[0]] = (calls[args[0]] ?? 0) + 1);
    return down(args[0], n) ? { code: 5 } : real(args, stdin);
  };
  return { wrap, calls };
}
const tapPost = (e: ReturnType<typeof setup>, text = FIX_TEXT) => e.send({ decision_id: LOCKED_ID, answer: 'send', answer_label: 'Post to GitHub', action: 'send', text });
const replyPosts = (g: { posts: () => { args: string[] }[] }) => g.posts().filter((p) => p.args.some((a) => /\/replies$/.test(a)));

test('GB-340: a post-hold write that hits the board lock once is retried and lands', async () => {
  const ab = lockedAb((cmd, n) => cmd === 'post-hold' && n === 1);
  const e = setup({ card: lockedCard(), runAb: ab.wrap });
  assert.equal((await tapPost(e)).status, 200);
  assert.equal(ab.calls['post-hold'], 2, 'tried again after exit 5');
  assert.equal(e.cardNow().post_hold?.reason, 'needs_sha');
  assert.equal(e.cardNow().answer?.action, 'send');
  assert.equal(e.notices().filter((t) => /board write failed/i.test(t)).length, 0);
});

test('GB-340: an approved reply whose post-hold and answer writes were both lost is restored and held for its commit by the sweep after 3 minutes, once', async () => {
  let down = true;
  const ab = lockedAb((cmd) => down && (cmd === 'post-hold' || cmd === 'ask'));
  const e = setup({ card: lockedCard(), runAb: ab.wrap });
  assert.equal((await tapPost(e)).status, 200);
  assert.equal(ab.calls['post-hold'], 3, 'three tries');
  assert.equal(ab.calls.ask, 3, 'three tries');
  assert.equal(e.cardNow().post_hold, undefined);
  assert.equal(e.cardNow().answer, undefined, 'his answer was lost, as on Dec 29');
  assert.ok(e.notices().some((t) => t.includes('post-hold on ' + LOCKED_ID)), 'the lost hold is logged');
  assert.ok(e.notices().some((t) => t.includes('storing his answer on ' + LOCKED_ID)), 'the lost answer is logged');
  assert.equal(e.bot.length, 1, 'his tap woke Engineer once (needs_sha)');
  down = false;
  await e.sweepNotDue();
  assert.equal(e.cardNow().answer, undefined, 'not before 3 minutes');
  e.advance(3 * 60_000 + 1000);
  await e.sweepNotDue();
  const c = e.cardNow();
  assert.equal(c.answer?.action, 'send', 'his answer is restored from the approval');
  assert.equal(c.answer?.text, FIX_TEXT);
  assert.equal(c.post_hold?.reason, 'needs_sha');
  assert.equal(c.post_hold?.text, FIX_TEXT);
  assert.equal(replyPosts(e.g).length, 0, 'never posted with an unfilled {commit}');
  assert.equal(e.bot.length, 2, 'the bot hears it once more, as his tap would have');
  await e.sweepNotDue(); await e.sweepNotDue();
  assert.equal(e.bot.length, 2, 'later sweeps wake nobody');
  assert.equal(replyPosts(e.g).length, 0);
});

test('GB-340: an approved reply that GitHub refused once and whose queued hold was lost is posted by the sweep, once', async () => {
  let down = true;
  const TEXT = 'Good catch, moved the check before the lock.';
  const g = mockGh({ fail: (args) => (down && args.includes('POST') ? new GhApiError('HTTP 503 Service Unavailable', 503) : null) });
  const ab = lockedAb((cmd) => down && (cmd === 'post-hold' || cmd === 'ask'));
  const e = setup({ card: lockedCard({ options: [{ id: 'post', label: 'Post', post_text: TEXT }, { id: 'skip', label: "Don't post" }] }), gh: g, runAb: ab.wrap });
  assert.equal((await tapPost(e, TEXT)).status, 200);
  assert.equal(e.cardNow().post_hold, undefined);
  assert.equal(e.cardNow().answer, undefined);
  down = false;
  e.advance(3 * 60_000 + 1000);
  assert.equal(await e.sweepNotDue(), 1);
  const c = e.cardNow();
  assert.equal(c.posted?.via, 'board');
  assert.equal(c.answer?.action, 'send');
  assert.equal(g.comments.length, 1, 'exactly one reply on GitHub');
  assert.equal(g.comments[0].body, TEXT);
  await e.sweepNotDue();
  assert.equal(g.comments.length, 1, 'never posted twice');
});

test('GB-340: the sweep leaves alone declined, thumbs-up, posted and held cards, approvals under 3 minutes old, reaction approvals, and a note since', async () => {
  const at = (minAgo: number) => new Date(Date.parse('2026-11-26T10:00:00.000Z') - minAgo * 60_000).toISOString();
  const cases: [string, Json, { id?: string; ago?: number }][] = [
    ['declined', lockedCard({ answer: { answer: 'decline', answer_label: "Don't post", action: 'decline', answered_by: 'app', answered_at: at(5) } }), {}],
    ['thumbs-up only', lockedCard({ answer: customAt('Just thumbs up', at(5)) }), {}],
    ['posted', lockedCard({ answer: { answer: 'send', action: 'send', text: FIX_TEXT, answered_at: at(5) }, posted: { url: 'https://github.example.test/c/1', id: '1', via: 'board', text: 'x' } }), {}],
    ['held', lockedCard({ answer: { answer: 'send', action: 'send', text: FIX_TEXT, answered_at: at(5) }, post_hold: { reason: 'returned', text: FIX_TEXT, message: 'back to the bot' } }), {}],
    ['too young', lockedCard(), { ago: 1 }],
    ['reaction approval', lockedCard(), { id: LOCKED_ID + ':reaction' }],
    ['a note since', lockedCard({ pending_bot: { at: at(1), note: 'wait, change it' } }), {}],
  ];
  for (const [name, c, o] of cases) {
    const g = mockGh();
    const e = setup({ card: c, gh: g });
    approveMessage(e.db, { cardId: o.id ?? LOCKED_ID, destination: 'github', text: o.id ? '👍' : FIX_TEXT, at: at(o.ago ?? 10) });
    const before = JSON.stringify(e.cardNow());
    await e.sweepNotDue(); await e.sweepNotDue();
    assert.equal(replyPosts(g).length, 0, name);
    assert.equal(e.bot.length, 0, name);
    assert.equal(JSON.stringify(e.cardNow()), before, name);
  }
});

// GB-340 follow-up: Engineer posted the approved reply on engineer-prc-2745-5090545589 by hand (comment 5091082305, Dec 29 2026 4:00 PM ET) as
// "Fixed in e2f8c351d7.\n", while the board fills {commit} from fix_sha e2f8c351d7 as "Fixed in e2f8c35.". The sweep adopts it and posts nothing.
const HAND_SHA = 'e2f8c351d7';
function handGh(existing: Json[]) {
  const g = mockGh({ existing });
  const gh: GhRunner = async (args, input) => {
    if (args[1] === 'repos/ROWSHR/rows-backend/pulls/2745') return JSON.stringify({ state: 'open', head: { sha: 'h'.repeat(40) } });
    if (args[1]?.includes('/compare/')) return JSON.stringify({ status: 'ahead' });
    return g.gh(args, input);
  };
  return { ...g, gh };
}
const sweepAt = (minAgo: number) => new Date(Date.parse('2026-11-26T10:00:00.000Z') - minAgo * 60_000).toISOString();

test('GB-340: the sweep adopts his reply posted by hand with a longer commit sha, records it posted and the approval delivered, and posts nothing', async () => {
  const g = handGh([{ id: 5091082305, html_url: 'https://github.com/ROWSHR/rows-backend/pull/2745#discussion_r5091082305', user: { login: 'eric-login' }, in_reply_to_id: 5090545589,
    created_at: sweepAt(5), body: 'Good catch, the check now runs before the payroll lock. Fixed in e2f8c351d7.\n' }]);
  const e = setup({ card: lockedCard({ fix_sha: HAND_SHA }), gh: g });
  approveMessage(e.db, { cardId: LOCKED_ID, destination: 'github', text: FIX_TEXT, at: sweepAt(10) });
  await e.sweepNotDue(); await e.sweepNotDue();
  assert.equal(g.posts().length, 0, 'no POST');
  const c = e.cardNow();
  assert.equal(c.posted?.via, 'board');
  assert.equal(c.posted?.id, '5091082305');
  assert.equal(c.posted?.url, 'https://github.com/ROWSHR/rows-backend/pull/2745#discussion_r5091082305');
  const row = e.db.prepare('SELECT status, delivered_url FROM message_approvals WHERE card_id = ?').get(LOCKED_ID) as Json;
  assert.equal(row.status, 'delivered');
  assert.equal(row.delivered_url, c.posted.url);
});

test('GB-340: the sweep posts nothing into a thread he already replied in after approving with other text, and logs it once', async () => {
  const g = handGh([{ id: 5091082399, html_url: 'https://github.com/ROWSHR/rows-backend/pull/2745#discussion_r5091082399', user: { login: 'eric-login' }, in_reply_to_id: 5090545589,
    created_at: sweepAt(5), body: 'Moved it before the lock in e2f8c351d7, thanks!' }]);
  const e = setup({ card: lockedCard({ fix_sha: HAND_SHA }), gh: g });
  approveMessage(e.db, { cardId: LOCKED_ID, destination: 'github', text: FIX_TEXT, at: sweepAt(10) });
  await e.sweepNotDue(); await e.sweepNotDue(); await e.sweepNotDue();
  assert.equal(g.posts().length, 0, 'no POST');
  assert.equal(e.cardNow().posted, undefined);
  const lines = e.notices().filter((t) => t.includes(LOCKED_ID) && /may already be on GitHub/.test(t));
  assert.equal(lines.length, 1, 'one activity line');
});

test('sameBodyModuloSha: only a prefix abbreviation of at least 7 hex of the same commit, with the rest identical modulo whitespace', async () => {
  const { sameBodyModuloSha } = await import('../src/github-post.ts');
  assert.ok(sameBodyModuloSha('Fixed in e2f8c351d7.\n', 'Fixed  in e2f8c35.'));
  assert.ok(!sameBodyModuloSha('Fixed in e2f8c351d7.', 'Fixed in e2f8c36.'));
  assert.ok(!sameBodyModuloSha('Fixed in e2f8c351d7.', 'Done in e2f8c35.'));
  assert.ok(!sameBodyModuloSha('Fixed in e2f8c3.', 'Fixed in e2f8c35.'), 'under 7 hex is not a sha');
});

// Dec 30 2026 review of 5e17ea6: a prc card id is not always the comment being answered. Shapes as stored on the live board.
const PR2446 = 'https://github.com/ROWSHR/rows-backend/pull/2446';
const FIX_SHA = 'abc1234def5678abc1234def5678abc1234def56';
const TEXT_2446 = 'Good catch. Fixed in {commit}: cancel now checks that the rate has not taken effect again after the employee lock, so a wait that crosses its start date returns the same validation error instead of deleting a live rate.';
// engineer-prc-2446-5090251032 (message_approvals 734): built on thread 5090251032, its context presents Bugbot's 5102664819, no answers_comment.
const card2446 = (extra: Json = {}): Json => ({
  id: 'engineer-prc-2446-5090251032', title: 'Pay rate cancel skips post-lock date check', raised_by: 'Engineer', group: '#2446', card_ref: PR2446,
  context: 'Canceling a scheduled pay rate deletes it before it takes effect, under the employee lock.\n\n**Verdict: Bugbot is right, but it\'s a narrow race.** I recommend repeating the "already in effect" check after the lock.\n\n' +
    `[Bugbot on PositionsAndPayController.php:1846](${PR2446}#discussion_r5102664819):\n\n> \`cancelPayRate\` now waits for the employee lock, then only checks that the rate row still exists.\n>\n> If that wait crosses the rate's start date, the request still deletes a rate that is already in effect.\n\nThis needs the lock wait to cross midnight.`,
  question: `Should canceling a scheduled pay rate on [#2446](${PR2446}) recheck that the rate hasn't started after the employee lock?`, what_happens_after: 'The reply posts.',
  options: [{ id: 'fix', label: 'Recheck after the lock', post_text: TEXT_2446 }, { id: 'leave', label: 'Leave it' }],
  created_at: '2026-12-30T21:00:00.000Z', updated_at: '2026-12-30T21:00:00.000Z',
  answer: { answer: 'send', answer_label: 'Post to GitHub', answered_by: 'app', answered_at: '2026-12-30T22:18:05.132Z', action: 'send', text: TEXT_2446 },
  post_hold: { reason: 'needs_sha', message: "Waiting on the fix commit, posts by itself once it's on the PR.", text: TEXT_2446, at: '2026-12-30T22:18:06.938Z' },
  fix_sha: FIX_SHA,
  ...extra,
});
const BOTH_THREADS = [{ id: 5090251032, user: { login: 'cursor' }, body: 'Concurrent rate cancel can falsely refuse' }, { id: 5102664819, user: { login: 'cursor' }, body: 'Pay rate cancel skips post-lock date check' }];
// The PR head and compare calls of the fix-commit check (src/fix-claim.ts onPrBranch): the commit is on the branch.
const onBranch = (more: (args: string[]) => string | undefined = () => undefined) => (args: string[]): string | undefined => {
  const path = args.find((a) => a.startsWith('repos/')) ?? '';
  if (!args.includes('POST') && /\/pulls\/\d+$/.test(path)) return JSON.stringify({ state: 'open', head: { sha: 'f'.repeat(40) } });
  if (/\/compare\//.test(path)) return JSON.stringify({ status: 'ahead' });
  return more(args);
};
const replyPaths = (g: ReturnType<typeof mockGh>) => g.posts().map((p) => p.args.find((a) => a.startsWith('repos/')));

test('engineer-prc-2446-5090251032, approved with no answers_comment, posts in the thread its context answers (5102664819), not the id\'s sibling thread', async () => {
  const g = mockGh({ existing: [...BOTH_THREADS], respond: onBranch() });
  const e = setup({ card: card2446(), gh: g });
  approveMessage(open(e.dbPath), { cardId: 'engineer-prc-2446-5090251032', destination: 'github', text: TEXT_2446, at: '2026-12-30T22:18:05.132Z' });
  await e.sweep();
  assert.deepEqual(replyPaths(g), ['repos/ROWSHR/rows-backend/pulls/2446/comments/5102664819/replies']);
  assert.ok(!g.calls.some((c) => c.args.join(' ').includes('5090251032')), 'the sibling thread is never touched');
  assert.equal(e.cardNow().posted.via, 'board');
  assert.deepEqual(approvals(e.dbPath, 'engineer-prc-2446-5090251032').map((a) => a.status), ['delivered'], 'posted under approval 734, no re-approval');
});

test('a prc card that presents two other comments as answered posts nowhere and goes back to Engineer once', async () => {
  const g = mockGh({ existing: [...BOTH_THREADS], respond: onBranch() });
  const ctx = `[Bugbot](${PR2446}#discussion_r5102664819):\n> skips the post-lock check\n\n[Cally](${PR2446}#discussion_r5102664900):\n> also this`;
  const e = setup({ card: card2446({ context: ctx }), gh: g });
  approveMessage(open(e.dbPath), { cardId: 'engineer-prc-2446-5090251032', destination: 'github', text: TEXT_2446, at: '2026-12-30T22:18:05.132Z' });
  await e.sweep();
  await e.sweep();
  assert.equal(g.posts().length, 0);
  assert.equal(e.cardNow().post_hold.reason, 'returned');
  assert.match(e.cardNow().post_hold.message, /5102664819, 5102664900.*ab answers-comment engineer-prc-2446-5090251032/);
  assert.deepEqual(e.bot.map((b) => b.post_failed?.detail), ['unclear_destination'], 'Engineer is woken once');
  assert.deepEqual(approvals(e.dbPath, 'engineer-prc-2446-5090251032').map((a) => a.status), ['approved']);
});

// engineer-prc-2869-8235797648 (message_approvals 739): the id is a top-level issue comment on rows-backend#2869; no answers_comment, no link to it.
const PR2869 = 'https://github.com/ROWSHR/rows-backend/pull/2869';
const TOP_TEXT = 'Yes, fixed in {commit}: when the employee has no primary but has an active or pending employment at the selected company, this endpoint now returns that company\'s payroll options.';
const card2869 = (id = 'engineer-prc-2869-8235797648'): Json => ({
  id, title: 'Payroll options with no primary', raised_by: 'Engineer', group: '#2869', card_ref: PR2869,
  context: `[#2869](${PR2869}) lets a company admin set up a rehire whose earlier job had no position.\n\n> Testing step 2 says the admin can add a position when the earlier job had none. Could that endpoint allow it?`,
  question: 'Allow payroll options with no primary?', what_happens_after: 'The reply posts.',
  options: [{ id: 'fix', label: 'Allow it', post_text: TOP_TEXT }, { id: 'leave', label: 'Leave it' }],
  created_at: '2026-12-30T21:00:00.000Z', updated_at: '2026-12-30T21:00:00.000Z',
  answer: { answer: 'send', answer_label: 'Post to GitHub', answered_by: 'app', answered_at: '2026-12-30T22:25:23.499Z', action: 'send', text: TOP_TEXT },
  post_hold: { reason: 'needs_sha', message: 'Waiting on the fix commit.', text: TOP_TEXT, at: '2026-12-30T22:25:24.000Z' },
  fix_sha: FIX_SHA,
});
const issueComment = (id: string, found: Json | number) => (args: string[]): string | undefined => {
  if (!args.includes(`repos/ROWSHR/rows-backend/issues/comments/${id}`)) return undefined;
  if (typeof found === 'number') throw new GhApiError(`gh: Not Found (HTTP ${found})`, found);
  return JSON.stringify(found);
};

test('engineer-prc-2869-8235797648: the id is not a review comment but GitHub confirms a top-level comment on #2869, so it posts top-level as before', async () => {
  const g = mockGh({ existing: [{ id: 5000000001, user: { login: 'cursor' }, body: 'unrelated review comment' }], respond: onBranch(issueComment('8235797648', { id: 8235797648, issue_url: 'https://api.github.com/repos/ROWSHR/rows-backend/issues/2869' })) });
  const e = setup({ card: card2869(), gh: g });
  approveMessage(open(e.dbPath), { cardId: 'engineer-prc-2869-8235797648', destination: 'github', text: TOP_TEXT, at: '2026-12-30T22:25:23.499Z' });
  await e.sweep();
  assert.deepEqual(replyPaths(g), ['repos/ROWSHR/rows-backend/issues/2869/comments']);
  assert.ok(!g.calls.some((c) => c.args.join(' ').includes('comments/8235797648/replies')), 'never a reply to a review comment that does not exist');
  assert.deepEqual(approvals(e.dbPath, 'engineer-prc-2869-8235797648').map((a) => a.status), ['delivered']);
});

test('an inferred comment id that is neither a review comment nor a top-level comment on the PR posts nowhere and goes back to Engineer', async () => {
  for (const found of [404, { id: 8235797999, issue_url: 'https://api.github.com/repos/ROWSHR/rows-backend/issues/1234' }] as const) {
    const g = mockGh({ existing: [], respond: onBranch(issueComment('8235797999', found)) });
    const e = setup({ card: card2869('engineer-prc-2869-8235797999'), gh: g });
    approveMessage(open(e.dbPath), { cardId: 'engineer-prc-2869-8235797999', destination: 'github', text: TOP_TEXT, at: '2026-12-30T22:25:23.499Z' });
    await e.sweep();
    assert.equal(g.posts().length, 0, JSON.stringify(found));
    assert.equal(e.cardNow().post_hold.reason, 'returned');
    assert.match(e.cardNow().post_hold.message, /comment 8235797999 is neither a review comment nor a top-level comment on rows-backend#2869/);
    assert.deepEqual(e.bot.map((b) => b.post_failed?.detail), ['unclear_destination']);
  }
});

test('a failed top-level lookup keeps the reply queued for retry and posts nothing', async () => {
  const g = mockGh({ existing: [], respond: onBranch(issueComment('8235797648', 502)) });
  const e = setup({ card: card2869(), gh: g });
  approveMessage(open(e.dbPath), { cardId: 'engineer-prc-2869-8235797648', destination: 'github', text: TOP_TEXT, at: '2026-12-30T22:25:23.499Z' });
  await e.sweep();
  assert.equal(g.posts().length, 0);
  assert.equal(e.cardNow().post_hold.reason, 'retry');
  assert.equal(e.bot.length, 0);
});

test('an explicit answers_comment thread still wins: no review-comment check, no top-level lookup', async () => {
  const g = mockGh({ existing: [], respond: onBranch() });
  const e = setup({ card: card2446({ answers_comment: { author: 'cursor', pr: 2446, url: `${PR2446}#discussion_r5090251032`, body: 'Concurrent rate cancel can falsely refuse' } }), gh: g });
  approveMessage(open(e.dbPath), { cardId: 'engineer-prc-2446-5090251032', destination: 'github', text: TEXT_2446, at: '2026-12-30T22:18:05.132Z' });
  await e.sweep();
  assert.deepEqual(replyPaths(g), ['repos/ROWSHR/rows-backend/pulls/2446/comments/5090251032/replies']);
  assert.ok(!g.calls.some((c) => c.args.join(' ').includes('/issues/comments/')));
});

const abRun = (dbPath: string, ...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_NO_FORWARD: '1', AB_FILE: '' }, encoding: 'utf8' });

test('ab answers-comment names the thread of an answered, unposted card: keeps his answer, approval and hold, never posts, and a handed-back reply then posts there', async () => {
  const g = mockGh({ existing: [...BOTH_THREADS], respond: onBranch() });
  const ctx = `[Bugbot](${PR2446}#discussion_r5102664819):\n> skips the post-lock check\n\n[Cally](${PR2446}#discussion_r5102664900):\n> also this`;
  const e = setup({ card: card2446({ context: ctx }), gh: g });
  approveMessage(open(e.dbPath), { cardId: 'engineer-prc-2446-5090251032', destination: 'github', text: TEXT_2446, at: '2026-12-30T22:18:05.132Z' });
  await e.sweep();
  assert.equal(e.cardNow().post_hold.reason, 'returned');
  const callsBefore = g.calls.length;

  const bad = [
    abRun(e.dbPath, 'answers-comment', 'engineer-prc-2446-5090251032', '--url', `${PR2446}#discussion_r5102664819`, '--bot', 'QA'),
    abRun(e.dbPath, 'answers-comment', 'engineer-prc-2446-5090251032', '--url', 'https://github.com/ROWSHR/rows-backend/pull/2845#discussion_r5102681160', '--bot', 'Engineer'),
    abRun(e.dbPath, 'answers-comment', 'engineer-prc-2446-5090251032', '--url', `${PR2446}`, '--bot', 'Engineer'),
  ];
  assert.deepEqual(bad.map((r) => r.status), [2, 2, 2], bad.map((r) => r.stderr).join('\n'));
  assert.equal(e.cardNow().answers_comment, undefined, 'a refused correction changes nothing');

  const r = abRun(e.dbPath, 'answers-comment', 'engineer-prc-2446-5090251032', '--url', `${PR2446}#discussion_r5102664819`, '--bot', 'Engineer');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.answers_comment, { pr: 2446, url: `${PR2446}#discussion_r5102664819`, repo: 'ROWSHR/rows-backend' });
  assert.equal(out.requeued, true);
  const now = e.cardNow();
  assert.equal(now.answer.action, 'send', 'his answer stays');
  assert.equal(now.post_hold.text, TEXT_2446, 'the held text stays');
  assert.equal(now.post_hold.reason, 'retry');
  assert.equal(now.posted, undefined);
  assert.equal(g.calls.length, callsBefore, 'the command itself calls nothing on GitHub');

  await e.sweep();
  assert.deepEqual(replyPaths(g), ['repos/ROWSHR/rows-backend/pulls/2446/comments/5102664819/replies']);
  assert.deepEqual(approvals(e.dbPath, 'engineer-prc-2446-5090251032').map((a) => a.status), ['delivered'], 'the original approval, delivered; no new one');
  assert.equal(abRun(e.dbPath, 'answers-comment', 'engineer-prc-2446-5090251032', '--url', `${PR2446}#discussion_r5102664819`, '--bot', 'Engineer').status, 4, 'a posted card cannot be re-pointed');
});

test('ab answers-comment on a card still waiting for its fix commit keeps the needs_sha hold, and takes a top-level #issuecomment URL (Grok Bot)', () => {
  const e = setup({ card: card2869() });
  const r = abRun(e.dbPath, 'answers-comment', 'engineer-prc-2869-8235797648', '--url', `${PR2869}#issuecomment-8235797648`, '--bot', 'Grok Bot');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).requeued, false);
  assert.equal(e.cardNow().post_hold.reason, 'needs_sha');
  assert.equal(e.cardNow().answers_comment.url, `${PR2869}#issuecomment-8235797648`);
  const unanswered = setup({ card: card2869() });
  const b = unanswered.stored(); delete b.decisions[0].answer; delete b.decisions[0].post_hold; unanswered.write(b);
  assert.equal(abRun(unanswered.dbPath, 'answers-comment', 'engineer-prc-2869-8235797648', '--url', `${PR2869}#issuecomment-8235797648`, '--bot', 'Engineer').status, 4, 'an unanswered card is re-raised instead');
});
