import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { writeCard } from '../src/card-write.ts';
import { isPushCard, unstampedPushError } from '../src/raise-core.ts';
import { reconcileReviewWork } from '../src/work-ledger.ts';
import { getWork } from '../src/work-ledger.ts';
import { cardStale, isPushCard as uiIsPushCard } from '../src/ui-modules.ts';

// #2520 "ROWS-5749: Add employee app device push token endpoints": the board's review-ready card carries the PR title, so the word "push" made it a
// push card and the hooks/bin/ci stamp gate refused it on every pass (Dec 21-22 2026). A ready card never asks for a push.
const title = 'ROWS-5749: Add employee app device push token endpoints';
const url = 'https://github.com/ROWSHR/rows-backend/pull/2520';
const sha = '9c8ce2a393ea19e992999f9dc95848c3aac1a53e';
const ready = (id: string) => ({ id, raised_by: 'QA', group: '#2520', card_ref: url, sha: sha.slice(0, 9), title: '[#2520](' + url + ') looks ready: ' + title,
  question: 'Look over [#2520](' + url + ') yourself?', options: [{ id: 'look', label: "I'll look it over" }, { id: 'not-yet', label: 'Not yet' }] });
const board = (db: ReturnType<typeof open>) => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);

test('a QA ready card whose PR title says "push" is not a push card, in the raise rules and in the UI', () => {
  for (const id of ['qa-2520-ready-9c8ce2a', 'qa-pr-2520-ready-9c8ce2a', 'qa-pr-2520-ready']) {
    assert.equal(isPushCard(ready(id)), false, id);
    assert.equal(uiIsPushCard(ready(id)), false, id);
  }
  assert.equal(unstampedPushError(ready('qa-2520-ready-9c8ce2a'), { stamps: {} }), null);
  // A real push card is still a push card and still needs its stamp.
  const push = { id: 'engineer-pr-2520-push', group: '#2520', sha: '9c8ce2a39', title: 'Push the fix', question: 'Push commit 9c8ce2a39 to the branch?' };
  assert.equal(isPushCard(push), true);
  assert.match(unstampedPushError(push, { stamps: {} }) ?? '', /isn't stamped/);
});

test('writeCard stores the board review-ready card for #2520 with no stamp, and a moved head does not hide it as a push card', () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const card = { ...ready('qa-2520-ready-9c8ce2a'), priority: 'medium', title: '[#2520](' + url + ') looks ready: device push token endpoints',
    context: 'QA passed [#2520](' + url + ') at 9c8ce2a and has nothing left to fix. You are the requested reviewer.',
    what_happens_after: "I'll look it over: you check the PR yourself and decide. Not yet: the card stays open." };
  const r = writeCard(db, card as any, new Date());
  assert.equal(r.ok, true, JSON.stringify(r));
  const stored = board(db).decisions.find((d: any) => String(d.id).includes('2520-ready'));
  assert.ok(stored, 'stored');
  assert.equal(cardStale(stored, { heads: { '#2520': 'f'.repeat(40) } }).stale, false);
});

test('review coverage: QA passed #2520 at a carried head, the board raises the ready card instead of waiting on ready_card_refused', async () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const deps = { send: async () => true, lastCall: () => null, qaRecords: () => [{ sha: sha.slice(0, 9), verdict: 'approve' }], drafted: () => new Set<number>() };
  await reconcileReviewWork(db, 'rows-backend', [{ number: 2520, url, title, sha }], new Date('2026-12-22T01:49:54.000Z'), deps);
  const w = getWork(db, 'review:rows-backend/2520')!;
  assert.notEqual(w.waiting_on, 'ready_card_refused');
  assert.equal(w.card_id, 'qa-pr-2520-ready-9c8ce2a');
  assert.equal(board(db).decisions.filter((d: any) => String(d.id).includes('2520-ready')).length, 1);
});

// qa-pr-2562-drafts (Dec 24 2026 1:06 PM ET) was refused as unstamped_commit: only ready cards were exempt. Every QA / review card is.
test('a QA drafts or review card is not a push card in the raise rules or the UI; an Engineer push card still is', () => {
  const drafts = { id: 'qa-pr-2562-drafts', raised_by: 'QA' as string | undefined, kind: undefined as string | undefined, group: '#2562', sha: 'dab7891fd',
    title: 'Drafts for #2562 after the push', question: 'Post the drafted comments on PR #2562 at the pushed commit dab7891fd?' };
  for (const d of [drafts, { ...drafts, raised_by: undefined }, { ...drafts, id: 'grok-pr-2562-review', raised_by: 'Grok Bot', kind: 'review' }]) {
    assert.equal(isPushCard(d), false, d.id);
    assert.equal(uiIsPushCard(d), false, d.id);
    assert.equal(unstampedPushError(d, { stamps: {} }), null, d.id);
    assert.equal(cardStale({ ...d, options: [] } as any, { heads: { '#2562': 'f'.repeat(40) } }).stale, false, d.id);
  }
  const push = { id: 'engineer-pr-2562-push', raised_by: 'Engineer', group: '#2562', sha: 'dab7891fd', title: 'Push the fix', question: 'Push commit dab7891fd to the branch?' };
  assert.equal(isPushCard(push), true);
  assert.equal(uiIsPushCard(push), true);
  assert.match(unstampedPushError(push, { stamps: {} }) ?? '', /isn't stamped/);
});
