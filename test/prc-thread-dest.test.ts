import { test } from 'node:test';
import assert from 'node:assert/strict';
import { destinationOf } from '../src/github-post.ts';
import { inferPrcAnswersComment, lintRaise, postApprovalError } from '../src/raise-core.ts';
import { buildCard } from '../src/card-builders.ts';
import { prcThreadOf } from '../src/comment-ids.ts';
import { setAnswersComment } from '../src/answers-comment-fix.ts';

// Dec 30 2026: Engineer's engineer-prc-<pr>-<comment> cards built with no answers_comment posted his replies top-level (issues/<pr>/comments)
// instead of in their review thread: #2024 issuecomment-8236578493, #2903 issuecomment-8236396135 and 8236524860. Four more were approved and
// waiting on fix commits (message_approvals 734/737/738/741). These are their shapes as stored on the board: group '#<pr>', card_ref the PR,
// options carrying the post_text, and no answers_comment.
type Json = Record<string, any>;
const ref = (pr: number) => `https://github.com/ROWSHR/rows-backend/pull/${pr}`;
const shape = (pr: number, comment: string, o: Json = {}): Json => ({
  id: `engineer-prc-${pr}-${comment}`, raised_by: 'Engineer', group: `#${pr}`, card_ref: ref(pr), question: 'Fix it and reply?',
  options: [{ id: 'fix', label: 'Fix it', post_text: 'Fixed in {commit}.' }, { id: 'leave', label: 'Leave it', post_text: 'Keeping it as is.' }], ...o,
});
const POSTED_WRONG = [[2024, '5102968714'], [2903, '5102595941'], [2903, '5102595929']] as const;
const PENDING = [[2845, '5102681160'], [2845, '5102897302'], [2446, '5090251032'], [2024, '5102968724']] as const;

test('every Dec 30 card shape posts as a reply in its own review thread, not top-level', () => {
  for (const [pr, c] of [...POSTED_WRONG, ...PENDING]) assert.deepEqual(destinationOf(shape(pr, c)), { repo: 'rows-backend', pr, replyTo: c, inferred: true }, `engineer-prc-${pr}-${c}`);
});

test('a card naming a sibling thread in its context still replies in its own thread (engineer-prc-2845-5102897302 quotes discussion_r5102681160)', () => {
  const d = shape(2845, '5102897302', { context: `Same as ${ref(2845)}#discussion_r5102681160.` });
  assert.equal(destinationOf(d)!.replyTo, '5102897302');
});

test('qa-prc ids and rebuild suffixes read the same comment; reviews, blockers and top-level comments stay top-level', () => {
  assert.equal(destinationOf(shape(12, '34', { id: 'qa-prc-12-34' }))!.replyTo, '34');
  assert.equal(destinationOf(shape(12, '34', { id: 'engineer-prc-12-34-2' }))!.replyTo, '34');
  assert.equal(destinationOf(shape(12, '34', { id: 'engineer-prc-12-34-r2' }))!.replyTo, '34');
  assert.equal(destinationOf(shape(12, '34', { id: 'engineer-prc-12-r34' }))!.replyTo, null);
  assert.equal(destinationOf(shape(12, '34', { id: 'engineer-prc-12-blk-conflict-abcdef1' }))!.replyTo, null);
  assert.equal(destinationOf(shape(12, '34', { context: `${ref(12)}#issuecomment-34` }))!.replyTo, null);
  assert.equal(destinationOf(shape(12, '34', { answers_comment: { pr: 12, url: `${ref(12)}#issuecomment-34` } }))!.replyTo, null);
  assert.equal(destinationOf(shape(12, '34', { answers_comment: { pr: 12, url: `${ref(12)}#discussion_r56` } }))!.replyTo, '56', 'an explicit thread wins');
  assert.equal(destinationOf(shape(12, '34', { answers_comment: { pr: 99, url: ref(99) } }))!.replyTo, null, 'another PR: the id says nothing about it');
});

test('raise fills answers_comment from a prc id, and the card then passes the post rules with no author or body', () => {
  for (const [pr, c] of [...POSTED_WRONG, ...PENDING]) {
    const d = shape(pr, c);
    assert.equal(inferPrcAnswersComment(d), null);
    assert.deepEqual(d.answers_comment, { pr, url: `${ref(pr)}#discussion_r${c}` });
    assert.equal(postApprovalError(d), null);
    assert.equal(destinationOf(d)!.replyTo, c);
  }
  const lint = shape(2845, '5102681160');
  lintRaise(lint, 'raise');
  assert.equal(lint.answers_comment?.url, `${ref(2845)}#discussion_r5102681160`);
});

test('raise refuses a prc card that posts when the thread cannot be named, and leaves non-posting or explicit cards alone', () => {
  assert.match(String(inferPrcAnswersComment({ id: 'engineer-prc-12-34', options: [{ id: 'p', label: 'Post', post_text: 'x' }] })), /can't tell the repo.*discussion_r34/);
  const f: any = lintRaise({ id: 'engineer-prc-12-34', options: [{ id: 'p', label: 'Post', post_text: 'x' }, { id: 'n', label: 'No' }] }, 'raise');
  assert.equal(f?.rule, 'post_approval_fields');
  const quiet = shape(12, '34', { options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] });
  assert.equal(inferPrcAnswersComment(quiet), null);
  assert.equal(quiet.answers_comment, undefined);
  const own = shape(12, '34', { answers_comment: { author: 'x', pr: 12, url: `${ref(12)}#discussion_r56`, body: 'b' } });
  inferPrcAnswersComment(own);
  assert.equal(own.answers_comment.url, `${ref(12)}#discussion_r56`);
  assert.match(String(postApprovalError(shape(12, '34', { answers_comment: { pr: 12, url: `${ref(12)}#discussion_r56` } }))), /author is required/, 'author/body are optional only for the id-pinned thread');
});

test('ab build decision with a prc id returns a card that answers its thread', () => {
  const b: any = buildCard('decision', {
    title: 'Null check on the payer lookup', feature_summary: 'Payer lookup skips archived payers.',
    context: '> **cursor** said: the payer can be null here.\n\nToday: `$payer->id`. Proposed: `$payer?->id`.',
    question: 'Fix the null check and reply?', options: [{ id: 'fix', label: 'Fix it', happens: 'The fix is pushed and the reply posts', post_text: 'Fixed in {commit}.' }, { id: 'leave', label: 'Leave it', happens: 'The reply posts', post_text: 'Keeping it as is.' }],
  } as any, { bot: 'Engineer', pr: 2845, id: 'engineer-prc-2845-5102681160' } as any);
  const answers = b.card.answers_comment;
  assert.deepEqual(answers, { pr: 2845, url: `${ref(2845)}#discussion_r5102681160` }, JSON.stringify(b.errors ?? []));
  assert.equal(prcThreadOf(b.card)!.commentId, '5102681160');
});

// Review of 5e17ea6 (Dec 30 2026): the card id is not always the comment being answered. The contexts below are the live cards' own wording.
const CTX_2446 = 'Canceling a scheduled pay rate deletes it before it takes effect, under the employee lock.\n\n**Verdict: Bugbot is right, but it\'s a narrow race.** I recommend repeating the "already in effect" check after the lock.\n\n' +
  `[Bugbot on PositionsAndPayController.php:1846](${ref(2446)}#discussion_r5102664819):\n\n> \`cancelPayRate\` now waits for the employee lock, then only checks that the rate row still exists. The earlier check that the rate has not taken effect is not repeated after the wait.\n>\n> If that wait crosses the rate's start date, the request still deletes a rate that is already in effect.\n\n` +
  'This needs the lock wait to cross midnight before the rate\'s start date.\n\nToday:\n\n```php\nif ($employeePositionRate->start_date->toDateString() <= now()->toDateString()) { throw ... }\n```';
const CTX_2845_CALLY = 'When an employee\'s primary company changes, dev\'s new payroll code ends the old company\'s recurring earnings and deductions.\n\n' +
  '> same-day switch from company a to company b takes over today\'s primary row.. a\'s recurring earnings and deductions stay open\n>\n> use `$sourceEmployeeCompany` from `:806` to end the replaced company\'s recurring items.. please add a same-day takeover test.. see bugbot thread 5102681160\n\n' +
  'Cally is pointing out the same thing as Bugbot, and asking for the same fix that card engineer-prc-2845-5102681160 recommends. One build covers both.';
const CTX_2845_BUGBOT = 'When an employee\'s primary company changes, dev\'s new payroll code ends the old company\'s recurring earnings and deductions.\n\n> A primary switch dated today now overwrites the primary history row that starts today, then calls `endFor()` on that same row.\n\nBugbot is right.';
const CTX_2024 = 'When a position is paid by another company, the paying company code resolver finds the matching deduction code on the paying company.\n\n> PayingCompanyCodeResolver.php:65 still compares the old match_type and ignores the new match fields, so different matches count as equal\n\nCally is right, and this is in scope.';
const CTX_2869 = `[#2869](${ref(2869)}) lets a company admin set up a rehire whose earlier job had no position. Adding the first position needs the payroll options endpoint first.\n\n> Testing step 2 says the admin can add a position when the earlier job had none. Could that endpoint allow it?`;

test('engineer-prc-2446-5090251032 answers the Bugbot comment its context presents (discussion_r5102664819), not the sibling thread its id names', () => {
  const d = shape(2446, '5090251032', { context: CTX_2446, question: `Should canceling a scheduled pay rate on [#2446](${ref(2446)}) recheck that the rate hasn't started after the employee lock?` });
  assert.deepEqual(prcThreadOf(d), { pr: 2446, commentId: '5102664819', url: `${ref(2446)}#discussion_r5102664819` });
  assert.deepEqual(destinationOf(d), { repo: 'rows-backend', pr: 2446, replyTo: '5102664819', inferred: true });
  const raised = structuredClone(d);
  assert.equal(inferPrcAnswersComment(raised), null);
  assert.deepEqual(raised.answers_comment, { pr: 2446, url: `${ref(2446)}#discussion_r5102664819` });
  assert.equal(postApprovalError(raised), null, 'the filled answers_comment needs no author or body');
  assert.deepEqual(destinationOf(raised), { repo: 'rows-backend', pr: 2446, replyTo: '5102664819', inferred: true });
});

test('the other three pending cards, and incidental sibling mentions, keep their own thread', () => {
  const cards = [shape(2845, '5102681160', { context: CTX_2845_BUGBOT }), shape(2845, '5102897302', { context: CTX_2845_CALLY }), shape(2024, '5102968724', { context: CTX_2024 })];
  assert.deepEqual(cards.map((d) => destinationOf(d)!.replyTo), ['5102681160', '5102897302', '5102968724']);
  const mentions = [
    `Same as [Bugbot's thread](${ref(2845)}#discussion_r5102681160).\n\nToday: x`, // prose mention, no quote after it
    `> see ${ref(2845)}#discussion_r5102681160 for the same thing`, // a link inside the quote
    `[Cally](${ref(2845)}#discussion_r5102897302):\n> please add a test\n\nSame as [Bugbot](${ref(2845)}#discussion_r5102681160):\n> also flagged`, // the id is presented too
    `[Bugbot on #2900](https://github.com/ROWSHR/rows-backend/pull/2900#discussion_r1):\n> another PR`, // another PR's comment
  ];
  for (const context of mentions) assert.equal(destinationOf(shape(2845, '5102897302', { context }))!.replyTo, '5102897302', context);
  const withPostText = shape(2845, '5102897302', { context: CTX_2845_CALLY, options: [{ id: 'p', label: 'Post', post_text: `Fixed, together with the Bugbot thread (${ref(2845)}#discussion_r5102681160).` }] });
  assert.equal(destinationOf(withPostText)!.replyTo, '5102897302', 'a link in the reply text is a mention');
});

test('engineer-prc-2869-8235797648 (a top-level comment, no link to it) is an inferred thread the poster checks; a presented #issuecomment link posts top-level', () => {
  assert.deepEqual(destinationOf(shape(2869, '8235797648', { context: CTX_2869 })), { repo: 'rows-backend', pr: 2869, replyTo: '8235797648', inferred: true });
  const named = shape(2869, '8235797648', { context: `[Cally on #2869](${ref(2869)}#issuecomment-8235797648):\n\n> Could that endpoint allow it?` });
  assert.equal(prcThreadOf(named), null);
  assert.deepEqual(destinationOf(named), { repo: 'rows-backend', pr: 2869, replyTo: null });
  assert.equal(inferPrcAnswersComment(named), null, 'raise accepts it');
  assert.equal(named.answers_comment, undefined);
  const explicit = shape(2869, '8235797648', { answers_comment: { author: 'cally', pr: 2869, url: `${ref(2869)}#issuecomment-8235797648`, body: 'Could that endpoint allow it?' } });
  assert.equal(postApprovalError(explicit), null, 'an explicit #issuecomment answers_comment is the supported way to name a top-level comment');
  assert.deepEqual(destinationOf(explicit), { repo: 'rows-backend', pr: 2869, replyTo: null });
});

test('a card presenting several comments, none its id, is refused at raise and build and has no destination thread', () => {
  const context = `[Bugbot](${ref(2446)}#discussion_r5102664819):\n> skips the check\n\n[Cally](${ref(2446)}#discussion_r5102664900):\n> also`;
  const d = shape(2446, '5090251032', { context });
  assert.deepEqual(destinationOf(d), { repo: 'rows-backend', pr: 2446, replyTo: null, ambiguous: ['5102664819', '5102664900'] });
  assert.match(String(inferPrcAnswersComment(structuredClone(d))), /presents comments 5102664819, 5102664900.*none of them the id's 5090251032/);
  const f: any = lintRaise(structuredClone(d), 'raise');
  assert.equal(f?.rule, 'post_approval_fields');
  const b: any = buildCard('decision', {
    title: 'Pay rate cancel recheck', feature_summary: 'Cancel rechecks the start date.', context,
    question: 'Recheck after the lock?', options: [{ id: 'fix', label: 'Fix it', happens: 'The reply posts', post_text: 'Fixed in {commit}.' }, { id: 'leave', label: 'Leave it', happens: 'Nothing posts' }],
  } as any, { bot: 'Engineer', pr: 2446, id: 'engineer-prc-2446-5090251032' } as any);
  assert.ok(JSON.stringify(b.errors ?? b).includes('5102664900'), JSON.stringify(b.errors ?? b).slice(0, 400));
  const pinned = shape(2446, '5090251032', { context, answers_comment: { author: 'cursor', pr: 2446, url: `${ref(2446)}#discussion_r5102664819`, body: 'b' } });
  assert.equal(inferPrcAnswersComment(pinned), null, 'an explicit answers_comment settles it');
  assert.equal(destinationOf(pinned)!.replyTo, '5102664819');
});

test('setAnswersComment: Grok Bot or the card\'s bot names the comment; bad URLs, other PRs and other bots are refused', () => {
  const base = () => shape(2446, '5090251032', { answer: { answer: 'send', action: 'send' }, post_hold: { reason: 'returned', text: 'Fixed in {commit}.', message: 'x' } });
  const d = base();
  const r = setAnswersComment(d, `${ref(2446)}#discussion_r5102664819`, 'Engineer', new Date('2026-12-30T23:00:00Z'));
  assert.deepEqual(r, { ok: true, answers_comment: { pr: 2446, url: `${ref(2446)}#discussion_r5102664819`, repo: 'ROWSHR/rows-backend' }, requeued: true });
  assert.deepEqual([d.post_hold.reason, d.post_hold.text, d.post_hold.next_at], ['retry', 'Fixed in {commit}.', '2026-12-30T23:00:00.000Z']);
  assert.deepEqual(destinationOf(d), { repo: 'rows-backend', pr: 2446, replyTo: '5102664819' });
  assert.equal((setAnswersComment(base(), `${ref(2446)}#discussion_r1`, 'QA') as any).code, 2);
  assert.equal((setAnswersComment(base(), `${ref(2845)}#discussion_r1`, 'Engineer') as any).code, 2);
  assert.equal((setAnswersComment(base(), `${ref(2446)}#pullrequestreview-1`, 'Engineer') as any).code, 2);
  assert.equal((setAnswersComment(shape(2446, '1', { answer: { answer: 'send' }, posted: { url: 'u' } }), `${ref(2446)}#discussion_r1`, 'Engineer') as any).code, 4);
  assert.equal((setAnswersComment(shape(2446, '1'), `${ref(2446)}#discussion_r1`, 'Grok Bot') as any).code, 4, 'unanswered');
});
