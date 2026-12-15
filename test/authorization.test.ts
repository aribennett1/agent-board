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

// Plan approval cards (Dec 14 2026): his written question on the ROWS-6393, ROWS-6516 and ROWS-6300 plan cards was stored as the plan's
// authorization quote, and his later OK on the same card (after Planner reopened it) was ignored by INSERT OR IGNORE.
const planCard = (over: Record<string, unknown> = {}) => ({ id: 'planner-rows-6393-plan', title: 'Plan: a policy end date is the last day covered', group: 'ROWS-6393',
  question: 'Is this plan for making a policy end date the last day covered OK to send to QA for review, then to Engineer to build?',
  options: [{ id: 'ok', label: 'OK, send to QA then Engineer' }, { id: 'changes', label: 'Changes needed' }], ...over });
const custom = (text: string, at: string) => ({ answer: 'custom', answer_label: text, custom_text: text, answered_by: 'app', answered_at: at });
const okPick = (at: string) => ({ answer: 'ok', answer_label: 'OK, send to QA then Engineer', answered_by: 'app', answered_at: at });

test('plan approval card: his written question grants nothing; his later OK grants and quotes the OK', () => {
  const db = fresh();
  try {
    assert.equal(authorizeFromAnswer(db, planCard({ answer: custom('I already asked you if we should replace end_date with unassigned_at in the scopes', '2026-12-15T02:35:23.591Z') }), AT), null);
    const a = authorizeFromAnswer(db, planCard({ answer: okPick('2026-12-15T02:46:37.262Z') }), AT);
    assert.equal(a?.quote, 'OK, send to QA then Engineer');
    assert.equal(a?.granted_at, '2026-12-15T02:46:37.262Z');
    assert.equal(a?.ticket, 'ROWS-6393');
  } finally { db.close(); }
});

test('plan approval card: a row left by an earlier written answer takes his later OK as its quote and time', () => {
  const db = fresh();
  try {
    const first = authorizeFromAnswer(db, planCard({ id: 'planner-rows-6300-intake', question: 'How do you think remembering the end date on deactivate should be built?', options: [{ id: 'log-walk', label: 'Activity log: walk back to the last change from a future date' }], answer: custom('How about the resource does a lookup?', '2026-12-14T22:38:28.613Z') }), AT);
    assert.ok(first, 'an intake card with no OK option still grants on his written direction');
    const later = authorizeFromAnswer(db, planCard({ id: 'planner-rows-6300-intake', question: 'How do you think remembering the end date on deactivate should be built?', options: [{ id: 'log-walk', label: 'Activity log: walk back to the last change from a future date' }], answer: { answer: 'log-walk', answer_label: 'Activity log: walk back to the last change from a future date', answered_at: '2026-12-14T22:49:45.239Z' } }), AT);
    assert.equal(later?.id, first.id);
    assert.equal(later?.quote, 'Activity log: walk back to the last change from a future date');
    assert.equal(later?.granted_at, '2026-12-14T22:49:45.239Z');
    const older = authorizeFromAnswer(db, planCard({ id: 'planner-rows-6300-intake', question: 'How do you think remembering the end date on deactivate should be built?', options: [{ id: 'log-walk', label: 'Activity log: walk back to the last change from a future date' }], answer: custom('an older note replayed', '2026-12-14T22:40:00.000Z') }), AT);
    assert.equal(older?.quote, 'Activity log: walk back to the last change from a future date', 'an older answer never replaces a newer one');
  } finally { db.close(); }
});

test('plan approval card: typing the OK label still approves', () => {
  const db = fresh();
  try {
    assert.equal(authorizeFromAnswer(db, planCard({ answer: custom('OK, send to QA then Engineer', AT) }), AT)?.quote, 'OK, send to QA then Engineer');
  } finally { db.close(); }
});
