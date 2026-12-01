import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { makeTimelineFetcher, parsePrLink, timelineEvents } from '../src/pr-timeline.ts';
import { env } from './helpers.ts';

const LINK = 'https://github.com/acme/widgets/pull/5';
const node = {
  createdAt: '2026-11-20T10:00:00Z', author: { login: 'me' }, url: LINK,
  timelineItems: { nodes: [
    { __typename: 'LabeledEvent', createdAt: '2026-11-20T10:05:00Z', actor: { login: 'me' }, label: { name: 'backend' } },
    { __typename: 'ConvertToDraftEvent', createdAt: '2026-11-20T10:06:00Z', actor: { login: 'me' } },
    { __typename: 'ReadyForReviewEvent', createdAt: '2026-11-20T11:00:00Z', actor: { login: 'me' } },
    { __typename: 'PullRequestCommit', commit: { abbreviatedOid: 'abc1234', messageHeadline: 'Fix **it**', committedDate: '2026-11-20T10:30:00Z', url: 'https://github.com/c/abc' } },
    { __typename: 'HeadRefForcePushedEvent', createdAt: '2026-11-21T09:00:00Z', actor: { login: 'me' }, afterCommit: { abbreviatedOid: 'def5678' } },
    { __typename: 'PullRequestReview', state: 'CHANGES_REQUESTED', submittedAt: '2026-11-20T12:00:00Z', author: { login: 'ann' }, body: 'Please fix', url: 'https://github.com/r/1', comments: { nodes: [
      { author: { login: 'ann' }, body: 'Rename `x`', url: 'https://github.com/c/1', createdAt: '2026-11-20T12:00:01Z', replyTo: null },
    ] } },
    { __typename: 'PullRequestReview', state: 'COMMENTED', submittedAt: '2026-11-20T13:00:00Z', author: { login: 'me' }, body: '', url: 'r2', comments: { nodes: [
      { author: { login: 'me' }, body: 'Done', url: 'https://github.com/c/2', createdAt: '2026-11-20T13:00:01Z', replyTo: { id: 'c1' } },
    ] } },
    { __typename: 'PullRequestReview', state: 'APPROVED', submittedAt: '2026-11-22T08:00:00Z', author: { login: 'cy' }, body: '', url: 'r3', comments: { nodes: [] } },
    { __typename: 'IssueComment', createdAt: '2026-11-22T09:00:00Z', author: { login: 'bo' }, body: 'LGTM', url: 'ic1' },
  ] },
  commits: { nodes: [{ commit: { abbreviatedOid: 'def5678', checkSuites: { nodes: [
    { conclusion: 'SUCCESS', status: 'COMPLETED', updatedAt: '2026-11-21T09:10:00Z', app: { name: 'GitHub Actions' } },
    { conclusion: null, status: 'IN_PROGRESS', updatedAt: '2026-11-21T09:11:00Z', app: { name: 'Vercel' } },
  ] } } }] },
};

test('timelineEvents maps GitHub items to events, oldest first, newest last', () => {
  const ev = timelineEvents(node, 'me');
  assert.deepEqual(ev.map((e) => e.kind), ['opened', 'label', 'draft', 'commit', 'ready', 'review', 'comment', 'reply', 'force-push', 'ci', 'review', 'comment']);
  const sorted = [...ev].sort((a, b) => a.at.localeCompare(b.at));
  assert.deepEqual(ev, sorted);
  assert.equal(ev.at(-1)!.text, 'LGTM');
  assert.deepEqual(ev[1], { at: '2026-11-20T10:05:00Z', kind: 'label', who: 'me', text: 'Label added: backend' });
  assert.equal(ev.find((e) => e.kind === 'commit')!.text, 'abc1234 Fix it');
  assert.equal(ev.find((e) => e.kind === 'force-push')!.text, 'Force pushed to def5678');
  assert.equal(ev.find((e) => e.kind === 'ci')!.text, 'GitHub Actions: success');
  assert.equal(ev.filter((e) => e.kind === 'ci').length, 1, 'a suite still running is not a result');
  const reviews = ev.filter((e) => e.kind === 'review');
  assert.deepEqual(reviews.map((e) => [e.who, e.text]), [['ann', 'requested changes: Please fix'], ['cy', 'approved']]);
  assert.equal(ev.find((e) => e.kind === 'reply')!.text, 'Done');
  assert.equal(ev.find((e) => e.text === 'Rename x')!.kind, 'comment');
});

test('parsePrLink accepts only github.com PR URLs', () => {
  assert.deepEqual(parsePrLink(LINK), { owner: 'acme', name: 'widgets', number: 5 });
  for (const bad of ['', 'nope', 'http://github.com/a/b/pull/1', 'https://evil.com/a/b/pull/1', 'https://github.com/a/b/issues/1', `${LINK}/files`, `${LINK}?x=1`]) assert.equal(parsePrLink(bad), null, bad);
});

test('the fetcher runs one gh call per PR and caches it for about a minute', async () => {
  let calls = 0, t = 1000;
  const f = makeTimelineFetcher(async (args) => { calls++; assert.ok(args.includes('owner=acme') && args.includes('number=5')); return JSON.stringify({ data: { repository: { pullRequest: node } } }); }, () => t);
  await f(LINK, 'me'); await f(LINK, 'me');
  assert.equal(calls, 1);
  t += 61_000;
  await f(LINK, 'me');
  assert.equal(calls, 2);
});

function app(gh: (a: string[]) => Promise<string>) {
  const e = env();
  e.db.prepare('INSERT OR REPLACE INTO ui_feed (key, json, updated_at) VALUES (?, ?, ?)').run('feed', JSON.stringify({ tickets: [], mine: [{ link: LINK, repo: 'widgets', number: 5 }], others: [{ link: 'https://github.com/acme/widgets/pull/6' }], github: { ok: true, login: 'me' } }), 'now');
  return createApp(e.db, e.clock, { ui: { webhook: null, distDir: '/nonexistent', runAb: async () => ({ code: 0 }), feed: { gh } } });
}

test('GET /__ab/pr-timeline: 404 unless the link is one of My PRs; a gh failure is a quiet JSON error', async () => {
  let calls = 0;
  const a = app(async () => { calls++; return JSON.stringify({ data: { repository: { pullRequest: node } } }); });
  for (const bad of ['', 'nope', 'https://github.com/acme/widgets/pull/6', 'https://github.com/acme/widgets/pull/99', 'https://evil.com/acme/widgets/pull/5']) {
    assert.equal((await a.request(`/__ab/pr-timeline?link=${encodeURIComponent(bad)}`)).status, 404, bad);
  }
  assert.equal(calls, 0);
  const ok = await a.request(`/__ab/pr-timeline?link=${encodeURIComponent(LINK)}`);
  assert.equal(ok.status, 200);
  const j = await ok.json() as any;
  assert.equal(j.events[0].kind, 'opened');
  const bad = app(async () => { throw new Error('gh: HTTP 504'); });
  const r = await bad.request(`/__ab/pr-timeline?link=${encodeURIComponent(LINK)}`);
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { error: 'gh: HTTP 504' });
});
