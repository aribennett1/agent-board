import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { hydrateRows, migrateCards } from '../src/review-rows.ts';
import { splitBoard } from '../src/board-view.ts';
import { abEnv } from './helpers.ts';

const PATH = 'src/widgets/Widget.php';
const LINK = 'https://github.com/ROWSHR/widgets/pull/7';
const CARD_ID = 'qa-7-drafts';
const BODY1 = 'Why not reuse the helper here?';
const BODY2 = 'This loop calls the service once per row.';

const finding = (n: number, id: string, line: number, body: string) => ({ label: `#${n} ${id}: ${body.slice(0, 20)}`, n, path: PATH, line, severity: 'low', context: 'The widget list screen loads slowly because of this code path today.', body });
const cardFields = () => ({ title: 'Widget comments', context: 'QA drafted two review comments on the widget list screen and none are posted yet.', question: 'Which comments should be posted on #7?', what_happens_after: 'Posted ones go to GitHub.', card_ref: LINK, group: 'widgets#7', priority: 'medium', raised_by: 'QA', options: [], created_at: '2026-11-27T10:00:00.000Z', updated_at: '2026-11-27T10:00:00.000Z' });
const rows = () => [
  { id: 'c1', severity: 'low', path: PATH, line: 10, context: 'The widget list screen loads slowly because of this code path today.', body: BODY1, status: 'pending' },
  { id: 'c2', severity: 'low', path: PATH, line: 40, context: 'The widget list screen loads slowly because of this code path today.', body: BODY2, status: 'pending' },
];
const refs = () => [{ label: '#1 c1', n: 1, review: 'c1' }, { label: '#2 c2', n: 2, review: 'c2' }];
const base = () => ({ updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] } });
const oneRecord = (): Record<string, any> => ({ ...base(), decisions: [], reviews: [{ repo: 'widgets', pr: 7, verdict: '2 low', comments: rows(), card: { id: CARD_ID, ...cardFields(), post_comments: refs() } }] });
const twoRecords = (): Record<string, any> => ({ ...base(), reviews: [{ repo: 'widgets', pr: 7, verdict: '2 low', comments: rows() }], decisions: [{ id: CARD_ID, ...cardFields(), post_comments: refs() }] });

function rig(board: Record<string, any>) {
  const dir = mkdtempSync(join(tmpdir(), 'ab-record-'));
  const dbPath = join(dir, 'board.db');
  const db0 = open(dbPath);
  db0.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board));
  db0.close();
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const ab = (args: string[], input?: unknown) => execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8', ...(input ? { input: JSON.stringify(input) } : {}) });
  const read = () => { const db = open(dbPath); const j = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json); db.close(); return j; };
  return { ab, read };
}
const open_ = (b: Record<string, any>) => splitBoard(hydrateRows(structuredClone(b))).openIds.has(CARD_ID);
const row = (b: any, id: string) => b.reviews[0].comments.find((c: any) => c.id === id);
const answer = (extra: Record<string, unknown>) => ({ event: 'review.answer', repo: 'widgets', pr: 7, action: 'post', answered_at: '2026-11-28T10:00:00.000Z', ...extra });

test('an answer on the Home card settles the Reviews-tab row; the one stored record has no card in decisions', () => {
  const { ab, read } = rig(oneRecord());
  assert.ok(open_(read()));
  ab(['ask', '-'], answer({ decision_id: CARD_ID, card_id: CARD_ID, finding: 1, comment_id: '1' }));
  let s = read();
  assert.deepEqual(row(s, 'c1').answered, { at: '2026-11-28T10:00:00.000Z', action: 'post' });
  assert.equal(s.decisions.length, 0);
  assert.equal(s.reviews.length, 1);
  assert.ok(open_(s), 'one finding is still open');
  ab(['ask', '-'], answer({ decision_id: CARD_ID, card_id: CARD_ID, finding: 2, comment_id: '2', action: 'skip' }));
  s = read();
  assert.equal(row(s, 'c2').answered.action, 'skip');
  assert.equal(open_(s), false, 'every comment answered: the card leaves his turn');
});

test('an answer on the Reviews tab removes the card from his turn', () => {
  const { ab, read } = rig(oneRecord());
  for (const id of ['c1', 'c2']) ab(['ask', '-'], answer({ comment_id: id }));
  const s = read();
  assert.equal(row(s, 'c1').answered.action, 'post');
  assert.equal(open_(s), false);
  const served = hydrateRows(structuredClone(s)).decisions.find((d: any) => d.id === CARD_ID);
  assert.deepEqual(served.post_comments.map((f: any) => f.answered?.action), ['post', 'post']);
});

test('a QA re-raise with a moved line updates the same record: no second card, no second row', () => {
  const { ab, read } = rig(oneRecord());
  const raise = (line: number) => ab(['raise', '-'], { id: CARD_ID, ...cardFields(), created_at: undefined, updated_at: undefined, post_comments: [finding(1, 'c1', line, BODY1), finding(2, 'c2', 40, BODY2)] });
  raise(14);
  let s = read();
  assert.equal(s.decisions.length, 0);
  assert.equal(s.reviews[0].comments.length, 2);
  assert.equal(row(s, 'c1').line, 14);
  assert.equal(s.reviews[0].card.id, CARD_ID);
  assert.deepEqual(s.reviews[0].card.post_comments.map((f: any) => f.review), ['c1', 'c2']);
  raise(20);
  s = read();
  assert.equal(s.reviews[0].comments.length, 2);
  assert.equal(row(s, 'c1').line, 20);
});

test('a card on a PR with no drafted review stays its own decision; a later review folds it in', () => {
  const b = { ...base(), reviews: [], decisions: [{ id: CARD_ID, ...cardFields(), post_comments: [finding(1, 'c1', 10, BODY1)] }] };
  const { ab, read } = rig(b);
  ab(['review-rows']);
  assert.equal(read().decisions.length, 1);
  ab(['reviews', '-'], [{ repo: 'widgets', pr: 7, verdict: '1 low', comments: rows().slice(0, 1) }]);
  const s = read();
  assert.equal(s.decisions.length, 0);
  assert.equal(s.reviews[0].card.id, CARD_ID);
  assert.equal(s.reviews[0].comments.length, 1);
});

test('migration moves two-record cards onto the review, keeps his answers, and is idempotent', () => {
  const b = twoRecords();
  b.reviews[0].comments[0].answered = { at: '2026-11-28T09:00:00.000Z', action: 'post' };
  b.reviews[0].comments[1].pending_bot = { at: '2026-11-28T09:30:00.000Z', note: 'still needed?' };
  b.decisions.push({ id: 'qa-9-drafts', ...cardFields(), group: 'pr:other/9', card_ref: 'https://github.com/acme/other/pull/9', post_comments: [finding(1, 'c1', 3, 'Inline only.')] });
  const { ab, read } = rig(b);
  const first = JSON.parse(ab(['review-rows']));
  assert.deepEqual([first.migrated, first.skipped, first.done], [1, 1, 0]);
  const s = read();
  assert.deepEqual(s.decisions.map((d: any) => d.id), ['qa-9-drafts']);
  assert.equal(s.reviews[0].card.id, CARD_ID);
  assert.equal(s.reviews[0].card.question, cardFields().question);
  assert.deepEqual(s.reviews[0].card.post_comments, refs());
  assert.deepEqual(row(s, 'c1').answered, { at: '2026-11-28T09:00:00.000Z', action: 'post' });
  assert.equal(row(s, 'c2').pending_bot.note, 'still needed?');
  assert.equal(row(s, 'c1').body, BODY1);
  const second = JSON.parse(ab(['review-rows']));
  assert.deepEqual([second.migrated, second.skipped, second.done], [0, 1, 1]);
  assert.deepEqual(read(), s, 'a second run changes nothing');
  const served = hydrateRows(structuredClone(s)).decisions.find((d: any) => d.id === CARD_ID);
  assert.equal(served.post_comments[0].answered.action, 'post');
  assert.equal(served.post_comments[1].body, BODY2);
});

test('two open QA cards on one PR fold into one: the older card keeps the PR and every comment, in any order (Eric t1320u)', () => {
  const extra = () => ({ id: 'qa-7-extra-video', ...cardFields(), created_at: '2026-11-27T11:00:00.000Z', question: 'Post the video comment?', post_comments: [{ label: '#1 c3: video', n: 1, review: 'c3' }] });
  for (const order of ['drafts-first', 'video-first']) {
    const drafts = { id: CARD_ID, ...cardFields(), post_comments: refs() };
    const comments = [...rows(), { id: 'c3', severity: 'low', path: PATH, line: 70, context: 'The video tab.', body: 'Is the video size checked?', status: 'pending' }];
    const b: Record<string, any> = { ...base(), reviews: [{ repo: 'widgets', pr: 7, verdict: '3 low', comments }], decisions: order === 'drafts-first' ? [drafts, extra()] : [extra(), drafts] };
    const shown = hydrateRows(structuredClone(b));
    const open = splitBoard(shown).openIds;
    assert.ok(open.has(CARD_ID), order);
    assert.equal(open.has('qa-7-extra-video'), false, order);
    const card = shown.decisions.find((d: any) => d.id === CARD_ID);
    assert.deepEqual(card.post_comments.map((f: any) => [f.n, f.review]), [[1, 'c1'], [2, 'c2'], [3, 'c3']], order);
    assert.equal(card.post_comments[2].body, 'Is the video size checked?');
    hydrateRows(b); // every read hydrates (ab, the server); the next write stores the fold
    migrateCards(b);
    assert.equal(b.reviews[0].card.id, CARD_ID, order);
    assert.deepEqual(b.reviews[0].card.post_comments.map((f: any) => f.review), ['c1', 'c2', 'c3'], order);
    assert.equal(b.decisions.filter((d: any) => d.id === 'qa-7-extra-video' && !d.superseded_by).length, 0, order);
    const again = structuredClone(b.reviews[0].card);
    migrateCards(b);
    assert.deepEqual(b.reviews[0].card, again, `${order}: idempotent`);
  }
});
