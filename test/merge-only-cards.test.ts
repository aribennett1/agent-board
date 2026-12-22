import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { markMergeOnly, clearMergeOnlyCache } from '../src/merge-only-cards.ts';
import { ericsTurn } from '../src/board-view.ts';
import { cardStale } from '../src/ui-modules.ts';

// Review and decision cards stay visible when only merges moved the PR (Eric, Dec 14 2026). Synthetic repo, PRs and cards only.

type Json = Record<string, any>;
const dir = mkdtempSync(join(tmpdir(), 'merge-only-'));
const g = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (file: string, text: string, msg: string) => { writeFileSync(join(dir, file), text); g('add', '.'); g('commit', '-q', '-m', msg); return g('rev-parse', 'HEAD'); };

g('init', '-q', '-b', 'dev');
g('config', 'user.email', 't@example.com'); g('config', 'user.name', 'T');
commit('base.txt', 'base\n', 'base');
commit('shared.txt', 'one\ntwo\nthree\n', 'shared');

// PR 1: own edit, then a merge of dev that brings dev's later change to the same file the PR edited (the #2035 shape:
// the base then makes the same change the PR made, so the PR diff against its merge-base loses it).
g('checkout', '-q', '-b', 'pr1');
commit('feature.txt', 'feature\n', 'pr1 own edit');
const pr1Card = commit('shared.txt', 'one\nTWO\nthree\n', 'pr1 edits shared');
g('checkout', '-q', 'dev');
commit('dev.txt', 'dev\n', 'dev moves');
const devSame = commit('shared.txt', 'one\nTWO\nthree\n', 'dev makes the same change');
g('checkout', '-q', 'pr1');
g('merge', '-q', '--no-edit', 'dev');
const pr1Head = g('rev-parse', 'HEAD');

// PR 2: own edit, then a real new commit of its own.
g('checkout', '-q', 'dev');
g('checkout', '-q', '-b', 'pr2');
const pr2Card = commit('two.txt', 'two\n', 'pr2 own edit');
const pr2Head = commit('two.txt', 'two\nmore\n', 'pr2 changes its own edit');

g('update-ref', 'refs/remotes/origin/dev', g('rev-parse', 'dev'));

const link = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;
const card = (id: string, pr: number, sha: string, extra: Json = {}): Json => ({ id, raised_by: 'Engineer', title: id, context: 'c', question: 'Post the reply?', options: [], card_ref: link(pr), group: `#${pr}`, sha, created_at: '2026-12-14T10:00:00.000Z', ...extra });

function setup(decisions: Json[], stamps: Record<string, string>) {
  clearMergeOnlyCache();
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ mine: [
    { repo: 'rows-backend', number: 1, head_sha: pr1Head, base: 'dev' },
    { repo: 'rows-backend', number: 2, head_sha: pr2Head, base: 'dev' },
  ], others: [] }), 'now');
  return { db, b: { decisions, asks: [], stamps } as Json };
}

test('a card stays visible when only merges moved the PR, even when the base later made the same change', () => {
  const c = card('engineer-prc-1-open', 1, pr1Card, { post_comments: [{ n: 1, label: '#1 x', body: 'Fixed.', url: link(1) + '#discussion_r111' }] });
  const { db, b } = setup([c], { '#1': devSame });
  // The plain diff against the merge-base loses the shared change once the base made it too; merged onto the base tip it does not.
  const plain = (sha: string) => g('diff', g('merge-base', 'dev', sha), sha);
  assert.notEqual(plain(pr1Card), plain(pr1Head));
  markMergeOnly(b, db, dir);
  assert.deepEqual(b.merge_only, ['engineer-prc-1-open']);
  assert.deepEqual(ericsTurn(c, b), { open: true });
});

test('a card stays hidden when the PR changed its own code after the card, and when its replies already went out', () => {
  const changed = card('engineer-prc-2-open', 2, pr2Card);
  const posted = card('engineer-prc-1-old', 1, pr1Card, { post_comments: [{ n: 1, label: '#1 x', body: 'Old wording.', url: link(1) + '#discussion_r222' }] });
  const later = card('engineer-prc-1-later', 1, pr1Head, { post_comments: [{ n: 1, label: '#1 x', body: 'New wording.', in_reply_to: 222, status: 'posted' }] });
  const answered = card('engineer-prc-1-answered', 1, pr1Card, { answer: { answer: 'ok', answered_at: '2026-12-14T11:00:00.000Z' } });
  const push = card('engineer-pr-1-push', 1, pr1Card, { title: 'Push #1', question: 'Push #1?' });
  const { db, b } = setup([changed, posted, later, answered, push], { '#1': devSame, '#2': pr2Head });
  markMergeOnly(b, db, dir);
  assert.equal(b.merge_only, undefined);
  for (const c of [changed, posted, push]) assert.equal(ericsTurn(c, b).open, false, c.id);
});

test('the stale wording says newer when the card was raised on a commit newer than the stamp', () => {
  const c = card('engineer-prc-2-open', 2, pr2Head);
  const { db, b } = setup([c], { '#2': pr2Card });
  markMergeOnly(b, db, dir);
  assert.deepEqual(b.card_newer, ['engineer-prc-2-open']);
  assert.deepEqual(cardStale(c as any, { stamps: b.stamps, card_newer: b.card_newer }), { stale: true, reason: `Card is on ${pr2Head.slice(0, 9)}, newer than the stamped ${pr2Card.slice(0, 9)}` });
  assert.deepEqual(cardStale({ ...c, id: 'x' } as any, { stamps: { '#2': pr2Card } }), { stale: true, reason: `Stamped SHA moved to ${pr2Card.slice(0, 9)}` });
  assert.equal(cardStale({ ...c, title: 'Push #2' } as any, { stamps: b.stamps, merge_only: [c.id] }).stale, true);
});

// Eric, Dec 21 2026: skip QA only when the PR's own diff against its base is truly unchanged, even when the old head now conflicts with the base tip.
import { ownEditsSame, ownEditsSameOnBase } from '../src/merge-only-cards.ts';
test("ownEditsSameOnBase: a clean dev merge and a conflict merge that keeps both sides are unchanged; a merge that dropped a dev test, or a later own commit, is changed", () => {
  const d2 = mkdtempSync(join(tmpdir(), 'merge-only-base-'));
  const h = (...a: string[]) => execFileSync('git', ['-C', d2, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const c = (file: string, text: string, msg: string) => { writeFileSync(join(d2, file), text); h('add', '-A'); h('commit', '-q', '-m', msg); return h('rev-parse', 'HEAD'); };
  h('init', '-q', '-b', 'dev'); h('config', 'user.email', 't@example.com'); h('config', 'user.name', 'T');
  c('model.txt', 'a\nb\nc\n', 'base'); c('home_test.txt', 'budget test\n', 'dev test');
  h('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  // PR: own edit.
  h('checkout', '-q', '-b', 'pr'); const own = c('feature.txt', 'feature\n', 'own edit');
  // dev adds a line far from the PR edit, then the PR merges dev cleanly.
  h('checkout', '-q', 'dev'); c('model.txt', 'a\nb\nc\nd\n', 'dev adds');
  h('checkout', '-q', 'pr'); h('merge', '-q', '--no-edit', 'dev'); const merged = h('rev-parse', 'HEAD');
  // dev and the PR each add a different line at the same spot (the #2540 EmployeeCompany shape): conflict, resolved keeping both sides.
  h('checkout', '-q', 'dev'); c('model.txt', 'a\nb\nc\nd\ndev-added\n', 'dev adds a line'); h('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  h('checkout', '-q', 'pr'); c('model.txt', 'a\nb\nc\nd\npr-added\n', 'pr adds a line'); const beforeConflict = h('rev-parse', 'HEAD');
  try { h('merge', '-q', '--no-edit', 'dev'); } catch { /* conflict */ }
  writeFileSync(join(d2, 'model.txt'), 'a\nb\nc\nd\npr-added\ndev-added\n'); h('add', '-A'); h('commit', '-q', '--no-edit'); const keptBoth = h('rev-parse', 'HEAD');
  clearMergeOnlyCache();
  assert.equal(ownEditsSameOnBase('dev', own, merged, d2), true, 'clean dev merge: same own edits');
  assert.equal(ownEditsSameOnBase('dev', beforeConflict, keptBoth, d2), true, 'conflict resolved keeping both sides: same own edits');
  assert.equal(ownEditsSame('dev', beforeConflict, keptBoth, d2), false, 'ownEditsSame cannot tell: the old head conflicts with the dev tip');
  // A later merge of dev that drops dev's test.
  h('checkout', '-q', 'dev'); c('other.txt', 'x\n', 'dev moves on'); h('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  h('checkout', '-q', 'pr'); h('merge', '-q', '--no-edit', 'dev'); h('rm', '-q', 'home_test.txt'); h('commit', '-q', '--amend', '--no-edit'); const dropped = h('rev-parse', 'HEAD');
  clearMergeOnlyCache();
  assert.equal(ownEditsSameOnBase('dev', keptBoth, dropped, d2), false, 'merge dropped a dev test: own diff changed');
  const later = c('feature.txt', 'feature\nmore\n', 'own change');
  assert.equal(ownEditsSameOnBase('dev', dropped, later, d2), false);
  assert.equal(ownEditsSameOnBase('dev', own, 'deadbeef', d2), false, 'unknown commit: not sure');
});
