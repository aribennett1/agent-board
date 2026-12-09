import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { cardEverExisted } from '../src/card-write.ts';
import { ensureBlockerPlaceholder } from '../src/pr-comment-card.ts';

// pr-watch's resolved_unfixed placeholder (one long sentence with three file paths, 299-300 chars) was refused long_paragraph
// on every pass because the blocker text was clipped at 300, over the board's 280-char paragraph cap (Dec 9 2026).
test('a blocker placeholder with a one-sentence blocker text over 280 chars is still written', () => {
  const db = open(':memory:');
  const text = '3 resolved review threads with no change to the commented lines and no reply (zedatrix app/Services/JobApplicationReconciliationService.php:229, alexmglover database/migrations/2026_11_30_120000_relink_job_applications_to_canonical_ssn_holders.php:37, zedatrix tests/Feature/JobApplicationsTest.php:88 and 2 more): check for a fix or reply with the reason';
  assert.ok(text.length > 280);
  const id = ensureBlockerPlaceholder(db, { repo: 'rows-backend', number: 2104, prLink: 'https://github.com/ROWSHR/rows-backend/pull/2104', kind: 'resolved_unfixed', ext_id: 'abcdef1234:resolved_unfixed', sha: 'abcdef1234', text, url: 'https://github.com/ROWSHR/rows-backend/pull/2104#discussion_r1' }, new Date('2026-12-09T19:40:00Z'));
  assert.equal(id, 'engineer-prc-2104-blk-resolved-unfixed-abcdef1');
  assert.ok(cardEverExisted(db, id), 'placeholder card was refused');
});
