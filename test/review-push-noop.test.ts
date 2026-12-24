import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isNonCodePath, noopReviewPush, type NoopDeps } from '../src/review-push-noop.ts';
import { ownEditsSameOnBase } from '../src/merge-only-cards.ts';

// A tiny repo: dev (mirrored at origin/dev) and a feature branch whose first commit QA was handed (prev).
function repo(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'push-noop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env }).trim();
  const commit = (file: string, text: string, msg = file) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); git('add', '-A'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
  const syncDev = () => git('update-ref', 'refs/remotes/origin/dev', 'dev');
  git('init', '-q', '-b', 'dev');
  commit('app/Base.php', '<?php // base\n');
  syncDev();
  git('checkout', '-qb', 'feature');
  const prev = commit('app/Feature.php', '<?php // one\n');
  const advanceDev = () => { git('checkout', '-q', 'dev'); commit('app/Dev.php', '<?php // dev\n'); syncDev(); git('checkout', '-q', 'feature'); };
  return { dir, git, commit, prev, advanceDev };
}
const deps = (dir: string, records: { sha: string; verdict?: string; at?: string }[] = []): NoopDeps => ({ repoDir: dir, records: () => records, fetch: () => {} });
const P = (prev: string | null, head: string) => ({ repo: 'ROWSHR/rows-backend', pr: 7, base: 'dev', prev, head });

test('qa_recorded: QA already has a record at this exact head', (t) => {
  const r = repo(t);
  const head = r.commit('app/Feature.php', '<?php // two\n');
  assert.deepEqual(noopReviewPush(P(r.prev, head), deps(r.dir, [{ sha: head.slice(0, 9), verdict: 'request_changes' }])), { reason: 'qa_recorded', from: head });
});

test('same_tree: an amend that only rewords the commit', (t) => {
  const r = repo(t);
  r.git('commit', '--amend', '-qm', 'reworded');
  const head = r.git('rev-parse', 'HEAD');
  assert.notEqual(head, r.prev);
  assert.deepEqual(noopReviewPush(P(r.prev, head), deps(r.dir)), { reason: 'same_tree', from: r.prev });
});

test('rebase_only: a rebase onto a newer dev, and a clean dev merge, land the same tree as prev', (t) => {
  const r = repo(t);
  r.advanceDev();
  r.git('checkout', '-qb', 'merged');
  r.git('merge', '--no-ff', '-qm', 'Merge dev', 'dev');
  assert.deepEqual(noopReviewPush(P(r.prev, r.git('rev-parse', 'HEAD')), deps(r.dir)), { reason: 'rebase_only', from: r.prev });
  r.git('checkout', '-q', 'feature');
  r.git('rebase', '-q', 'dev');
  const rebased = r.git('rev-parse', 'HEAD');
  assert.notEqual(rebased, r.prev);
  assert.deepEqual(noopReviewPush(P(r.prev, rebased), deps(r.dir)), { reason: 'rebase_only', from: r.prev });
});

test('qa_passed_tree: a push back to the tree QA approved, even when prev was different', (t) => {
  const r = repo(t);
  const changed = r.commit('app/Feature.php', '<?php // experiment\n');
  const back = r.commit('app/Feature.php', '<?php // one\n', 'revert experiment');
  assert.deepEqual(noopReviewPush(P(changed, back), deps(r.dir, [{ sha: r.prev, verdict: 'approve', at: '2026-12-24T00:00:00Z' }])), { reason: 'qa_passed_tree', from: r.prev });
  // A QA fail at that tree is not a pass: the code differs from prev, so QA is woken.
  assert.equal(noopReviewPush(P(changed, back), deps(r.dir, [{ sha: r.prev, verdict: 'request_changes' }])), null);
});

test('non_code: docs and markdown only; anything under app or resources, or mixed with code, wakes', (t) => {
  const r = repo(t);
  const docs = r.commit('docs/notes.md', '# notes\n');
  const readme = r.commit('README.md', '# readme\n');
  assert.deepEqual(noopReviewPush(P(r.prev, readme), deps(r.dir)), { reason: 'non_code', from: r.prev, files: ['README.md', 'docs/notes.md'] });
  assert.deepEqual(noopReviewPush(P(r.prev, docs), deps(r.dir)), { reason: 'non_code', from: r.prev, files: ['docs/notes.md'] });
  const mail = r.commit('resources/views/mail/welcome.md', '# hi {{ $name }}\n');
  assert.equal(noopReviewPush(P(readme, mail), deps(r.dir)), null, 'a Markdown mail template is app code');
  r.commit('CHANGELOG.md', 'x\n');
  const mixed = r.commit('app/Feature.php', '<?php // two\n');
  assert.equal(noopReviewPush(P(mail, mixed), deps(r.dir)), null);
});

test('a real code change wakes QA, and so does anything git cannot say', (t) => {
  const r = repo(t);
  const head = r.commit('app/Feature.php', '<?php // two\n');
  assert.equal(noopReviewPush(P(r.prev, head), deps(r.dir)), null);
  assert.equal(noopReviewPush(P(r.prev, head), deps(r.dir, [{ sha: r.prev, verdict: 'approve' }])), null);
  assert.equal(noopReviewPush(P(null, head), deps(r.dir)), null, 'a first look is never skipped without a QA record');
  assert.equal(noopReviewPush(P(r.prev, 'f'.repeat(40)), deps(r.dir)), null, 'unknown head');
  assert.equal(noopReviewPush(P(r.prev, head), deps('/nonexistent/repo')), null, 'no clone');
  assert.equal(noopReviewPush({ ...P(r.prev, head), base: 'dev --upload-pack=x' }, deps(r.dir)), null, 'odd base');
  // A head that conflicts with the base tip has no landed tree: unsure, so QA is woken.
  r.git('checkout', '-q', 'dev');
  r.commit('app/Feature.php', '<?php // dev side\n');
  r.git('update-ref', 'refs/remotes/origin/dev', 'dev');
  r.git('checkout', '-q', 'feature');
  const docs = r.commit('README.md', '# readme\n');
  assert.equal(noopReviewPush(P(head, docs), deps(r.dir)), null);
});

// Replay: #1942 5342847->5316d97 and #2511 b4e3ad6->8ca6dec->1c88cf1 had the same own edits against their base but conflicted with the dev tip.
test('a head that conflicts with the dev tip is rebase_only only when it is exactly prev\'s own edits replayed onto its new base', (t) => {
  const r = repo(t);
  const prev = r.commit('app/Feature.php', '<?php\na();\nb();\n');
  r.advanceDev();
  r.git('checkout', '-qb', 'rebased');
  r.git('rebase', '-q', 'dev');
  const rebased = r.git('rev-parse', 'HEAD');
  r.git('checkout', '-qb', 'reordered');
  const reordered = r.commit('app/Feature.php', '<?php\nb();\na();\n', 'reorder');
  r.git('checkout', '-q', 'feature');
  r.git('checkout', '-qb', 'merged', prev);
  r.git('merge', '--no-ff', '-qm', 'Merge dev', 'dev');
  const merged = r.git('rev-parse', 'HEAD');
  const edited = r.commit('app/Other.php', '<?php // sneaked into the merge\n');
  // Now dev itself writes app/Feature.php: every head above conflicts with the tip, so none has a landed tree.
  r.git('checkout', '-q', 'dev');
  r.commit('app/Feature.php', '<?php // dev side\n');
  r.git('update-ref', 'refs/remotes/origin/dev', 'dev');
  r.git('checkout', '-q', 'feature');
  assert.throws(() => r.git('merge-tree', '--write-tree', 'origin/dev', rebased), 'merge-tree exits 1: a conflict');

  assert.deepEqual(noopReviewPush(P(prev, rebased), deps(r.dir)), { reason: 'rebase_only', from: prev }, 'a clean rebase');
  assert.deepEqual(noopReviewPush(P(prev, merged), deps(r.dir)), { reason: 'rebase_only', from: prev }, 'a clean dev merge');
  assert.deepEqual(noopReviewPush(P('f'.repeat(40), rebased), deps(r.dir, [{ sha: prev, verdict: 'approve' }])), { reason: 'qa_passed_tree', from: prev });
  // The same lines in another order: the sorted-lines signature calls it unchanged, the replay does not.
  assert.equal(ownEditsSameOnBase('dev', prev, reordered, r.dir), true);
  assert.equal(noopReviewPush(P(prev, reordered), deps(r.dir)), null, 'a reordered line is a code change');
  assert.equal(noopReviewPush(P(prev, edited), deps(r.dir)), null, 'a merge followed by an own edit');
  assert.equal(noopReviewPush({ ...P(prev, rebased), base: 'feature-parent' }, deps(r.dir)), null, 'a stacked base is never decided by the conflict fallback');
});

test('isNonCodePath is an allowlist: unknown files are code', () => {
  for (const p of ['README.md', 'docs/a.php', 'CHANGELOG.md', '.gitignore', 'CODEOWNERS', '.claude/notes.txt']) assert.equal(isNonCodePath(p), true, p);
  for (const p of ['app/X.php', 'tests/Feature/README.md', 'resources/views/a.md', 'composer.json', 'composer.lock', '.github/workflows/ci.md', 'notes.txt', 'phpunit.xml', '']) assert.equal(isNonCodePath(p), false, p);
});
