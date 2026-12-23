import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readyBlockers } from '../src/ready-upkeep.ts';
import { open } from '../src/db.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { runReviewPushWatch } from '../src/review-push-watch.ts';

// Eric, Dec 23 2026: a ready card for his manual look-over comes down when its PR merges or closes.
test('a merged or closed PR clears its ready cards (every head) and their notifications; other PRs untouched; a repeat is a no-op', async () => {
  const db = open(':memory:');
  const url = (n: number, repo = 'rows-backend') => `https://github.com/ROWSHR/${repo}/pull/${n}`;
  const ready = (n: number, sha: string, repo?: string) => ({ id: `qa-pr-${n}-ready-${sha}`, raised_by: 'QA', priority: 'medium', tier: 'quick', group: `#${n}`, card_ref: url(n, repo), sha,
    title: `[#${n}](${url(n, repo)}) looks ready`, context: 'QA passed it.', question: 'Look it over?', status: 'open', created_at: '2026-12-23T20:00:00.000Z',
    options: [{ id: 'look', label: "I'll look it over" }, { id: 'not-yet', label: 'Not yet' }] });
  const cards = [ready(2100, 'aaaaaaa'), ready(2100, 'bbbbbbb'), ready(2101, 'ccccccc'), ready(2102, 'ddddddd'), ready(2103, 'eeeeeee'), ready(2100, 'fffffff', 'rows-frontend')];
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, '2026-12-23T20:00:00.000Z')").run(JSON.stringify({ decisions: cards, asks: [] }));
  const notice = (link: string) => Number(db.prepare("INSERT INTO ui_notifications (bot, text, link, created_at) VALUES ('QA', 'ready', ?, '2026-12-23T20:00:00.000Z')").run(link).lastInsertRowid);
  const n2100 = notice('qa-pr-2100-ready-bbbbbbb'), n2102 = notice('qa-pr-2102-ready-ddddddd');
  const state: Record<number, string> = { 2100: 'MERGED', 2101: 'CLOSED', 2102: 'OPEN', 2103: 'OPEN' };
  const head: Record<number, string> = { 2100: 'bbbbbbb0', 2101: 'ccccccc0', 2102: 'ddddddd0', 2103: 'eeeeeee0' };
  const viewed: number[] = [];
  const gh = async (args: string[]) => {
    if (args[1] === 'list') return '[]';
    if (args[1] !== 'view') return '';
    viewed.push(Number(args[2]));
    return JSON.stringify({ number: Number(args[2]), url: url(Number(args[2])), title: 'T', headRefOid: head[Number(args[2])], baseRefName: 'main', author: { login: 'teammate' }, state: state[Number(args[2])] });
  };
  const NOW = new Date('2026-12-23T22:00:00.000Z');
  const run = () => runReviewPushWatch(db, { gh, send: async () => true, now: () => NOW, config: loadReviewPushConfig({}), unchangedEdits: () => true });
  const r = await run();
  assert.deepEqual(viewed.sort(), [2100, 2101, 2102, 2103], 'every PR with an open ready card is looked up');
  assert.deepEqual(r.retired, [{ number: 2100, state: 'merged' }, { number: 2101, state: 'closed' }]);
  const board = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json).decisions as Record<string, any>[];
  const answer = (id: string) => board().find((d) => d.id === id)?.answer?.answer_label ?? null;
  assert.equal(answer('qa-pr-2100-ready-aaaaaaa'), 'PR #2100 merged');
  assert.equal(answer('qa-pr-2100-ready-bbbbbbb'), 'PR #2100 merged');
  assert.equal(answer('qa-pr-2101-ready-ccccccc'), 'PR #2101 closed');
  assert.equal(answer('qa-pr-2102-ready-ddddddd'), null, 'an open PR keeps its ready card');
  assert.equal(answer('qa-pr-2103-ready-eeeeeee'), null);
  assert.equal(answer('qa-pr-2100-ready-fffffff'), null, 'the same number on another repo is another PR');
  const clearedAt = (id: number) => (db.prepare('SELECT cleared_at FROM ui_notifications WHERE id = ?').get(id) as { cleared_at: string | null }).cleared_at;
  assert.ok(clearedAt(n2100), 'the cleared card took its notification with it');
  assert.equal(clearedAt(n2102), null);
  const before = JSON.stringify(board());
  const again = await run();
  assert.equal(again.retired.length, 0, 'nothing left open to look up for the ended PRs');
  assert.equal(JSON.stringify(board()), before, 'a repeat changes nothing');
});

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
