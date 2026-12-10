import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { ericsTurn, splitBoard } from '../src/board-view.ts';
import { hiddenPendingRows, hydrateRows, rowVisibility, rowVisibilityLabel } from '../src/review-rows.ts';
import { hiddenCardIds } from '../src/notice-card-ids.ts';

// One test of "waiting on Eric": Home (splitBoard().openIds), ab (check, show, reviews), the review card reuse rule and the notice
// card-id check all ask ericsTurn (src/board-view.ts). Synthetic ids, repos and PRs only; a temp DB, never the live one.

type Json = Record<string, any>;
const SHA_A = 'a'.repeat(40), SHA_B = 'b'.repeat(40), HEAD = 'c0ffee1' + '0'.repeat(33);
const LINK = (n: number) => `https://github.com/acme/widgets/pull/${n}`;
const card = (id: string, extra: Json = {}) => ({ id, raised_by: 'QA', title: id, context: 'ctx', question: 'Q?', options: [{ id: 'ok', label: 'OK' }], created_at: '2026-12-01T10:00:00.000Z', ...extra });
const finding = (n: number, extra: Json = {}) => ({ n, label: `#${n} c${n}: thing`, path: 'app/A.php', line: 10 * n, body: `body ${n}`, status: 'pending', ...extra });
const reviewCard = (id: string, pr: number, findings: Json[], extra: Json = {}) => card(id, { question: `Which #${pr} review comments should be posted inline on GitHub?`, options: [], card_ref: LINK(pr), group: `#${pr}`, post_comments: findings, ...extra });

/** Every kind of reason a card is or is not on his turn. */
const FIXTURES = (): Json => ({
  updated_at: '2026-12-10T17:00:00.000Z',
  decisions: [
    card('qa-9001-open'),
    card('qa-9002-answered', { answer: { answer: 'ok', answer_label: 'OK', answered_at: '2026-12-01T11:00:00.000Z' } }),
    card('qa-9003-stale-sha', { group: 'pr:acme/9003', sha: SHA_A }),                                  // not a push card: its stamp moved
    card('qa-9004-push-stale', { title: 'Push the fix', group: 'pr:acme/9004', sha: SHA_A }),           // a push card: the PR head moved
    card('qa-9005-superseded', { superseded_by: 'qa-9001-open' }),
    card('qa-9006-statement', { kind: 'statement' }),
    card('qa-9007-note-parked', { pending_bot: { at: '2026-12-01T12:00:00.000Z', note: 'reword this' } }),
    card('qa-9008-assistant', { section: 'assistant' }),
    reviewCard('qa-9009-all-posted', 9009, [finding(1, { status: 'posted' }), finding(2, { status: 'skipped' })]),
    reviewCard('qa-9010-failed-post', 9010, [finding(1, { answered: { at: '2026-12-01T12:00:00.000Z', action: 'post' }, auto_post: { state: 'failed', for: '2026-12-01T12:00:00.000Z', reason: 'network' } })]),
    reviewCard('qa-9011-code-changed', 9011, [finding(1, { code_changed: { head: SHA_B, at: '2026-12-01T12:00:00.000Z' } })]),
    reviewCard('qa-9012-tapped', 9012, [finding(1)]),
    reviewCard('qa-9013-finding-note', 9013, [finding(1, { pending_bot: { at: '2026-12-01T12:00:00.000Z', note: 'why?' } })]),
  ],
  asks: [{ id: 'qa-9012-tapped:1:post', item_key: 'decision:qa-9012-tapped', ref: 'qa-9012-tapped:1', kind: 'review', text: 'Finding #1 (app/A.php:10): Post', at: '2026-12-01T12:00:00.000Z' }],
  details: {}, reviews: [], glance: { waiting: [], tickets: [], others: [], mine: [] },
  stamps: { 'pr:acme/9003': SHA_B }, heads: { 'pr:acme/9004': SHA_B },
});

const dbWith = (b: Json) => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-vis-')), 'board.db');
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(b));
  db.close();
  return dbPath;
};
const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' }) };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: String(err.stdout ?? '') + String(err.stderr ?? '') };
  }
};

test('ab and Home agree on which cards wait on Eric, for every reason a card is or is not on his turn', () => {
  const b = FIXTURES();
  const home = [...splitBoard(hydrateRows(structuredClone(b))).openIds].sort();
  assert.deepEqual(home, ['qa-9001-open', 'qa-9008-assistant']); // a failed Post is the board's outbox to retry, never his turn again
  const r = ab(dbWith(b), 'check', '--full');
  const out = JSON.parse(r.out);
  assert.deepEqual([...out.open_on_board, ...out.assistant_open].sort(), home);
  // A card hidden only because its SHA moved says so, for a non-push card too.
  assert.deepEqual(out.stale_hidden.map((x: Json) => x.id).sort(), ['qa-9003-stale-sha', 'qa-9004-push-stale']);
});

test('ab show says why a card is not on his turn', () => {
  const dbPath = dbWith(FIXTURES());
  const show = (id: string) => JSON.parse(ab(dbPath, 'show', id, '--json').out);
  assert.equal(show('qa-9001-open').status, 'open');
  assert.deepEqual([show('qa-9007-note-parked').status, show('qa-9007-note-parked').why], ['closed', 'his note is with the bot']);
  assert.match(show('qa-9003-stale-sha').why, /^stale: Stamped SHA moved/);
  assert.equal(show('qa-9012-tapped').why, 'every finding answered');
});

test('ab reply --status waiting:eric is refused on a card Eric cannot see, and nothing is written', () => {
  const dbPath = dbWith(FIXTURES());
  const r = ab(dbPath, 'reply', 'qa-9003-stale-sha', 'Ready for you to look at.', '--bot', 'QA', '--status', 'waiting:eric');
  assert.equal(r.code, 2);
  assert.match(r.out, /not visible to Eric \(stale: Stamped SHA moved/);
  assert.equal(JSON.parse(ab(dbPath, 'show', 'qa-9003-stale-sha', '--json').out).replies.length, 0);
  assert.equal(ab(dbPath, 'reply', 'qa-9001-open', 'Ready for you to look at.', '--bot', 'QA', '--status', 'waiting:eric').code, 0);
});

/** A stored review on PR 9100 whose card is already settled (every finding posted), and QA's new row c3 at a newer head. */
const reviewBoard = (cardExtra: Json = {}, rows: Json[] = []): Json => ({
  updated_at: 'x', asks: [], details: {}, glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [], stamps: {}, heads: {},
  reviews: [{
    repo: 'widgets', pr: 9100, verdict: 'changes',
    comments: [
      { id: 'c1', severity: 'low', path: 'app/A.php', line: 10, body: 'one', status: 'posted', url: `${LINK(9100)}#discussion_r1` },
      { id: 'c2', severity: 'low', path: 'app/A.php', line: 20, body: 'two', status: 'posted', url: `${LINK(9100)}#discussion_r2` },
      ...rows,
    ],
    card: { id: 'qa-9100-drafts', title: 'Review comments', question: 'Which #9100 review comments should be posted inline on GitHub?', group: '#9100', card_ref: LINK(9100), raised_by: 'QA', options: [], post_comments: [{ label: '#1 c1', n: 1, review: 'c1' }, { label: '#2 c2', n: 2, review: 'c2' }], ...cardExtra },
  }],
});
const NEW_ROW = { id: 'c3', severity: 'low', path: 'app/B.php', line: 5, body: 'three', status: 'pending', head: HEAD };
const holderOf = (b: Json, row: string) => b.decisions.filter((d: Json) => (d.post_comments ?? []).some((f: Json) => f.review === row)).map((d: Json) => d.id);

for (const [name, extra, rows] of [
  ['settled (every finding posted)', {}, []],
  ['answered', { answer: { answer: 'custom', answer_label: 'done', answered_at: '2026-12-01T12:00:00.000Z' } }, []],
  ['stale (its stamp moved)', { sha: SHA_A }, []],
  ['his note is with the bot', { pending_bot: { at: '2026-12-01T12:00:00.000Z', note: 'later' } }, []],
] as const) {
  test(`a review card that is ${name} is never reused: the new row goes on a fresh qa-<pr>-drafts-<sha> card Eric can see`, () => {
    const b = reviewBoard(extra, [NEW_ROW, ...rows]);
    if (name.startsWith('stale')) b.stamps = { '#9100': SHA_B };
    hydrateRows(b);
    assert.deepEqual(holderOf(b, 'c3'), ['qa-9100-drafts-c0ffee1']);
    assert.ok(splitBoard(b).openIds.has('qa-9100-drafts-c0ffee1'));
    assert.deepEqual(hiddenPendingRows(b), []);
  });
}

test('a review card still on his turn is reused for the new row', () => {
  const b = reviewBoard({}, [{ id: 'c4', severity: 'low', path: 'app/C.php', line: 1, body: 'open', status: 'pending' }, NEW_ROW]);
  b.reviews[0].card.post_comments.push({ label: '#3 c4', n: 3, review: 'c4' });
  hydrateRows(b);
  assert.deepEqual(holderOf(b, 'c3'), ['qa-9100-drafts']);
});

test('old answers do not carry over: a fresh card never takes an id his earlier taps are stored under', () => {
  // qa-9200-drafts was cleared (gone from the board) after he tapped Post on its #1; the review then gets a new pending c1.
  const b = reviewBoard({}, []);
  b.reviews[0] = { repo: 'widgets', pr: 9200, verdict: 'changes', comments: [{ id: 'c1', severity: 'low', path: 'app/A.php', line: 10, body: 'new finding', status: 'pending' }] };
  b.asks = [{ id: 'qa-9200-drafts:1:post', item_key: 'decision:qa-9200-drafts', ref: 'qa-9200-drafts:1', kind: 'review', text: 'Finding #1 (app/A.php:10): Post', at: '2026-12-01T12:00:00.000Z' }];
  hydrateRows(b);
  const d = b.decisions.find((x: Json) => holderOf(b, 'c1').includes(x.id));
  assert.equal(d.id, 'qa-9200-drafts-2');
  assert.equal(ericsTurn(d, b).open, true, 'the old Post on qa-9200-drafts #1 does not settle the new card');
});

test('ab reviews labels each row: visible on its card, or pending and NOT visible with the card and why', () => {
  const b = reviewBoard({}, [NEW_ROW]);
  const out = ab(dbWith(b), 'reviews', '--pr', '9100').out;
  assert.match(out, /c3 pending \[visible to Eric on qa-9100-drafts-c0ffee1\]/);
  assert.match(out, /c1 posted app\/A\.php/);
  // The hidden wording, on a board the reuse rule has not run on (hydrateRows rules this state out).
  const raw = reviewBoard({ sha: SHA_A }, [{ ...NEW_ROW }]);
  raw.stamps = { '#9100': SHA_B };
  raw.decisions = [{ ...raw.reviews[0].card, post_comments: [...raw.reviews[0].card.post_comments, { label: '#3 c3', n: 3, review: 'c3', ...NEW_ROW, id: undefined }] }];
  const v = rowVisibility(raw, raw.reviews[0], raw.reviews[0].comments[2]);
  assert.equal(rowVisibilityLabel(v), `pending, NOT visible to Eric (card qa-9100-drafts stale: Stamped SHA moved to ${SHA_B.slice(0, 9)})`);
  assert.deepEqual(hiddenPendingRows(raw).map((g) => g.row), ['c3']);
});

test('a notice naming a review row (cN) Eric cannot see is refused with the row, its card and why', () => {
  const raw = reviewBoard({ sha: SHA_A }, [{ ...NEW_ROW }]);
  raw.stamps = { '#9100': SHA_B };
  raw.decisions = [{ ...raw.reviews[0].card, post_comments: [...raw.reviews[0].card.post_comments, { label: '#3 c3', n: 3, review: 'c3', path: NEW_ROW.path, line: NEW_ROW.line, body: NEW_ROW.body, status: 'pending' }] }];
  const bad = hiddenCardIds(['#9100 c3 is waiting on you'], raw, () => null);
  assert.deepEqual(bad.map((x) => x.id), ['widgets#9100:c3']);
  assert.match(bad[0].why, /^pending, NOT visible to Eric \(card qa-9100-drafts stale/);
  // A row he can see (or one already posted) is fine to name.
  assert.deepEqual(hiddenCardIds(['#9100 c1 was posted'], raw, () => null), []);
});
