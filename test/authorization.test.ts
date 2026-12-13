// Review-fix cards (Eric's one-card rule, Dec 10 2026): his Post on a reply to a PR review thread that still holds a {commit} placeholder approves
// the fix and its push, so it grants an authorization; a reply with no fix to build, a hold, and message or undo-pass cards grant nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { activeAuthorizationFor, authorizeFromAnswer } from '../src/authorization.ts';

process.env.AB_TELEMETRY_DISABLE = '1';
const fresh = () => open(join(mkdtempSync(join(tmpdir(), 'ab-review-fix-')), 'board.db'));
const AT = '2026-12-13T05:06:16.176Z';
const thread = { author: 'zedatrix', pr: 9001, repo: 'ROWSHR/rows-backend', path: 'app/X.php', line: 10, url: 'https://github.com/ROWSHR/rows-backend/pull/9001#discussion_r1', body: 'cap runs on every put' };
const FIX = 'Fixed in {commit}: the cap now runs only when the end date changes.';
// The shape Engineer raises: options carry their own reply; Post sends the fix option's text (answer.text).
const fixCard = (over: Record<string, unknown> = {}) => ({ id: 'engineer-prc-9001-1', title: 'Cap breaks resends', question: 'Only cap when the end date changes?', group: '#9001',
  card_ref: 'https://github.com/ROWSHR/rows-backend/pull/9001', answers_comment: thread,
  options: [{ id: 'fix', label: 'Fix it, push, then reply', post_text: FIX }, { id: 'keep', label: 'Leave as is' }], ...over });
const post = (text: string) => ({ answer: 'send', answer_label: 'Post to GitHub', answered_by: 'app', answered_at: AT, action: 'send', text });

test('review-fix card: Post on a reply with {commit} grants an active authorization for that PR', () => {
  const db = fresh();
  try {
    const a = authorizeFromAnswer(db, fixCard({ answer: post(FIX) }), AT);
    assert.ok(a);
    assert.equal(a.pr, 9001);
    assert.equal(a.source_kind, 'decision');
    assert.equal(activeAuthorizationFor(db, { repo: 'ROWSHR/rows-backend', pr: 9001 })?.id, a.id);
  } finally { db.close(); }
});

test('review-fix card: picking the build option on a card whose own post_text holds {commit} grants', () => {
  const db = fresh();
  try {
    const card = fixCard({ id: 'engineer-prc-9001-2', post_text: 'I added a test in {commit}: legacy hashes relink.', options: [{ id: 'add-test', label: 'Add test, then post reply' }, { id: 'hold', label: 'Hold' }],
      answer: { answer: 'add-test', answer_label: 'Add test, then post reply', answered_at: AT } });
    assert.equal(authorizeFromAnswer(db, card, AT)?.pr, 9001);
  } finally { db.close(); }
});

test('reply-only cards grant nothing: an explanation, or "Fixed in <sha>" for a fix already pushed', () => {
  const db = fresh();
  try {
    const explain = 'Good point. Payroll does not read the frozen setup yet, so this moves with that work.';
    assert.equal(authorizeFromAnswer(db, fixCard({ id: 'r1', post_text: explain, options: [{ id: 'defer', label: 'Re-sign at period start, push, then reply' }, { id: 'gap', label: 'Keep now, note it as a known gap' }], answer: post(explain) }), AT), null);
    assert.equal(authorizeFromAnswer(db, fixCard({ id: 'r2', fix_sha: '874117693', options: [{ id: 'post', label: 'Post the reply', post_text: 'Fixed in 874117693: used your wording.' }, { id: 'skip', label: 'No reply' }], answer: post('Fixed in 874117693: used your wording.') }), AT), null);
    assert.equal(authorizeFromAnswer(db, fixCard({ id: 'r3', answer: { answer: 'custom', answer_label: 'Why not fix the base rule?', custom_text: 'Why not fix the base rule?', answered_at: AT } }), AT), null, 'his own words approve no reply');
    assert.equal(activeAuthorizationFor(db, { repo: 'ROWSHR/rows-backend', pr: 9001 }), null);
  } finally { db.close(); }
});

test('hold or decline on a review-fix card grants nothing', () => {
  const db = fresh();
  try {
    assert.equal(authorizeFromAnswer(db, fixCard({ id: 'h1', answer: { answer: 'keep', answer_label: 'Leave as is', answered_at: AT } }), AT), null);
    assert.equal(authorizeFromAnswer(db, fixCard({ id: 'h2', answer: { ...post(FIX), action: 'decline', answer_label: "Don't post" } }), AT), null);
    assert.equal(authorizeFromAnswer(db, fixCard({ id: 'h3', post_text: 'Added a test in {commit}.', options: [{ id: 'add', label: 'Add test, then post reply' }, { id: 'hold', label: 'Hold' }], answer: { answer: 'hold', answer_label: 'Hold', answered_at: AT } }), AT), null);
  } finally { db.close(); }
});

test('Slack drafts, undo-pass, statement and comment-edit cards still grant nothing, even with {commit} text', () => {
  const db = fresh();
  try {
    assert.equal(authorizeFromAnswer(db, fixCard({ id: 's1', kind: 'slack_draft', slack: { channel: 'C1', text: FIX }, answer: post(FIX) }), AT), null);
    assert.equal(authorizeFromAnswer(db, fixCard({ id: 's2', kind: 'undo_pass', undo_pass: { pr: 9001, hunks: [] }, answer: post(FIX) }), AT), null);
    assert.equal(authorizeFromAnswer(db, fixCard({ id: 's3', kind: 'statement', answer: post(FIX) }), AT), null);
    assert.equal(authorizeFromAnswer(db, fixCard({ id: 's4', current_text: 'old reply', post_text: FIX, answer: post(FIX) }), AT), null);
    assert.equal(activeAuthorizationFor(db, { repo: 'ROWSHR/rows-backend', pr: 9001 }), null);
  } finally { db.close(); }
});
