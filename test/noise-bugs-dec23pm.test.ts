import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { runPrWatch, eventsOf, type PrWatchPayload } from '../src/pr-watch.ts';
import { githubBlockers } from '../src/pr-blockers.ts';
import { needsMoreReviewers, parseReviewGate } from '../src/review-gate.ts';

// Coordination check Dec 23 2026, 10:22 AM-2:15 PM ET: repeat resolved_unfixed wakes on #2519, the missing_approvals burst in #3004,
// and the Bugbot wrapper review woken next to its inline comment on #2682.

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-23T17:00:00.000Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const at = (ms: number) => new Date(T0 + ms);
const url = (n: number) => 'https://github.com/ROWSHR/rows-backend/pull/' + n;
const SHA_A = '594f3271881fe0e2b74b39100af8d21449554a01';
const SHA_B = '92d8931c05058225d8686fb70503a5afcb96f72a';

function prData(n: number, o: Json = {}): Json {
  return {
    url: url(n), number: n, headRefOid: o.sha ?? SHA_A, isDraft: false, title: 'PR ' + n,
    mergeable: 'MERGEABLE', baseRefName: 'dev', headRefName: 'ericb/pr-' + n,
    updatedAt: new Date(T0).toISOString(),
    baseRef: { compare: { behindBy: 0 } },
    comments: { nodes: o.gate ? [{ author: { login: 'github-actions' }, body: o.gate }] : [] },
    reviews: { nodes: o.reviews ?? [] },
    author: { login: 'aribennett1' },
    ...(o.reviewers === false ? {} : { reviewRequests: { nodes: (o.requested ?? []).map((l: string) => ({ requestedReviewer: { login: l } })) }, latestReviews: { nodes: o.latest ?? [] } }),
    reviewThreads: { nodes: o.threads ?? [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
  };
}

function setup(numbers: number[], data: Record<number, Json>) {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  const deps = { listPrs: async () => numbers.map((n) => ({ repo: 'rows-backend', number: n })), prData: (_r: string, n: number) => data[n] ?? null };
  return { db, sent, data, run: (ms: number) => runPrWatch(db, at(ms), send, deps) };
}
const kindsOf = (p: PrWatchPayload) => ((p as Json).prs ?? []).flatMap((g: Json) => g.events.map((e: Json) => g.pr + ' ' + e.kind)).sort();

// ---- 2. resolved_unfixed ---------------------------------------------------------------------------------------------------------
const resolvedThread = (id: number, line = 64) => ({
  isResolved: true, isOutdated: false, path: 'database/migrations/2026_12_14_220000_move_assignment_end_date_to_unassigned_at.php', line,
  comments: { nodes: [{ author: { login: 'cursor' }, body: 'joined locks block company writes', url: url(2519) + '#discussion_r' + id, createdAt: '2026-12-18T00:00:00Z' }] },
});

test('resolved_unfixed is keyed by its threads, not the head: the same vetted thread on later pushes does not wake Engineer again', async () => {
  const data: Record<number, Json> = { 2519: prData(2519) };
  const e = setup([2519], data);
  await e.run(0);
  data[2519] = prData(2519, { sha: SHA_A, threads: [resolvedThread(4969936665)] });
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1, 'first time: wakes');
  // Engineer checked it: fixed in 8246c6351d. Later pushes leave the thread as it was.
  data[2519] = prData(2519, { sha: SHA_B, threads: [resolvedThread(4969936665)] });
  await e.run(30 * MIN);
  assert.equal(e.sent.length, 1, 'same thread, new head: no repeat wake');
  // More than a day later the SHA-free dedup TTL has passed; the seen row, keyed by the thread, still holds it.
  data[2519] = prData(2519, { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', threads: [resolvedThread(4969936665, 66)] });
  await e.run(30 * HOUR);
  assert.equal(e.sent.length, 1, 'same thread a day later: still no repeat wake');
  const rows = e.db.prepare("SELECT ext_id FROM pr_watch_seen WHERE pr = 'rows-backend#2519' AND kind = 'resolved_unfixed'").all() as Json[];
  assert.deepEqual(rows.map((r) => r.ext_id), ['resolved_unfixed:4969936665']);
});

test('resolved_unfixed: a newly resolved thread with no fix is a new blocker and wakes Engineer', async () => {
  const data: Record<number, Json> = { 2519: prData(2519) };
  const e = setup([2519], data);
  await e.run(0);
  data[2519] = prData(2519, { sha: SHA_A, threads: [resolvedThread(4969936665)] });
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1);
  data[2519] = prData(2519, { sha: SHA_B, threads: [resolvedThread(4969936665), resolvedThread(5000000001, 12)] });
  await e.run(30 * MIN);
  assert.equal(e.sent.length, 2, 'another thread resolved with no fix: wakes');
  assert.ok(kindsOf(e.sent[1]).includes('rows-backend#2519 resolved_unfixed'), JSON.stringify(kindsOf(e.sent[1])));
});

test('githubBlockers: resolved_unfixed ext_id lists the thread comment ids sorted, independent of head and order', () => {
  const a = githubBlockers(prData(2519, { sha: SHA_A, threads: [resolvedThread(5000000001), resolvedThread(4969936665)] }), 'rows-backend', 2519);
  const b = githubBlockers(prData(2519, { sha: SHA_B, threads: [resolvedThread(4969936665), resolvedThread(5000000001)] }), 'rows-backend', 2519);
  assert.equal(a[0].ext_id, 'resolved_unfixed:4969936665,5000000001');
  assert.equal(a[0].ext_id, b[0].ext_id);
});

// ---- 3. missing_approvals --------------------------------------------------------------------------------------------------------
const gate = (head: string, tier = 2, need = 2, extra = '') =>
  '<!-- review-gate -->\n### Review gate: Tier ' + tier + ' — ' + need + ' human approvals' + extra + '\n\n**Waiting on:**\n- ⏳ 0/' + need + ' human approvals on the current commit\n' + (extra ? '- ⏳ Approval from ' + String.fromCharCode(96) + 'zedatrix' + String.fromCharCode(96) + '\n' : '') + '\n**Why this tier**\n\nEvaluated at ' + String.fromCharCode(96) + head.slice(0, 7) + String.fromCharCode(96) + '\n';

test('missing_approvals: the Dec 23 12:29 PM burst (#2661, #2441, #2104, #2024) wakes nobody; a PR with no reviewer at all still wakes Engineer', async () => {
  const data: Record<number, Json> = { 2661: prData(2661), 2441: prData(2441), 2104: prData(2104), 2024: prData(2024), 2700: prData(2700) };
  const e = setup([2661, 2441, 2104, 2024, 2700], data);
  await e.run(0);
  // #2661: 1/2, abucurows approved; zedatrix approved, then left a COMMENTED review 16 s later, so its latest review reads COMMENTED.
  data[2661] = prData(2661, { sha: 'c536bf1e6256be2001acfffce1a6d7d87fdcee80', gate: gate('c536bf1e6256be2001acfffce1a6d7d87fdcee80'),
    latest: [{ state: 'COMMENTED', author: { login: 'zedatrix' } }, { state: 'APPROVED', author: { login: 'abucurows' } }] });
  // #2441: 0/2 on the gate, zedatrix approved.
  data[2441] = prData(2441, { sha: '37a9a761de6f267117e9c62ffdbff94ce99d2a04', gate: gate('37a9a761de6f267117e9c62ffdbff94ce99d2a04'),
    latest: [{ state: 'COMMENTED', author: { login: 'cursor' } }, { state: 'APPROVED', author: { login: 'zedatrix' } }] });
  // #2104: tier 3, zedatrix requested; others dismissed.
  data[2104] = prData(2104, { sha: 'c3af64e1a9cd065782c619c2da6453c4e05a0cf8', gate: gate('c3af64e1a9cd065782c619c2da6453c4e05a0cf8', 3, 3, ', including zedatrix'),
    requested: ['zedatrix'], latest: [{ state: 'COMMENTED', author: { login: 'cursor' } }, { state: 'DISMISSED', author: { login: 'abucurows' } }] });
  // #2024: tier 3, vladutdb and zedatrix requested.
  data[2024] = prData(2024, { sha: '23a89a700d7e58f61ec823db988d7d4c02cd2470', gate: gate('23a89a700d7e58f61ec823db988d7d4c02cd2470', 3, 3, ', including zedatrix'),
    requested: ['vladutdb', 'zedatrix'], latest: [{ state: 'COMMENTED', author: { login: 'cursor' } }] });
  // #2700: nobody requested, nobody reviewed.
  data[2700] = prData(2700, { gate: gate(SHA_A), latest: [{ state: 'COMMENTED', author: { login: 'cursor' } }] });
  await e.run(5 * MIN);
  assert.deepEqual(e.sent.flatMap(kindsOf), ['rows-backend#2700 missing_approvals']);
});

test('needsMoreReviewers: a required approver who is not on the PR still wakes Engineer; dismissed reviews and bots do not count as reviewers', () => {
  const g = parseReviewGate(gate(SHA_A, 3, 3, ', including zedatrix'))!;
  assert.equal(needsMoreReviewers(g, { author: { login: 'aribennett1' }, reviewRequests: { nodes: [{ requestedReviewer: { login: 'abucurows' } }] }, latestReviews: { nodes: [] } }), true, 'zedatrix required, not on the PR');
  assert.equal(needsMoreReviewers(g, { author: { login: 'aribennett1' }, reviewRequests: { nodes: [] }, latestReviews: { nodes: [{ state: 'DISMISSED', author: { login: 'zedatrix' } }] } }), true, 'only a dismissed review: nobody on it');
  assert.equal(needsMoreReviewers(g, { author: { login: 'aribennett1' }, reviewRequests: { nodes: [] }, latestReviews: { nodes: [{ state: 'COMMENTED', author: { login: 'cursor' } }] } }), true, 'only Bugbot commented');
});

// ---- 4. Bugbot wrapper review ----------------------------------------------------------------------------------------------------
const WRAPPER = '<!-- BUGBOT_REVIEW -->\nCursor Bugbot has reviewed your changes using high effort and found 1 potential issue.\n\n<!-- BUGBOT_FIX_ALL -->';
const bugbotInline = (id: number, createdAt: string) => ({ author: { login: 'cursor' }, body: '### Partial activity reconstructs wrong originals', url: url(2682) + '#discussion_r' + id, createdAt });

test('eventsOf: a Bugbot review summary that wraps inline comments posted with it is dropped; the inline comment stays', () => {
  const pr = prData(2682, {
    threads: [{ isResolved: false, path: 'database/migrations/x.php', line: 194, comments: { nodes: [bugbotInline(5036023245, '2026-12-23T17:16:07Z')] } }],
    reviews: [{ author: { login: 'cursor' }, state: 'COMMENTED', submittedAt: '2026-12-23T17:16:07Z', url: url(2682) + '#pullrequestreview-6483726050', body: WRAPPER }],
  });
  assert.deepEqual(eventsOf(pr).map((f) => f.kind + ':' + f.ext_id.split('#').pop()), ['review_comment:discussion_r5036023245']);
});

test('eventsOf: a Bugbot review with no inline comment of its own, and a human review, stay events', () => {
  const alone = prData(2682, {
    threads: [{ isResolved: false, comments: { nodes: [bugbotInline(5000000009, '2026-12-22T10:00:00Z')] } }],
    reviews: [{ author: { login: 'cursor[bot]' }, state: 'COMMENTED', submittedAt: '2026-12-23T17:16:07Z', url: url(2682) + '#pullrequestreview-6483726051', body: WRAPPER }],
  });
  assert.ok(eventsOf(alone).some((f) => f.kind === 'review'), 'no inline comment posted with it: kept');
  const human = prData(2682, {
    threads: [{ isResolved: false, comments: { nodes: [{ author: { login: 'zedatrix' }, body: 'nit', url: url(2682) + '#discussion_r7', createdAt: '2026-12-23T17:16:07Z' }] } }],
    reviews: [{ author: { login: 'zedatrix' }, state: 'COMMENTED', submittedAt: '2026-12-23T17:16:07Z', url: url(2682) + '#pullrequestreview-1', body: '<!-- BUGBOT_REVIEW --> quoted' }],
  });
  assert.ok(eventsOf(human).some((f) => f.kind === 'review'), 'human review kept');
});

test('pr-watch: #2682 Bugbot review wakes Engineer once, for the inline comment only', async () => {
  const data: Record<number, Json> = { 2682: prData(2682) };
  const e = setup([2682], data);
  await e.run(0);
  data[2682] = prData(2682, {
    threads: [{ isResolved: false, path: 'database/migrations/x.php', line: 194, comments: { nodes: [bugbotInline(5036023245, '2026-12-23T17:16:07Z')] } }],
    reviews: [{ author: { login: 'cursor' }, state: 'COMMENTED', submittedAt: '2026-12-23T17:16:07Z', url: url(2682) + '#pullrequestreview-6483726050', body: WRAPPER }],
  });
  await e.run(5 * MIN);
  const evs = e.sent.flatMap((p) => ((p as Json).prs ?? []).flatMap((g: Json) => g.events.map((x: Json) => x.kind)));
  assert.deepEqual(evs, ['review_comment']);
});
