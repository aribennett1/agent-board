// No unneeded wakes (Eric, Dec 14 2026 1:57 PM ET: "Yes, do both. no unneeded wakes"): review-gate blockers and comments dedup across pushes,
// bursts to one bot go out as one wake, and a PR's older-head review-gate items close themselves when the head moves. Synthetic fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { flushHeldWakes, recordWakeTarget, wakeBot } from '../src/bot-wake.ts';
import { supersedeOlderHeads } from '../src/pr-watch.ts';
import { blockerPlaceholderId, ensureBlockerPlaceholder } from '../src/pr-comment-card.ts';
import { completionsFor } from '../src/completion.ts';

type Json = Record<string, any>;
const AT = '2026-12-14T19:00:00.000Z';
const later = (sec: number) => new Date(Date.parse(AT) + sec * 1000).toISOString();
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };
const SHA_A = 'a'.repeat(40), SHA_B = 'b'.repeat(40);
const gate = (sha: string, missing = 'needs 1 approval') => ({ key: 'blk:rows-backend/2312:missing_approvals:' + sha + ':missing_approvals', kind: 'missing_approvals', ref: '#2312 review gate', pr: 'rows-backend#2312', sha, state: 'review gate (Tier 1): ' + missing });
const comment = (sha: string) => ({ key: 'prc:rows-backend/2312:4906', kind: 'comment', ref: 'comment 4906', comment_id: '4906', pr: 'rows-backend#2312', sha });
const wake = (db: ReturnType<typeof open>, send: (p: Json) => Promise<boolean>, items: Json[], at = AT, extra: Json = {}) =>
  quiet(() => wakeBot({ db, send, kind: 'act', bot: 'engineer', task: 'pr-watch', at, refs: items.map((i) => i.key), items, payload: { event: 'pr.watch', to_bot: 'Engineer', text: 'x' }, okLine: 'ok', failLine: 'fail', ...extra } as any));
const withWindow = async (ms: number, fn: () => Promise<void>) => { const old = process.env.AB_WAKE_COALESCE_MS; process.env.AB_WAKE_COALESCE_MS = String(ms); try { await fn(); } finally { if (old === undefined) delete process.env.AB_WAKE_COALESCE_MS; else process.env.AB_WAKE_COALESCE_MS = old; } };

test('the same missing approvals at a new head do not wake; a change in what is missing does', async () => {
  const db = open(':memory:');
  const sent: Json[] = [];
  const send = async (p: Json) => (sent.push(p), true);
  await wake(db, send, [gate(SHA_A)]);
  await wake(db, send, [gate(SHA_B)], later(600));
  assert.equal(sent.length, 1, 'a push alone is not a change to the review gate');
  await wake(db, send, [gate(SHA_B, 'needs 2 approvals')], later(700));
  assert.equal(sent.length, 2, 'a different gate text is');
});

test('an unanswered comment re-sent at a new head does not wake again', async () => {
  const db = open(':memory:');
  const sent: Json[] = [];
  const send = async (p: Json) => (sent.push(p), true);
  await wake(db, send, [comment(SHA_A)]);
  await wake(db, send, [comment(SHA_B)], later(3600));
  assert.equal(sent.length, 1);
});

test('a burst to one bot goes out as one wake after the window; its keys count as delivered; Nudge never waits', async () => {
  await withWindow(180_000, async () => {
    const db = open(':memory:');
    const sent: Json[] = [];
    const send = async (p: Json) => (sent.push(p), true);
    assert.equal(await wake(db, send, [gate(SHA_A)]), true);
    const ci = { key: 'ci:rows-backend#2312', kind: 'ci_result', ref: 'ci done', pr: 'rows-backend#2312', sha: SHA_A, state: 'red' };
    assert.equal(await wake(db, send, [ci], later(20), { task: 'ci-wait', payload: { event: 'ci.result', to_bot: 'Engineer' } }), true, 'held counts as accepted');
    assert.equal(await wake(db, send, [comment(SHA_A)], later(40)), true);
    assert.equal(sent.length, 1, 'both later wakes are held');
    let settled = 0;
    assert.equal(await wake(db, send, [comment(SHA_A)], later(60), { onDelivered: () => settled++ }), false, 'a watcher re-tick while held sees it already waking');
    await wake(db, send, [{ key: 'pr:rows-backend/2312', kind: 'nudge', ref: 'nudge' }], later(70), { task: 'board-nudge' });
    assert.equal(sent.length, 2, 'Nudge goes out at once');
    assert.equal(await quiet(() => flushHeldWakes(db, later(100), { send })), 0, 'window not over yet');
    assert.equal(await quiet(() => flushHeldWakes(db, later(260), { send })), 1);
    assert.equal(sent.length, 3);
    const batch = sent[2];
    assert.equal(batch.event, 'wake.batch');
    assert.deepEqual(batch.items.map((i: Json) => i.key).sort(), ['ci:rows-backend#2312', 'prc:rows-backend/2312:4906']);
    assert.equal(batch.wakes.length, 2);
    assert.match(batch.instruction, /^ACTION REQUIRED/);
    assert.equal(await wake(db, send, [comment(SHA_A)], later(900), { onDelivered: () => settled++ }), true);
    assert.equal(sent.length, 3, 'the batched item is delivered: no second wake');
    assert.equal(settled, 1, 'and the watcher settles its rows');
    const t = db.prepare("SELECT state FROM wake_targets WHERE item_key = 'ci:rows-backend#2312'").get() as Json;
    assert.equal(t.state, 'waiting', 'batched items are followed to proof like any wake');
  });
});

test('a single held wake goes out as it was', async () => {
  await withWindow(180_000, async () => {
    const db = open(':memory:');
    const sent: Json[] = [];
    const send = async (p: Json) => (sent.push(p), true);
    await wake(db, send, [gate(SHA_A)]);
    await wake(db, send, [comment(SHA_A)], later(30));
    await wake(db, send, [comment(SHA_A), gate(SHA_A, 'needs 2 approvals')], later(50));
    assert.equal(await quiet(() => flushHeldWakes(db, later(200), { send })), 1);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].event, 'pr.watch', 'the watcher\'s newer list carried the older one, so it goes alone');
  });
});

test('when the head moves, older-head review-gate items close as not needed and nobody is woken', async () => {
  const db = open(':memory:');
  const now = new Date(AT);
  const ref = (sha: string) => ({ repo: 'rows-backend', number: 2312, prLink: 'https://github.com/ROWSHR/rows-backend/pull/2312', kind: 'missing_approvals', ext_id: sha + ':missing_approvals', sha, text: 'review gate (Tier 1): needs 1 approval', url: 'https://github.com/ROWSHR/rows-backend/pull/2312' });
  for (const sha of [SHA_A, SHA_B]) {
    ensureBlockerPlaceholder(db, ref(sha), now);
    recordWakeTarget(db, { kind: 'pr', bot: 'Engineer', item_key: gate(sha).key, pr: 'rows-backend#2312', label: '#2312 gate', wake_kind: 'act', item_kind: 'missing_approvals', sha }, AT);
  }
  const closed = await quiet(async () => supersedeOlderHeads(db, 'rows-backend#2312', 'missing_approvals', SHA_B, now));
  assert.equal(closed, 2, 'one wake target and one card');
  const st = (sha: string) => (db.prepare('SELECT state FROM wake_targets WHERE item_key = ?').get(gate(sha).key) as Json).state;
  assert.equal(st(SHA_A), 'closed');
  assert.equal(st(SHA_B), 'waiting', 'the current head stays');
  const c = completionsFor(db, gate(SHA_A).key);
  assert.equal(c[0].outcome, 'not_needed');
  assert.equal(c[0].evidence.note, 'superseded by bbbbbbb');
  const cards = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions as Json[];
  const card = (sha: string) => cards.find((d) => d.id === blockerPlaceholderId(ref(sha)));
  assert.equal(card(SHA_A)!.answer.answer_label, 'Not needed: superseded by bbbbbbb.');
  assert.equal(card(SHA_B)!.answer, undefined);
  assert.equal(supersedeOlderHeads(db, 'rows-backend#2312', 'conflict', SHA_B, now), 0, 'a conflict at a new head is a real new blocker');
});
