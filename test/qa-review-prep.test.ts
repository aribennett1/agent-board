import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qaReviewPrep } from '../src/qa-review-prep.ts';

test('one bundle: last reviewed head, checks, approvals at head, open threads and ticket', async () => {
  const head = 'b'.repeat(40);
  const live = { headRefOid: head, mergeable: 'MERGEABLE', reviewThreads: { nodes: [{ isResolved: false, path: 'app/A.php', line: 3, comments: { nodes: [{ author: { login: 'bugbot' }, body: 'N+1', url: 'u' }] } }] },
    comments: { nodes: [{ author: { login: 'github-actions' }, body: '<!-- review-gate -->\n### Review gate: Tier 1 — 1 human approval\n- [x] Cally approved the current commit\nEvaluated at `bbbbbbb`' }] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] } };
  const text = (await qaReviewPrep({ repo_full: 'ROWSHR/rows-backend', number: 9, title: 'ROWS-12 import', branch: 'x/rows-12-import', base: 'dev', head_sha: head },
    { read: async () => live, body: async () => 'Adds the import.', records: () => [{ sha: 'aaaaaaa', verdict: 'approve' }], repoDir: '/nonexistent' })).join('\n');
  assert.match(text, /Last reviewed head: aaaaaaa \(approve\)/);
  assert.match(text, /Checks: 0\/1 passed; not passed: test \(failure\)/);
  assert.match(text, /at this head\): ✓ Cally approved/);
  assert.match(text, /Open threads: 1\n  app\/A\.php:3 bugbot: N\+1/);
  assert.match(text, /Ticket: ROWS-12/);
});
