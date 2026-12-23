import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONFLICT_LABEL, labelConflicts } from '../src/conflict-label.ts';

test('labels only a conflicted teammate PR without the label, once per head; a held write is not retried', async () => {
  const calls: [number, string][] = [];
  const pr = (number: number, over = {}) => ({ number, sha: 's' + number, author: 'teammate', mergeable: 'CONFLICTING', labels: [] as string[], ...over });
  const prs = [pr(1), pr(2, { author: 'aribennett1' }), pr(3, { mergeable: 'UNKNOWN' }), pr(4, { labels: [CONFLICT_LABEL] }), pr(5)];
  const add = async (_r: string, n: number, l: string) => { calls.push([n, l]); if (n === 5) throw new Error('GitHub writes are paused'); };
  assert.deepEqual(await labelConflicts('ROWSHR/rows-backend', prs, add), [1, 5]);
  assert.deepEqual(await labelConflicts('ROWSHR/rows-backend', prs, add), []);
  assert.deepEqual(calls, [[1, CONFLICT_LABEL], [5, CONFLICT_LABEL]]);
});
