import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkBareTickets, ticketLinkError } from '../src/ticket-links.ts';

// ab say links bare ticket ids instead of refusing them (Dec 1 2026 ticket_link refusal on a Grok Bot say).
test('bare ticket ids become Linear links; linked ones and URLs are left alone', () => {
  const out = linkBareTickets('Fixed rows-5264 and [ROWS-1](https://linear.app/rows/issue/ROWS-1), see https://linear.app/rows/issue/ROWS-2.');
  assert.equal(out, 'Fixed [ROWS-5264](https://linear.app/rows/issue/ROWS-5264) and [ROWS-1](https://linear.app/rows/issue/ROWS-1), see https://linear.app/rows/issue/ROWS-2.');
  assert.equal(ticketLinkError(out), null);
});
test('bare PR numbers are still refused', () => {
  assert.match(ticketLinkError(linkBareTickets('See PR #2115 for ROWS-9.')) ?? '', /link PRs as/);
});
