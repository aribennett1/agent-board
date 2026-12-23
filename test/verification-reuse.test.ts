import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { draftPrerequisites, getWork, qaRecordsAtHead, reconcileReviewWork } from '../src/work-ledger.ts';
import { clearMergeOnlyCache, ownEditsSame } from '../src/merge-only-cards.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-17T15:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms);
const A = 'a'.repeat(40), B = 'b'.repeat(40);

test('qaRecordsAtHead: a record at the head wins; else the newest record is carried only when the own edits are the same', () => {
  const recs = [{ sha: 'aaaaaaa', verdict: 'request_changes' }, { sha: 'ccccccc', verdict: 'approve' }];
  assert.deepEqual(qaRecordsAtHead(recs, 'aaaaaaa1', () => true), { rec: [recs[0]], carriedFrom: null });
  assert.deepEqual(qaRecordsAtHead(recs, B, (old) => old === 'ccccccc'), { rec: [recs[1]], carriedFrom: 'ccccccc' });
  assert.deepEqual(qaRecordsAtHead(recs, B, () => false), { rec: [], carriedFrom: null });
  assert.deepEqual(qaRecordsAtHead(recs, B), { rec: [], carriedFrom: null }, 'no comparer: never carried');
});

test('ownEditsSame (real git): a merge of the base keeps the own edits; a new edit does not; unknown shas are never the same', () => {
  const repo = mkdtempSync(join(tmpdir(), 'own-edits-'));
  const g = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  g('init', '-q', '-b', 'dev');
  writeFileSync(join(repo, 'app.php'), 'one\ntwo\nthree\n'); writeFileSync(join(repo, 'other.php'), 'x\n');
  g('add', '.'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 'feature');
  writeFileSync(join(repo, 'app.php'), 'one\nTWO\nthree\n'); g('commit', '-qam', 'own edit');
  const reviewed = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'dev'); writeFileSync(join(repo, 'other.php'), 'x\ny\n'); g('commit', '-qam', 'dev moves');
  g('update-ref', 'refs/remotes/origin/dev', 'dev');
  g('checkout', '-q', 'feature'); g('merge', '-q', '--no-edit', 'dev');
  const merged = g('rev-parse', 'HEAD');
  clearMergeOnlyCache();
  assert.equal(ownEditsSame('dev', reviewed, merged, repo), true, 'only the base came in');
  writeFileSync(join(repo, 'app.php'), 'one\nTWO\nTHREE\n'); g('commit', '-qam', 'another own edit');
  assert.equal(ownEditsSame('dev', reviewed, g('rev-parse', 'HEAD'), repo), false, 'a new own edit needs a new review');
  assert.equal(ownEditsSame('dev', reviewed, 'f'.repeat(40), repo), false);
  assert.equal(ownEditsSame('nope', reviewed, merged, repo), false, 'no origin/<base>: not sure, so not the same');
});

test('draft prerequisites: QA\'s pass carries over a base-merge-only head', () => {
  const data = { headRefOid: B, baseRefName: 'dev', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] }, reviewThreads: { nodes: [] } };
  const qa = [{ sha: A.slice(0, 7), verdict: 'approve' }];
  assert.ok(draftPrerequisites(data, qa, false).includes('qa_pass_at_head'));
  assert.ok(!draftPrerequisites(data, qa, false, () => true).includes('qa_pass_at_head'));
  assert.ok(draftPrerequisites(data, qa, false, () => false).includes('qa_pass_at_head'));
});

test('review coverage: QA approved the previous head and only the base merged since: no second QA review, the ready card goes to Eric', async () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: Json[] = [];
  const base = { send: async (p: Json) => (sent.push(p), true), lastCall: () => null, qaRecords: () => [{ sha: A.slice(0, 7), verdict: 'approve' }], drafted: () => new Set<number>(), grokSend: async (p: Json) => (sent.push(p), true) };
  const req = [{ number: 81, url: 'https://github.com/ROWSHR/rows-backend/pull/81', title: 'T', sha: B }];
  await reconcileReviewWork(db, 'rows-backend', req, at(0), { ...base, sameEdits: () => true });
  assert.equal(sent.length, 0, 'QA is not dispatched again');
  const w = getWork(db, 'review:rows-backend/81')!;
  assert.equal(w.state, 'blocked');
  assert.match(String(w.card_id), /^qa-pr-81-ready/);
  assert.equal(JSON.parse(w.detail!).qa_carried_from, A.slice(0, 7));
  const db2 = open(':memory:');
  db2.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const r = await reconcileReviewWork(db2, 'rows-backend', req, at(0), { ...base, sameEdits: () => false });
  assert.deepEqual(r.dispatched, ['review:rows-backend/81'], 'a real change since the review gets a review');
});
