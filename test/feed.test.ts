import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { normalizePr, normalizeTicket, readFeed, refreshFeed, startFeedTimer, type Gh } from '../src/feed.ts';
import { boardVersion } from '../src/version.ts';
import { env, abEnv } from './helpers.ts';

const prNode = (n: number, extra: Record<string, any> = {}) => ({
  number: n, title: `PR ${n}`, url: `https://github.com/ROWSHR/rows-backend/pull/${n}`, isDraft: false, body: 'Adds a thing.', additions: 120, deletions: 30, changedFiles: 4,
  reviewDecision: null, mergeable: 'MERGEABLE', createdAt: '2026-11-26T10:00:00Z', updatedAt: '2026-11-26T12:00:00Z', headRefName: 'feat', baseRefName: 'dev', headRefOid: 'abc123',
  repository: { nameWithOwner: 'ROWSHR/rows-backend', name: 'rows-backend' }, author: { login: 'sam' },
  labels: { nodes: [{ name: 'Ready For Review!', color: '0e8a16' }] }, comments: { totalCount: 2 }, reviews: { totalCount: 1 },
  reviewThreads: { nodes: [
    { id: 'PRRT_1', isResolved: false, comments: { totalCount: 3, nodes: [{ author: { login: 'ann' }, path: 'a.php', body: 'Rename this', url: 'https://github.com/c/1' }] } },
    { isResolved: true, comments: { totalCount: 1, nodes: [{ author: { login: 'bo' }, path: 'b.php', body: 'ok', url: '' }] } },
  ] },
  reviewRequests: { nodes: [] }, latestReviews: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', conclusion: 'SUCCESS', status: 'COMPLETED' }] } } } }] },
  ...extra,
});

/** The per-PR review gate comment query, as opposed to the search, the by-number fetch and the status detail. */
const isGateCall = (c: string[]) => c.some((a) => a.startsWith('query=') && a.includes('comments(first: 50)'));
const fakeGh = (mine: any[], others: any[], gates: Record<number, any> = {}): Gh & { calls: string[][] } => {
  const f = (async (args: string[]) => {
    f.calls.push(args);
    if (args[0] === 'api' && args[1] === 'user') return 'aribennett1\n';
    if (isGateCall(args)) {
      const g = gates[Number(args.find((a) => a.startsWith('number='))!.slice(7))];
      if (g instanceof Error) throw g;
      return JSON.stringify({ data: { repository: { pullRequest: { comments: { nodes: g ?? [] } } } } });
    }
    const q = args.find((a) => a.startsWith('q='))!;
    return JSON.stringify({ data: { search: { nodes: q.includes('author:aribennett1') && !q.includes('-author') ? mine : others } } });
  }) as Gh & { calls: string[][] };
  f.calls = [];
  return f;
};
/** The per-PR status detail query (reviews, timeline), as opposed to the search and the by-number fetch. */
const isStatusCall = (c: string[]) => c.some((a) => a.startsWith('query=') && a.includes('timelineItems'));
const NOW = () => new Date('2026-11-26T17:41:00Z');

test('normalizePr counts queued check runs and keeps the oldest queued start time; a running check is pending but not queued', () => {
  const roll = (nodes: any[]) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING', contexts: { nodes } } } }] } });
  const p = normalizePr(prNode(8, roll([
    { __typename: 'CheckRun', name: 'test', status: 'QUEUED', conclusion: null, startedAt: '2026-11-26T14:00:00Z' },
    { __typename: 'CheckRun', name: 'lint', status: 'QUEUED', conclusion: null, startedAt: '2026-11-26T13:00:00Z' },
    { __typename: 'CheckRun', name: 'Bugbot', status: 'IN_PROGRESS', conclusion: null, startedAt: '2026-11-26T12:00:00Z' },
    { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-11-26T11:00:00Z' },
  ])), 'aribennett1');
  assert.deepEqual([p.ci, p.checks.pending, p.checks.queued, p.checks.queued_since, p.checks.passed], ['pending', 3, 2, '2026-11-26T13:00:00Z', 1]);
  const none = normalizePr(prNode(9, roll([{ __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: null }])), 'aribennett1');
  assert.deepEqual([none.checks.queued, none.checks.queued_since], [0, null]);
});

test('normalizePr keeps labels, comment count, lines, checks, review state, unresolved comments and the description', () => {
  const p = normalizePr(prNode(5, { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'aribennett1' } }] } }), 'aribennett1');
  assert.equal(p.repo, 'rows-backend');
  assert.equal(p.who, 'Your review requested');
  assert.equal(p.state, 'ready');
  assert.equal(p.ci, 'passing');
  assert.equal(p.comments, 2 + 3 + 1);
  assert.deepEqual([p.additions, p.deletions, p.files], [120, 30, 4]);
  assert.deepEqual(p.labels, [{ name: 'Ready For Review!', color: '0e8a16' }]);
  assert.equal(p.unresolved_count, 1);
  assert.deepEqual(p.unresolved, [{ id: 'PRRT_1', author: 'ann', path: 'a.php', body: 'Rename this', url: 'https://github.com/c/1' }]);
  assert.equal(p.body, 'Adds a thing.');
  assert.equal(p.head_sha, 'abc123');
  assert.deepEqual(normalizePr(prNode(7, { latestReviews: { nodes: [{ state: 'CHANGES_REQUESTED', author: { login: 'ann' } }, { state: 'APPROVED', author: { login: 'bo' } }] } }), 'x').changes_requested_by, ['ann']);
  const bad = normalizePr(prNode(6, { isDraft: true, reviewDecision: 'CHANGES_REQUESTED', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ __typename: 'CheckRun', name: 'lint', conclusion: 'FAILURE', status: 'COMPLETED' }] } } } }] } }), 'aribennett1');
  assert.deepEqual([bad.state, bad.ci, bad.checks.failing], ['draft', 'failing', ['lint']]);
  assert.equal(normalizePr(prNode(7, { reviewDecision: 'CHANGES_REQUESTED' }), 'x').state, 'changes requested');
});

test('normalizeTicket keeps the Linear status, priority, project, labels and linked PRs', () => {
  const t = normalizeTicket({ identifier: 'ROWS-9', title: 'Do it', url: 'https://linear.app/x', priority: 2, priorityLabel: 'High', state: { name: 'In Review', type: 'started', color: '#fff' }, project: { name: 'Payroll' }, labels: { nodes: [{ name: 'BE', color: '#000' }] }, attachments: { nodes: [{ url: 'https://github.com/a/b/pull/3' }, { url: 'https://figma.com/x' }] }, updatedAt: 'now' });
  assert.deepEqual([t.id, t.status, t.priority_label, t.project, t.prs], ['ROWS-9', 'In Review', 'High', 'Payroll', ['https://github.com/a/b/pull/3']]);
});

const linearIssues = async (query: string, key: string, asked: { query: string; key: string }[]) => (asked.push({ query, key }), { issues: { nodes: [{ identifier: 'ROWS-1', title: 'T', url: 'u', priority: 1, priorityLabel: 'Urgent', state: { name: 'In Progress', type: 'started' }, updatedAt: 'x' }] } });

test('refreshFeed fetches GitHub with gh, no bot involved, and does not call Linear while My tickets is hidden', async () => {
  const e = env();
  const gh = fakeGh([prNode(1), prNode(2)], [prNode(3)]);
  const asked: { query: string; key: string }[] = [];
  const f = await refreshFeed(e.db, { gh, now: NOW, linearKey: 'lin_key', linear: (query, key) => linearIssues(query, key, asked) });
  assert.deepEqual([f.mine.length, f.others.length, f.tickets.length], [2, 1, 0]);
  assert.ok(f.github.ok);
  assert.equal(f.linear.enabled, false);
  assert.equal(asked.length, 0);
  assert.ok(gh.calls.every((c) => c[0] === 'api'), 'only read-only gh api calls');
  const qs = gh.calls.filter((c) => c.includes('graphql') && !isStatusCall(c) && !isGateCall(c)).map((c) => c.find((a) => a.startsWith('q=')) ?? '');
  assert.equal(qs.length, 2);
  assert.ok(qs.every((q) => q.includes('org:ROWSHR')), 'only PRs in the ROWSHR org');
  assert.ok(qs.some((q) => q.includes('author:aribennett1') && !q.includes('-author')));
  assert.ok(qs.some((q) => q.includes('involves:aribennett1') && q.includes('-author:aribennett1')));
  // the stored JSON holds no secret
  assert.ok(!JSON.stringify(readFeed(e.db)).includes('lin_key'));
});

test('Linear still fetches when linearEnabled is turned back on', async () => {
  const e = env();
  const asked: { query: string; key: string }[] = [];
  const f = await refreshFeed(e.db, { gh: fakeGh([prNode(1)], []), now: NOW, linearKey: 'lin_key', linearEnabled: true, linear: (query, key) => linearIssues(query, key, asked) });
  assert.deepEqual([f.tickets.length, f.linear.ok, f.linear.enabled], [1, true, true]);
  assert.equal(asked.length, 1);
  assert.match(asked[0].query, /isMe/);
  assert.equal(readFeed(e.db)!.tickets[0].id, 'ROWS-1');
});

test('when Linear is on and no key is set, tickets are empty and say why; GitHub still fills', async () => {
  const e = env();
  const f = await refreshFeed(e.db, { gh: fakeGh([prNode(1)], []), now: NOW, linearKey: '', linearEnabled: true });
  assert.equal(f.linear.configured, false);
  assert.equal(f.linear.enabled, true);
  assert.match(f.linear.error, /LINEAR_API_KEY/);
  assert.equal(f.mine.length, 1);
  assert.equal(f.tickets.length, 0);
});

test('a source that fails keeps its last good list and records the error', async () => {
  const e = env();
  await refreshFeed(e.db, { gh: fakeGh([prNode(1)], [prNode(3)]), now: NOW, linearKey: '' });
  const f = await refreshFeed(e.db, { gh: (async () => { throw new Error('gh: HTTP 504'); }) as Gh, now: NOW, linearKey: '' });
  assert.equal(f.github.ok, false);
  assert.equal(f.github.error, 'gh: HTTP 504');
  assert.equal(f.mine.length, 1);
  assert.equal(f.others.length, 1);
});

test('the board feed serves tickets, mine and others from the server fetch, ignoring anything a bot wrote with ab', async () => {
  const e = env();
  e.db.prepare('INSERT INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run('board', JSON.stringify({ decisions: [], glance: { waiting: [], tickets: [{ id: 'BOT-1', title: 'x', status: 's' }], others: [{ title: 'bot pr', author: 'a', who: 'w', link: 'l' }], mine: [{ repo: 'r', number: 1, title: 't', link: 'l', state: 'ready' }] } }), 'now');
  const app = createApp(e.db, e.clock, { ui: { timeZone: 'UTC' } });
  let feed = await (await app.request('/__ab/board')).json();
  assert.deepEqual([feed.glance.tickets, feed.glance.mine, feed.glance.others], [[], [], []]);
  assert.equal(feed.feed, null);
  await refreshFeed(e.db, { gh: fakeGh([prNode(1)], [prNode(3), prNode(4)]), now: NOW, linearKey: '' });
  feed = await (await app.request('/__ab/board')).json();
  assert.deepEqual([feed.glance.mine.length, feed.glance.others.length], [1, 2]);
  assert.equal(feed.glance.mine[0].number, 1);
  assert.equal(feed.feed.github.ok, true);
  assert.equal(feed.feed.linear.configured, false);
});

test('a fetch changes the version hash, so the open board picks it up', async () => {
  const e = env();
  const before = boardVersion(e.db);
  await refreshFeed(e.db, { gh: fakeGh([prNode(1)], []), now: NOW, linearKey: '' });
  assert.notEqual(boardVersion(e.db), before);
});

test('the refresh route fetches now, and is limited to one run per 15 seconds', async () => {
  const e = env();
  const gh = fakeGh([prNode(1)], []);
  const app = createApp(e.db, e.clock, { ui: { feed: { gh, now: NOW, linearKey: '' } } });
  const post = () => app.request('/__ab/feed/refresh', { method: 'POST', headers: { Host: 'board.test' } });
  assert.equal((await (await post()).json()).github, true);
  const callsAfterFirst = gh.calls.length;
  assert.equal((await (await post()).json()).skipped, true);
  assert.equal(gh.calls.length, callsAfterFirst);
});

test('the timer runs once at start and then on each tick, never overlapping', async () => {
  const e = env();
  let n = 0;
  let release!: () => void;
  const slow: Gh = async (args) => {
    if (args[1] === 'user') { n++; await new Promise<void>((r) => (release = r)); return 'me'; }
    return JSON.stringify({ data: { search: { nodes: [] } } });
  };
  const stop = startFeedTimer(e.db, { gh: slow, linearKey: '' }, 5);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(n, 1, 'ticks are skipped while a run is in flight');
  release();
  await new Promise((r) => setTimeout(r, 40));
  release?.();
  stop();
  assert.ok(n >= 2);
});

test('ab ask keeps who the answer was sent to (to_bot) and ignores an unknown name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-ask-'));
  const dbPath = join(dir, 'board.db');
  open(dbPath).close();
  const run = (input: unknown) => execFileSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'ab.mjs'), 'ask', '-'], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1' }, input: JSON.stringify(input), encoding: 'utf8' });
  run({ event: 'item.message', message_id: 'm1', item_id: 'd1', item_section: 'decision', item_title: 'T', text: 'hi', sent_at: '2026-11-26T17:00:00Z', to_bot: 'QA' });
  run({ event: 'item.message', message_id: 'm2', item_id: 'd1', item_section: 'decision', item_title: 'T', text: 'again', sent_at: '2026-11-26T17:01:00Z', to_bot: 'Nobody' });
  const db = open(dbPath);
  const board = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const byId = Object.fromEntries(board.asks.map((a: any) => [a.id, a]));
  assert.equal(byId.m1.to_bot, 'QA');
  assert.equal(byId.m2.to_bot, undefined);
});

// QA drafts on a PR where GitHub does not ask for Eric's review: the server adds the row itself, from the stored drafts.
const putBoard = (db: any, reviews: unknown[]) => db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now') ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify({ decisions: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, reviews }));
const draft = (pr: number, statuses: string[], extra: Record<string, unknown> = {}) => ({ repo: 'rows-backend', pr, verdict: 'comment', comments: statuses.map((status, i) => ({ id: `c${i + 1}`, severity: 'medium', path: 'a.php', line: 1, context: 'Story for Eric.', body: 'x', status })), ...extra });
const ghWithPrs = (others: any[], byNumber: Record<number, any>): Gh & { calls: string[][] } => {
  const base = fakeGh([], others);
  const f = (async (args: string[]) => {
    const n = args.find((a) => a.startsWith('number='));
    if (n) { f.calls.push(args); const pr = byNumber[Number(n.slice(7))]; if (pr instanceof Error) throw pr; return JSON.stringify({ data: { repository: { pullRequest: pr ?? null } } }); }
    return base(args);
  }) as Gh & { calls: string[][] };
  f.calls = base.calls;
  return f;
};

test('a PR with pending QA drafts gets a "Not requested, QA drafted" row even when Eric is not a requested reviewer', async () => {
  const e = env();
  putBoard(e.db, [
    draft(2004, ['pending', 'pending']),
    draft(3, ['pending']), // already on the list through involves:
    draft(1737, ['pending']), // merged since: no row
    draft(1900, ['posted', 'skipped']), // nothing left pending: no row
    draft(1901, ['pending'], { done: true }), // review marked done: no row
    draft(1902, ['pending']), // gh fails for this one: only this row is missing
  ]);
  const gh = ghWithPrs([prNode(3, { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'aribennett1' } }] } })], {
    2004: { ...prNode(2004, { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'joelsaxton1' } }, { requestedReviewer: { __typename: 'User', login: 'zachflower' } }] } }), state: 'OPEN' },
    1737: { ...prNode(1737), state: 'MERGED' },
    1902: new Error('HTTP 502'),
  });
  const f = await refreshFeed(e.db, { gh, now: NOW });
  assert.ok(f.github.ok);
  assert.deepEqual(f.others.map((p: any) => [p.number, p.who, p.qa_drafted ?? false]), [[3, 'Your review requested', false], [2004, 'Not requested, QA drafted', true]]);
  const asked = gh.calls.filter((c) => c.some((a) => a.startsWith('number=')) && !isStatusCall(c)).map((c) => [c.find((a) => a.startsWith('owner=')), c.find((a) => a.startsWith('name=')), c.find((a) => a.startsWith('number='))]);
  assert.deepEqual(asked, [['owner=ROWSHR', 'name=rows-backend', 'number=2004'], ['owner=ROWSHR', 'name=rows-backend', 'number=1737'], ['owner=ROWSHR', 'name=rows-backend', 'number=1902']]);
  assert.ok(gh.calls.every((c) => c[0] === 'api'), 'read-only gh api calls only');
  // The board the UI reads carries the row, with the same facts as a search row.
  const app = createApp(e.db, e.clock, { ui: { timeZone: 'UTC' } });
  const b = await (await app.request('/__ab/board')).json() as any;
  const row = b.glance.others.find((p: any) => p.number === 2004);
  assert.equal(row.who, 'Not requested, QA drafted');
  assert.deepEqual([row.ci, row.additions, row.labels[0].name], ['passing', 120, 'Ready For Review!']);
});

test('the timer picks up a new QA draft within seconds instead of waiting for the next two-minute run', async () => {
  const e = env();
  let users = 0;
  const gh: Gh = async (args) => (args[1] === 'user' ? (users++, 'aribennett1') : JSON.stringify({ data: { search: { nodes: [] }, repository: { pullRequest: null } } }));
  const stop = startFeedTimer(e.db, { gh }, 60_000, 10);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(users, 1);
  putBoard(e.db, [draft(2004, ['pending'])]);
  await new Promise((r) => setTimeout(r, 45));
  stop();
  assert.ok(users >= 2, 'a changed draft list triggers a run');
});

test('ab reviews stores drafts for a PR that does not request Eric\'s review', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-reviews-'));
  const dbPath = join(dir, 'board.db');
  open(dbPath).close();
  execFileSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'ab.mjs'), 'reviews', '-'], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1' }, input: JSON.stringify([draft(2004, ['pending', 'pending'])]), encoding: 'utf8' });
  const db = open(dbPath);
  const board = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  assert.deepEqual(board.reviews.map((r: any) => [r.pr, r.comments.length]), [[2004, 2]]);
});

test('the involves search follows every page, so a list longer than 30 keeps its oldest rows', async () => {
  const e = env();
  const pages: Record<string, any> = {
    '': { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: Array.from({ length: 30 }, (_, i) => prNode(100 + i)) },
    c1: { pageInfo: { hasNextPage: false, endCursor: 'c2' }, nodes: [prNode(200), prNode(129)] },
  };
  const gh: Gh = async (args) => {
    if (args[1] === 'user') return 'aribennett1';
    const q = args.find((a) => a.startsWith('q='))!;
    if (!q.includes('-author')) return JSON.stringify({ data: { search: { nodes: [] } } });
    const after = args.find((a) => a.startsWith('after='))?.slice(6) ?? '';
    return JSON.stringify({ data: { search: pages[after] } });
  };
  const f = await refreshFeed(e.db, { gh, now: NOW });
  assert.equal(f.others.length, 31, 'both pages, a repeat counted once');
  assert.ok(f.others.some((p: any) => p.number === 200));
});

test('a drafted PR the search missed keeps "Your review requested" when GitHub does ask for Eric', async () => {
  const e = env();
  putBoard(e.db, [draft(1796, ['pending'])]);
  const gh = ghWithPrs([], { 1796: { ...prNode(1796, { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'aribennett1' } }] } }), state: 'OPEN' } });
  const f = await refreshFeed(e.db, { gh, now: NOW });
  assert.deepEqual(f.others.map((p: any) => [p.number, p.who, p.qa_drafted ?? false]), [[1796, 'Your review requested', false]]);
});

test('normalizePr emits my_review (with stale), and other requested reviewers', () => {
  const rev = (state: string, oid: string, login = 'me') => ({ state, submittedAt: '2026-11-20T10:00:00Z', commit: { oid }, author: { login } });
  const reqs = { nodes: [{ requestedReviewer: { __typename: 'User', login: 'me' } }, { requestedReviewer: { __typename: 'User', login: 'bob' } }, { requestedReviewer: { __typename: 'Team', name: 'core' } }] };
  const fresh = normalizePr(prNode(8, { headRefOid: 'abc123', latestReviews: { nodes: [rev('APPROVED', 'abc123'), rev('COMMENTED', 'zzz', 'bob')] }, reviewRequests: reqs }), 'me');
  assert.deepEqual(fresh.my_review, { state: 'APPROVED', submitted_at: '2026-11-20T10:00:00Z', commit_oid: 'abc123', stale: false });
  assert.deepEqual(fresh.other_requested, ['bob', 'core']);
  assert.equal(normalizePr(prNode(8, { headRefOid: 'def456', latestReviews: { nodes: [rev('APPROVED', 'abc123')] } }), 'me').my_review.stale, true);
  assert.equal(normalizePr(prNode(8, { latestReviews: { nodes: [rev('DISMISSED', 'abc123')] } }), 'me').my_review.state, null);
  assert.equal(normalizePr(prNode(8, {}), 'me').my_review.state, null);
});

test('Others\' PRs get pr_status from the full review history, the commit timeline and QA\'s records; a failed detail fetch keeps the last status', async () => {
  const e = env();
  const detail = (over: Record<string, any> = {}) => ({ data: { repository: { pullRequest: {
    state: 'OPEN', mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED', headRefOid: 'abc123',
    reviews: { nodes: [
      { state: 'COMMENTED', submittedAt: '2026-11-26T11:00:00Z', author: { login: 'aribennett1' }, commit: { oid: 'abc123' } },
      { state: 'COMMENTED', submittedAt: '2026-11-26T11:30:00Z', author: { login: 'ann' }, commit: { oid: 'abc123' } },
    ] },
    comments: { nodes: [] }, reviewThreads: { nodes: [] },
    timelineItems: { nodes: [
      { __typename: 'PullRequestCommit', commit: { oid: 'abc123', committedDate: '2026-11-26T09:00:00Z', parents: { totalCount: 1 }, messageHeadline: 'work' } },
      { __typename: 'ReviewRequestedEvent', createdAt: '2026-11-26T12:00:00Z', requestedReviewer: { login: 'aribennett1' } },
    ] },
    ...over,
  } } } });
  let fail = false;
  const base = fakeGh([], [prNode(3)]);
  const gh: Gh = async (args) => {
    if (!isStatusCall(args)) return base(args);
    if (fail) throw new Error('gh: HTTP 502');
    return JSON.stringify(detail());
  };
  const qaRecords = (repo: string, pr: number) => (repo === 'ROWSHR/rows-backend' && pr === 3 ? [{ sha: 'abc123', at: '2026-11-26T12:30:00Z' }] : []);
  const f = await refreshFeed(e.db, { gh, now: NOW, linearKey: '', qaRecords });
  assert.deepEqual(f.others[0].pr_status, { did: 'commented', rereq_at: '2026-11-26T12:00:00Z', waiting: ['You (QA checked, nothing new; approve or not)'] });
  fail = true;
  const again = await refreshFeed(e.db, { gh, now: NOW, linearKey: '', qaRecords });
  assert.deepEqual(again.others[0].pr_status, f.others[0].pr_status);
});

test('normalizePr adds approved_by, change_requests and answered / not answered threads with short plain gists', () => {
  const t = (id: string, author: string, body: string, extra: Record<string, any> = {}) => ({
    id, isResolved: false, comments: { totalCount: 1, nodes: [{ author: { login: author }, path: 'a.php', body, url: `https://github.com/c/${id}`, createdAt: '2026-11-26T11:00:00Z' }] },
    last: { nodes: [{ author: { login: author }, body, url: `https://github.com/c/${id}`, createdAt: '2026-11-26T11:00:00Z' }] }, ...extra,
  });
  const long = `**Please** rename [this](https://x.example/y) \`foo\`\n\n\n${'word '.repeat(60)}`;
  const p = normalizePr(prNode(9, {
    latestReviews: { nodes: [
      { state: 'APPROVED', author: { login: 'cy' } },
      { state: 'CHANGES_REQUESTED', author: { login: 'ann' }, body: '', url: 'https://github.com/r/1' },
      { state: 'CHANGES_REQUESTED', author: { login: 'dee' }, body: 'Needs a **test**.\nPlease.', url: 'https://github.com/r/2', submittedAt: '2026-11-26T12:00:00Z' },
    ] },
    reviewThreads: { nodes: [
      t('T1', 'ann', long),
      t('T2', 'bo', 'Why?', { comments: { totalCount: 2, nodes: [{ author: { login: 'bo' }, path: 'b.php', body: 'Why?', url: 'u2', createdAt: '2026-11-26T11:00:00Z' }] }, last: { nodes: [{ author: { login: 'me' }, body: 'Because **speed**', url: 'u3', createdAt: '2026-11-26T11:30:00Z' }] } }),
      t('T3', 'cy', 'Nit', { isResolved: true }),
      t('T4', 'me', 'my own thread'),
    ] },
  }), 'me');
  assert.deepEqual(p.approved_by, ['cy']);
  assert.deepEqual(p.change_requests, [
    { by: 'ann', gist: p.threads[0].gist, url: 'https://github.com/c/T1', at: undefined },
    { by: 'dee', gist: 'Needs a test. Please.', url: 'https://github.com/r/2', at: '2026-11-26T12:00:00Z' },
  ]);
  assert.deepEqual(p.threads.map((x: any) => x.id), ['T1', 'T2', 'T3'], 'his own thread is skipped');
  assert.ok(p.threads[0].gist.length <= 120 && p.threads[0].gist.startsWith('Please rename this foo word'));
  assert.ok(!/[*`\n\[]/.test(p.threads[0].gist));
  assert.equal(p.threads[0].reply, null);
  assert.deepEqual(p.threads[1].reply, { gist: 'Because speed', at: '2026-11-26T11:30:00Z', url: 'u3' });
  assert.equal(p.threads[2].resolved, true);
  assert.equal(p.threads[2].reply, null);
  // the old fields stay
  assert.deepEqual(p.changes_requested_by, ['ann', 'dee']);
  assert.equal(p.unresolved_count, 3);
});

test('normalizePr caps threads at 40 and copes with a node that has no last comment', () => {
  const nodes = Array.from({ length: 50 }, (_, i) => ({ id: `T${i}`, isResolved: false, comments: { totalCount: 1, nodes: [{ author: { login: 'ann' }, body: 'x', url: 'u', createdAt: 'c' }] } }));
  const p = normalizePr(prNode(10, { reviewThreads: { nodes } }), 'me');
  assert.equal(p.threads.length, 40);
  assert.equal(p.threads[0].reply, null);
});

// ---- the review gate on Eric's own PRs ----
const GATE = (sha: string, over = '') => `<!-- review-gate -->\n### Review gate: Tier 1 — 1 human approval\n\n**Waiting on:**\n- [ ] 0/1 human approvals on the current commit\n- [x] Bot review \`Cursor Bugbot\` passed\n${over}\n**Why this tier**\n- Tier 1: x\n\n<sub>Evaluated at \`${sha}\`. Add a \`review-tier-override:N\` label to raise the tier.</sub>`;
const bot = (body: string, login = 'github-actions') => ({ author: { login }, body });

test('refreshFeed puts the parsed review gate on each of Eric\'s open PRs, flags a stale one, and leaves drafts and others without one', async () => {
  const e = env();
  const gh = fakeGh([prNode(1), prNode(2), prNode(4, { isDraft: true })], [prNode(3)], {
    1: [bot('Bugbot found 2 issues'), bot(GATE('abc123', '- [ ] A brand new rule\n'))], // head_sha abc123: current
    2: [bot(GATE('0000000'))], // head is abc123: the gate has not re-run since the last push
  });
  const f = await refreshFeed(e.db, { gh, now: NOW, linearKey: '' });
  const [one, two, draft] = f.mine;
  assert.deepEqual([one.gate.tier, one.gate.need, one.gate.stale ?? false], [1, 1, false]);
  assert.deepEqual(one.gate.items.map((i: any) => [i.kind, i.ok]), [['approvals', false], ['bot', true], ['other', false]]);
  assert.equal(two.gate.stale, true);
  assert.equal(draft.gate, undefined);
  assert.equal(f.others[0].gate, undefined);
  const asked = gh.calls.filter(isGateCall).map((c) => c.find((a) => a.startsWith('number=')));
  assert.deepEqual(asked, ['number=1', 'number=2'], 'only Eric\'s open, non-draft PRs are read');
  assert.ok(gh.calls.every((c) => c[0] === 'api'), 'read-only gh api calls only');
});

test('a gate comment from someone else is ignored; a PR with no gate comment has none; a failed read keeps the last good gate', async () => {
  const e = env();
  const ok = fakeGh([prNode(1), prNode(2)], [], { 1: [bot(GATE('abc123'), 'someone')], 2: [bot(GATE('abc123'))] });
  const first = await refreshFeed(e.db, { gh: ok, now: NOW, linearKey: '' });
  assert.equal(first.mine[0].gate, undefined);
  assert.equal(first.mine[1].gate.tier, 1);
  const broken = fakeGh([prNode(1), prNode(2)], [], { 1: new Error('HTTP 502'), 2: new Error('HTTP 502') });
  const second = await refreshFeed(e.db, { gh: broken, now: NOW, linearKey: '' });
  assert.ok(second.github.ok, 'the feed itself stays good');
  assert.equal(second.mine[0].gate, undefined);
  assert.equal(second.mine[1].gate.tier, 1, 'kept from the last good feed');
});
