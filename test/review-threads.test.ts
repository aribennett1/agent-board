import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { GhApiError } from '../src/gh.ts';
import { resolveReplyThread, listReviewThreads, type ThreadGh } from '../src/review-threads.ts';
import { changesRequested, rerequestChangesReviewers } from '../src/rereview.ts';
import { runPrWatch } from '../src/pr-watch.ts';
import { answersCommentError, postCommentsError } from '../src/raise-core.ts';
import { env } from './helpers.ts';

// Synthetic fixtures only: gh is a mock (fake logins, fake ids). Nothing here reaches GitHub.
// Eric, Dec 12 2026 8:36-8:38 PM ET: replies on his own PRs resolve their thread by default (resolve: false opts out for a question);
// reviewers who asked for changes are re-requested once their threads are resolved and CI (not the review gate) is green.
type Json = Record<string, any>;
type Thread = { id: string; isResolved: boolean; comments: { databaseId: number; author: string }[] };
const ERIC = 'aribennett1';
const MATE = 'teammate-one';
let tick = Date.now();
const nextAt = () => new Date((tick += 1000)).toISOString();

/** A gh mock that knows a PR's author, its review threads (paged pageSize at a time), REST comments, replies and the resolve mutation. */
function fakeGh(o: { author?: string; threads?: Thread[]; pageSize?: number; failResolve?: boolean; draft?: boolean; requested?: string[]; failRequest?: boolean } = {}) {
  const calls: { args: string[]; input?: string; pr?: number }[] = [];
  const threads = o.threads ?? [];
  const comments: Json[] = [];
  const size = o.pageSize ?? 100;
  const gh: ThreadGh = async (args, input, pr) => {
    calls.push({ args, input, pr });
    const joined = args.join(' ');
    if (args[0] === 'api' && args[1] === 'user') return ERIC + '\n';
    if (args[1] === 'graphql' && input === undefined) {
      const cur = /^cursor=(.*)$/.exec(args.find((a) => a.startsWith('cursor=')) ?? '')?.[1];
      const start = cur ? Number(cur) : 0;
      const page = threads.slice(start, start + size);
      const more = start + size < threads.length;
      return JSON.stringify({ data: { repository: { pullRequest: { author: { login: o.author ?? ERIC }, reviewThreads: { pageInfo: { hasNextPage: more, endCursor: more ? String(start + size) : null },
        nodes: page.map((t) => ({ id: t.id, isResolved: t.isResolved, comments: { nodes: t.comments.map((c) => ({ databaseId: c.databaseId, author: { login: c.author } })) } })) } } } } });
    }
    if (args[1] === 'graphql') {
      if (o.failResolve) throw new GhApiError('HTTP 502: Bad Gateway', 502);
      const id = JSON.parse(input!).variables.threadId;
      const t = threads.find((x) => x.id === id)!;
      t.isResolved = true;
      return JSON.stringify({ data: { resolveReviewThread: { thread: { id, isResolved: true } } } });
    }
    if (/requested_reviewers/.test(joined)) {
      if (o.failRequest) throw new GhApiError('HTTP 422: Unprocessable', 422);
      return '{}';
    }
    if (/^api repos\/ROWSHR\/[\w-]+\/pulls\/\d+$/.test(joined)) return JSON.stringify({ user: { login: o.author ?? ERIC }, draft: !!o.draft, state: 'open', requested_reviewers: (o.requested ?? []).map((login) => ({ login })) });
    if (args.includes('--slurp')) return JSON.stringify([comments]);
    if (args.includes('POST')) {
      const n = 9000 + comments.length + 1;
      const reply = /comments\/(\d+)\/replies/.exec(joined)?.[1];
      const c = { id: n, html_url: 'https://github.com/ROWSHR/rows-backend/pull/1917#discussion_r' + n, user: { login: ERIC }, body: JSON.parse(input!).body, ...(reply ? { in_reply_to_id: Number(reply) } : {}) };
      comments.push(c);
      const t = reply && threads.find((x) => x.comments.some((k) => k.databaseId === Number(reply)));
      if (t) t.comments.push({ databaseId: n, author: ERIC });
      return JSON.stringify(c);
    }
    throw new Error('unexpected gh call ' + joined);
  };
  const resolves = () => calls.filter((c) => c.args[1] === 'graphql' && c.input !== undefined);
  const reads = () => calls.filter((c) => c.args[1] === 'graphql' && c.input === undefined);
  const posts = () => calls.filter((c) => c.args.includes('POST') && !/requested_reviewers/.test(c.args.join(' ')));
  const requests = () => calls.filter((c) => /requested_reviewers/.test(c.args.join(' ')));
  return { gh, calls, threads, comments, resolves, reads, posts, requests };
}
const thread = (id: string, root: number, author = MATE, isResolved = false): Thread => ({ id, isResolved, comments: [{ databaseId: root, author }] });

// --- the shared helper -------------------------------------------------------------------------------------------------------

test('resolveReplyThread resolves the thread holding the comment on an own PR, across pages', async () => {
  const g = fakeGh({ threads: [thread('T1', 1), thread('T2', 2), thread('T3', 5551)], pageSize: 2 });
  const r = await resolveReplyThread(g.gh, { repo: 'rows-backend', pr: 1917, commentId: '5551' });
  assert.deepEqual(r, { resolved: true, thread_id: 'T3' });
  assert.equal(g.reads().length, 2, 'the second page was read');
  assert.equal(g.resolves().length, 1);
  assert.deepEqual(g.resolves()[0].args, ['api', 'graphql', '--input', '-'], 'the mutation body is on stdin, never on argv');
  assert.match(JSON.parse(g.resolves()[0].input!).query, /resolveReviewThread/);
  assert.equal(g.resolves()[0].pr, 1917, 'the resolve names its PR to gh-guard (GH_GUARD_PR) from board code');
  assert.equal(g.reads()[0].pr, undefined, 'reads name no PR');
});

test('resolveReplyThread: resolve false makes no gh call; a teammate PR, an already resolved thread and a failed mutation never resolve and never throw', async () => {
  const off = fakeGh({ threads: [thread('T1', 5551)] });
  assert.deepEqual(await resolveReplyThread(off.gh, { repo: 'rows-backend', pr: 1917, commentId: '5551', resolve: false }), { resolved: false, reason: 'opted_out' });
  assert.equal(off.calls.length, 0);
  const mate = fakeGh({ author: MATE, threads: [thread('T1', 5551)] });
  assert.equal((await resolveReplyThread(mate.gh, { repo: 'rows-backend', pr: 1917, commentId: '5551', resolve: true }) as Json).reason, 'not_own_pr');
  assert.equal(mate.resolves().length, 0);
  const done = fakeGh({ threads: [thread('T1', 5551, MATE, true)] });
  assert.equal((await resolveReplyThread(done.gh, { repo: 'rows-backend', pr: 1917, commentId: '5551' }) as Json).reason, 'already_resolved');
  assert.equal(done.resolves().length, 0);
  const bad = fakeGh({ threads: [thread('T1', 5551)], failResolve: true });
  const r = await resolveReplyThread(bad.gh, { repo: 'rows-backend', pr: 1917, commentId: '5551' }) as Json;
  assert.equal(r.reason, 'error');
  assert.match(r.detail, /502/);
});

test('listReviewThreads returns every thread with comment authors', async () => {
  const g = fakeGh({ threads: [thread('T1', 1), thread('T2', 2, 'other')], pageSize: 1 });
  const { author, threads } = await listReviewThreads(g.gh, 'ROWSHR/rows-backend', 1917);
  assert.equal(author, ERIC);
  assert.deepEqual(threads.map((t) => [t.id, t.comments[0].author]), [['T1', MATE], ['T2', 'other']]);
});

// --- github_post cards (src/github-post.ts) ------------------------------------------------------------------------------------

const THREAD_URL = 'https://github.com/ROWSHR/rows-backend/pull/1917#discussion_r5551';
const ghCard = (answers: Json | null) => ({
  id: 'engineer-1917-reply', title: 'Reply on #1917', raised_by: 'Engineer', group: 'pr:rows-backend/1917', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1917',
  question: 'Post this reply on #1917?', what_happens_after: 'The board posts it.', created_at: '2026-11-26T10:00:00.000Z',
  options: [{ id: 'post', label: 'Post as written', post_text: 'Good catch, changed it.' }, { id: 'skip', label: "Don't post" }],
  ...(answers ? { answers_comment: answers } : {}),
});
const answers = (extra: Json = {}) => ({ repo: 'rows-backend', pr: 1917, url: THREAD_URL, author: MATE, body: 'Looks off', ...extra });

function postSetup(card: Json, g: ReturnType<typeof fakeGh>) {
  const dir = mkdtempSync(join(tmpdir(), 'resolve-post-'));
  const dbPath = join(dir, 'board.db');
  const e = env();
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [card] }));
  const app = createApp(db, e.clock, { ui: { dbPath, webhook: { url: 'https://hooks.example.test/x', auth: 'Bearer t' }, fetchImpl: async () => ({ ok: true, status: 200 }), githubSend: { gh: g.gh, quickRetry: false } } });
  const tap = () => app.request('/__ab/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'decision.answered', decision_id: card.id, answered_at: nextAt(), answer: 'send', answer_label: 'Post to GitHub', action: 'send' }) });
  const cardNow = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json).decisions[0];
  const notices = () => (db.prepare('SELECT text FROM activity_log').all() as { text: string }[]).map((n) => n.text);
  return { tap, cardNow, notices, app };
}

test('github_post: a thread reply on an own PR (resolve left out) posts once, then resolves the thread and logs it', async () => {
  const g = fakeGh({ threads: [thread('T1', 5551)] });
  const e = postSetup(ghCard(answers()), g);
  assert.equal((await e.tap()).status, 200);
  assert.equal(g.posts().length, 1);
  assert.equal(g.resolves().length, 1);
  assert.equal(g.threads[0].isResolved, true);
  assert.equal(e.cardNow().posted.via, 'board');
  assert.ok(e.notices().some((n) => /Resolved the review thread/.test(n)));
});

test('github_post: answers_comment.resolve false posts the reply and leaves the thread open', async () => {
  const g = fakeGh({ threads: [thread('T1', 5551)] });
  const e = postSetup(ghCard(answers({ resolve: false })), g);
  await e.tap();
  assert.equal(g.posts().length, 1);
  assert.equal(g.reads().length + g.resolves().length, 0);
  assert.equal(g.threads[0].isResolved, false);
});

test('github_post: a reply on a teammate PR never resolves, even with resolve true', async () => {
  const g = fakeGh({ author: MATE, threads: [thread('T1', 5551)] });
  const e = postSetup(ghCard(answers({ resolve: true })), g);
  await e.tap();
  assert.equal(g.posts().length, 1);
  assert.equal(g.resolves().length, 0);
  assert.equal(g.threads[0].isResolved, false);
});

test('github_post: a top-level PR comment never looks for a thread', async () => {
  const g = fakeGh({ threads: [thread('T1', 5551)] });
  const e = postSetup(ghCard(null), g);
  await e.tap();
  assert.equal(g.posts().length, 1);
  assert.match(g.posts()[0].args.join(' '), /issues\/1917\/comments/);
  assert.equal(g.reads().length + g.resolves().length, 0);
});

test('github_post: an already resolved thread is a clean no-op', async () => {
  const g = fakeGh({ threads: [thread('T1', 5551, MATE, true)] });
  const e = postSetup(ghCard(answers()), g);
  await e.tap();
  assert.equal(g.posts().length, 1);
  assert.equal(g.resolves().length, 0);
  assert.equal(e.cardNow().posted.via, 'board');
  assert.equal(e.notices().some((n) => /could not resolve/.test(n)), false);
});

test('github_post: a failed resolve after the reply posted keeps it posted and never posts it again', async () => {
  const g = fakeGh({ threads: [thread('T1', 5551)], failResolve: true });
  const e = postSetup(ghCard(answers()), g);
  await e.tap();
  const c = e.cardNow();
  assert.equal(c.posted.via, 'board');
  assert.equal(c.post_hold ?? null, null);
  await e.tap();
  await e.app.githubSend.sweep();
  assert.equal(g.posts().length, 1, 'no duplicate reply');
  assert.ok(e.notices().some((n) => /could not resolve the review thread/.test(n)));
});

// --- review findings (src/review-auto-post.ts) ---------------------------------------------------------------------------------

function findingSetup(extra: Json, g: ReturnType<typeof fakeGh>) {
  const dir = mkdtempSync(join(tmpdir(), 'resolve-finding-'));
  const dbPath = join(dir, 'board.db');
  const e = env();
  const db = open(dbPath);
  const board = { updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, reviews: [],
    decisions: [{ id: 'engineer-1917-drafts', title: 'Replies', group: '#1917', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1917', question: 'Post the reply on #1917?', options: [],
      post_comments: [{ n: 1, label: '#1 reply', path: 'app/X.php', line: 20, severity: 'low', context: 'Why.', body: 'Changed it, thanks.', status: 'pending', url: THREAD_URL, ...extra }] }] };
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board));
  const app = createApp(db, e.clock, { ui: { dbPath, webhook: { url: 'https://hooks.example.test/qa', auth: 'Bearer t' }, fetchImpl: async () => ({ ok: true, status: 200 }), autoPost: { gh: g.gh, env: {}, netRetryMs: [1, 1] } } });
  const tap = async () => {
    await app.request('/__ab/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'review.answer', decision_id: 'engineer-1917-drafts:1', card_id: 'engineer-1917-drafts', repo: 'rows-backend', pr: 1917, comment_id: '1', finding: 1, action: 'post', answered_at: nextAt() }) });
    await app.autoPost.idle();
  };
  const finding = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json).decisions[0].post_comments[0];
  return { tap, finding };
}

test('review finding: a thread reply on an own PR resolves the thread; resolve false leaves it open; a teammate PR never resolves', async () => {
  const own = fakeGh({ threads: [thread('T1', 5551)] });
  const a = findingSetup({}, own);
  await a.tap();
  assert.equal(own.posts().length, 1);
  assert.equal(a.finding().status, 'posted');
  assert.equal(own.threads[0].isResolved, true);
  const off = fakeGh({ threads: [thread('T1', 5551)] });
  const b = findingSetup({ resolve: false }, off);
  await b.tap();
  assert.equal(off.posts().length, 1);
  assert.equal(off.resolves().length, 0);
  const mate = fakeGh({ author: MATE, threads: [thread('T1', 5551)] });
  const c = findingSetup({ resolve: true }, mate);
  await c.tap();
  assert.equal(mate.posts().length, 1);
  assert.equal(mate.resolves().length, 0);
});

test('review finding: a failed resolve keeps the finding posted', async () => {
  const g = fakeGh({ threads: [thread('T1', 5551)], failResolve: true });
  const a = findingSetup({}, g);
  await a.tap();
  assert.equal(a.finding().status, 'posted');
  assert.equal(g.posts().length, 1);
});

// --- re-request review (src/rereview.ts) --------------------------------------------------------------------------------------

const check = (name: string, state: 'pass' | 'fail' | 'run') => ({ __typename: 'CheckRun', name, status: state === 'run' ? 'IN_PROGRESS' : 'COMPLETED', conclusion: state === 'pass' ? 'SUCCESS' : state === 'fail' ? 'FAILURE' : null, detailsUrl: 'https://ci.example.test/' + name });
const gate = { __typename: 'StatusContext', context: 'review-gate', state: 'PENDING', targetUrl: '' };
const review = (login: string, state: string, id: number, at: string) => ({ author: { login, __typename: 'User' }, state, submittedAt: at, url: 'https://github.com/ROWSHR/rows-backend/pull/1917#pullrequestreview-' + id });
const prData = (o: { reviews?: Json[]; checks?: Json[]; draft?: boolean } = {}) => ({
  url: 'https://github.com/ROWSHR/rows-backend/pull/1917', isDraft: !!o.draft, headRefOid: 'abc123',
  reviews: { nodes: o.reviews ?? [review(MATE, 'CHANGES_REQUESTED', 101, '2026-12-01T10:00:00Z')] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [check('tests', 'pass'), check('flaky-tests', 'pass'), gate] } } } }] },
});
const NOW = new Date('2026-12-12T20:40:00-05:00');
const run = (db: any, data: Json, g: ReturnType<typeof fakeGh>) => rerequestChangesReviewers(db, { repo: 'rows-backend', pr: 1917, data, now: NOW, gh: g.gh });

test('rereview: changes requested, every thread by that reviewer resolved, tests and flaky tests green, review-gate pending -> re-requested once, logged', async () => {
  const e = env();
  const g = fakeGh({ threads: [thread('T1', 1, MATE, true), thread('T2', 2, 'someone-else', false)] });
  const r = await run(e.db, prData(), g);
  assert.deepEqual(r.requested, [MATE]);
  assert.equal(g.requests().length, 1);
  assert.deepEqual(g.requests()[0].args, ['api', '--method', 'POST', 'repos/ROWSHR/rows-backend/pulls/1917/requested_reviewers', '--input', '-']);
  assert.deepEqual(JSON.parse(g.requests()[0].input!), { reviewers: [MATE] });
  const log = e.db.prepare("SELECT text, category FROM activity_log WHERE kind = 'review_rerequest'").all() as Json[];
  assert.equal(log.length, 1);
  assert.equal(log[0].category, 'internal');
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM ui_notifications').get()!.n, 0, 'never a notification to Eric');
  // Same review id again: never asked twice (they may have declined or removed themselves).
  await run(e.db, prData(), g);
  assert.equal(g.requests().length, 1);
});

test('rereview: no review threads by the reviewer counts as all resolved', async () => {
  const e = env();
  const g = fakeGh({ threads: [] });
  assert.deepEqual((await run(e.db, prData(), g)).requested, [MATE]);
});

test('rereview: an unresolved thread by that reviewer waits', async () => {
  const e = env();
  const g = fakeGh({ threads: [thread('T1', 1, MATE, true), thread('T2', 2, MATE, false)] });
  const r = await run(e.db, prData(), g);
  assert.deepEqual(r.requested, []);
  assert.deepEqual(r.waiting, [{ reviewer: MATE, why: 'unresolved_threads' }]);
  assert.equal(g.requests().length, 0);
  g.threads[1].isResolved = true;
  assert.deepEqual((await run(e.db, prData(), g)).requested, [MATE], 'asked once the last thread is resolved');
});

test('rereview: regular or flaky tests pending or failing -> no request (the review gate alone does not count)', async () => {
  for (const checks of [[check('tests', 'run'), check('flaky-tests', 'pass'), gate], [check('tests', 'pass'), check('flaky-tests', 'fail'), gate], [check('tests', 'fail'), check('flaky-tests', 'pass')], [gate]]) {
    const e = env();
    const g = fakeGh({ threads: [] });
    const r = await run(e.db, prData({ checks }), g);
    assert.equal(r.skipped, 'ci_not_green');
    assert.equal(g.calls.length, 0);
  }
});

test('rereview: draft PRs and teammate PRs are skipped; an already requested reviewer is not asked again', async () => {
  const d = fakeGh({ threads: [] });
  assert.equal((await run(env().db, prData({ draft: true }), d)).skipped, 'draft');
  assert.equal(d.requests().length, 0);
  const m = fakeGh({ author: MATE, threads: [] });
  assert.equal((await run(env().db, prData(), m)).skipped, 'not_own_pr');
  assert.equal(m.requests().length, 0);
  const e = env();
  const a = fakeGh({ threads: [], requested: [MATE] });
  assert.deepEqual((await run(e.db, prData(), a)).requested, []);
  assert.equal(a.requests().length, 0);
  const b = fakeGh({ threads: [] });
  assert.deepEqual((await run(e.db, prData(), b)).requested, [], 'that review id stays handled after they were already requested');
});

test('rereview: a NEW changes-requested review (new id) is re-requested again once resolved and green', async () => {
  const e = env();
  const g = fakeGh({ threads: [thread('T1', 1, MATE, true)] });
  await run(e.db, prData(), g);
  assert.equal(g.requests().length, 1);
  const again = prData({ reviews: [review(MATE, 'CHANGES_REQUESTED', 101, '2026-12-01T10:00:00Z'), review(MATE, 'CHANGES_REQUESTED', 202, '2026-12-05T10:00:00Z')] });
  g.threads.push(thread('T2', 2, MATE, false));
  await run(e.db, again, g);
  assert.equal(g.requests().length, 1, 'waits on the new unresolved thread');
  g.threads[1].isResolved = true;
  await run(e.db, again, g);
  assert.equal(g.requests().length, 2);
});

test('rereview: a refused request frees its claim so the next pass tries again', async () => {
  const e = env();
  const g = fakeGh({ threads: [], failRequest: true });
  assert.deepEqual((await run(e.db, prData(), g)).requested, []);
  const ok = fakeGh({ threads: [] });
  assert.deepEqual((await run(e.db, prData(), ok)).requested, [MATE]);
});

test('changesRequested: latest non-comment review per human counts; comments, approvals after, bots and Eric do not', () => {
  const data = prData({ reviews: [
    review('a-dev', 'CHANGES_REQUESTED', 1, '2026-12-01T10:00:00Z'), review('a-dev', 'COMMENTED', 2, '2026-12-02T10:00:00Z'),
    review('b-dev', 'CHANGES_REQUESTED', 3, '2026-12-01T10:00:00Z'), review('b-dev', 'APPROVED', 4, '2026-12-02T10:00:00Z'),
    { ...review('cursor', 'CHANGES_REQUESTED', 5, '2026-12-01T10:00:00Z'), author: { login: 'cursor', __typename: 'Bot' } },
    review(ERIC, 'CHANGES_REQUESTED', 6, '2026-12-01T10:00:00Z'),
  ] });
  assert.deepEqual(changesRequested(data).map((c) => [c.reviewer, c.reviewId]), [['a-dev', '1']]);
});

test('pr-watch runs the re-request on an own PR after its first pass, never on a taken-over PR', async () => {
  const e = env();
  const g = fakeGh({ threads: [] });
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 1917 }, { repo: 'rows-backend', number: 1918, takeover: true }], prData: () => prData(), work: false as const, rereview: rerequestChangesReviewers, rereviewGh: g.gh, agentId: 'test' };
  const send = async () => true;
  const WED = new Date('2026-12-09T15:00:00-05:00'); // a weekday, clear of the Shabbos gate
  await runPrWatch(e.db, WED, send, deps);
  assert.equal(g.requests().length, 0, 'the seeding pass changes nothing');
  await runPrWatch(e.db, new Date(WED.getTime() + 60_000), send, deps);
  assert.equal(g.requests().length, 1);
  assert.match(g.requests()[0].args.join(' '), /pulls\/1917\/requested_reviewers/);
});

test('cards: answers_comment.resolve and post_comments[i].resolve take true or false and nothing else', () => {
  const ac = { author: MATE, pr: 1917, url: THREAD_URL, body: 'Looks off' };
  assert.equal(answersCommentError({ ...ac, resolve: false }), null);
  assert.equal(answersCommentError({ ...ac, resolve: true }), null);
  assert.match(String(answersCommentError({ ...ac, resolve: 'no' })), /resolve must be true or false/);
  const pc = { label: '#1 reply', path: 'app/X.php', body: 'Why?' };
  assert.equal(postCommentsError([{ ...pc, resolve: false }]), null);
  assert.match(String(postCommentsError([{ ...pc, resolve: 0 }])), /resolve must be true or false/);
});
