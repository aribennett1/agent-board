import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { backfillAnswers, clearFailedPostOnReanchor, closeReview, dismissCardRows, hydrateRows, markAnswered, storeRows } from '../src/review-rows.ts';
import { env, abEnv } from './helpers.ts';

const PATH = 'tests/Feature/Controllers/Api/Employees/EmployeeCompanyTerminationControllerTest.php';
const BODY = '`updateQuietly()`\n\n```suggestion\n        $secondaryPosition->updateQuietly([\n```';
const BODY2 = '`updateQuietly()`\n\n```suggestion\n        $replacementTermination->updateQuietly([]);\n```';
const URL = 'https://github.com/ROWSHR/rows-backend/pull/1994#discussion_r1';

// The #1994 shape before the fix: the Reviews-tab row (old head, line 833, pending) and QA's card (new head, 849, posted).
function board() {
  return {
    updated_at: 'x', asks: [],
    glance: { waiting: [], tickets: [], others: [], mine: [] },
    reviews: [{ repo: 'rows-backend', pr: 1994, verdict: '1 low to post; head da7e3d1cc', comments: [
      { id: 'c1', severity: 'medium', path: 'app/Services/EmployeeService.php', line: 459, body: 'What do you think about x?', status: 'posted' },
      { id: 'c3', severity: 'low', title: 'Use `updateQuietly()`', path: PATH, line: 833, context: 'Old story.', body: BODY, status: 'pending' },
    ] }],
    decisions: [{
      id: 'qa-1994-quiet-update', title: 'Quiet updates', group: '#1994', sha: '125a6ad13', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1994',
      question: 'Which updateQuietly() comments should be posted inline on #1994?', options: [],
      post_comments: [
        { label: '#1 c3', n: 1, path: PATH, line: 849, severity: 'low', context: 'New story.', body: BODY, status: 'posted', posted_url: URL },
        { label: '#2 c4', n: 2, path: PATH, line: 902, severity: 'low', context: 'New story.', body: BODY2, pending_bot: { at: '2026-11-27T19:15:30.218Z', note: 'still relevant?' } },
      ],
    }],
  } as Record<string, any>;
}
const row = (b: any, id: string) => b.reviews[0].comments.find((c: any) => c.id === id);
const card = (b: any) => b.decisions.find((d: any) => d.id === 'qa-1994-quiet-update');
const stored = (b: any) => b.reviews[0].card;

test('migration: the card finding and the Reviews-tab draft become one row, and the card moves onto the review record', () => {
  const b = board();
  assert.deepEqual(storeRows(b), ['rows-backend#1994:c3', 'rows-backend#1994:c4']);
  assert.deepEqual(stored(b).post_comments, [{ label: '#1 c3', n: 1, review: 'c3' }, { label: '#2 c4', n: 2, review: 'c4' }]);
  assert.equal(b.decisions.length, 0, 'the card lives on the review, not in decisions');
  assert.equal(b.reviews[0].comments.length, 3, 'c4 is added once, nothing duplicated');
  assert.deepEqual({ ...row(b, 'c3') }, { id: 'c3', severity: 'low', title: 'Use `updateQuietly()`', path: PATH, line: 849, context: 'New story.', body: BODY, status: 'posted', url: URL, head: '125a6ad13' });
  assert.equal(row(b, 'c4').pending_bot.note, 'still relevant?');
  assert.equal(row(b, 'c4').head, '125a6ad13');
  // Idempotent.
  const again = JSON.stringify(b);
  hydrateRows(b); storeRows(b);
  assert.equal(JSON.stringify(b), again);
});

test('both views read the same row: a change on the row shows on the card, a change on the card lands on the row', () => {
  const b = board();
  storeRows(b);
  hydrateRows(b);
  const f = card(b).post_comments[1];
  assert.equal(f.body, row(b, 'c4').body);
  assert.equal(f.line, 902);
  // The bot marks the card finding skipped (ab review-status rows-backend#1994 2 skipped): the Reviews tab row closes.
  f.status = 'skipped'; f.note = 'Alex already switched it'; delete f.pending_bot;
  storeRows(b);
  assert.equal(row(b, 'c4').status, 'skipped');
  assert.equal(row(b, 'c4').note, 'Alex already switched it');
  assert.equal(row(b, 'c4').pending_bot, undefined);
  // A Reviews-tab write (row) shows on the card after the next read.
  row(b, 'c4').status = 'posted'; row(b, 'c4').url = URL;
  hydrateRows(b);
  assert.equal(card(b).post_comments[1].status, 'posted');
  assert.equal(card(b).post_comments[1].posted_url, URL);
});

test('Post on the card closes the Reviews-tab comment, and Skip on the Reviews tab closes the card finding', () => {
  const b = board();
  b.decisions[0].post_comments[0].status = undefined; delete b.decisions[0].post_comments[0].posted_url;
  storeRows(b); hydrateRows(b);
  assert.ok(markAnswered(b, { event: 'review.answer', card_id: 'qa-1994-quiet-update', finding: 1, comment_id: '1', action: 'post', answered_at: '2026-11-27T18:11:02.552Z' }));
  storeRows(b);
  assert.deepEqual(row(b, 'c3').answered, { at: '2026-11-27T18:11:02.552Z', action: 'post' });
  hydrateRows(b);
  assert.ok(markAnswered(b, { event: 'review.answer', repo: 'rows-backend', pr: 1994, comment_id: 'c4', action: 'skip', answered_at: '2026-11-27T18:12:00.000Z' }));
  storeRows(b); hydrateRows(b);
  assert.deepEqual(card(b).post_comments[1].answered, { at: '2026-11-27T18:12:00.000Z', action: 'skip' });
  assert.equal(card(b).post_comments[1].pending_bot, undefined);
});

test('a re-raise on a new head updates the existing row (line, head, context, body) instead of adding a copy', () => {
  const b = board();
  storeRows(b); hydrateRows(b);
  // QA re-raises a new card id after another push; c4 moved to line 910 and has a new body.
  b.decisions.push({ id: 'qa-1994-quiet-update-2', title: 'Quiet updates again', group: '#1994', sha: '853481ca5', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1994', question: 'Post?', options: [],
    post_comments: [{ label: '#1', n: 1, path: PATH, line: 910, severity: 'low', context: 'Re-checked at 853481ca5.', body: BODY2 + '\n' }] });
  storeRows(b);
  assert.equal(b.reviews[0].comments.length, 3);
  // The review's one card slot stays with the existing card; the re-raise stays in decisions as a reference to the row.
  assert.equal(stored(b).id, 'qa-1994-quiet-update');
  assert.deepEqual(b.decisions.map((d: any) => [d.id, d.post_comments]), [['qa-1994-quiet-update-2', [{ label: '#1', n: 1, review: 'c4' }]]]);
  assert.equal(row(b, 'c4').line, 910);
  assert.equal(row(b, 'c4').head, '853481ca5');
  assert.equal(row(b, 'c4').context, 'Re-checked at 853481ca5.');
  // A posted row stays posted when a re-raise sends it as pending.
  hydrateRows(b);
  b.decisions.push({ id: 'qa-1994-3', title: 'x', group: '#1994', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1994', question: 'Post?', options: [], post_comments: [{ label: '#1 c3', n: 1, path: PATH, line: 850, body: BODY }] });
  storeRows(b);
  assert.equal(row(b, 'c3').status, 'posted');
  assert.equal(row(b, 'c3').line, 850);
  assert.equal(stored(b).id, 'qa-1994-quiet-update');
});

test('a card on a PR with no drafted review keeps its findings inline (it is the only copy)', () => {
  const b = board();
  b.reviews = [];
  storeRows(b);
  assert.equal(card(b).post_comments[0].body, BODY);
  assert.equal(card(b).post_comments[0].review, undefined);
});

test('the board API serves the card finding and the Reviews-tab comment from the one stored row', async () => {
  const e = env();
  const b = board();
  storeRows(b);
  e.db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(b));
  const app = createApp(e.db, e.clock, { ui: { webhook: { url: 'https://hooks.example.test/x', auth: 'Bearer x' }, fetchImpl: async () => ({ ok: true, status: 200 }), runAb: async () => ({ code: 0 }) } });
  const got = await (await app.request('/__ab/board?view=all')).json();
  const f = got.decisions.find((d: any) => d.id === 'qa-1994-quiet-update').post_comments[0];
  const r = got.reviews[0].comments.find((c: any) => c.id === 'c3');
  assert.equal(f.review, 'c3');
  assert.equal(f.status, r.status);
  assert.equal(f.posted_url, r.url);
  assert.equal(f.line, r.line);
  assert.equal(f.body, r.body);
});

test('ab: answering Post on the card closes the Reviews-tab comment, and review-status on either writes the one row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-rows-'));
  const dbPath = join(dir, 'board.db');
  const db0 = open(dbPath);
  const b = board();
  b.decisions[0].post_comments[0].status = 'pending'; delete b.decisions[0].post_comments[0].posted_url;
  db0.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(b));
  db0.close();
  const childEnv = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const ab = (args: string[], input?: unknown) => execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: childEnv, encoding: 'utf8', ...(input ? { input: JSON.stringify(input) } : {}) });
  const stored = () => { const db = open(dbPath); const j = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json); db.close(); return j; };
  ab(['ask', '-'], { event: 'review.answer', decision_id: 'qa-1994-quiet-update', card_id: 'qa-1994-quiet-update', finding: 1, repo: 'rows-backend', pr: 1994, comment_id: '1', action: 'post', path: PATH, line: 849, answered_at: '2026-11-27T18:11:02.552Z' });
  let s = stored();
  assert.deepEqual(s.reviews[0].card.post_comments[0], { label: '#1 c3', n: 1, review: 'c3' });
  assert.equal(s.reviews[0].comments.filter((c: any) => c.id === 'c3').length, 1);
  assert.equal(row(s, 'c3').answered.action, 'post');
  ab(['review-status', 'rows-backend#1994', '1', 'posted', '--url', URL]);
  s = stored();
  assert.equal(row(s, 'c3').status, 'posted');
  assert.equal(row(s, 'c3').url, URL);
  // The Reviews-tab id writes the same row; the card shows it.
  ab(['review-status', 'rows-backend#1994', 'c4', 'skipped', '--note', 'Alex already switched it']);
  s = stored();
  assert.equal(row(s, 'c4').status, 'skipped');
  assert.equal(hydrateRows(s).decisions[0].post_comments[1].status, 'skipped');
});

test('backfill: a Post he tapped on the card before rows kept answers closes the row on both views; a later note wins', () => {
  const b = board();
  b.decisions[0].post_comments[0].status = undefined; delete b.decisions[0].post_comments[0].posted_url;
  b.asks = [
    { id: 'qa-1994-quiet-update:1:post:2026-11-27T18:11:02.552Z', at: '2026-11-27T18:11:02.552Z', kind: 'review', ref: 'qa-1994-quiet-update:1', text: 'Finding #1 (x:849): Post' },
    { id: 'review:rows-backend#1994:c4:post:2026-11-27T18:00:00.000Z', at: '2026-11-27T18:00:00.000Z', kind: 'review', ref: 'rows-backend#1994:c4', text: 'Post to GitHub: c4' },
    { id: 'qa-1994-quiet-update:2:note:2026-11-27T19:15:30.218Z', at: '2026-11-27T19:15:30.218Z', kind: 'review', ref: 'qa-1994-quiet-update:2', text: 'Finding #2 (x:902): still relevant?' },
  ];
  storeRows(b); hydrateRows(b);
  assert.deepEqual(backfillAnswers(b), ['rows-backend#1994:c3']);
  storeRows(b);
  assert.equal(row(b, 'c3').answered.action, 'post');
  assert.equal(row(b, 'c4').answered, undefined);
  hydrateRows(b);
  assert.deepEqual(backfillAnswers(b), [], 'safe to rerun');
});

// ---- One "whose turn" rule: a bot reply hands a parked note back --------------------------------------------------
import { botRepliedAfter, findingOnEricsTurn, releaseHandedBack } from '../src/card-lifecycle.ts';
import { withSettled, liveView } from '../src/board-view.ts';
import { allFindingsAnswered } from '../src/ui-modules.ts';
import { draftedPrKeys, statusFacts } from '../src/feed.ts';

const NOTE_AT = '2026-11-27T10:00:00.000Z';
const reply = (at: string, extra: object = {}) => ({ from: 'bot', at, text: 'Answer. Post or Don\'t post as you like', ...extra });

test('release rule: a plain bot reply after the note hands it back; status, earlier, and user messages do not', () => {
  const mk = () => ({ id: 'c1', status: 'pending', pending_bot: { at: NOTE_AT, note: 'why?' } });
  const t = (...e: object[]) => e;
  assert.equal(botRepliedAfter(t(reply('2026-11-27T10:05:00Z')), NOTE_AT), true);
  assert.equal(botRepliedAfter(t(reply('2026-11-27T10:05:00Z', { status: 'working' })), NOTE_AT), false);
  assert.equal(botRepliedAfter(t(reply('2026-11-27T09:55:00Z')), NOTE_AT), false);
  assert.equal(botRepliedAfter(t({ from: 'user', at: '2026-11-27T10:05:00Z', text: 'hm' }), NOTE_AT), false);
  const f = mk();
  assert.equal(findingOnEricsTurn(f), false);
  assert.equal(releaseHandedBack(f, undefined, t(reply('2026-11-27T10:05:00Z'))), true);
  assert.equal(f.pending_bot, undefined);
  assert.equal(findingOnEricsTurn(f), true);
  assert.equal(findingOnEricsTurn({ status: 'pending', answered: { action: 'post' }, auto_post: { state: 'failed' } }), false);
  assert.equal(findingOnEricsTurn({ status: 'skipped' }), false);
});

const CARD_ID = 'qa-4242-drafts';
function parked(threadEntries: object[], key = `decision:${CARD_ID}`) {
  const ask = { id: `${CARD_ID}:1:note:1`, at: NOTE_AT, item_key: `decision:${CARD_ID}`, kind: 'review', ref: `${CARD_ID}:1`, text: 'Finding #1 (src/a.php:5): why is this needed?' };
  return {
    updated_at: 'x', asks: [ask], glance: { waiting: [], tickets: [], others: [], mine: [] },
    details: { [key]: { thread: threadEntries } },
    reviews: [{ repo: 'demo-repo', pr: 4242, verdict: 'v', comments: [{ id: 'c1', severity: 'low', path: 'src/a.php', line: 5, body: 'Use x.', status: 'pending', pending_bot: { at: NOTE_AT, note: 'why is this needed?' } }],
      card: { id: CARD_ID, title: 'Demo', group: '#4242', sha: 'abc1234', card_ref: 'https://github.com/ROWSHR/demo-repo/pull/4242', question: 'Which comments should be posted on #4242?', options: [], post_comments: [{ label: '#1 c1', n: 1, review: 'c1' }] } }],
    decisions: [],
  } as Record<string, any>;
}

test('hydrateRows releases a parked row on read (card thread or PR thread), not for a --status reply', () => {
  for (const key of [`decision:${CARD_ID}`, 'pr:demo-repo/4242']) {
    const b = hydrateRows(parked([reply('2026-11-27T10:05:00Z')], key));
    assert.equal(b.reviews[0].comments[0].pending_bot, undefined);
    assert.equal(card2(b).post_comments[0].pending_bot, undefined);
  }
  const keep = hydrateRows(parked([reply('2026-11-27T10:05:00Z', { status: 'working' })]));
  assert.ok(keep.reviews[0].comments[0].pending_bot);
  assert.ok(card2(keep).post_comments[0].pending_bot);
});
const card2 = (b: any) => b.decisions.find((d: any) => d.id === CARD_ID);

test('hydrateRows releases an inline finding on a card with no drafted review', () => {
  const b = hydrateRows({ asks: [], reviews: [], details: { 'decision:inl-1': { thread: [reply('2026-11-27T10:05:00Z')] } },
    decisions: [{ id: 'inl-1', title: 't', question: 'q', options: [], post_comments: [{ label: '#1', n: 1, path: 'a.php', line: 1, body: 'x', pending_bot: { at: NOTE_AT, note: 'why?' } }] }] });
  assert.equal(b.decisions[0].post_comments[0].pending_bot, undefined);
});

test('after release the card is not settled, stays on Home, and his earlier note is not an answer', () => {
  const stuck = hydrateRows(parked([]));
  assert.equal(withSettled(stuck)[0].settled, true);
  assert.equal(liveView(stuck).decisions.some((d: any) => d.id === CARD_ID), false);
  const b = hydrateRows(parked([reply('2026-11-27T10:05:00Z')]));
  assert.equal(allFindingsAnswered(card2(b), b.asks), false);
  assert.notEqual(withSettled(b)[0].settled, true);
  assert.equal(liveView(b).decisions.some((d: any) => d.id === CARD_ID), true);
});

test('answering on the card closes the Reviews row, and answering the row closes the card, after a release', () => {
  const at = '2026-11-27T11:00:00Z';
  const fromCard = hydrateRows(parked([reply('2026-11-27T10:05:00Z')]));
  assert.equal(markAnswered(fromCard, { event: 'review.answer', action: 'post', card_id: CARD_ID, finding: 1, comment_id: '1', answered_at: at }), true);
  storeRows(fromCard);
  assert.ok(fromCard.reviews[0].comments[0].answered);
  assert.equal(findingOnEricsTurn(fromCard.reviews[0].comments[0]), false);

  const fromRow = hydrateRows(parked([reply('2026-11-27T10:05:00Z')]));
  assert.equal(markAnswered(fromRow, { event: 'review.answer', action: 'post', repo: 'demo-repo', pr: 4242, comment_id: 'c1', answered_at: at }), true);
  const again = hydrateRows(fromRow);
  assert.equal(allFindingsAnswered(card2(again), []), true);
  assert.equal(withSettled(again)[0].settled, true);
});

test('feed: draftPending is false for parked and answered-not-posted rows, true once released', () => {
  const facts = (b: any) => statusFacts({ repo: 'demo-repo', number: 4242, author: 'sam' }, {}, 'me', { drafts: hydrateRows(b).reviews, ledger: undefined, records: [] }).qa.draftPending;
  assert.equal(facts(parked([])), false);
  assert.equal(facts(parked([reply('2026-11-27T10:05:00Z')])), true);
  const failed = parked([reply('2026-11-27T10:05:00Z')]);
  Object.assign(failed.reviews[0].comments[0], { answered: { action: 'post' }, auto_post: { state: 'failed' } });
  assert.equal(facts(failed), false);
});

test('feed: draftedPrKeys keeps a PR listed while a finding is open, even if parked', () => {
  const db = open(join(mkdtempSync(join(tmpdir(), 'ab-')), 'x.db'));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x')").run(JSON.stringify(parked([])));
  assert.deepEqual(draftedPrKeys(db), [{ repo: 'demo-repo', number: 4242 }]);
});

test('clearFailedPostOnReanchor clears answered and auto_post only when a failed post moves its anchor', () => {
  const AT = '2026-11-26T10:00:00.000Z';
  const failed = (extra: Record<string, unknown> = {}) => ({ id: 'c1', path: 'a.php', line: 5, body: 'x', status: 'pending', answered: { at: AT, action: 'post' }, auto_post: { state: 'failed', at: AT, for: AT, reason: 'line_not_in_diff' }, ...extra });
  const moved = failed({ line: 9 });
  assert.equal(clearFailedPostOnReanchor(failed(), moved), true);
  assert.equal('answered' in moved || 'auto_post' in moved, false);
  const rangeMoved = failed({ start_line: 3 });
  assert.equal(clearFailedPostOnReanchor(failed(), rangeMoved), true);
  const pathMoved = failed({ path: 'b.php' });
  assert.equal(clearFailedPostOnReanchor(failed(), pathMoved), true);
  const same = failed();
  assert.equal(clearFailedPostOnReanchor(failed(), same), false);
  assert.ok(same.answered && same.auto_post);
  for (const state of ['posting', 'posted'] as const) {
    const prev = failed({ auto_post: { state, at: AT, for: AT } });
    const next = failed({ line: 9, auto_post: { state, at: AT, for: AT } });
    assert.equal(clearFailedPostOnReanchor(prev, next), false);
    assert.ok(next.answered && next.auto_post);
  }
  const stale = failed({ auto_post: { state: 'failed', at: AT, for: '2026-11-26T09:00:00.000Z' } });
  assert.equal(clearFailedPostOnReanchor(stale, { ...stale, line: 9 }), false, 'a failure for an older answer is not a failed post');
  assert.equal(clearFailedPostOnReanchor(failed({ status: 'posted' }), failed({ line: 9, status: 'posted' })), false);
});

// A review with unsettled comments and no card of its own still reaches Eric as a QA card.
const cardless = (comments: any[], extra: any = {}) => ({
  updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [],
  reviews: [{ repo: 'rows-backend', pr: 2084, comments, ...extra }],
}) as Record<string, any>;
const c1 = { id: 'c1', severity: 'low', title: 'Pasted docblock', path: 'app/A.php', line: 10, body: 'misplaced', status: 'pending', url: 'https://github.com/ROWSHR/rows-backend/pull/2084#discussion_r9' };
const c2 = { id: 'c2', severity: 'low', title: 'Other', path: 'app/A.php', line: 20, body: 'other', status: 'posted', url: 'https://github.com/ROWSHR/rows-backend/pull/2084#discussion_r8' };

test('a review with a pending comment and no card hydrates into a QA card, idempotently across store and hydrate', () => {
  const b = cardless([c1, c2]);
  hydrateRows(b);
  assert.equal(b.decisions.length, 1);
  const d = b.decisions[0];
  assert.equal(d.id, 'qa-2084-drafts');
  assert.equal(d.card_ref, 'https://github.com/ROWSHR/rows-backend/pull/2084');
  assert.equal(d.raised_by, 'QA');
  assert.deepEqual(d.post_comments.map((f: any) => [f.review, f.status, f.title]), [['c1', 'pending', 'Pasted docblock'], ['c2', 'posted', 'Other']]);
  assert.equal(b.reviews[0].card, undefined, 'hydrate does not write the record');
  hydrateRows(b);
  assert.equal(b.decisions.length, 1);
  storeRows(b);
  assert.equal(b.decisions.length, 0);
  assert.equal(b.reviews[0].card.id, 'qa-2084-drafts');
  assert.equal(b.reviews[0].comments.length, 2);
  hydrateRows(b);
  assert.equal(b.decisions.length, 1);
  assert.equal(b.decisions[0].post_comments.length, 2);
  assert.equal(b.reviews[0].comments.length, 2);
});

test('a synthesized QA card has a stable created_at from the comments, or none; never the clock', () => {
  const stamped = [{ ...c1, revision_at: '2026-11-20T10:00:00.000Z' }, { ...c2, revision_at: '2026-11-19T09:00:00.000Z' }];
  const a = hydrateRows(cardless(stamped)).decisions[0];
  const b = hydrateRows(cardless(stamped)).decisions[0];
  assert.equal(a.created_at, '2026-11-19T09:00:00.000Z');
  assert.equal(a.updated_at, a.created_at);
  assert.deepEqual(b, a);
  const bare1 = hydrateRows(cardless([c1, c2])).decisions[0];
  const bare2 = hydrateRows(cardless([c1, c2])).decisions[0];
  for (const d of [bare1, bare2]) assert.ok(!('created_at' in d) && !('updated_at' in d));
});

test('an existing card still on his turn that omits a pending comment gets a reference, not a second card', () => {
  const c3 = { ...c1, id: 'c3', line: 30, body: 'third' };
  const b = cardless([c1, c2, c3], { card: { id: 'qa-2084-x', title: 't', question: 'q', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2084', options: [], post_comments: [{ label: '#2 c2', n: 2, review: 'c2' }, { label: '#3 c3', n: 3, review: 'c3' }] } });
  hydrateRows(b);
  assert.equal(b.decisions.length, 1);
  assert.deepEqual(b.decisions[0].post_comments.map((f: any) => f.review), ['c2', 'c3', 'c1']);
  assert.equal(b.decisions[0].post_comments[2].status, 'pending');
});

test('a card whose findings are all settled is not reused: the new pending comment goes on a fresh card', () => {
  const b = cardless([c1, c2], { card: { id: 'qa-2084-x', title: 't', question: 'q', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2084', options: [], post_comments: [{ label: '#2 c2', n: 2, review: 'c2' }] } });
  hydrateRows(b);
  assert.deepEqual(b.decisions.map((d: any) => [d.id, d.post_comments.map((f: any) => f.review)]), [['qa-2084-x', ['c2']], ['qa-2084-drafts', ['c1']]]);
});

test('a review whose comments are all settled gets no synthesized card', () => {
  const b = cardless([c2, { ...c1, status: 'skipped' }]);
  hydrateRows(b);
  assert.equal(b.decisions.length, 0);
});

test('a parked comment (pending with pending_bot) still gets a card', () => {
  const b = cardless([{ ...c1, pending_bot: { at: '2026-11-27T19:15:30.218Z', note: 'still relevant?' } }]);
  hydrateRows(b);
  assert.equal(b.decisions.length, 1);
  assert.equal(b.decisions[0].post_comments[0].pending_bot.note, 'still relevant?');
});

// qa-2266-drafts (Dec 7 2026): QA's new c3 sat first on the review, so the board numbered it #1 next to c1's #1.
// Eric's Post on #1 landed on the settled c1 and c3 could never be answered.
function heldBoard(cardFindings: any[]) {
  return {
    updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [],
    reviews: [{ repo: 'rows-backend', pr: 2266, verdict: 'held', comments: [
      { id: 'c3', severity: 'medium', path: 'app/A.php', line: 234, body: 'Why the special case?', status: 'pending' },
      { id: 'c1', severity: 'medium', path: 'app/A.php', line: 234, body: 'Drop it?', status: 'skipped', note: 'held' },
      { id: 'c2', severity: 'medium', path: 'routes/api.php', line: 314, body: 'Add middleware?', status: 'skipped', note: 'held' },
    ], card: { id: 'qa-2266-drafts', title: 'Review comments', question: 'Which #2266 review comments should be posted inline on GitHub?', group: 'pr:rows-backend/2266', raised_by: 'QA', options: [], post_comments: cardFindings } }],
  } as Record<string, any>;
}
const drafts = (b: any) => b.decisions.find((d: any) => d.id === 'qa-2266-drafts');

test('two findings on one card never share a number: a stored duplicate is renumbered and his Post reaches the open one', () => {
  const b = hydrateRows(heldBoard([
    { label: '#1 c1: Drop it', n: 1, review: 'c1' }, { label: '#2 c2: Middleware', n: 2, review: 'c2' }, { label: '#1 c3: Ask why', n: 1, review: 'c3' },
  ]));
  assert.deepEqual(drafts(b).post_comments.map((f: any) => [f.n, f.label, f.review]), [[1, '#1 c1: Drop it', 'c1'], [2, '#2 c2: Middleware', 'c2'], [3, '#3 c3: Ask why', 'c3']]);
  assert.ok(markAnswered(b, { event: 'review.answer', card_id: 'qa-2266-drafts', finding: 3, action: 'post', answered_at: '2026-12-07T19:00:00.000Z' }));
  assert.equal(drafts(b).post_comments[2].answered.action, 'post');
  assert.equal(drafts(b).post_comments[0].answered, undefined, 'the settled c1 is untouched');
});

test('a new comment added in front of settled ones goes on a fresh card, never under the settled card\'s numbers', () => {
  const b = hydrateRows(heldBoard([{ label: '#1 c1: Drop it', n: 1, review: 'c1' }, { label: '#2 c2: Middleware', n: 2, review: 'c2' }]));
  assert.equal(drafts(b).post_comments.some((f: any) => f.review === 'c3'), false);
  const fresh = b.decisions.find((d: any) => d.id !== 'qa-2266-drafts');
  assert.deepEqual(fresh.post_comments.map((f: any) => [f.n, f.review]), [[1, 'c3']]);
});

// qa-2084-drafts, Dec 8 2026: PR #2084 merged at 9:51 AM ET with c5 and c6 still pending. QA's "Card cleared" did not stick: every read derived the card again from the pending rows.
const merged2084 = () => {
  const b = cardless([{ ...c1, status: 'posted' }, { ...c2, id: 'c5', status: 'pending' }, { ...c2, id: 'c6', status: 'pending', body: 'dry' }]);
  b.decisions = [
    { id: 'qa-2084-status-comment', title: 'Status', question: 'q', options: [], card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2084', post_text: 'text', posted: undefined },
    { id: 'qa-2084-old', title: 'answered', question: 'q', options: [], card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2084', post_text: 'sent', answer: { choice: 'x' } },
    { id: 'qa-2085-drafts', title: 'other PR', question: 'q', options: [], card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2085', post_comments: [{ label: '#1 c1', n: 1, review: 'c1' }] },
  ];
  return hydrateRows(b);
};

test('a clear does not stick while a row is open: the card is derived again', () => {
  const b = merged2084();
  b.decisions = b.decisions.filter((d: any) => d.id !== 'qa-2084-drafts');
  storeRows(b);
  assert.equal(hydrateRows(b).decisions.some((d: any) => d.id === 'qa-2084-drafts'), true);
});

test('closeReview settles the open rows, marks the review closed and removes the PR\'s unanswered review and draft cards only', () => {
  const b = merged2084();
  const r = closeReview(b, 'rows-backend', 2084, 'merged', '2026-12-08T14:51:25.000Z');
  assert.equal(r.changed, true);
  assert.deepEqual(r.settled, ['c5', 'c6']);
  assert.deepEqual(r.removed.map((d: any) => d.id).sort(), ['qa-2084-drafts', 'qa-2084-status-comment']);
  assert.deepEqual(b.decisions.map((d: any) => d.id).sort(), ['qa-2084-old', 'qa-2085-drafts']);
  assert.deepEqual(b.reviews[0].closed, { state: 'merged', at: '2026-12-08T14:51:25.000Z' });
  for (const id of ['c5', 'c6']) {
    const c = row(b, id);
    assert.equal(c.status, 'skipped');
    assert.equal(c.declined, undefined, 'not Eric\'s Don\'t post: a later real finding is not suppressed');
  }
  assert.equal(row(b, 'c1').status, 'posted');
  storeRows(b);
  assert.deepEqual(hydrateRows(b).decisions.map((d: any) => d.id).sort(), ['qa-2084-old', 'qa-2085-drafts'], 'it stays gone across store and hydrate');
  assert.equal(closeReview(b, 'rows-backend', 2084, 'merged', 'later').changed, false);
});

test('a closed review gets no derived card even if a row is open again', () => {
  const b = cardless([{ ...c1, status: 'pending' }], { closed: { state: 'closed', at: 'x' } });
  assert.equal(hydrateRows(b).decisions.length, 0);
});

test('dismissCardRows: Not relevant anymore settles the card\'s open rows as his Don\'t post, so the card is not derived again', () => {
  const b = merged2084();
  const d = b.decisions.find((x: any) => x.id === 'qa-2084-drafts');
  assert.deepEqual(dismissCardRows(b, d, '2026-12-08T15:20:00.000Z'), ['c5', 'c6']);
  assert.deepEqual(row(b, 'c5').declined, { at: '2026-12-08T15:20:00.000Z', by: 'Eric', note: 'Not relevant anymore' });
  b.decisions = b.decisions.filter((x: any) => x !== d);
  storeRows(b);
  assert.equal(hydrateRows(b).decisions.some((x: any) => x.id === 'qa-2084-drafts'), false);
});

test('ab: review-close clears the PR\'s cards for good, and his Not relevant clear sticks while a bot\'s clear of the same card does not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-close-'));
  const dbPath = join(dir, 'board.db');
  const db0 = open(dbPath);
  db0.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(cardless([{ ...c1, status: 'pending' }, { ...c2, id: 'c3', status: 'pending' }])));
  db0.close();
  const childEnv = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const ab = (args: string[]) => execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: childEnv, encoding: 'utf8' });
  const read = () => { const db = open(dbPath); const j = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json); const t = db.prepare('SELECT card_id, json FROM ui_tombstones').all().map((x: any) => ({ id: x.card_id, ...JSON.parse(x.json) })); db.close(); return { stored: j, hydrated: hydrateRows(structuredClone(j)), tombs: t as any[] }; };
  const has = (b: any) => b.decisions.some((d: any) => d.id === 'qa-2084-drafts');

  // A bot's clear (QA rewording) leaves the open rows alone, so the card comes back.
  assert.equal(has(read().hydrated), true);
  ab(['clear', 'qa-2084-drafts', '--reason', 'reword']);
  assert.equal(has(read().hydrated), true, 'a bot clear does not settle rows');

  // His Not relevant anymore does.
  ab(['clear', 'qa-2084-drafts', '--reason', 'not relevant']);
  let s = read();
  assert.equal(has(s.hydrated), false);
  assert.deepEqual(s.stored.reviews[0].comments.map((c: any) => [c.id, c.status, c.declined?.by]), [['c1', 'skipped', 'Eric'], ['c3', 'skipped', 'Eric']]);
});

test('ab: review-close on a merged PR settles its rows, tombstones its cards and is a no-op the second time', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-close-'));
  const dbPath = join(dir, 'board.db');
  const db0 = open(dbPath);
  db0.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(cardless([{ ...c1, status: 'pending' }, c2])));
  db0.close();
  const childEnv = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const ab = (args: string[]) => JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: childEnv, encoding: 'utf8' }));
  const first = ab(['review-close', 'rows-backend#2084', '--state', 'merged']);
  assert.deepEqual([first.settled, first.cleared], [['c1'], ['qa-2084-drafts']]);
  const db = open(dbPath);
  const board = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const tombs = db.prepare('SELECT card_id FROM ui_tombstones').all().map((x: any) => x.card_id);
  db.close();
  assert.equal(hydrateRows(board).decisions.length, 0);
  assert.equal(board.reviews[0].closed.state, 'merged');
  assert.deepEqual(tombs, ['qa-2084-drafts']);
  const second = ab(['review-close', 'rows-backend#2084', '--state', 'merged']);
  assert.deepEqual([second.settled, second.cleared], [[], []]);
  assert.throws(() => ab(['review-close', 'rows-backend#2084', '--state', 'open']), /Command failed/);
});
