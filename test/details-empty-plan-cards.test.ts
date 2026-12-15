import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lintRaise, postApprovalError } from '../src/raise-core.ts';

// Dec 15 2026 8:53 AM ET: Planner's intake card planner-rows-6233-ncs-rates was refused twice, for details: [] (bad_details) and for
// post_approval_fields. An empty details list is dropped; plan and intake cards skip the GitHub post check.

const card = (o: Record<string, unknown> = {}) => ({
  id: 'planner-rows-6233-ncs-rates', raised_by: 'Planner', group: 'ROWS-6233', card_ref: 'https://linear.app/rows/issue/ROWS-6233', priority: 'medium',
  title: 'NCS rates for other employer taxes', context: 'Brachie asked which NCS tax types need a company-specific rate before the plan is final.',
  question: 'Should the plan reply to Brachie with the NCS rates question, or wait for her answer in Slack?',
  what_happens_after: 'Planner updates the plan with your choice.', options: [{ id: 'ask', label: 'Ask her now' }, { id: 'wait', label: 'Wait for her answer' }], ...o,
});

test('details: [] is dropped and the card passes; other malformed details still refuse as bad_details', () => {
  const d = card({ details: [] });
  assert.equal(lintRaise(d, 'raise'), null);
  assert.equal('details' in d, false);
  for (const bad of ['', {}, ['  '], null]) {
    assert.equal(lintRaise(card({ details: bad }), 'raise')?.rule, 'bad_details', JSON.stringify(bad));
  }
  const ok = card({ details: ['Rates come from the state.'] });
  assert.equal(lintRaise(ok, 'raise'), null);
  assert.deepEqual((ok as Record<string, unknown>).details, ['Rates come from the state.']);
});

test('plan and intake cards skip post_approval_fields; other cards keep it', () => {
  const asks = { question: 'Should we post a reply on the PR thread?', options: [{ id: 'yes', label: 'Post a reply' }] };
  assert.equal(postApprovalError(card(asks)), null);
  assert.equal(postApprovalError(card({ ...asks, id: 'planner-rows-6233-plan' })), null);
  assert.equal(lintRaise(card(asks), 'raise'), null);
  assert.match(String(postApprovalError(card({ ...asks, id: 'engineer-pr-2122-reply', raised_by: 'Engineer', group: '#2122' }))), /answers_comment/);
});
