import { test } from 'node:test';
import assert from 'node:assert/strict';
import { destinationOf } from '../src/github-post.ts';
import { inferPrcAnswersComment, lintRaise, postApprovalError } from '../src/raise-core.ts';
import { buildCard } from '../src/card-builders.ts';
import { prcThreadOf } from '../src/comment-ids.ts';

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
  for (const [pr, c] of [...POSTED_WRONG, ...PENDING]) assert.deepEqual(destinationOf(shape(pr, c)), { repo: 'rows-backend', pr, replyTo: c }, `engineer-prc-${pr}-${c}`);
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
