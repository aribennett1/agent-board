import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupLinkError } from '../src/raise-core.ts';

// A ticket or rows-backend PR group with no link gets its link filled in instead of a missing_link refusal.
test('missing card_ref is derived from a ticket group', () => {
  const d: any = { group: 'ROWS-5264' };
  assert.equal(groupLinkError(d), null);
  assert.equal(d.card_ref, 'https://linear.app/rows/issue/ROWS-5264');
});
test('missing card_ref is derived from a rows-backend PR group', () => {
  for (const group of ['#2122', 'rows-backend#2122']) {
    const d: any = { group };
    assert.equal(groupLinkError(d), null);
    assert.equal(d.card_ref, 'https://github.com/ROWSHR/rows-backend/pull/2122');
  }
});
test('another repo still needs its link', () => {
  assert.equal(groupLinkError({ group: 'acme-app#123' })?.rule, 'missing_link');
});
test('a given link is still checked against the group', () => {
  assert.equal(groupLinkError({ group: 'ROWS-1', card_ref: 'https://linear.app/rows/issue/ROWS-2' })?.rule, 'link_mismatch');
});
// Every spelling of "bot-setup card" passes the group rule and is stored as "bots" (Grok Bot push card refused missing_group, Dec 4 2026).
test('setup groups in any spelling pass and normalize to bots', () => {
  for (const group of [null, '', '  ', 'Bots', 'SETUP', 'bots/setup', ' bots ']) {
    const d: any = { group };
    assert.equal(groupLinkError(d), null, JSON.stringify(group));
    assert.equal(d.group, 'bots');
  }
  const none: any = {};
  assert.equal(groupLinkError(none), null);
  assert.equal(none.group, undefined);
});
test('a setup group with a PR link still needs the PR group', () => {
  assert.equal(groupLinkError({ group: '', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1' })?.rule, 'missing_group');
});
test('a made-up group is still refused', () => {
  assert.equal(groupLinkError({ group: 'agent-board' })?.rule, 'missing_group');
});
