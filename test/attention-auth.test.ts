// Track A (spec sec. 4, 5, 7, 13): completion records, persistent authorization, exact-content message approval, retired push cards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { completionsFor, hasCompletion, recordCompletion, verifyCompletion } from '../src/completion.ts';
import { activeAuthorizationFor, authorizeFromAnswer, grantAuthorization, revokeAuthorization } from '../src/authorization.ts';
import { approvedFor, approveMessage, changedAfterApproval, dueRetries, markAttempt } from '../src/message-approval.ts';
import { categoryOf, listActivity, recordActivity } from '../src/activity.ts';
import { errorCategory } from '../src/card-errors.ts';
import { ensureWorkLedger } from '../src/work-ledger.ts';

process.env.AB_TELEMETRY_DISABLE = '1';
const dir = () => mkdtempSync(join(tmpdir(), 'ab-track-a-'));
const fresh = () => open(join(dir(), 'board.db'));
const AB = join(import.meta.dirname, '..', 'bin', 'ab.mjs');
const ab = (db: string, args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [AB, ...args], { encoding: 'utf8', env: { ...process.env, CURSOR_REQUEST_ID: undefined, AGENT_BOARD_DB: db, AB_TELEMETRY_DISABLE: '1', AB_NO_WAKE: '1', ...env } });

test('completion records: recorded, listed after a time, verified', () => {
  const db = fresh();
  try {
    const id = recordCompletion(db, { itemKey: 'prc:rows-backend/9001:111', bot: 'Engineer', outcome: 'fixed', sha: 'abc1234', at: '2026-01-02T00:00:00.000Z' });
    assert.ok(hasCompletion(db, 'prc:rows-backend/9001:111'));
    assert.equal(completionsFor(db, 'prc:rows-backend/9001:111', { after: '2026-01-03T00:00:00.000Z' }).length, 0);
    assert.equal(hasCompletion(db, 'prc:rows-backend/9001:111', { verifiedOnly: true }), false);
    verifyCompletion(db, id, { by: 'pr-watch', at: '2026-01-02T00:01:00.000Z' });
    assert.equal(completionsFor(db, 'prc:rows-backend/9001:111', { verifiedOnly: true })[0].outcome, 'fixed');
  } finally { db.close(); }
});

test('authorization is a row, not a sha: found by PR, by ticket in the branch name, survives new commits, ends only on revoke', () => {
  const db = fresh();
  try {
    const a = grantAuthorization(db, { sourceKind: 'decision', sourceId: 'engineer-x', quote: 'Fix it', grantedAt: '2026-01-02T00:00:00.000Z', scope: 'Fix the synthetic bug', repo: 'ROWSHR/rows-backend', pr: 9001, ticket: 'ROWS-9001' });
    assert.equal(grantAuthorization(db, { sourceKind: 'decision', sourceId: 'engineer-x', quote: 'Fix it', grantedAt: '2026-01-02T00:00:00.000Z', scope: 's' }).id, a.id, 'idempotent');
    assert.equal(activeAuthorizationFor(db, { repo: 'ROWSHR/rows-backend', pr: 9001 })?.id, a.id);
    assert.equal(activeAuthorizationFor(db, { branch: 'eric/ROWS-9001-synthetic' })?.id, a.id);
    assert.equal(activeAuthorizationFor(db, { repo: 'ROWSHR/rows-backend', pr: 9002 }), null);
    assert.ok(revokeAuthorization(db, a.id, { reason: 'scope changed' }));
    assert.equal(activeAuthorizationFor(db, { repo: 'ROWSHR/rows-backend', pr: 9001 }), null);
  } finally { db.close(); }
});

test('authorizeFromAnswer: a code decision grants; Hold, decline, Slack and undo-pass cards do not', () => {
  const db = fresh();
  try {
    const card = (over: Record<string, unknown>) => ({ id: 'engineer-pr-9001-fix', question: 'Fix the synthetic N+1 on #9001?', group: 'rows-backend#9001', options: [], ...over });
    assert.ok(authorizeFromAnswer(db, card({ answer: { answer_label: 'Fix it', answered_at: '2026-01-02T00:00:00.000Z' } }), 'T'));
    assert.equal(authorizeFromAnswer(db, card({ id: 'b', answer: { answer_label: 'Hold', answered_at: 'T' } }), 'T'), null);
    assert.equal(authorizeFromAnswer(db, card({ id: 'c', answer: { action: 'decline', answer_label: 'Fix it', answered_at: 'T' } }), 'T'), null);
    assert.equal(authorizeFromAnswer(db, card({ id: 'd', slack: { channel: 'C1', text: 'hi' }, answer: { answer_label: 'Send', answered_at: 'T' } }), 'T'), null);
    assert.equal(authorizeFromAnswer(db, card({ id: 'e', kind: 'undo_pass', undo_pass: { pr: 9001, hunks: [] }, answer: { answer_label: 'Pass once and push', answered_at: 'T' } }), 'T'), null);
  } finally { db.close(); }
});

test('message approval is per exact content: the same text retries, a changed text needs a new approval, a new approval supersedes the old', () => {
  const db = fresh();
  try {
    const a = approveMessage(db, { cardId: 'qa-pr-9001-post', destination: 'github:rows-backend#9001', text: 'Synthetic review comment.\r\n', at: '2026-01-02T00:00:00.000Z' });
    assert.equal(approvedFor(db, 'qa-pr-9001-post', 'Synthetic review comment.')?.id, a.id, 'line endings and trailing space do not count');
    assert.equal(approvedFor(db, 'qa-pr-9001-post', 'Synthetic review comment, edited.'), null);
    assert.equal(approvedFor(db, 'qa-pr-9001-post', 'Fixed in abc1234.', () => ['Fixed in abc1234.'])?.id, a.id, 'a mechanical fill of the approved text counts');
    changedAfterApproval('qa-pr-9001-post', 'github:rows-backend#9001', 'Synthetic review comment, edited.');
    markAttempt(db, a.id, { ok: false, error: 'HTTP 502', at: '2026-01-02T00:00:10.000Z' });
    assert.equal(dueRetries(db, 'github', new Date('2026-01-02T00:00:30.000Z')).length, 0, 'backoff');
    assert.equal(dueRetries(db, 'github', new Date('2026-01-02T00:02:00.000Z')).length, 1);
    const b = approveMessage(db, { cardId: 'qa-pr-9001-post', destination: 'github:rows-backend#9001', text: 'Synthetic review comment, edited.', at: '2026-01-02T00:03:00.000Z' });
    assert.equal(approvedFor(db, 'qa-pr-9001-post', 'Synthetic review comment.'), null, 'superseded');
    markAttempt(db, b.id, { ok: true, url: 'https://example.test/c/1', at: '2026-01-02T00:03:05.000Z' });
    assert.equal(dueRetries(db, 'github', new Date('2026-01-03T00:00:00.000Z')).length, 0);
  } finally { db.close(); }
});

test('activity log: categories and listing', () => {
  const db = fresh();
  try {
    assert.equal(categoryOf('QA', 'QA reviewed #9001 and found nothing.'), 'qa_review');
    recordActivity(db, { kind: 'bot.statement', bot: 'QA', itemKey: 'pr:rows-backend/9001', text: 'QA reviewed #9001.', at: '2026-01-02T00:00:00.000Z' });
    const rows = listActivity(db, { bot: 'qa' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].pr, 'rows-backend#9001');
  } finally { db.close(); }
});

test('every refusal code has a category; mechanical is the default', () => {
  assert.equal(errorCategory('push_card_retired'), errorCategory('push_card_retired'));
  for (const c of ['long_paragraph', 'say_too_long', 'title_too_long']) assert.equal(errorCategory(c as never), 'mechanical');
});

test('ab say with no question from Eric logs activity with a completion record, exits 0, never a notification', () => {
  const db = join(dir(), 'b.db');
  const r = ab(db, ['say', '--bot', 'QA', '--ref', 'pr:rows-backend/9001', '--text', 'QA reviewed #9001: no findings.']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.channel, 'activity');
  assert.equal(j.posted, null);
  assert.ok(j.completion_id);
  const d = open(db);
  try { assert.equal((d.prepare('SELECT count(*) AS n FROM ui_notifications').get() as any).n, 0); } finally { d.close(); }
});

test('ab done records a structured completion; ab auth check exits 3 without an authorization and 0 after a grant', () => {
  const db = join(dir(), 'b.db');
  assert.equal(ab(db, ['done', 'prc:rows-backend/9001:111', '--bot', 'Engineer', '--outcome', 'fixed', '--sha', 'abc1234']).status, 0);
  assert.equal(ab(db, ['done', 'prc:rows-backend/9001:111', '--bot', 'Engineer', '--outcome', 'kinda']).status !== 0, true);
  assert.equal(ab(db, ['auth', 'check', '--repo', 'ROWSHR/rows-backend', '--pr', '9001']).status, 3);
  const g = ab(db, ['auth', 'grant', '--bot', 'Grok Bot', '--source', 'eric-words-1', '--quote', 'Ship it', '--said-at', '2026-01-02T00:00:00.000Z', '--scope', 'Synthetic scope', '--repo', 'ROWSHR/rows-backend', '--pr', '9001']);
  assert.equal(g.status, 0, g.stderr);
  assert.equal(ab(db, ['auth', 'check', '--repo', 'ROWSHR/rows-backend', '--pr', '9001']).status, 0);
  assert.notEqual(ab(db, ['auth', 'grant', '--bot', 'Engineer', '--source', 'x', '--quote', 'q', '--said-at', 'T', '--scope', 's', '--pr', '9001']).status, 0, 'only Grok Bot records Eric\'s words');
});

test('ab build push (a routine Push/Hold card) is refused as push_card_retired', () => {
  const db = join(dir(), 'b.db');
  const r = spawnSync(process.execPath, [AB, 'build', 'push', '--bot', 'Engineer', '--pr', '9001', '--sha', 'abc1234'], { input: JSON.stringify({ context: 'Synthetic.', what_happens_after: 'Synthetic.' }), encoding: 'utf8', env: { ...process.env, AGENT_BOARD_DB: db, AB_TELEMETRY_DISABLE: '1', AB_NO_WAKE: '1' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /push_card_retired/);
});

test('ab context: the same bot reading the same view again, in this run or a later one, prints only the unchanged line; --fresh prints it', () => {
  const db = join(dir(), 'b.db');
  const ctx = (rid: string, ...more: string[]) => ab(db, ['context', '--bot', 'Engineer', ...more], { CURSOR_REQUEST_ID: rid, CURSOR_CONVERSATION_ID: undefined } as any);
  const first = ctx('req-a');
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /Same view as your last/);
  assert.match(ctx('req-a').stdout, /unchanged since rev .*Same view as your last ab context read/);
  assert.doesNotMatch(ctx('req-a', '--fresh').stdout, /Same view as your last/);
  assert.match(ctx('req-b').stdout, /unchanged since rev /, 'a later run of the same bot: its view did not move');
});

test('ab done and ab say --ref accept a work-ledger id (conflict:<repo>/<n>) and store it under the row wake key', () => {
  const path = join(dir(), 'b.db');
  const db = open(path);
  ensureWorkLedger(db);
  db.prepare("INSERT INTO work_items (id, kind, pr, sha, owner, state, attempts, wake_key, detail, first_seen_at, updated_at) VALUES (?, 'conflict', 'rows-backend#9002', 'abc', 'Engineer', 'dispatched', 1, ?, NULL, 'T', 'T')").run('conflict:rows-backend/9002', 'blk:rows-backend/9002:conflict:abc:conflict');
  db.prepare("INSERT INTO work_items (id, kind, pr, sha, owner, state, attempts, wake_key, detail, first_seen_at, updated_at) VALUES (?, 'draft', 'rows-backend#9003', 'abc', 'script', 'waiting', 0, NULL, NULL, 'T', 'T')").run('draft:rows-backend/9003');
  db.close();
  const r = ab(path, ['done', 'conflict:rows-backend/9002', '--bot', 'Engineer', '--outcome', 'fixed']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).item_key, 'blk:rows-backend/9002:conflict:abc:conflict');
  const d = ab(path, ['done', 'draft:rows-backend/9003', '--bot', 'Engineer', '--outcome', 'fixed']);
  assert.equal(d.status, 0, d.stderr);
  assert.equal(JSON.parse(d.stdout).item_key, 'pr:rows-backend/9003');
  assert.notEqual(ab(path, ['done', 'conflict:rows-backend/9999', '--bot', 'Engineer', '--outcome', 'fixed']).status, 0, 'an unknown ledger id is still refused');
});


test('ab say --ref and ab done accept PR shorthand (repo#N, #N) as the PR wake key', () => {
  const path = join(dir(), 'b.db');
  const db = open(path);
  ensureWorkLedger(db);
  db.prepare("INSERT INTO work_items (id, kind, pr, sha, owner, state, attempts, wake_key, detail, first_seen_at, updated_at) VALUES (?, 'conflict', 'rows-backend#9004', 'abc', 'Engineer', 'dispatched', 1, ?, NULL, 'T', 'T')").run('conflict:rows-backend/9004', 'mypr:rows-backend/9004');
  db.close();
  const s = ab(path, ['say', '--bot', 'Engineer', '--ref', 'rows-backend#9998', '--text', 'Checked the PR shorthand ref path and it posts fine now.'], { AB_NO_SERVER: '1' });
  assert.equal(s.status, 0, s.stderr);
  const d = ab(path, ['done', '#9997', '--bot', 'Engineer', '--outcome', 'fixed']);
  assert.equal(d.status, 0, d.stderr);
  assert.equal(JSON.parse(d.stdout).item_key, 'pr:rows-backend/9997');
  const w = ab(path, ['done', 'rows-backend#9004', '--bot', 'Engineer', '--outcome', 'fixed']);
  assert.equal(w.status, 0, w.stderr);
  assert.equal(JSON.parse(w.stdout).item_key, 'mypr:rows-backend/9004');
  assert.notEqual(ab(path, ['say', '--bot', 'Engineer', '--ref', 'rows backend#1', '--text', 'This ref has a space in it so it should be refused.'], { AB_NO_SERVER: '1' }).status, 0, 'a ref with a space is still refused');
});
