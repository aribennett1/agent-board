import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autoPassMergeOnly, checkMergePass, type MergePassDeps } from '../src/merge-pass.ts';
import type { QaRecord } from '../src/qa-record.ts';

// A tiny repo with a dev branch and a feature branch, so merges are real git merges.
function repo(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'merge-pass-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env }).trim();
  const commit = (file: string, text: string) => { writeFileSync(join(dir, file), text); git('add', '-A'); git('commit', '-qm', file); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'dev');
  commit('base.txt', 'a\nb\nc\n');
  git('checkout', '-qb', 'feature');
  const passed = commit('feature.txt', 'one\n');
  git('checkout', '-q', 'dev');
  commit('dev.txt', 'dev\n');
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  git('checkout', '-q', 'feature');
  return { dir, git, commit, passed };
}
const deps = (dir: string, sha: string, verdict = 'approve'): MergePassDeps => ({ repoDir: dir, records: () => [{ sha, verdict, at: '2026-12-23T00:00:00Z' }], fetch: () => {} });
const P = (head: string) => ({ repo: 'ROWSHR/rows-backend', pr: 7, base: 'dev', head });

test('a clean dev merge after a passed head records the pass; a QA fail or an ordinary commit does not', (t) => {
  const r = repo(t);
  r.git('merge', '--no-ff', '-qm', 'Merge dev', 'dev');
  const head = r.git('rev-parse', 'HEAD');
  const saved: QaRecord[] = [];
  const res = autoPassMergeOnly(null, P(head), { ...deps(r.dir, r.passed), save: (x) => saved.push(x) });
  assert.deepEqual(res, { status: 'passed', from: r.passed, merges: 1 });
  assert.equal(saved[0].sha, head);
  assert.equal(saved[0].verdict, 'approve');
  assert.match(saved[0].criteria[0].note!, /automatic merge-only pass/);
  assert.equal(checkMergePass(P(head), deps(r.dir, head)).status, 'recorded');
  assert.equal(checkMergePass(P(head), deps(r.dir, r.passed, 'request_changes')).status, 'none');
  const after = r.commit('feature.txt', 'two\n');
  assert.equal(checkMergePass(P(after), deps(r.dir, r.passed)).status, 'none');
});

test('a merge that changes anything beyond the clean auto-merge returns the differing files and hunks', (t) => {
  const r = repo(t);
  r.git('merge', '--no-ff', '--no-commit', 'dev');
  writeFileSync(join(r.dir, 'base.txt'), 'a\nHAND\nc\n'); // an edit slipped into the merge commit
  r.git('commit', '-qam', 'Merge dev');
  const saved: QaRecord[] = [];
  const res = autoPassMergeOnly(null, P(r.git('rev-parse', 'HEAD')), { ...deps(r.dir, r.passed), save: (x) => saved.push(x) });
  assert.ok(res.status === 'hand_resolved' && res.files.join() === 'base.txt' && res.hunks.includes('+HAND'));
  assert.equal(saved.length, 0);
});

test('merging a branch that is not the base never passes', (t) => {
  const r = repo(t);
  r.git('checkout', '-qb', 'other');
  r.commit('other.txt', 'x\n');
  r.git('checkout', '-q', 'feature');
  r.git('merge', '--no-ff', '-qm', 'Merge branch other', 'other');
  assert.equal(checkMergePass(P(r.git('rev-parse', 'HEAD')), deps(r.dir, r.passed)).status, 'none');
});
