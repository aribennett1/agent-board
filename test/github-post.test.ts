import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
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

function mockGh(o: { fail?: (args: string[]) => Error | null; existing?: Json[] } = {}) {
  const calls: { args: string[]; input?: string }[] = [];
  const comments: Json[] = o.existing ?? [];
  const gh: GhRunner = async (args, input) => {
    calls.push({ args, input });
    const f = o.fail?.(args);
    if (f) throw f;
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

function setup(o: { gh?: ReturnType<typeof mockGh>; card?: Json } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'github-post-'));
  const dbPath = join(dir, 'board.db');
  const e = env();
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [o.card ?? card()] }));
  const g = o.gh ?? mockGh();
  const bot: Json[] = [];
  const app = createApp(db, e.clock, { ui: { dbPath, webhook: HOOK, fetchImpl: async (_u, init) => (bot.push(JSON.parse(init.body)), { ok: true, status: 200 }), githubSend: { gh: g.gh } } });
  const stored = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const send = (body: Json) => app.request('/__ab/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'decision.answered', decision_id: 'qa-1917-status-comment', answered_at: nextAt(), ...body }) });
  const tap = (text: string | null = EDITED) => send({ answer: 'send', answer_label: 'Post to GitHub', action: 'send', ...(text !== null ? { text } : {}) });
  return { g, bot, tap, send, cardNow: () => stored().decisions[0], stored };
}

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

test('a failure answers 422, shows the error on the card, keeps it open, and the next tap posts', async () => {
  let down = true;
  const g = mockGh({ fail: (args) => (down && args.includes('POST') ? new GhApiError('HTTP 403 forbidden', 403) : null) });
  const e = setup({ gh: g });
  const r = await e.tap();
  assert.equal(r.status, 422);
  assert.equal(((await r.json()) as Json).error, 'github_send_failed');
  const c = e.cardNow();
  assert.match(c.send_error.message, /GitHub refused it/);
  assert.equal(c.posted, undefined);
  assert.equal(c.answer, undefined, 'the card stays open');
  assert.equal(e.bot.length, 0);
  down = false;
  assert.equal((await e.tap()).status, 200);
  assert.equal(e.cardNow().send_error, undefined);
  assert.equal(g.posts().length, 2, 'one refused, one posted');
  assert.equal(g.comments.length, 1);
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
