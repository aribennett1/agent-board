import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { isBaseMergeOnly, runReviewPushWatch, type PushPayload } from '../src/review-push-watch.ts';

type Json = Record<string, any>;
const cfg = loadReviewPushConfig({});
const NOW = new Date('2026-11-26T10:00:00.000Z'); // Thursday, outside quiet hours

const pr = (number: number, sha: string, author = 'teammate'): Json => ({ number, url: `https://github.com/ROWSHR/rows-backend/pull/${number}`, title: `PR ${number}`, headRefOid: sha, baseRefName: 'main', author: { login: author } });
const merge = (msg = "Merge branch 'main' into feature") => ({ parents: [{}, {}], commit: { message: msg } });
const plain = { parents: [{}], commit: { message: 'fix bug' } };

function setup(list: Json[] = []) {
  const db = open(':memory:');
  const sent: PushPayload[] = [];
  let ok = true;
  let listing: Json[] | Error = list;
  const compares = new Map<string, Json | Error>();
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'pr') {
      if (listing instanceof Error) throw listing;
      return JSON.stringify(listing);
    }
    const hit = compares.get(args[1]);
    if (!hit || hit instanceof Error) throw hit ?? new Error('compare failed');
    return JSON.stringify(hit);
  };
  const send = async (p: PushPayload) => (sent.push(p), ok);
  return {
    db, sent, calls, compares,
    list: (l: Json[] | Error) => void (listing = l),
    deliverOk: (v: boolean) => void (ok = v),
    run: () => runReviewPushWatch(db, { gh, send, now: () => NOW, config: cfg }),
    ledger: () => db.prepare('SELECT pr, last_sha, skipped FROM review_push_seen ORDER BY pr').all().map((r) => ({ ...r })) as Json[],
  };
}
const cmp = (prev: string, sha: string) => `repos/ROWSHR/rows-backend/compare/${prev}...${sha}`;

test('first sight wakes QA with prev_sha null and records the SHA', async () => {
  const e = setup([pr(1, 'a1')]);
  const r = await e.run();
  assert.equal(r.delivered, true);
  assert.equal(e.sent.length, 1);
  const p = e.sent[0];
  assert.equal(p.event, 'pr.review_push');
  assert.equal(p.to_bot, 'QA');
  assert.equal(p.agent_id, '9ef730c6-f2e1-46dc-9166-01b512119927');
  assert.deepEqual(p.prs, [{ number: 1, url: 'https://github.com/ROWSHR/rows-backend/pull/1', title: 'PR 1', prev_sha: null, new_sha: 'a1' }]);
  assert.match(p.text, /#1 PR 1 .*first look at a1/);
  assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a1', skipped: 0 }]);
});

test('the same SHA never wakes twice', async () => {
  const e = setup([pr(1, 'a1')]);
  await e.run();
  await e.run();
  assert.equal(e.sent.length, 1);
});

test('a new SHA wakes with prev_sha', async () => {
  const e = setup([pr(1, 'a1')]);
  await e.run();
  e.list([pr(1, 'a2')]);
  e.compares.set(cmp('a1', 'a2'), { total_commits: 1, commits: [plain] });
  await e.run();
  assert.equal(e.sent.length, 2);
  assert.equal(e.sent[1].prs[0].prev_sha, 'a1');
  assert.equal(e.sent[1].prs[0].new_sha, 'a2');
  assert.equal(e.ledger()[0].last_sha, 'a2');
});

test('a base-merge-only push is recorded without waking, and the next push diffs from it', async () => {
  const e = setup([pr(1, 'a1')]);
  await e.run();
  e.list([pr(1, 'a2')]);
  e.compares.set(cmp('a1', 'a2'), { total_commits: 2, commits: [merge(), merge("Merge remote-tracking branch 'origin/main' into feature")] });
  const r = await e.run();
  assert.equal(e.sent.length, 1);
  assert.equal(r.merged.length, 1);
  assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a2', skipped: 1 }]);
  e.list([pr(1, 'a3')]);
  e.compares.set(cmp('a2', 'a3'), { total_commits: 1, commits: [plain] });
  await e.run();
  assert.equal(e.sent.length, 2);
  assert.equal(e.sent[1].prs[0].prev_sha, 'a2');
});

test('a mixed push, a merge of another branch, or a failed compare counts as a real push', async () => {
  assert.equal(isBaseMergeOnly({ total_commits: 2, commits: [merge(), plain] }, 'main'), false);
  assert.equal(isBaseMergeOnly({ total_commits: 1, commits: [merge("Merge branch 'other' into feature")] }, 'main'), false);
  assert.equal(isBaseMergeOnly({ total_commits: 1, commits: [{ parents: [{}], commit: { message: "Merge branch 'main'" } }] }, 'main'), false);
  assert.equal(isBaseMergeOnly({ total_commits: 300, commits: [merge()] }, 'main'), false);
  const e = setup([pr(1, 'a1')]);
  await e.run();
  e.list([pr(1, 'a2')]);
  await e.run(); // no compare registered: gh api throws
  assert.equal(e.sent.length, 2);
  assert.equal(e.ledger()[0].last_sha, 'a2');
});

test('two changed PRs go out in one wake', async () => {
  const e = setup([pr(1, 'a1'), pr(2, 'b1')]);
  await e.run();
  assert.equal(e.sent.length, 1);
  assert.deepEqual(e.sent[0].prs.map((p) => p.number), [1, 2]);
  assert.equal(e.ledger().length, 2);
});

test('a gh failure does not throw, wake or touch the ledger', async () => {
  const e = setup([pr(1, 'a1')]);
  await e.run();
  e.list(new Error('gh: HTTP 502'));
  const r = await e.run();
  assert.equal(r.failed, 1);
  assert.equal(e.sent.length, 1);
  assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a1', skipped: 0 }]);
});

test('PRs authored by the reviewer are excluded', async () => {
  const e = setup([pr(1, 'a1', 'aribennett1'), pr(2, 'b1', 'ARIBENNETT1')]);
  const r = await e.run();
  assert.equal(r.delivered, false);
  assert.equal(e.sent.length, 0);
  assert.deepEqual(e.ledger(), []);
  assert.ok(e.calls[0].includes('review-requested:aribennett1'));
});

test('a failed delivery leaves the ledger alone and retries next tick', async () => {
  const e = setup([pr(1, 'a1')]);
  e.deliverOk(false);
  await e.run();
  assert.deepEqual(e.ledger(), []);
  e.deliverOk(true);
  await e.run();
  assert.equal(e.sent.length, 2);
  assert.deepEqual(e.sent[1].prs, e.sent[0].prs);
  assert.equal(e.ledger()[0].last_sha, 'a1');
  await e.run();
  assert.equal(e.sent.length, 2);
});

test('dry run reports without sending or writing', async () => {
  const e = setup([pr(1, 'a1')]);
  const r = await runReviewPushWatch(e.db, { gh: async () => JSON.stringify([pr(1, 'a1')]), send: async () => assert.fail('sent'), now: () => NOW, config: cfg, dryRun: true });
  assert.equal(r.woke.length, 1);
  assert.deepEqual(e.ledger(), []);
});
