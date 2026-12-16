import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardPr, hydrateRows, reviewRepo } from '../src/review-rows.ts';

// #2161, Dec 16 2026 2:35 PM ET: QA stored a re-check as repo "ROWSHR/rows-backend" beside the existing "rows-backend" record. No card could find
// that record, so each board write added a qa-2161-drafts-N card whose finding never got its row's body, and the page crashed on body.replace.
const row = { id: 'c30680d-dup-test', severity: 'low', title: 'Dup test', path: 'tests/X.php', line: 638, head: 'c30680d237434193735abba6038a5c042917a071', body: 'What do you think about dropping this test?', status: 'pending' };
const board = () => ({
  decisions: [2, 3].map((n) => ({ id: 'qa-2161-drafts-' + n, title: 'Review comments: Dup test', question: 'q', priority: 'medium', group: 'pr:ROWSHR/rows-backend/2161', raised_by: 'QA', options: [],
    post_comments: [{ label: '#1 c30680d-dup-test: Dup test', n: 1, review: 'c30680d-dup-test' }] })),
  reviews: [
    { repo: 'rows-backend', pr: 2161, verdict: 'comment', card: { id: 'qa-2161-drafts', title: 'Paid leave base pay', raised_by: 'QA', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2161', post_comments: [] }, comments: [{ ...row }] },
    { repo: 'ROWSHR/rows-backend', pr: 2161, verdict: 'comment', done: true, comments: [{ ...row }] },
  ],
});

test('reviewRepo and cardPr read the owner-prefixed form as the short repo', () => {
  assert.equal(reviewRepo('ROWSHR/rows-backend'), 'rows-backend');
  assert.equal(reviewRepo(' rows-backend '), 'rows-backend');
  assert.deepEqual(cardPr({ group: 'pr:ROWSHR/rows-backend/2161' }), { repo: 'rows-backend', pr: 2161 });
  assert.deepEqual(cardPr({ group: 'pr:rows-backend/2161' }), { repo: 'rows-backend', pr: 2161 });
});

test('an owner-prefixed duplicate review folds into the one record: every finding gets its body and no new card appears per write', () => {
  const b = hydrateRows(board());
  assert.deepEqual(b.reviews.map((r: any) => [r.repo, r.pr, r.card?.id, r.done]), [['rows-backend', 2161, 'qa-2161-drafts', true]]);
  const qa = () => b.decisions.filter((d: any) => /^qa-2161-drafts/.test(d.id));
  for (const d of qa()) for (const f of d.post_comments) assert.equal(typeof f.body, 'string', d.id + ' #' + f.n + ' has no body');
  const ids = qa().map((d: any) => d.id).sort();
  const again = hydrateRows(JSON.parse(JSON.stringify(b)));
  assert.deepEqual(again.decisions.filter((d: any) => /^qa-2161-drafts/.test(d.id)).map((d: any) => d.id).sort(), ids, 'a second write adds no card');
  for (const d of again.decisions) for (const f of d.post_comments ?? []) assert.equal(typeof f.body, 'string');
});
