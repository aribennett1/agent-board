import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyPr, DID, type PrFacts } from '../src/pr-status.ts';

// Fixtures modeled on the live rows in the design (card grok-pr-status-model). Times only need to sort.
const ME = 'aribennett1';
const T = (n: number) => `2026-11-2${n}T12:00:00Z`; // T(1) < T(2) < ... < T(9)
const commit = (oid: string, n: number, over: Partial<PrFacts['commits'][number]> = {}) => ({ oid, committedDate: T(n), parents: 1, headline: `work ${oid}`, ...over });
const review = (state: string, n: number, commitOid = 'h1') => ({ state, submittedAt: T(n), author: ME, commitOid });
const facts = (over: Partial<PrFacts> = {}): PrFacts => ({
  me: ME, author: 'abucurows', qaCovers: true, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeState: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED', ci: 'passing',
  otherRequested: [], changesRequestedBy: [], head: 'h1', reviews: [], comments: [], threads: [], commits: [commit('h1', 1)], requests: [],
  qa: { draftPending: false, handed: false, records: [], draftVerdicts: [] }, ...over,
});
const qa = (over: Partial<PrFacts['qa']>) => ({ draftPending: false, handed: false, records: [], draftVerdicts: [], ...over });
const mineThread = (n: number, resolved = false) => ({ isResolved: resolved, comments: [{ author: ME, createdAt: T(n) }] });

test('every badge has a label and a tone from the design', () => {
  assert.deepEqual(Object.values(DID).map((d) => [d.label, d.tone]), [
    ['Requested, not started', 'gray'], ['QA reviewing', 'purple'], ['QA draft waiting for you', 'purple'], ['Commented', 'blue'], ['Requested changes', 'red'],
    ['Approved', 'green'], ['Approved, then new commits', 'yellow'], ['Approved, then base merged in', 'yellow'], ['Approval dismissed by author', 'red'],
  ]);
});

test('#1917 approved on the head: Approved, waiting on the other reviewers', () => {
  const s = classifyPr(facts({ reviews: [review('APPROVED', 3)], otherRequested: ['zachflower', 'abucurows'] }));
  assert.deepEqual(s, { did: 'approved', rereq_at: null, waiting: ['Other reviewers (zachflower, abucurows)'] });
});

test('an approval stays Approved when the latest GitHub review is a later comment', () => {
  const s = classifyPr(facts({ reviews: [review('APPROVED', 3), review('COMMENTED', 4)], reviewDecision: 'APPROVED', mergeState: 'CLEAN' }));
  assert.equal(s.did, 'approved');
  assert.deepEqual(s.waiting, ['Ready to merge, waiting on author']);
});

test('approved on an older commit that did real work since: Approved, then new commits, and QA is owed a look', () => {
  const s = classifyPr(facts({ head: 'h2', reviews: [review('APPROVED', 2, 'h1')], commits: [commit('h1', 1), commit('h2', 3)] }));
  assert.equal(s.did, 'approved_new_commits');
  assert.equal(s.waiting[0], 'QA (not woken)');
});

test('approved, then only the base merged in: Approved, then base merged in, re-review comes first and QA is not asked', () => {
  const s = classifyPr(facts({ head: 'h2', reviews: [review('APPROVED', 2, 'h1')], commits: [commit('h1', 1), commit('h2', 3, { parents: 2, headline: "Merge branch 'dev' into feat" })] }));
  assert.equal(s.did, 'approved_base_merged');
  assert.deepEqual(s.waiting, ['Re-review (base merged in after our approval)', 'Other reviewers (approval count)']);
});

test('#1862 approval dismissed by the author: Approval dismissed, another reviewer\'s changes lead', () => {
  const s = classifyPr(facts({ author: 'regina-sirois', reviews: [review('DISMISSED', 3)], reviewDecision: 'CHANGES_REQUESTED', changesRequestedBy: ['zedatrix'] }));
  assert.equal(s.did, 'approval_dismissed');
  assert.deepEqual(s.waiting, ['Changes requested by zedatrix', 'Other reviewers (approval count)']);
});

test('#1996 approved with conflicts: conflicts come before the other reviewers', () => {
  const s = classifyPr(facts({ reviews: [review('APPROVED', 3)], mergeable: 'CONFLICTING', otherRequested: ['zachflower'] }));
  assert.deepEqual(s.waiting, ['Merge conflicts', 'Other reviewers (zachflower)']);
});

test('#1988 commented with two open threads and conflicts: author to reply, then conflicts', () => {
  const s = classifyPr(facts({ author: 'alexmglover', reviews: [review('COMMENTED', 3)], threads: [mineThread(3), mineThread(3)], mergeable: 'CONFLICTING' }));
  assert.equal(s.did, 'commented');
  assert.deepEqual(s.waiting, ['Author to reply or push (2 open threads)', 'Merge conflicts']);
});

test('requested changes: the author is up, and a resolved or answered thread is not counted', () => {
  const answered = { isResolved: false, comments: [{ author: ME, createdAt: T(3) }, { author: 'abucurows', createdAt: T(3) }] };
  const s = classifyPr(facts({ reviews: [review('CHANGES_REQUESTED', 3)], threads: [mineThread(3, true), answered, mineThread(3)], changesRequestedBy: [ME, 'vladutdb'] }));
  assert.equal(s.did, 'changes');
  assert.deepEqual(s.waiting, ['Author to reply or push (1 open threads)', 'Changes requested by vladutdb']);
});

test('#2019 QA draft waiting, re-requested after our last look: the tag shows and the row waits on us', () => {
  const s = classifyPr(facts({ reviews: [review('COMMENTED', 2)], requests: [{ createdAt: T(5), reviewer: ME }], qa: qa({ draftPending: true }) }));
  assert.deepEqual(s, { did: 'qa_draft', rereq_at: T(5), waiting: ['You (QA draft)'] });
});

test('a re-request from before our last review is not a re-request', () => {
  const s = classifyPr(facts({ reviews: [review('COMMENTED', 4)], requests: [{ createdAt: T(2), reviewer: ME }, { createdAt: T(5), reviewer: 'someone' }] }));
  assert.equal(s.rereq_at, null);
});

test('ra#21 rows-automation, nothing done: Requested, not started; QA does not cover the repo so it waits on us', () => {
  const s = classifyPr(facts({ qaCovers: false, author: 'regina-sirois', changesRequestedBy: ['alexmglover'], reviewDecision: 'CHANGES_REQUESTED' }));
  assert.deepEqual(s, { did: 'not_started', rereq_at: null, waiting: ["You (QA doesn't cover this repo)", 'Changes requested by alexmglover'] });
});

test('backend PR nobody has looked at: not started, waiting on QA; once QA was handed the head it is QA reviewing', () => {
  assert.deepEqual(classifyPr(facts()).waiting, ['QA (not woken)']);
  const s = classifyPr(facts({ qa: qa({ handed: true }) }));
  assert.deepEqual([s.did, s.waiting[0]], ['qa_reviewing', 'QA (reviewing)']);
  // QA already recorded a review of this head: it is back on us, not reviewing
  const done = classifyPr(facts({ qa: qa({ handed: true, records: [{ sha: 'h1', at: T(4) }] }) }));
  assert.deepEqual([done.did, done.waiting[0]], ['not_started', 'You (QA checked, nothing new; approve or not)']);
});

test('#1803 the author replied after our comment and QA was not woken: waiting on QA, not on the author', () => {
  const s = classifyPr(facts({ author: 'zedatrix', reviews: [review('COMMENTED', 2)], threads: [{ isResolved: false, comments: [{ author: ME, createdAt: T(2) }, { author: 'zedatrix', createdAt: T(3) }] }] }));
  assert.deepEqual(s.waiting, ['QA (author replied, QA not woken)']);
});

test('an author push after our review wakes the QA wait; QA handed that head: QA (reviewing)', () => {
  const base = { reviews: [review('COMMENTED', 2)], commits: [commit('h1', 1), commit('h2', 3)], head: 'h2' };
  assert.deepEqual(classifyPr(facts(base)).waiting, ['QA (not woken)']);
  assert.deepEqual(classifyPr(facts({ ...base, qa: qa({ handed: true }) })).waiting, ['QA (reviewing)']);
});

test('#2085 re-requested, QA recorded a review after it with nothing new: waiting on us to approve or not', () => {
  const s = classifyPr(facts({ reviews: [review('COMMENTED', 2)], requests: [{ createdAt: T(3), reviewer: ME }], qa: qa({ records: [{ sha: 'h1', at: T(4) }] }) }));
  assert.deepEqual(s, { did: 'commented', rereq_at: T(3), waiting: ['You (QA checked, nothing new; approve or not)'] });
});

test('a re-request QA has not looked at yet is waiting on QA; a QA review of an older head does not count', () => {
  const asked = { reviews: [review('COMMENTED', 2)], requests: [{ createdAt: T(5), reviewer: ME }] };
  assert.deepEqual(classifyPr(facts({ ...asked, qa: qa({ records: [{ sha: 'h1', at: T(4) }] }) })).waiting, ['QA (not woken)']);
  assert.deepEqual(classifyPr(facts({ ...asked, qa: qa({ records: [{ sha: 'old', at: T(6) }] }) })).waiting, ['QA (not woken)']);
});

test('QA records and drafts match the head by sha prefix, or by the last real commit when the head is a base merge', () => {
  const merged = { head: 'h2full', commits: [commit('h1full', 1), commit('h2full', 3, { parents: 2 })], reviews: [review('COMMENTED', 2, 'h1full')], requests: [{ createdAt: T(4), reviewer: ME }] };
  assert.equal(classifyPr(facts({ ...merged, qa: qa({ records: [{ sha: 'h1', at: T(5) }] }) })).waiting[0], 'You (QA checked, nothing new; approve or not)');
  assert.equal(classifyPr(facts({ ...merged, qa: qa({ draftVerdicts: ['Reviewed h1full12: ok'] }) })).waiting[0], 'You (QA checked, nothing new; approve or not)');
});

test('waiting-on priority: merged, you, QA, re-review, author, conflicts, checks, draft, changes, other reviewers', () => {
  const rest = { mergeable: 'CONFLICTING', ci: 'failing', isDraft: true, changesRequestedBy: ['vladutdb'], otherRequested: ['zachflower'] };
  const drafted = classifyPr(facts({ ...rest, state: 'MERGED', reviews: [review('COMMENTED', 2)], qa: qa({ draftPending: true }) }));
  assert.deepEqual(drafted.waiting, ['Merged', 'You (QA draft)', 'Merge conflicts', 'Checks failing', 'Draft', 'Changes requested by vladutdb']);
  const rebased = classifyPr(facts({ ...rest, head: 'h2', commits: [commit('h1', 1), commit('h2', 3, { parents: 2 })], reviews: [review('APPROVED', 2, 'h1')] }));
  assert.deepEqual(rebased.waiting, ['Re-review (base merged in after our approval)', 'Merge conflicts', 'Checks failing', 'Draft', 'Changes requested by vladutdb', 'Other reviewers (zachflower)']);
  const author = classifyPr(facts({ reviews: [review('COMMENTED', 2)], mergeable: 'CONFLICTING', ci: 'pending', isDraft: true, qa: qa({ records: [{ sha: 'h1', at: T(3) }] }) }));
  assert.deepEqual(author.waiting, ['Author to reply or push', 'Merge conflicts', 'Checks running', 'Draft']);
  assert.equal(classifyPr(facts({ state: 'CLOSED' })).waiting[0], 'Closed');
  assert.deepEqual(classifyPr(facts({ reviews: [review('APPROVED', 2)], reviewDecision: 'APPROVED', mergeState: 'BLOCKED' })).waiting, ['Nothing']);
});

test('our own comments and thread replies count as a look: the author replying after them hands the PR to QA', () => {
  const s = classifyPr(facts({ author: 'zedatrix', comments: [{ author: ME, createdAt: T(2) }, { author: 'zedatrix', createdAt: T(3) }] }));
  assert.equal(s.did, 'commented');
  assert.equal(s.waiting[0], 'QA (author replied, QA not woken)');
});
