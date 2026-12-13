import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lintRaise } from '../src/raise-core.ts';
import { raiseError } from '../src/card-errors.ts';
import { replyTargetOf as postPathTarget } from '../src/review-auto-post.ts';
import { replyTargetOf, threadIdOf } from '../src/reply-target.ts';

// engineer-prc-2384-4904932586 (Dec 13 2026): finding #1 named its thread as in_reply_to 4904932586 with no url, the post path read only the url,
// and Eric's Post failed missing_anchor 5 times. One rule (src/reply-target.ts) now serves the post path and ab raise.

type Json = Record<string, any>;
const PRC = 'engineer-prc-2001-501';
const URL = 'https://github.com/ROWSHR/rows-backend/pull/2001#discussion_r501';
const finding = (o: Json = {}): Json => ({ n: 1, label: '#1 reply', path: 'app/A.php', line: 20, severity: 'low', body: 'This is intended, see the plan.', context: 'Bugbot asked why the guard is here.', ...o });
const card = (o: Json = {}, f: Json = {}): Json => ({
  id: PRC, raised_by: 'Engineer', priority: 'medium', title: 'Reply to Bugbot on the guard', group: 'rows-backend#2001', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2001',
  context: 'Bugbot asked why the guard on the totals code is there, and Engineer drafted a reply.', question: 'Post this reply to Bugbot?',
  what_happens_after: 'The board posts the reply in the Bugbot thread on GitHub.', options: [], post_comments: [finding(f)], ...o,
});

test('the thread is the url\'s #discussion_r<id>, else in_reply_to as a number or a numeric string', () => {
  assert.equal(threadIdOf({ url: URL }), '501');
  assert.equal(threadIdOf({ in_reply_to: 4904932586 }), '4904932586');
  assert.equal(threadIdOf({ in_reply_to: ' 4904932586 ' }), '4904932586');
  assert.equal(threadIdOf({ url: URL, in_reply_to: 7 }), '501', 'the url wins');
  for (const bad of [0, -3, 1.5, 'abc', '', null, '#discussion_r5']) assert.equal(threadIdOf({ in_reply_to: bad }), null, String(bad));
});

test('a card finding replies under in_reply_to when its url has no thread; a Reviews row never does', () => {
  assert.equal(postPathTarget, replyTargetOf, 'the post path uses the shared rule');
  assert.equal(replyTargetOf({ cardId: PRC, c: { in_reply_to: 4904932586 } }), '4904932586');
  assert.equal(replyTargetOf({ cardId: 'qa-2001-drafts', c: { in_reply_to: '501' } }), '501');
  assert.equal(replyTargetOf({ cardId: null, c: { in_reply_to: 501 } }), null);
  assert.equal(replyTargetOf({ cardId: PRC, c: {} }), 'invalid', 'a prc card always replies');
  assert.equal(replyTargetOf({ cardId: 'qa-2001-drafts', c: { in_reply_to: 'r12' } }), 'invalid', 'a reply with an unreadable thread is never a new line comment');
  assert.equal(replyTargetOf({ cardId: 'qa-2001-drafts', c: {} }), null, 'a QA draft is a new line comment');
});

test('ab raise refuses a reply finding with no thread (reply_needs_thread), naming the fix; a url or in_reply_to passes', () => {
  const none = lintRaise(card(), 'raise');
  assert.equal(none?.rule, 'reply_needs_thread');
  assert.match(String(none?.msg), /post_comments\[0\] needs a thread: it replies to a review comment but names none: add "in_reply_to": 501/);
  const issue = lintRaise(card({}, { url: 'https://github.com/ROWSHR/rows-backend/pull/2001#issuecomment-501' }), 'raise');
  assert.equal(issue?.rule, 'reply_needs_thread');
  assert.equal(lintRaise(card({}, { in_reply_to: 'r501' }), 'raise')?.rule, 'reply_needs_thread');
  assert.equal(lintRaise(card({ id: 'engineer-review-2001' }, { url: 'https://example.com/x' }), 'raise')?.rule, 'reply_needs_thread', 'any card with a url that names no thread');
  for (const ok of [{ in_reply_to: 501 }, { in_reply_to: '501' }, { url: URL }]) {
    const r = lintRaise(card({}, ok), 'raise');
    assert.notEqual(r?.rule, 'reply_needs_thread', JSON.stringify(ok));
    assert.notEqual(r?.rule, 'unknown_finding_key', JSON.stringify(ok));
  }
  assert.equal(lintRaise(card({}, { status: 'posted' }), 'raise')?.rule === 'reply_needs_thread', false, 'a posted finding is history');
  const e = raiseError('reply_needs_thread', String(none?.msg));
  assert.equal(e.field, 'post_comments[0]');
  assert.match(e.hint, /in_reply_to/);
});

test('ab raise refuses an unknown finding key (unknown_finding_key) but takes every key the board writes back', () => {
  const r = lintRaise(card({}, { in_reply_to_id: 501 }), 'raise');
  assert.equal(r?.rule, 'unknown_finding_key');
  assert.match(String(r?.msg), /post_comments\[0\] has unknown key in_reply_to_id/);
  const stored = { in_reply_to: 501, review: 'c1', head: 'abc1234', status: 'pending', answered: { at: '2026-12-13T16:17:44.663Z', action: 'post' },
    auto_post: { state: 'failed', reason: 'missing_anchor' }, posted_url: URL, posted_comment_id: '9', revision_at: '2026-12-13T16:17:44.663Z', note: 'n', resolve: false,
    fix_sha: 'e15da6729849c3da413a150d87ac10dc8fad2870', declined: { at: 'x' }, pending_bot: { at: 'x' }, revise_pending: true, start_line: 18, title: 't', id: 'f1', answer_to_question: 'q' };
  assert.notEqual(lintRaise(card({}, stored), 'raise')?.rule, 'unknown_finding_key');
});
