import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPrByTicket, ticketIn, withTicketLinks } from '../src/ticket-pr-link.ts';

test('ticketIn reads ROWS-n from a title or a branch', () => {
  assert.equal(ticketIn('ROWS-12: fix', 'x'), 'ROWS-12');
  assert.equal(ticketIn('fix', 'rows-34/thing'), 'ROWS-34');
  assert.equal(ticketIn('fix', undefined), undefined);
});

test('openPrByTicket keeps the newest PR per ticket; withTicketLinks puts id, Linear link and stage on My PRs rows', () => {
  const prs = [
    { number: 1, title: 'ROWS-5: a', updated_at: '2026-11-01T00:00:00Z' },
    { number: 2, title: 'b', branch: 'ROWS-5-b', updated_at: '2026-11-02T00:00:00Z' },
    { number: 3, title: 'no ticket' },
  ];
  assert.equal(openPrByTicket(prs).get('ROWS-5')!.number, 2);
  const out = withTicketLinks(prs, [{ id: 'ROWS-5', link: 'https://linear.app/rows/issue/ROWS-5', stage: 'PR open' }]);
  assert.deepEqual(out[0].ticket, { id: 'ROWS-5', link: 'https://linear.app/rows/issue/ROWS-5', stage: 'PR open' });
  assert.equal(out[2].ticket, undefined);
  assert.equal(withTicketLinks([prs[0]], [])[0].ticket!.link, 'https://linear.app/rows/issue/ROWS-5');
});
