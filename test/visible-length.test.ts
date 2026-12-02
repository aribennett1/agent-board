import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paragraphError, visibleLen } from '../src/raise-core.ts';
import { linkBarePrs, linkBareTickets } from '../src/ticket-links.ts';

// QA say refused as a 399-char paragraph from 249 bytes of text, because the board's own auto-links were counted (Dec 2 2026 3:09 PM ET).
test('auto-linked ids count as their label, not their URL', () => {
  const raw = 'Checked #2125 and #2120 too, plus ROWS-5101, all fine, and the base PR #2119 looks good now, so nothing else to do here for now on this one, and the follow-up on ROWS-5270 can go after the merge lands today.';
  const linked = linkBarePrs(linkBareTickets(raw));
  assert.ok(linked.length > 280);
  assert.equal(visibleLen(linked), raw.length);
  assert.equal(paragraphError(linked, 'text'), null);
  assert.match(String(paragraphError('x '.repeat(150), 'text')), /visible characters/);
});
