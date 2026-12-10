import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkBareTickets, ticketLinkError } from '../src/ticket-links.ts';

// ab say links bare ticket ids instead of refusing them (Dec 1 2026 ticket_link refusal on a Grok Bot say).
test('bare ticket ids become Linear links; linked ones and URLs are left alone', () => {
  const out = linkBareTickets('Fixed rows-5264 and [ROWS-1](https://linear.app/rows/issue/ROWS-1), see https://linear.app/rows/issue/ROWS-2.');
  assert.equal(out, 'Fixed [ROWS-5264](https://linear.app/rows/issue/ROWS-5264) and [ROWS-1](https://linear.app/rows/issue/ROWS-1), see https://linear.app/rows/issue/ROWS-2.');
  assert.equal(ticketLinkError(out), null);
});
test('ticketLinkError still refuses bare PR numbers (say links them first)', () => {
  assert.match(ticketLinkError(linkBareTickets('See PR #2115 for ROWS-9.')) ?? '', /link PRs as/);
});

test('bare PR numbers in a say are linked to the ref repo, else rows-backend', async () => {
  const { linkBarePrs, refRepo } = await import('../src/ticket-links.ts');
  const out = linkBarePrs('Rebuilt #2024 on PR #2015, and rows-frontend#12 too. Fixed finding #123. Already [#9](https://x.y/9).');
  assert.equal(out, 'Rebuilt [#2024](https://github.com/ROWSHR/rows-backend/pull/2024) on PR [#2015](https://github.com/ROWSHR/rows-backend/pull/2015), and [#12](https://github.com/ROWSHR/rows-frontend/pull/12) too. Fixed finding #123. Already [#9](https://x.y/9).');
  assert.equal(ticketLinkError(out), null);
  assert.equal(refRepo('https://github.com/ROWSHR/rows-api/pull/5'), 'rows-api');
  assert.equal(refRepo('mypr:rows-api/5'), 'rows-api');
  assert.equal(refRepo('engineer-card-1'), null);
  assert.match(linkBarePrs('See PR2015 now', refRepo('pr:rows-api/1') ?? 'rows-backend'), /rows-api\/pull\/2015/);
});

test('raise links bare PR numbers and tickets in board-only card text to the card repo (Dec 1 2026 Engineer raise refusal)', async () => {
  const { linkCardRefs, cardTicketLinkError } = await import('../src/ticket-links.ts');
  const d: any = { group: 'rows-api#7', question: 'Rebase on #2035 for ROWS-3?', options: [{ id: 'a', label: 'Wait for PR 2035' }], post_comments: [{ body: 'see #2036' }] };
  linkCardRefs(d);
  assert.equal(d.question, 'Rebase on [#2035](https://github.com/ROWSHR/rows-api/pull/2035) for [ROWS-3](https://linear.app/rows/issue/ROWS-3)?');
  assert.equal(d.options[0].label, 'Wait for PR [#2035](https://github.com/ROWSHR/rows-api/pull/2035)');
  assert.equal(d.post_comments[0].body, 'see [#2036](https://github.com/ROWSHR/rows-api/pull/2036)');
  assert.equal(cardTicketLinkError(d), null);
  const e: any = { context: 'Stacked on #2035.' };
  linkCardRefs(e);
  assert.match(e.context, /rows-backend\/pull\/2035/);
});

test('slack-draft text links bare tickets and PRs instead of refusing (Dec 2 2026 Engineer slack-draft refusal)', async () => {
  const { linkCardRefs, cardTicketLinkError } = await import('../src/ticket-links.ts');
  const d: any = { slack: { channel_id: 'C1', text: 'Heads up: ROWS-4404 and ROWS-4403 land in #1821.' } };
  linkCardRefs(d);
  assert.equal(d.slack.text, 'Heads up: [ROWS-4404](https://linear.app/rows/issue/ROWS-4404) and [ROWS-4403](https://linear.app/rows/issue/ROWS-4403) land in [#1821](https://github.com/ROWSHR/rows-backend/pull/1821).');
  assert.equal(cardTicketLinkError(d), null);
});

test('GitHub post_text a card posts on one tap links bare PRs instead of refusing (Dec 10 2026 Engineer build refusal on rows-backend#2378)', async () => {
  const { linkCardRefs, cardTicketLinkError } = await import('../src/ticket-links.ts');
  const d: any = { group: 'rows-backend#2378', post_text: 'Same as #2091.', options: [{ id: 'post', label: 'Post', post_text: 'Handled like #2091, see ROWS-12.' }] };
  linkCardRefs(d);
  assert.equal(d.options[0].post_text, 'Handled like [#2091](https://github.com/ROWSHR/rows-backend/pull/2091), see [ROWS-12](https://linear.app/rows/issue/ROWS-12).');
  assert.equal(d.post_text, 'Same as [#2091](https://github.com/ROWSHR/rows-backend/pull/2091).');
  assert.equal(cardTicketLinkError(d), null);
});

test('the quoted review comment a reply answers links bare PRs instead of refusing (Dec 10 2026 Engineer build refusal on answers_comment.body #1868)', async () => {
  const { linkCardRefs, cardTicketLinkError } = await import('../src/ticket-links.ts');
  const d: any = { group: 'rows-backend#2378', answers_comment: { author: 'cursor', pr: 2378, url: 'https://github.com/ROWSHR/rows-backend/pull/2378#discussion_r1', body: 'This undoes the fix from #1868.' }, post_text: 'Kept it.' };
  linkCardRefs(d);
  assert.equal(d.answers_comment.body, 'This undoes the fix from [#1868](https://github.com/ROWSHR/rows-backend/pull/1868).');
  assert.equal(cardTicketLinkError(d), null);
});
