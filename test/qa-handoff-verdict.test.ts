// QA's PASS / FAIL in a handoff note counts like a qa-record at that head (Dec 28 2026: #2780 sat in qa_reviewed_at_head with no card after
// "Delta re-review 1406afaa5..2216bc152: PASS, 0 findings."), and the QA brief reads it too (Last reviewed head, NEXT, WAITING ON, reviewers asked).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { getWork, reconcileReviewWork } from '../src/work-ledger.ts';
import { handoffVerdict, latestQaReview, nextOperation } from '../src/item-brief.ts';
import { gatherBrief } from '../src/item-brief-facts.ts';
import { qaReviewPrep } from '../src/qa-review-prep.ts';
import { buildCheckpoint } from '../src/session-checkpoint.ts';
import { packetInputOf } from '../src/session-packet.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-28T21:17:00.000Z'); // 4:17 PM ET
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const url = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;
const OLD = '1406afaa5' + '0'.repeat(31), HEAD = '2216bc152c06975b8e9534552579790b1148e0d9';
const PASS_NOTE = 'Delta re-review 1406afaa5..2216bc152: PASS, 0 findings. Cally\'s r5078477191 fixed. Teammate PR: no qa-record.';

function board() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  return db;
}
const handoff = (db: ReturnType<typeof open>, n: number, note: string, sha: string, ms: number, bot = 'QA', seen: string | null = null) =>
  db.prepare('INSERT INTO handoff_notes (item, bot, note, head_sha, at, seen) VALUES (?, ?, ?, ?, ?, ?)').run(`rows-backend#${n}`, bot, note, sha, at(ms).toISOString(), seen);
const cards = (db: ReturnType<typeof open>) => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions as Json[];
const detail = (db: ReturnType<typeof open>, id: string) => JSON.parse(getWork(db, id)!.detail ?? '{}');
const deps = (records: Json[] = [], sent: Json[] = []) => ({ send: async (p: Json) => (sent.push(p), true), grokSend: async (p: Json) => (sent.push(p), true), lastCall: () => null,
  qaRecords: () => records as { sha: string; verdict: string | null }[], drafted: () => new Set<number>(), sameEdits: () => false, sameEditsOnBase: () => false });

test('handoffVerdict: the forms QA opens with count; incidental, negated, conditional and other-head mentions do not', () => {
  const pass = [
    [PASS_NOTE, HEAD],
    ['QA delta re-review of #1963 at 79d9545642a1 (877ec31c1..79d954564): PASS, no findings.', '79d9545642a1b8a0'],
    ['QA passed 201dbe9294 (delta from 07f2da35a), no findings.', '201dbe929400'],
    ['PASS, 0 findings. Nothing else changed.', HEAD],
    ['Delta re-review PASS at 22ddbb3b868bb (from 31cdf6f1f9). Migration fixed.', '22ddbb3b868bb37'],
    ['Delta re-review 0a7de0d..dbcc802: 28 commits, no merge. PASS, 0 findings.', 'dbcc802eb000'],
    ['Delta re-review e66c48285..5140ca426060 (live head 5140ca426060). Verdict: PASS, recorded.', '5140ca426060'],
    ['Re-review of merge head 6f58b4ab8 passed, no findings.', '6f58b4ab8000'],
  ];
  for (const [n, h] of pass) assert.equal(handoffVerdict(n, h), 'pass', n);
  assert.equal(handoffVerdict('First review at 4efc24a21159: FAIL. Drafts on qa-pr-2780-review.', '4efc24a21159f1'), 'fail');
  assert.equal(handoffVerdict('First review FAIL at 31cdf6f1f9b5. Finding: migration down().', '31cdf6f1f9b53077'), 'fail');
  const none = [
    'Re-review at 1a0f877: tests passed, revert-check GUARDED.',
    'Delta re-review at 2216bc152: previous review was PASS.',
    'Re-review at 2216bc152: did not pass.',
    'Re-review: PASS?',
    'Re-review: PASS if CI goes green.',
    'Re-review: would PASS once Bugbot is resolved.',
    'Re-review: not PASS, 2 findings.',
    'Re-review: PASS pending CI.',
    'Raised ready card qa-pr-2770-ready at 2216bc152 after confirming CI green.',
    'Delta re-review 4efc24a..1406afaa: PASS.', // names another head
    'Re-review: PASS. FAIL on the second look.',
    '(auto: reused last message) Delta re-review: PASS, 0 findings.',
    'Eric will look over #2780 himself.',
  ];
  for (const n of none) assert.equal(handoffVerdict(n, HEAD), null, n);
});

test('latestQaReview: newest verdict at the head wins; a later note without a verdict keeps it; other bots and heads do not count', () => {
  const n = (note: string, sha: string, t: string, bot = 'QA') => ({ bot, note, head_sha: sha, at: t });
  const pass = n(PASS_NOTE, HEAD, '2026-12-28T21:17:00Z');
  const fail = n('Re-review at 2216bc152: FAIL, 1 finding.', HEAD, '2026-12-28T21:40:00Z');
  assert.equal(latestQaReview([], [pass, fail], HEAD)!.verdict, 'fail', 'a newer FAIL handoff: no pass inferred from the older one');
  assert.equal(latestQaReview([{ sha: HEAD, verdict: 'approve', at: '2026-12-28T22:00:00Z' }], [pass, fail], HEAD)!.source, 'qa-record', 'a newer qa-record wins');
  assert.equal(latestQaReview([{ sha: HEAD, verdict: 'request_changes', at: '2026-12-28T20:00:00Z' }], [pass], HEAD)!.verdict, 'pass', 'a newer PASS handoff beats an older record');
  assert.equal(latestQaReview([], [pass, n('Card qa-pr-2780-ready raised for Eric.', HEAD, '2026-12-28T23:00:00Z')], HEAD)!.verdict, 'pass');
  assert.equal(latestQaReview([], [n(PASS_NOTE, HEAD, 't', 'Engineer')], HEAD), null, "another bot's note is not QA's review");
  assert.equal(latestQaReview([], [n('Delta re-review 1406afaa5..2216bc152: PASS, 0 findings.', OLD, 't')], HEAD), null, 'another head');
});

test('reconcileReviewWork: a PASS handoff at head raises the ready card (no qa-record), records the verdict once, and keeps other detail', async () => {
  const db = board();
  const sent: Json[] = [];
  handoff(db, 2780, PASS_NOTE, HEAD, 0);
  const req = [{ number: 2780, url: url(2780), title: 'Licence check follows submission', sha: HEAD }];
  await reconcileReviewWork(db, 'rows-backend', req, at(MIN), deps([{ sha: OLD.slice(0, 9), verdict: 'request_changes', at: '2026-12-28T16:21:00Z' }], sent));
  const id = 'review:rows-backend/2780';
  assert.deepEqual([getWork(db, id)!.state, getWork(db, id)!.card_id], ['blocked', 'qa-pr-2780-ready-2216bc1']);
  assert.equal(sent.length, 0, 'QA is not woken');
  const d = detail(db, id);
  assert.deepEqual([d.qa_verdict, d.qa_head, d.qa_source, d.qa_verdict_at], ['approve', HEAD, 'handoff', at(0).toISOString()]);
  assert.match(d.label, /^review request: Licence check/);
  // Idempotent: the same facts write nothing.
  const before = getWork(db, id)!;
  await reconcileReviewWork(db, 'rows-backend', req, at(2 * MIN), deps([], sent));
  assert.deepEqual(getWork(db, id), before);
});

test('reconcileReviewWork: a stale verdict from an older head is refreshed on the next pass even though the ready card already exists (#2780)', async () => {
  const db = board();
  const id = 'review:rows-backend/2780';
  const req = [{ number: 2780, url: url(2780), title: 'T', sha: HEAD }];
  await reconcileReviewWork(db, 'rows-backend', req, at(0), deps([{ sha: HEAD, verdict: 'approve', at: at(0).toISOString() }]));
  assert.equal(getWork(db, id)!.card_id, 'qa-pr-2780-ready-2216bc1');
  db.prepare('UPDATE work_items SET detail = ? WHERE id = ?').run(JSON.stringify({ label: 'review request: T', url: url(2780), qa_at: '2026-12-28T16:21:00.000Z', qa_verdict: 'request_changes', card_at: 'x' }), id);
  await reconcileReviewWork(db, 'rows-backend', req, at(MIN), deps([{ sha: HEAD, verdict: 'approve', at: at(0).toISOString() }]));
  const d = detail(db, id);
  assert.deepEqual([d.qa_verdict, d.qa_head, d.qa_source, d.card_at, d.label], ['approve', HEAD, 'qa-record', 'x', 'review request: T']);
  assert.equal(cards(db).filter((c) => String(c.id).startsWith('qa-pr-2780-ready')).length, 1);
});

test('reconcileReviewWork: a PASS handoff goes through the ready check; blockers are recorded and rechecked each pass', async () => {
  const db = board();
  const facts: Json = { headRefOid: HEAD, isDraft: false, mergeable: 'MERGEABLE', reviewThreads: { nodes: [{ isResolved: false }] }, reviews: { nodes: [] }, comments: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } };
  handoff(db, 71, PASS_NOTE, HEAD, 0);
  const req = [{ number: 71, url: url(71), title: 'T', sha: HEAD }];
  await reconcileReviewWork(db, 'rows-backend', req, at(MIN), { ...deps(), prFacts: async () => facts });
  assert.equal(getWork(db, 'review:rows-backend/71')!.waiting_on, 'ready_conditions: open_threads');
  facts.reviewThreads.nodes = [];
  await reconcileReviewWork(db, 'rows-backend', req, at(2 * MIN), { ...deps(), prFacts: async () => facts });
  assert.equal(getWork(db, 'review:rows-backend/71')!.card_id, 'qa-pr-71-ready-2216bc1');
});

test('reconcileReviewWork: a FAIL handoff waits on the author; a newer FAIL beats an older PASS; other bots and heads still dispatch', async () => {
  const db = board();
  const sent: Json[] = [];
  handoff(db, 72, 'First review at 2216bc152: FAIL, 2 MEDIUM.', HEAD, 0);
  await reconcileReviewWork(db, 'rows-backend', [{ number: 72, url: url(72), title: 'T', sha: HEAD }], at(MIN), deps([], sent));
  assert.deepEqual([getWork(db, 'review:rows-backend/72')!.waiting_on, detail(db, 'review:rows-backend/72').qa_verdict], ['author_addressing', 'request_changes']);
  handoff(db, 73, PASS_NOTE, HEAD, 0);
  handoff(db, 73, 'Re-review at 2216bc152: FAIL, Bugbot finding is real.', HEAD, 5 * MIN);
  handoff(db, 73, 'Draft card qa-pr-73-x raised for Eric.', HEAD, 6 * MIN);
  await reconcileReviewWork(db, 'rows-backend', [{ number: 73, url: url(73), title: 'T', sha: HEAD }], at(7 * MIN), deps([], sent));
  assert.equal(getWork(db, 'review:rows-backend/73')!.waiting_on, 'author_addressing');
  assert.equal(cards(db).length, 0);
  assert.equal(sent.length, 0);
  handoff(db, 74, PASS_NOTE, HEAD, 0, 'Engineer');
  handoff(db, 75, 'Delta re-review 1406afaa5..2216bc152: PASS, 0 findings.', OLD, 0);
  const r = await reconcileReviewWork(db, 'rows-backend', [74, 75].map((n) => ({ number: n, url: url(n), title: 'T', sha: HEAD })), at(8 * MIN), deps([], sent));
  assert.deepEqual(r.dispatched.sort(), ['review:rows-backend/74', 'review:rows-backend/75']);
});

test('brief: a PASS handoff at head (stored without seen) means no new review; WAITING ON is the review ledger reason; Eric is a reviewer asked', async () => {
  const db = board();
  const feed = { mine: [], others: [{ repo: 'rows-backend', repo_full: 'ROWSHR/rows-backend', number: 2526, title: 'T', link: url(2526), base: 'dev', head_sha: HEAD,
    who: 'Your review requested', other_requested: ['cally'], approved_by: [], changes_requested_by: [], unresolved: [], checks: { failing: [] } }] };
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify(feed), at(0).toISOString());
  handoff(db, 2526, PASS_NOTE, HEAD, 0);
  const facts0: Json = { headRefOid: HEAD, isDraft: false, mergeable: 'MERGEABLE', reviewThreads: { nodes: [{ isResolved: false }] }, reviews: { nodes: [] }, comments: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } };
  await reconcileReviewWork(db, 'rows-backend', [{ number: 2526, url: url(2526), title: 'T', sha: HEAD }], at(MIN), { ...deps(), prFacts: async () => facts0 });
  const item = { kind: 'pr' as const, repo: 'rows-backend', number: 2526 };
  const f = gatherBrief(db, item, 'QA', { decisions: [] }, null, { now: at(2 * MIN), defaultRepo: 'rows-backend', files: () => null, qaRecords: () => [] });
  assert.deepEqual(f.pr!.requested, ['cally', 'aribennett1']);
  assert.deepEqual([f.qa!.verdict, f.qa!.source], ['pass', 'handoff']);
  const next = nextOperation(f);
  assert.match(next, /^no new review needed: you passed head 2216bc152 \(handoff Dec 28 4:17 PM ET\); waiting on ready conditions at this head: open threads/);
  assert.match(f.wait!.text, /^review ledger: ready conditions at this head: open threads/);
  // Checkpoints and packets say the same thing.
  const session = { scope: 'QA|rows-backend#2526|g1', role: 'QA', work_item: 'rows-backend#2526', active_jobs: [], pending: { decisions: [], dependencies: [] } };
  assert.equal(buildCheckpoint(f, session).next_action, next);
  assert.match(packetInputOf({ event: 'bot.rewake' }, { role: 'QA', workItem: 'rows-backend#2526', facts: f, card: null, session: null, activeJobs: [], checkpoint: null }).next_action, new RegExp(next.slice(0, 40).replace(/[()]/g, '\\$&')));
  // A newer FAIL at the head is never shown as a pass.
  handoff(db, 2526, 'Re-review at 2216bc152: FAIL, regression in the validator.', HEAD, 10 * MIN);
  const g = gatherBrief(db, item, 'QA', { decisions: [] }, null, { now: at(11 * MIN), defaultRepo: 'rows-backend', files: () => null, qaRecords: () => [] });
  assert.equal(nextOperation(g), 'review head 2216bc152 (your latest verdict at this head is FAIL)');
  // Another bot's brief falls back to the ledger's reason instead of "no specific reason recorded".
  const e = gatherBrief(db, item, 'Engineer', { decisions: [] }, null, { now: at(11 * MIN), defaultRepo: 'rows-backend', files: () => null, qaRecords: () => [] });
  assert.doesNotMatch(e.wait!.text, /no specific reason recorded/);
});

test('review prep: last reviewed head counts QA handoffs, with the verdict only when one was stated at that head', async () => {
  const pr = { repo_full: 'ROWSHR/rows-backend', number: 2780, title: 'T', branch: 'x', base: 'dev', head_sha: HEAD };
  const base = { read: async () => null, body: async () => null, repoDir: '/nonexistent', records: () => [{ sha: OLD.slice(0, 9), verdict: 'request_changes', at: '2026-12-28T16:21:00Z' }] };
  const text = (await qaReviewPrep(pr, { ...base, handoffs: () => [{ bot: 'QA', note: PASS_NOTE, head_sha: HEAD, at: '2026-12-28T21:17:00Z' }] })).join('\n');
  assert.match(text, /Last reviewed head: 2216bc152 \(PASS in handoff\)/);
  assert.doesNotMatch(text, /Delta since then/);
  const vague = (await qaReviewPrep(pr, { ...base, handoffs: () => [{ bot: 'QA', note: 'Looked at the new commit.', head_sha: HEAD, at: '2026-12-28T21:17:00Z' }] })).join('\n');
  assert.match(vague, /Last reviewed head: 2216bc152 \(handed off, no PASS\/FAIL stated\)/);
  assert.doesNotMatch(vague, /request_changes/);
});
