import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { GhApiError } from '../src/gh.ts';
import { claimsFix, fixReplyError, onPrBranch, resolveFix } from '../src/fix-claim.ts';
import { findingOnEricsTurn } from '../src/card-lifecycle.ts';
import { abEnv, env, PRC_SHOWS } from './helpers.ts';

// A reply that claims a fix must name a commit, and the board holds it until that commit is on the PR branch (Engineer's "Done" on #2095 went out before the push).
// Synthetic fixtures only: gh and the bot webhook are mocks. Nothing here reaches GitHub or a live database.
type Json = Record<string, any>;
const HEAD = 'f00dcafe1234567890abcdef1234567890abcdef';
const SHA = 'abc1234def5678';
const HOOK = { url: 'https://hooks.example.test/eng', auth: 'Bearer test' };

test('claimsFix: done / fixed / addressed / pushed claim it; negations, promises and push-back do not', () => {
  for (const t of ['Done.', 'Fixed in abc1234: added the test', 'Addressed, thanks', 'I pushed the change', 'Good catch. Resolved.']) assert.equal(claimsFix(t), true, t);
  for (const t of ['Not fixed yet', "I haven't pushed anything", 'I pushed back on this because the code is right', 'Once pushed I will reply', 'It will be fixed next week', 'Why is the width fixed?', 'The column is a fixed width']) assert.equal(claimsFix(t), false, t);
});

test('resolveFix fills {commit}, adds "Fixed in <sha>" once, and calls a claim with no commit unresolved', () => {
  assert.deepEqual(resolveFix('Fixed in {commit}: added the test.', SHA), { needs: true, sha: SHA, unresolved: false, body: 'Fixed in abc1234: added the test.' });
  assert.equal(resolveFix('Done.', SHA).body, 'Done.\n\nFixed in abc1234');
  assert.equal(resolveFix('Done in abc1234.', undefined).body, 'Done in abc1234.');
  assert.equal(resolveFix('Fixed in {commit}: x', undefined).unresolved, true);
  assert.equal(resolveFix('Done.', 'nothex').unresolved, true);
  assert.equal(resolveFix('Looks right to me.', undefined).needs, false);
  assert.equal(resolveFix('The fixed width is intended', undefined, false).needs, false);
});

test('fixReplyError: a claim with no fix_sha is refused, {commit} and a sha are fine, a bad sha is refused', () => {
  assert.match(fixReplyError({ post_text: 'Done.' })!, /^fix_sha needs a commit/);
  assert.match(fixReplyError({ options: [{ id: 'post', label: 'Post', post_text: 'Fixed.' }] })!, /^fix_sha needs a commit/);
  assert.match(fixReplyError({ post_comments: [{ url: 'https://github.com/ROWSHR/rows-backend/pull/1#discussion_r1', body: 'Addressed.' }] })!, /^post_comments\[0\]\.fix_sha needs a commit/);
  assert.equal(fixReplyError({ post_text: 'Done.', fix_sha: SHA }), null);
  assert.equal(fixReplyError({ post_text: 'Fixed in {commit}: added the test' }), null);
  assert.equal(fixReplyError({ post_text: 'Fixed in abc1234.' }), null);
  assert.equal(fixReplyError({ post_text: 'Looks right to me.' }), null);
  assert.equal(fixReplyError({ post_comments: [{ body: 'The fixed width is intended here.' }] }), null);
  assert.match(fixReplyError({ post_text: 'Done.', fix_sha: 'zzz' })!, /fix_sha must be a commit sha/);
});

const pulls = (state = 'open') => JSON.stringify({ state, head: { sha: HEAD } });
function ghFor(o: { compare: () => string | Error; pull?: () => string | Error }) {
  const calls: { args: string[]; input?: string }[] = [];
  const comments: Json[] = [];
  const gh = async (args: string[], input?: string): Promise<string> => {
    calls.push({ args, input });
    const j = args.join(' ');
    if (args[1] === 'user') return 'eric-login\n';
    if (/\/compare\//.test(j)) { const r = o.compare(); if (r instanceof Error) throw r; return r; }
    if (/\/pulls\/\d+$/.test(j)) { const r = o.pull?.() ?? pulls(); if (r instanceof Error) throw r; return r; }
    if (args.includes('--slurp')) return JSON.stringify([comments]);
    if (args.includes('POST')) { const body = JSON.parse(input!).body; const reply = /comments\/(\d+)\/replies/.exec(j)?.[1]; comments.push({ id: 9001, html_url: 'https://github.example.test/c/9001', user: { login: 'eric-login' }, body, ...(reply ? { in_reply_to_id: Number(reply) } : {}) }); return JSON.stringify(comments[0]); }
    throw new Error(`unexpected gh call ${j}`);
  };
  return { gh, calls, posts: () => calls.filter((c) => c.args.includes('POST')), comments };
}
const AHEAD = JSON.stringify({ status: 'ahead' });

test('onPrBranch: ahead/identical is on the branch, 404 or behind is not yet, a GitHub error is retry, a closed PR is closed', async () => {
  const on = (compare: () => string | Error, pull?: () => string | Error) => onPrBranch(ghFor({ compare, pull }).gh, 'ROWSHR', 'rows-backend', 7, SHA);
  assert.equal((await on(() => AHEAD)).state, 'on_branch');
  assert.equal((await on(() => JSON.stringify({ status: 'identical' }))).state, 'on_branch');
  assert.equal((await on(() => new GhApiError('HTTP 404 Not Found', 404))).state, 'not_yet');
  assert.equal((await on(() => JSON.stringify({ status: 'diverged' }))).state, 'not_yet');
  assert.equal((await on(() => new GhApiError('HTTP 502 Bad Gateway', 502))).state, 'retry');
  assert.equal((await on(() => AHEAD, () => new Error('dial tcp: i/o timeout'))).state, 'retry');
  assert.equal((await on(() => JSON.stringify({ status: 'behind' }), () => pulls('closed'))).state, 'closed');
});

// ---- ab raise: the structured refusal ----
const run = (db: string, ...args: string[]) =>
  spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_NO_FORWARD: '1', AB_FILE: '' }, encoding: 'utf8' });
const replyCard = (extra: Json = {}, text = 'Done. Added the test.') => JSON.stringify({
  id: 'engineer-prc-9001-5551', title: 'Reply to the widget reviewer', context: 'The reviewer asked for a test of the narrow screen case. The test is added and passes.' + PRC_SHOWS,
  what_happens_after: 'The board posts the reply in their thread once the commit is on the PR branch.',
  question: 'Post this reply to the reviewer on the widget pull request?',
  priority: 'medium', group: '#9001', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/9001',
  answers_comment: { author: 'zed', pr: 9001, url: 'https://github.com/ROWSHR/rows-backend/pull/9001#discussion_r5551', body: 'Please add a test.' },
  post_text: text, options: [{ id: 'post', label: 'Post', post_text: text }, { id: 'skip', label: "Don't post" }], ...extra,
});
const fresh = () => { const db = join(mkdtempSync(join(tmpdir(), 'ab-fixsha-')), 'board.db'); open(db).close(); return db; };

test('ab raise refuses a fix-claim reply with no sha: structured, field fix_sha, nothing written; fix_sha and {commit} pass', () => {
  const db = fresh();
  const r = run(db, 'raise', '--bot', 'Engineer', replyCard());
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /NOT POSTED/);
  const out = JSON.parse(r.stdout);
  assert.equal(out.error.code, 'fix_reply_no_sha');
  assert.equal(out.error.field, 'fix_sha');
  assert.match(out.error.hint, /fix_sha/);
  assert.equal(run(db, 'show', 'engineer-prc-9001-5551', '--json').stdout.trim().replace(/\s+/g, '') === '' || !JSON.parse(run(db, 'show', 'engineer-prc-9001-5551', '--json').stdout || '{}').id, true);
  { const ok = run(db, 'raise', '--bot', 'Engineer', replyCard({ fix_sha: SHA })); assert.equal(ok.status, 0, ok.stderr); }
  assert.equal(run(db, 'raise', '--bot', 'Engineer', replyCard({ id: 'engineer-prc-9001-5552', question: 'Post the reply that the edge test will be built and linked on the widget pull request?' }, 'Fixed in {commit}: added the test.')).status, 0);
  { const ok3 = run(db, 'raise', '--bot', 'Engineer', replyCard({ id: 'engineer-prc-9001-5553', question: 'Post the note that the width is capped upstream on the widget pull request?' }, 'Looks right to me; the width is capped upstream.')); assert.equal(ok3.status, 0, ok3.stderr); }
});

test('ab schema lists the fix-reply rule', () => {
  const r = run(fresh(), 'schema');
  assert.match(r.stdout, /fix_replies: .*fix_sha.*ab fix-sha/);
});

// ---- the board's own Post of a reply card (github_post) ----
const replyBoardCard = (extra: Json = {}) => ({
  id: 'engineer-prc-9001-5551', title: 'Reply to the widget reviewer', raised_by: 'Engineer', group: '#9001', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/9001',
  question: 'Post this reply?', what_happens_after: 'The board posts it.', created_at: '2026-11-26T10:00:00.000Z', priority: 'medium',
  answers_comment: { author: 'zed', pr: 9001, url: 'https://github.com/ROWSHR/rows-backend/pull/9001#discussion_r5551', body: 'Please add a test.' },
  options: [{ id: 'post', label: 'Post', post_text: 'Fixed in {commit}: added the test.' }, { id: 'skip', label: "Don't post" }], ...extra,
});
function setupReply(g: ReturnType<typeof ghFor>, card: Json = replyBoardCard()) {
  const dir = mkdtempSync(join(tmpdir(), 'fix-reply-'));
  const dbPath = join(dir, 'board.db');
  const e = env();
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [card] }));
  const bot: Json[] = [];
  const app = createApp(db, e.clock, { ui: { dbPath, webhook: HOOK, fetchImpl: async (_u, init) => (bot.push(JSON.parse(init.body)), { ok: true, status: 200 }), githubSend: { gh: g.gh, quickRetry: false } } });
  const cardNow = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json).decisions[0];
  const tap = (text: string) => app.request('/__ab/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'decision.answered', decision_id: card.id, answer: 'send', answer_label: 'Post', action: 'send', text, answered_at: new Date().toISOString() }) });
  return { app, bot, cardNow, tap, dbPath, fixSha: (sha: string) => run(dbPath, 'fix-sha', card.id, sha) };
}

test('Post on "Fixed in {commit}" with no commit: nothing is posted, Engineer is woken once, the card shows it is waiting; ab fix-sha then the branch check posts it by itself', async () => {
  let onBranch = false;
  const g = ghFor({ compare: () => (onBranch ? AHEAD : new GhApiError('HTTP 404 Not Found', 404)) });
  const e = setupReply(g);
  const r = await e.tap('Fixed in {commit}: added the test.');
  assert.equal(r.status, 200);
  assert.equal(g.posts().length, 0);
  assert.equal(e.bot.length, 1, 'Engineer is woken once');
  assert.equal(e.cardNow().post_hold.reason, 'needs_sha');
  assert.match(e.cardNow().post_hold.message, /^Waiting on the fix commit, posts by itself once it's on the PR\.$/);
  assert.equal(g.calls.length, 0, 'no GitHub call is needed to refuse a missing commit');

  await e.app.githubSend.sweep();
  assert.equal(g.posts().length, 0, 'a sweep with no commit posts nothing and wakes nobody');
  assert.equal(e.bot.length, 1);

  assert.equal(e.fixSha(SHA).status, 0);
  await e.app.githubSend.sweep();
  assert.equal(g.posts().length, 0, 'the commit is not on the branch yet');
  assert.equal(e.cardNow().post_hold.reason, 'not_on_branch');
  assert.match(e.cardNow().post_hold.message, /^Waiting on the fix commit abc1234, posts by itself once it's on the PR\.$/);
  assert.equal(e.cardNow().send_error, undefined);

  onBranch = true;
  await e.app.githubSend.sweep();
  const [post] = g.posts();
  assert.equal(g.posts().length, 1);
  assert.equal(JSON.parse(post.input!).body, 'Fixed in abc1234: added the test.');
  assert.equal(e.cardNow().posted.via, 'board');
  assert.equal(e.cardNow().post_hold, undefined);
  await e.app.githubSend.sweep();
  assert.equal(g.posts().length, 1, 'posted once');
  assert.equal(e.bot.length, 1);
});

test('a card with fix_sha: Post waits for the branch with no bot wake, a GitHub blip is retried quietly, then it posts with the sha added', async () => {
  let mode: 'blip' | 'missing' | 'ok' = 'blip';
  const g = ghFor({ compare: () => (mode === 'ok' ? AHEAD : new GhApiError('HTTP 404 Not Found', 404)), pull: () => (mode === 'blip' ? new GhApiError('HTTP 502 Bad Gateway', 502) : pulls()) });
  const e = setupReply(g, replyBoardCard({ fix_sha: SHA, options: [{ id: 'post', label: 'Post', post_text: 'Done. Added the test.' }, { id: 'skip', label: "Don't post" }] }));
  assert.equal((await e.tap('Done. Added the test.')).status, 200);
  assert.equal(g.posts().length, 0);
  assert.equal(e.bot.length, 0, 'no bot wake');
  assert.equal(e.cardNow().post_hold.reason, 'not_on_branch');
  assert.equal(e.cardNow().send_error, undefined, 'a GitHub blip is not shown as a failure');
  mode = 'missing'; await e.app.githubSend.sweep();
  assert.equal(g.posts().length, 0);
  mode = 'ok'; await e.app.githubSend.sweep();
  assert.equal(JSON.parse(g.posts()[0].input!).body, 'Done. Added the test.\n\nFixed in abc1234');
  assert.equal(e.bot.length, 0);
});

test('a reply that claims nothing posts as written, with no branch check', async () => {
  const g = ghFor({ compare: () => new Error('must not be called') });
  const e = setupReply(g, replyBoardCard({ options: [{ id: 'post', label: 'Post', post_text: 'The width is capped upstream.' }, { id: 'skip', label: "Don't post" }] }));
  assert.equal((await e.tap('The width is capped upstream.')).status, 200);
  assert.equal(g.posts().length, 1);
  assert.equal(g.calls.some((c) => /compare|pulls\/9001$/.test(c.args.join(' '))), false);
});

test('a held reply on a PR that closed before the commit landed goes back to its bot once, never to Eric', async () => {
  const g = ghFor({ compare: () => new GhApiError('HTTP 404 Not Found', 404), pull: () => pulls('closed') });
  const e = setupReply(g, replyBoardCard({ fix_sha: SHA }));
  const r = await e.tap('Fixed in {commit}: added the test.');
  assert.equal(r.status, 200);
  assert.equal(g.posts().length, 0);
  assert.equal(e.cardNow().send_error, undefined);
  assert.equal(e.cardNow().post_hold.reason, 'returned');
  assert.equal(e.bot.length, 1);
  assert.match(e.bot[0].post_failed.detail, /PR closed before commit abc1234/);
  await e.app.githubSend.sweep();
  assert.equal(e.bot.length, 1);
});

// ---- the board's own Post of an Engineer review card finding (review-auto-post) ----
const URL1 = 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r777';
const FIND = { label: '#1 edge test', n: 1, path: 'app/Service.php', line: 20, severity: 'low', context: 'Why.', body: 'Fixed in {commit}: added `test_edge`.', url: URL1, status: 'pending' };
function setupFinding(g: ReturnType<typeof ghFor>, finding: Json = FIND) {
  const dir = mkdtempSync(join(tmpdir(), 'fix-finding-'));
  const dbPath = join(dir, 'board.db');
  const e = env();
  const db = open(dbPath);
  const board = { updated_at: 'x', asks: [], reviews: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [{
    id: 'engineer-prc-2001-777', title: 'Edge test reply', raised_by: 'Engineer', group: '#2001', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2001',
    question: 'Build the edge test, then reply?', options: [], post_comments: [finding] }] };
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board));
  const bot: Json[] = [];
  const full = async (args: string[], input?: string) => {
    if (args[0] === 'pr') return `${HEAD}\n`;
    return g.gh(args, input);
  };
  const app = createApp(db, e.clock, { ui: { dbPath, webhook: HOOK, fetchImpl: async (_u, init) => (bot.push(JSON.parse(init.body)), { ok: true, status: 200 }), autoPost: { gh: full, env: {}, netRetryMs: [0, 0] } } });
  const stored = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const finding0 = () => stored().decisions[0].post_comments[0];
  const tap = async () => {
    const r = await app.request('/__ab/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      event: 'review.answer', decision_id: 'engineer-prc-2001-777:1', card_id: 'engineer-prc-2001-777', repo: 'rows-backend', pr: 2001, pr_link: 'https://github.com/ROWSHR/rows-backend/pull/2001',
      comment_id: '1', finding: 1, action: 'post', answered_at: new Date().toISOString() }) });
    await app.autoPost.idle();
    return r;
  };
  // Backdate the hold so the next sweep treats it as due (a sweep leaves a fresh state alone for a minute).
  const age = () => { const b = stored(); const a = b.decisions[0].post_comments[0].auto_post; if (a) a.at = '2000-01-01T00:00:00.000Z'; db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b)); };
  const sweep = async () => { age(); await app.autoPost.sweep(); await app.autoPost.idle(); };
  return { app, bot, tap, sweep, finding0, dbPath };
}

test('Post on "Fixed in {commit}" finding is never auto-posted: Engineer is woken once, the row holds; after ab fix-sha it posts only once the commit is on the PR branch', async () => {
  let mode: 'blip' | 'missing' | 'ok' = 'missing';
  const g = ghFor({ compare: () => (mode === 'ok' ? AHEAD : mode === 'blip' ? new GhApiError('HTTP 503 Service Unavailable', 503) : new GhApiError('HTTP 404 Not Found', 404)) });
  const e = setupFinding(g);
  assert.equal((await e.tap()).status, 200);
  assert.equal(g.posts().length, 0, 'the literal {commit} text is never posted');
  assert.equal(e.bot.length, 1, 'Engineer is woken once, to build and push');
  assert.equal(e.finding0().auto_post.state, 'holding');
  assert.equal(e.finding0().auto_post.reason, 'needs_sha');
  await e.sweep();
  assert.equal(g.posts().length, 0);
  assert.equal(e.bot.length, 1, 'the sweep never wakes anyone');

  const fx = run(e.dbPath, 'fix-sha', 'engineer-prc-2001-777', SHA);
  assert.equal(fx.status, 0, fx.stderr);
  assert.equal(e.finding0().fix_sha, SHA);
  await e.sweep();
  assert.equal(g.posts().length, 0, 'the commit is not on the branch yet');
  assert.equal(e.finding0().auto_post.state, 'holding');
  assert.equal(e.finding0().auto_post.reason, 'not_on_branch');
  assert.equal(e.finding0().auto_post.sha, SHA);
  mode = 'blip'; await e.sweep();
  assert.equal(g.posts().length, 0);
  assert.equal(e.finding0().auto_post.state, 'holding', 'a GitHub blip keeps it held, not failed');
  mode = 'ok'; await e.sweep();
  assert.equal(g.posts().length, 1);
  assert.equal(JSON.parse(g.posts()[0].input!).body, 'Fixed in abc1234: added `test_edge`.');
  assert.equal(e.finding0().status, 'posted');
  assert.equal(e.bot.length, 1);
});

test('a finding that names its commit already posts as soon as the commit is on the branch, and one that claims nothing posts at once', async () => {
  const g = ghFor({ compare: () => AHEAD });
  const e = setupFinding(g, { ...FIND, body: 'Fixed in {commit}: x.', fix_sha: SHA });
  await e.tap();
  assert.equal(g.posts().length, 1);
  assert.equal(JSON.parse(g.posts()[0].input!).body, 'Fixed in abc1234: x.');
  const plain = ghFor({ compare: () => new Error('must not be called') });
  const p = setupFinding(plain, { ...FIND, body: 'Why not a guard clause here?' });
  await p.tap();
  assert.equal(plain.posts().length, 1);
  assert.ok(plain.posts()[0].args.includes('repos/ROWSHR/rows-backend/pulls/2001/comments/777/replies'), 'a prc finding replies in its thread');
});

// ---- on deploy: Posts he already tapped that failed go into the outbox (Eric, Dec 10 2026 12:10 PM ET: "So don't show the card.") ----
test('the #2024 shape: a card finding whose {commit} post failed before the outbox is held for its commit by the sweep, off his turn, with no GitHub call', async () => {
  const at = '2026-12-10T16:44:15.382Z';
  const g = ghFor({ compare: () => new Error('must not be called') });
  const e = setupFinding(g, { ...FIND, answered: { at, action: 'post' }, auto_post: { state: 'failed', at: '2026-12-10T17:05:41.924Z', attempt: 2, for: at, reason: 'unprocessable' } });
  assert.equal(findingOnEricsTurn(e.finding0()), false, 'a refused post is never his turn');
  await e.sweep();
  assert.equal(e.finding0().auto_post.state, 'holding');
  assert.equal(e.finding0().auto_post.reason, 'needs_sha');
  assert.deepEqual(e.finding0().answered, { at, action: 'post' }, 'his Post is kept');
  assert.equal(findingOnEricsTurn(e.finding0()), false);
  assert.equal(g.calls.length, 0);
  assert.equal(g.posts().length, 0);
});

test('a reply card whose Post failed before the outbox (send_error, still open) is recorded as his Post and queued; its bot hears it once', async () => {
  const g = ghFor({ compare: () => new Error('must not be called') });
  const e = setupReply(g, replyBoardCard({ id: 'engineer-prc-9374-5550001', options: [{ id: 'post', label: 'Post', post_text: 'Fixed in <commit link once pushed>' }, { id: 'skip', label: "Don't post" }],
    send_error: { message: 'GitHub refused it: unexpected end of JSON input', at: '2026-12-10T17:14:17.369Z' } }));
  await e.app.githubSend.sweep();
  const c = e.cardNow();
  assert.equal(c.answer?.answer_label, 'Post to GitHub', 'off his list');
  assert.equal(c.send_error, undefined);
  assert.equal(c.post_hold.reason, 'needs_sha');
  assert.equal(e.bot.length, 1);
  assert.equal(g.posts().length, 0, 'the placeholder text is never posted');
  await e.app.githubSend.sweep();
  assert.equal(e.bot.length, 1, 'once');
});

// The live shape of engineer-prc-2374-4875894906 (synthetic ids): his Post failed at 12:14 PM ET with send_error, then his answer was delivered
// to the card by hand (answer: custom, answered_by app). The card is answered, so it was never his turn, but the reply was never queued.
const SEND_ERR = { message: 'GitHub refused it: unexpected end of JSON input', at: '2026-12-10T17:14:17.369Z' };
const handAnswer = { answer: 'custom', answer_label: "Yes: make all three changes and reply on Bugbot's thread once the commit is pushed.", answered_by: 'app', answered_at: '2026-12-10T17:14:14.000Z', custom_text: 'Yes: make all three changes.' };
const liveShape = (extra: Json = {}) => replyBoardCard({ id: 'engineer-prc-9374-5550002', post_text: 'Fixed in <commit link once pushed>', options: [{ id: 'fix', label: 'Fix all three' }, { id: 'hold', label: 'Hold' }], send_error: SEND_ERR, answer: handAnswer, ...extra });

test('a failed Post whose card was then answered by hand is queued quietly: held for its commit, its bot is not woken again, nothing posts', async () => {
  const g = ghFor({ compare: () => new Error('must not be called') });
  const e = setupReply(g, liveShape());
  await e.app.githubSend.sweep();
  const c = e.cardNow();
  assert.equal(c.post_hold?.reason, 'needs_sha');
  assert.equal(c.post_hold.text, 'Fixed in <commit link once pushed>');
  assert.equal(c.send_error, undefined);
  assert.equal(c.answer.answer, 'custom', 'his answer is kept as it was');
  assert.equal(e.bot.length, 0, 'its bot already has his answer');
  assert.equal(g.posts().length, 0);
  assert.equal(run(e.dbPath, 'fix-sha', c.id, SHA).status, 0);
});

test("a failed Post followed by Don't post is left alone", async () => {
  const g = ghFor({ compare: () => new Error('must not be called') });
  const e = setupReply(g, liveShape({ answer: { answer: 'skip', answer_label: "Don't post", action: 'decline', answered_at: '2026-12-10T17:20:00.000Z' } }));
  await e.app.githubSend.sweep();
  assert.equal(e.cardNow().post_hold, undefined);
  assert.equal(e.bot.length, 0);
  assert.equal(g.posts().length, 0);
});

test('"Covered in the latest commit" is a fix claim for the board too: with a commit that is not on the PR branch nothing posts; once it is, it posts', async () => {
  let onBranch = false;
  const text = 'Covered in the latest commit: the narrow screen test is added.';
  const g = ghFor({ compare: () => (onBranch ? AHEAD : new GhApiError('HTTP 404 Not Found', 404)) });
  const e = setupReply(g, replyBoardCard({ fix_sha: SHA, options: [{ id: 'post', label: 'Post', post_text: text }, { id: 'skip', label: "Don't post" }] }));
  assert.equal((await e.tap(text)).status, 200);
  await e.app.githubSend.sweep();
  assert.equal(g.posts().length, 0, 'never posted before the push');
  assert.equal(e.cardNow().post_hold.reason, 'not_on_branch');
  onBranch = true;
  await e.app.githubSend.sweep();
  assert.equal(g.posts().length, 1);
  assert.match(JSON.parse(g.posts()[0].input!).body, /^Covered in the latest commit: .*\n\nFixed in abc1234$/);
});
