import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { isBaseMergeOnly, runReviewPushWatch, type PushDeps, type PushPayload } from '../src/review-push-watch.ts';
import type { NoopInput, NoopResult } from '../src/review-push-noop.ts';
import { IN_FLIGHT_MS, qaReviewInFlight } from '../src/review-push-inflight.ts';

type Json = Record<string, any>;
const cfg = loadReviewPushConfig({});
const NOW = new Date('2026-11-26T10:00:00.000Z'); // Thursday, outside quiet hours

const pr = (number: number, sha: string, author = 'teammate'): Json => ({ number, url: `https://github.com/ROWSHR/rows-backend/pull/${number}`, title: `PR ${number}`, headRefOid: sha, baseRefName: 'main', author: { login: author } });
const review = (user: string, at: string, sha: string) => ({ user: { login: user }, submitted_at: at, commit_id: sha });
const merge = (msg = "Merge branch 'main' into feature") => ({ parents: [{}, {}], commit: { message: msg } });
const plain = { sha: 'p1', parents: [{}], commit: { message: 'fix bug' } };
const fromBase = { sha: 'base1', parents: [{}], commit: { message: 'base work' } };

function setup(list: Json[] = []) {
  const db = open(':memory:');
  const sent: PushPayload[] = [];
  let ok = true;
  const listing: Record<string, Json[] | Error> = { 'review-requested': list, 'reviewed-by': list };
  const reviews = new Map<number, Json[] | Error>();
  const prCommits = new Map<number, string[] | Error>();
  const compares = new Map<string, Json | Error>();
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'pr') {
      const l = listing[String(args[args.indexOf('--search') + 1]).split(':')[0]];
      if (l instanceof Error) throw l;
      return JSON.stringify(l);
    }
    const m = /pulls\/(\d+)\/(reviews|commits)$/.exec(args[1]);
    if (m) {
      const hit = (m[2] === 'reviews' ? reviews : prCommits).get(Number(m[1]));
      if (hit instanceof Error) throw hit;
      return m[2] === 'reviews' ? (hit as Json[] ?? []).map((x) => JSON.stringify(x)).join('\n') : ((hit as string[]) ?? ['p1', 'm1', 'm2']).join('\n');
    }
    const hit = compares.get(args[1]);
    if (!hit || hit instanceof Error) throw hit ?? new Error('compare failed');
    return JSON.stringify(hit);
  };
  const send = async (p: PushPayload) => (sent.push(p), ok);
  // QA finishes each wake before the next tick unless a test keeps it busy (e.qaBusy = true): the in-flight hold is tested on its own below.
  const e = { qaBusy: false };
  const qaDone = () => void db.prepare("UPDATE wake_targets SET state = 'acted' WHERE lower(bot) = 'qa' AND state = 'waiting'").run();
  return Object.assign(e, {
    db, sent, calls, compares, reviews, prCommits, listing, qaDone,
    list: (l: Json[] | Error) => void (listing['review-requested'] = listing['reviewed-by'] = l),
    deliverOk: (v: boolean) => void (ok = v),
    // Fake shas are not in any clone: the own-edits check is stubbed as unchanged here; the tests below pass their own.
    run: (unchangedEdits: (b: string, o: string, n: string) => boolean = () => true, extra: Partial<PushDeps> = {}) => {
      if (!e.qaBusy) qaDone();
      return runReviewPushWatch(db, { gh, send, now: () => NOW, config: cfg, unchangedEdits, ...extra });
    },
    ledger: () => db.prepare('SELECT pr, last_sha, skipped FROM review_push_seen ORDER BY pr').all().map((r) => ({ ...r })) as Json[],
    heldRows: () => db.prepare('SELECT pr, sha, hidden, reason FROM review_push_held ORDER BY pr').all().map((r) => ({ ...r })) as Json[],
  });
}
const cmp = (prev: string, sha: string) => `repos/ROWSHR/rows-backend/compare/${prev}...${sha}`;

test('first sight wakes QA with prev_sha null and records the SHA', async () => {
  const e = setup([pr(1, 'a1')]);
  const r = await e.run();
  assert.equal(r.delivered, true);
  assert.equal(e.sent.length, 1);
  const p = e.sent[0];
  assert.equal((p as any).wake, 'act');
  assert.ok((p as any).instruction.startsWith('ACTION REQUIRED in this run: this is not an FYI. Work each item below before ending; staying silent is a failure.\n- '));
  assert.ok((p as any).items.every((i: any) => i.kind === 'review_push' && i.key.startsWith('pr:')));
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
  e.compares.set(cmp('a1', 'a2'), { total_commits: 2, commits: [{ ...merge(), sha: 'm1' }, { ...merge("Merge remote-tracking branch 'origin/main' into feature"), sha: 'm2' }] });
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
  assert.equal(isBaseMergeOnly({ total_commits: 2, commits: [{ ...merge(), sha: 'm1' }, plain] }, 'main', new Set(['m1'])), true);
  assert.equal(isBaseMergeOnly({ total_commits: 1, commits: [{ ...merge(), sha: 'm1' }] }, 'main', new Set()), false);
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

test('a PR only in the reviewed-by search still wakes on a new head', async () => {
  const e = setup();
  e.listing['review-requested'] = [];
  e.listing['reviewed-by'] = [pr(1, 'a1')];
  await e.run();
  e.listing['reviewed-by'] = [pr(1, 'a2')];
  e.compares.set(cmp('a1', 'a2'), { total_commits: 1, commits: [plain] });
  await e.run();
  assert.equal(e.sent.length, 2);
  assert.equal(e.sent[1].prs[0].prev_sha, 'a1');
});

test('no ledger row and his latest review is on the head: recorded, not woken', async () => {
  const e = setup([pr(1, 'a2')]);
  e.reviews.set(1, [review('aribennett1', '2026-11-20T10:00:00Z', 'a2'), review('other', '2026-11-21T10:00:00Z', 'zz')]);
  const r = await e.run();
  assert.equal(e.sent.length, 0);
  assert.equal(r.reviewed.length, 1);
  assert.equal(r.merged.length, 0);
  assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a2', skipped: 1 }]);
});

test('no ledger row and he reviewed an older sha: wakes from his latest review', async () => {
  const e = setup([pr(1, 'a3')]);
  e.reviews.set(1, [review('aribennett1', '2026-11-20T10:00:00Z', 'a0'), review('ARIBENNETT1', '2026-11-22T10:00:00Z', 'a1'), review('aribennett1', '2026-11-21T10:00:00Z', 'a2')]);
  e.compares.set(cmp('a1', 'a3'), { total_commits: 1, commits: [plain] });
  await e.run();
  assert.equal(e.sent[0].prs[0].prev_sha, 'a1');
  assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a3', skipped: 0 }]);
});

test('a failed reviews call falls back to a first look', async () => {
  const e = setup([pr(1, 'a1')]);
  e.reviews.set(1, new Error('gh: HTTP 502'));
  await e.run();
  assert.equal(e.sent[0].prs[0].prev_sha, null);
});

test('a base merge whose compare also lists base commits is skipped as merge-only', async () => {
  const e = setup([pr(1, 'a1')]);
  await e.run();
  e.list([pr(1, 'a2')]);
  e.prCommits.set(1, ['p1', 'm1']);
  e.compares.set(cmp('a1', 'a2'), { total_commits: 3, commits: [fromBase, fromBase, { ...merge(), sha: 'm1' }] });
  const r = await e.run();
  assert.equal(e.sent.length, 1);
  assert.equal(r.merged.length, 1);
  assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a2', skipped: 1 }]);
});

test('a PR in both searches wakes once', async () => {
  const e = setup([pr(1, 'a1')]);
  const r = await e.run();
  assert.equal(r.seen, 1);
  assert.equal(e.sent[0].prs.length, 1);
});

test('one failing search is list_failed: nothing sent or recorded', async () => {
  for (const which of ['review-requested', 'reviewed-by']) {
    const e = setup([pr(1, 'a1')]);
    e.listing[which] = new Error('gh: HTTP 502');
    const r = await e.run();
    assert.equal(r.failed, 1);
    assert.equal(e.sent.length, 0);
    assert.deepEqual(e.ledger(), []);
  }
});

test('a drafted PR that merged or closed is retired once; an open drafted PR and one with nothing to retire are left alone', async () => {
  const db = open(':memory:');
  const board = { reviews: [
    { repo: 'rows-backend', pr: 2084, comments: [{ id: 'c5', status: 'pending', head: 'h' }] },
    { repo: 'rows-backend', pr: 2090, comments: [{ id: 'c1', status: 'posted' }], card: { id: 'qa-2090-drafts' } },
    { repo: 'rows-backend', pr: 2091, comments: [{ id: 'c1', status: 'pending' }] },
    { repo: 'rows-backend', pr: 2092, comments: [{ id: 'c1', status: 'pending' }], closed: { state: 'merged', at: 'x' } },
    { repo: 'rows-backend', pr: 2093, comments: [{ id: 'c1', status: 'posted' }] },
  ] };
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board));
  const state: Record<number, string> = { 2084: 'MERGED', 2090: 'CLOSED', 2091: 'OPEN' };
  const viewed: number[] = [];
  const gh = async (args: string[]) => {
    if (args[1] === 'list') return '[]';
    if (args[1] !== 'view') return '';
    viewed.push(Number(args[2]));
    return JSON.stringify({ ...pr(Number(args[2]), 'a1'), state: state[Number(args[2])] });
  };
  const retired: [number, string][] = [];
  const retire = async (repo: string, n: number, s: string) => void retired.push([n, s]);
  const r = await runReviewPushWatch(db, { gh, retire, send: async () => true, now: () => NOW, config: cfg });
  assert.deepEqual(viewed.sort(), [2084, 2090, 2091], 'closed reviews and fully settled reviews with no card are not looked up');
  assert.deepEqual(retired, [[2084, 'merged'], [2090, 'closed']]);
  assert.deepEqual(r.retired, [{ number: 2084, state: 'merged' }, { number: 2090, state: 'closed' }]);
  const dry = await runReviewPushWatch(db, { gh, retire, dryRun: true, send: async () => true, now: () => NOW, config: cfg });
  assert.equal(dry.retired.length, 2);
  assert.equal(retired.length, 2, 'a dry run retires nothing');
});

test('a base-merge-only push wakes QA when the PR\'s own edits changed (a merge that dropped a dev test, #1942 7a6e280d6a) or cannot be checked', async () => {
  for (const unchanged of [() => false]) {
    const e = setup([pr(1, 'a1')]);
    await e.run();
    e.list([pr(1, 'a2')]);
    e.compares.set(cmp('a1', 'a2'), { total_commits: 1, commits: [{ ...merge(), sha: 'm1' }] });
    const r = await e.run(unchanged);
    assert.equal(r.merged.length, 0);
    assert.equal(e.sent.length, 2, 'the merge changed the PR\'s own diff: QA reviews it');
    assert.equal(e.sent[1].prs[0].prev_sha, 'a1');
  }
  // Default check on shas no clone knows: not sure, so not skipped.
  const e = setup([pr(1, 'a1')]);
  await e.run();
  e.list([pr(1, 'a2')]);
  e.compares.set(cmp('a1', 'a2'), { total_commits: 1, commits: [{ ...merge(), sha: 'm1' }] });
  e.qaDone();
  const r = await runReviewPushWatch(e.db, { gh: async (args: string[]) => {
    if (args[0] === 'pr') return JSON.stringify([pr(1, 'a2')]);
    if (/commits$/.test(args[1])) return 'p1\nm1';
    if (/reviews$/.test(args[1])) return '';
    return JSON.stringify({ total_commits: 1, commits: [{ ...merge(), sha: 'm1' }] });
  }, send: async (p: PushPayload) => (e.sent.push(p), true), now: () => NOW, config: cfg });
  assert.equal(r.merged.length, 0);
  assert.equal(e.sent.length, 2);
});

test('the push wake tells QA to review only the delta since prev_sha', async () => {
  const e = setup([pr(1, 'a1')]);
  await e.run();
  assert.match(e.sent[0].instruction, /review only the changes since prev_sha/);
  assert.match(e.sent[0].instruction, /do not re-review the whole PR/);
});

// No-op pushes (Eric, Dec 24 2026 5:21 PM ET: "Skip the no-op review-push wakes to QA").
const activity = (db: ReturnType<typeof open>) => db.prepare("SELECT kind, item_key, text FROM activity_log WHERE kind = 'review_push_skip' ORDER BY id").all().map((r) => ({ ...r })) as Json[];

test('a no-op push is not woken for: the ledger moves, one activity line is logged, and a rerun logs nothing more', async () => {
  for (const reason of ['same_tree', 'rebase_only', 'qa_passed_tree', 'non_code', 'qa_recorded'] as const) {
    const e = setup([pr(1, 'a1')]);
    await e.run();
    e.list([pr(1, 'a2')]);
    const asked: NoopInput[] = [];
    const noop = (p: NoopInput): NoopResult => (asked.push(p), { reason, from: 'a1', ...(reason === 'non_code' ? { files: ['README.md'] } : {}) });
    const r = await e.run(() => true, { noop });
    assert.equal(e.sent.length, 1, `${reason}: QA not woken again`);
    assert.deepEqual(r.noop.map((p) => [p.number, p.reason, p.prev_sha, p.new_sha]), [[1, reason, 'a1', 'a2']]);
    assert.deepEqual(asked, [{ repo: 'ROWSHR/rows-backend', pr: 1, base: 'main', prev: 'a1', head: 'a2' }]);
    assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a2', skipped: 1 }]);
    const lines = activity(e.db);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].item_key, 'rows-backend#1');
    assert.match(lines[0].text, /^QA not woken for rows-backend#1 at a2 \(since a1\): /);
    if (reason === 'non_code') assert.match(lines[0].text, /only non-code files changed \(README\.md\)\.$/);
    assert.ok(!e.calls.some((c) => c[1]?.includes('/compare/')), 'no compare call once the push is known to be a no-op');
    await e.run(() => true, { noop });
    await e.run(() => true, { noop });
    assert.equal(e.sent.length, 1);
    assert.equal(asked.length, 1, 'the head is settled: not checked again');
    assert.equal(activity(e.db).length, 1);
  }
});

test('a real code push still wakes QA; hidden comments and a hand-resolved merge wake QA without asking the no-op check', async () => {
  const e = setup([pr(1, 'a1')]);
  await e.run();
  e.list([pr(1, 'a2')]);
  e.compares.set(cmp('a1', 'a2'), { commits: [plain] });
  let asked = 0;
  const r = await e.run(() => true, { noop: () => (asked++, null) });
  assert.equal(asked, 1);
  assert.deepEqual(r.woke.map((p) => [p.prev_sha, p.new_sha]), [['a1', 'a2']]);
  assert.equal(e.sent.length, 2);
  assert.equal(activity(e.db).length, 0);

  e.list([pr(1, 'a3')]);
  const r2 = await e.run(() => true, { noop: () => (asked++, { reason: 'same_tree', from: 'a2' }), hide: async () => ['c1'] });
  assert.equal(asked, 1, 'hidden comments: QA must recheck them');
  assert.deepEqual(r2.woke.map((p) => [p.new_sha, p.hidden_comments]), [['a3', ['c1']]]);

  e.list([pr(1, 'a4')]);
  const r3 = await e.run(() => true, { noop: () => (asked++, { reason: 'rebase_only', from: 'a3' }), mergePass: () => ({ status: 'hand_resolved', from: 'a3', files: ['app/X.php'], hunks: '+x' }) });
  assert.equal(asked, 1, 'a hand-resolved merge: QA reviews its delta');
  assert.deepEqual(r3.woke.map((p) => [p.new_sha, p.merge_delta?.files]), [['a4', ['app/X.php']]]);
});

test('a head merge-pass finds already recorded by QA is skipped as qa_recorded', async () => {
  const e = setup([pr(1, 'a1')]);
  await e.run();
  e.list([pr(1, 'a2')]);
  const r = await e.run(() => true, { mergePass: () => ({ status: 'recorded' }), noop: () => assert.fail('not asked') });
  assert.deepEqual(r.noop.map((p) => [p.reason, p.new_sha]), [['qa_recorded', 'a2']]);
  assert.equal(e.sent.length, 1);
});

test('a listed PR GitHub already marks merged or closed wakes nobody (pr_closed)', async () => {
  const e = setup([{ ...pr(1, 'a1'), state: 'MERGED' }, { ...pr(2, 'b1'), state: 'CLOSED' }, { ...pr(3, 'c1'), state: 'OPEN' }]);
  const r = await e.run(() => true, { noop: () => null });
  assert.deepEqual(r.closed.sort(), [1, 2]);
  assert.deepEqual(r.woke.map((p) => p.number), [3]);
  assert.deepEqual(e.sent[0].prs.map((p) => p.number), [3]);
});

// Bursts and QA's active job (Eric, Dec 24 2026: coalesce bursts, look at active jobs before waking QA).
const heldLines = (db: ReturnType<typeof open>) => db.prepare("SELECT text FROM activity_log WHERE kind = 'review_push_held' ORDER BY id").all().map((r) => String((r as Json).text));

test('a burst of pushes while QA is still on the PR is held, then woken once for the newest head from the head QA was handed', async () => {
  const e = setup([pr(1, 'a1')]);
  e.qaBusy = true;
  await e.run();
  assert.equal(e.sent.length, 1);

  e.list([pr(1, 'a2')]);
  e.compares.set(cmp('a1', 'a2'), { commits: [plain] });
  const r = await e.run(() => true, { noop: () => null });
  assert.equal(e.sent.length, 1, 'QA has not finished its a1 wake: no second wake');
  assert.deepEqual(r.held.map((p) => [p.number, p.reason, p.prev_sha, p.new_sha]), [[1, 'qa_not_acted', 'a1', 'a2']]);
  assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a1', skipped: 0 }], 'the ledger stays on the head QA was handed: a2 is not marked seen');
  assert.deepEqual(e.heldRows().map((h) => [h.pr, h.sha, h.reason]), [[1, 'a2', 'qa_not_acted']]);
  assert.equal(heldLines(e.db).length, 1);
  assert.match(heldLines(e.db)[0], /^QA wake for rows-backend#1 at a2 held: QA has not finished its last wake for this PR\. It will cover a1\.\.the newest head/);

  e.list([pr(1, 'a3')]);
  e.compares.set(cmp('a1', 'a3'), { commits: [plain] });
  await e.run(() => true, { noop: () => null });
  assert.equal(e.sent.length, 1);
  assert.deepEqual(e.heldRows().map((h) => h.sha), ['a3'], 'the newest head replaces the held one');
  assert.equal(heldLines(e.db).length, 2);

  const before = e.calls.length;
  let asked = 0;
  await e.run(() => true, { noop: () => (asked++, null) });
  await e.run(() => true, { noop: () => (asked++, null) });
  assert.equal(e.sent.length, 1);
  assert.equal(asked, 0, 'the same held head while QA is busy: not re-checked');
  assert.equal(e.calls.length - before, 4, 'only the two list searches per tick');
  assert.equal(heldLines(e.db).length, 2, 'nothing more logged');

  e.qaDone();
  const done = await e.run(() => true, { noop: () => null });
  assert.equal(e.sent.length, 2, 'one wake once QA is done');
  assert.deepEqual(done.woke.map((p) => [p.prev_sha, p.new_sha]), [['a1', 'a3']], 'it covers every push of the burst');
  assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a3', skipped: 0 }]);
  assert.deepEqual(e.heldRows(), []);
});

test('comments hidden while a wake is held are named in the wake that follows', async () => {
  const e = setup([pr(1, 'a1')]);
  e.qaBusy = true;
  await e.run();
  e.list([pr(1, 'a2')]);
  e.compares.set(cmp('a1', 'a2'), { commits: [plain] });
  await e.run(() => true, { noop: () => assert.fail('hidden comments are never a no-op'), hide: async () => ['c7'] });
  assert.equal(e.sent.length, 1);
  assert.deepEqual(e.heldRows().map((h) => JSON.parse(h.hidden)), [['c7']]);
  e.list([pr(1, 'a3')]);
  e.compares.set(cmp('a1', 'a3'), { commits: [plain] });
  e.qaDone();
  const r = await e.run(() => true, { noop: () => assert.fail('held hidden comments still go to QA'), hide: async () => ['c8'] });
  assert.deepEqual(r.woke.map((p) => [p.prev_sha, p.new_sha, p.hidden_comments]), [['a1', 'a3', ['c7', 'c8']]]);
});

test('a later push that makes the held burst a no-op against the head QA was handed is skipped and drops the hold', async () => {
  const e = setup([pr(1, 'a1')]);
  e.qaBusy = true;
  await e.run();
  e.list([pr(1, 'a2')]);
  e.compares.set(cmp('a1', 'a2'), { commits: [plain] });
  await e.run(() => true, { noop: () => null });
  e.list([pr(1, 'a3')]);
  const asked: NoopInput[] = [];
  const r = await e.run(() => true, { noop: (p) => (asked.push(p), { reason: 'same_tree', from: 'a1' }) });
  assert.deepEqual(asked.map((p) => [p.prev, p.head]), [['a1', 'a3']], 'decided against the head QA was handed, not the held one');
  assert.deepEqual(r.noop.map((p) => p.reason), ['same_tree']);
  assert.deepEqual(e.heldRows(), []);
  assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a3', skipped: 1 }]);
  e.qaDone();
  await e.run(() => true, { noop: () => null });
  assert.equal(e.sent.length, 1);
});

test('QA busy on another PR does not hold this one; QA working this PR (ab calls) holds it until the cap', async () => {
  const e = setup([pr(1, 'a1'), pr(2, 'b1')]);
  e.qaBusy = true;
  await e.run();
  e.db.prepare("UPDATE wake_targets SET state = 'acted' WHERE pr = 'rows-backend#2'").run();
  e.list([pr(1, 'a1'), pr(2, 'b2')]);
  e.compares.set(cmp('b1', 'b2'), { commits: [plain] });
  const r = await e.run(() => true, { noop: () => null });
  assert.deepEqual(r.woke.map((p) => [p.number, p.new_sha]), [[2, 'b2']], '#1 still in flight does not hold #2');

  // QA acted on #2 but is still making ab calls on it: held as qa_working.
  e.db.prepare("UPDATE wake_targets SET state = 'acted' WHERE pr = 'rows-backend#2'").run();
  e.list([pr(1, 'a1'), pr(2, 'b3')]);
  e.compares.set(cmp('b2', 'b3'), { commits: [plain] });
  const busyAt = (t: Date) => (_r: string, n: number) => (n === 2 ? t.toISOString() : null);
  const r2 = await e.run(() => true, { noop: () => null, lastQaCall: busyAt(NOW) });
  assert.deepEqual(r2.held.map((p) => [p.number, p.reason]), [[2, 'qa_working']]);

  // Still busy an hour later: the hold cap wakes QA anyway.
  const later = new Date(NOW.getTime() + 61 * 60_000);
  const gh = async (args: string[]) => (args[0] === 'pr' ? JSON.stringify([pr(1, 'a1'), pr(2, 'b3')]) : /commits$/.test(args[1]) ? 'p1' : /reviews$/.test(args[1]) ? '' : JSON.stringify({ commits: [plain] }));
  const r3 = await runReviewPushWatch(e.db, { gh, send: async (p: PushPayload) => (e.sent.push(p), true), now: () => later, config: cfg, unchangedEdits: () => true, noop: () => null, lastQaCall: busyAt(later) });
  assert.deepEqual(r3.held, []);
  assert.deepEqual(r3.woke.map((p) => [p.number, p.prev_sha, p.new_sha]), [[2, 'b2', 'b3']]);
});

test('qaReviewInFlight: a queued wake or a fresh waiting wake is in flight; an old, acted or other-PR wake, or unreadable state, is not', () => {
  const db = open(':memory:');
  const at = NOW.toISOString();
  assert.equal(qaReviewInFlight(db, 'rows-backend', 5, NOW, null), null, 'nothing known: wake');
  db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, payload, state, attempts, created_at, updated_at) VALUES ('k1', 'review-push-watch', 'qa', 'act', ?, '{}', 'held', 0, ?, ?)").run(JSON.stringify(['#50@abc1234', '#5@def5678']), at, at);
  assert.deepEqual(qaReviewInFlight(db, 'rows-backend', 5, NOW, null), { reason: 'wake_queued', since: at });
  assert.equal(qaReviewInFlight(db, 'rows-backend', 6, NOW, null), null, '#50 is not #5 and #5 is not #6');
  db.prepare("UPDATE wake_outbox SET state = 'failed'").run();
  assert.equal(qaReviewInFlight(db, 'rows-backend', 5, NOW, null), null, 'a failed wake left the ledger alone: the watcher re-sends it');
  const target = (state: string, wokenAt: string) => db.prepare(`INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, woken_at, retries, state, updated_at, wake_kind)
    VALUES ('pr:QA:pr:rows-backend/5', 'pr', 'QA', 'pr:rows-backend/5', 'rows-backend#5', 'x', ?, 0, ?, ?, 'act') ON CONFLICT(key) DO UPDATE SET state = excluded.state, woken_at = excluded.woken_at`).run(wokenAt, state, wokenAt);
  target('waiting', new Date(NOW.getTime() - 5 * 60_000).toISOString());
  assert.equal(qaReviewInFlight(db, 'rows-backend', 5, NOW, null)?.reason, 'qa_not_acted');
  target('waiting', new Date(NOW.getTime() - IN_FLIGHT_MS).toISOString());
  assert.equal(qaReviewInFlight(db, 'rows-backend', 5, NOW, null), null, 'past the re-wake backstop: not a running job');
  target('acted', new Date(NOW.getTime() - 5 * 60_000).toISOString());
  assert.equal(qaReviewInFlight(db, 'rows-backend', 5, NOW, null), null);
  assert.equal(qaReviewInFlight(db, 'rows-backend', 5, NOW, () => new Date(NOW.getTime() - 60_000).toISOString())?.reason, 'qa_working');
  assert.equal(qaReviewInFlight(db, 'rows-backend', 5, NOW, () => undefined), null, 'telemetry unreadable: not busy');
  db.exec('DROP TABLE wake_targets');
  assert.equal(qaReviewInFlight(db, 'rows-backend', 5, NOW, null), null, 'unreadable: wake');
});

test('a wake QA did not accept keeps the hidden comment ids for the retry', async () => {
  const e = setup([pr(1, 'a1')]);
  await e.run();
  e.list([pr(1, 'a2')]);
  e.compares.set(cmp('a1', 'a2'), { commits: [plain] });
  e.deliverOk(false);
  await e.run(() => true, { hide: async () => ['c9'] });
  assert.deepEqual(e.ledger(), [{ pr: 1, last_sha: 'a1', skipped: 0 }]);
  e.deliverOk(true);
  const r = await e.run(() => true, { hide: async () => [] });
  assert.deepEqual(r.woke.map((p) => [p.new_sha, p.hidden_comments]), [['a2', ['c9']]]);
  assert.deepEqual(e.heldRows(), []);
});
