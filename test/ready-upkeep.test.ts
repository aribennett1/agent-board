import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readyBlockers } from '../src/ready-upkeep.ts';

const head = 'abc1234def';
const gate = (mark: string, sha = 'abc1234') => ({ author: { login: 'github-actions' }, body: `<!-- review-gate -->\n### Review gate: Tier 1 — 1 human approval\n- [ ] 0/1 human approvals on the current commit\n- [${mark}] Cally approved the current commit\nEvaluated at \`${sha}\`` });
const pr = (over: Record<string, unknown> = {}) => ({ headRefOid: head, isDraft: false, mergeable: 'MERGEABLE', reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [gate('x')] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] }, ...over });

test('ready only when every condition holds at the head; Eric\'s own missing approval does not count', () => {
  assert.deepEqual(readyBlockers(pr(), head), []);
  assert.deepEqual(readyBlockers(pr({ comments: { nodes: [gate('x', '0000000')] } }), head), ['gate_not_at_head']);
  assert.deepEqual(readyBlockers(pr({ headRefOid: 'other' }), head), ['head_moved']);
  assert.deepEqual(readyBlockers(pr({ isDraft: true, mergeable: 'CONFLICTING', reviewThreads: { nodes: [{ isResolved: false }] }, comments: { nodes: [gate(' ')] } }), head), ['draft', 'not_mergeable', 'open_threads', 'qa_reviewer_approval']);
});
