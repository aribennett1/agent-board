// GB-332 follow-up (Grok Bot, Dec 29 2026): QA's review-comment cards fall under Eric's dev-only rule (card qa-pr-2511-ready-9a3d50d: "I don't want to be
// notified to review any PRS that are not pointing at Dev"). For a teammate PR whose current base is not dev they are held off Home, never closed;
// once it targets dev the same card shows once. src/base-gate.ts markBaseGated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { markBaseGated, recordReviewBase, reviewCardBaseHold, reviewPrBase } from '../src/base-gate.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { runReviewPushWatch } from '../src/review-push-watch.ts';
import { ericsTurn, splitBoard } from '../src/board-view.ts';
import { sqlBoardIO } from '../src/raise-core.ts';
import { cardPr, rowVisibility, rowVisibilityLabel } from '../src/review-rows.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { cardStale, needsYou, staleContext } from '../src/ui-modules.ts';
import { abEnv } from './helpers.ts';

type Json = Record<string, any>;
type Db = ReturnType<typeof open>;
const N = 2511;
const URL_ = `https://github.com/ROWSHR/rows-backend/pull/${N}`;
const STACK = 'alexg/rows-4232-salaried-standard-hours';
const BODY = 'What do you think about confirming the hours before approval here?';

const feedOf = (rows: Json[]) => JSON.stringify({ others: rows.filter((p) => p.author !== 'aribennett1'), mine: rows.filter((p) => p.author === 'aribennett1') });
function setFeed(db: Db, rows: Json[]) {
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'now') ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(feedOf(rows));
}
const teammate = (base: string, n = N) => ({ repo: 'rows-backend', number: n, base, author: 'alexmglover' });
const finding = (n: number, extra: Json = {}): Json => ({ n, label: `#${n} c${n}`, path: 'app/Timecards.php', line: 10 + n, severity: 'medium', context: 'Story for Eric.', body: `${BODY} (${n})`, status: 'pending', ...extra });
const draftCard = (id: string, extra: Json = {}, n = N): Json => ({
  id, raised_by: 'QA', title: 'Review comments: confirm hours', question: `Which #${n} review comments should be posted inline on GitHub?`,
  what_happens_after: 'Each comment you mark Post is posted once, inline on the PR.', options: [], priority: 'medium', group: `#${n}`,
  card_ref: `https://github.com/ROWSHR/rows-backend/pull/${n}`, created_at: '2026-12-29T15:00:00.000Z', post_comments: [finding(1), finding(2)], ...extra,
});
function boardDb(decisions: Json[], reviews: Json[] = []): Db {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions, reviews, asks: [], details: {}, stamps: {}, heads: {} }));
  return db;
}
const storedJson = (db: Db) => (db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json;
/** The board the way ab and the notice gate read it: hydrated, then the read-time base mark. */
const read = (db: Db): Json => { const l = sqlBoardIO(db).load(); assert.ok('b' in l); return markBaseGated(l.b, db); };
/** One board write the way every writer does it (load hydrated, change, save), with the read-time mark applied first like ab's load. */
const write = (db: Db, change: (b: Json) => void = () => {}) => { const io = sqlBoardIO(db); const b = read(db); change(b); io.save(b); };
const homeIds =(b: Json) => [...splitBoard(b).openIds].sort();
const qaCardsOf = (b: Json, n = N) => (b.decisions as Json[]).filter((d) => d.raised_by === 'QA' && cardPr(d)?.pr === n && !d.superseded_by);

test('an existing unanswered draft card on a non-dev teammate PR is held silently: off Home, findings and drafts kept, nothing stored', () => {
  const db = boardDb([draftCard(`qa-pr-${N}-drafts-abc1234`)]);
  setFeed(db, [teammate(STACK)]);
  const before = storedJson(db);
  const b = read(db);
  assert.deepEqual(b.base_gated, { [`qa-pr-${N}-drafts-abc1234`]: STACK });
  assert.deepEqual(homeIds(b), []);
  const d = b.decisions[0];
  const t = ericsTurn(d, b);
  assert.equal(t.open, false);
  assert.ok(!t.open && t.held, 'held, still open work');
  assert.match(!t.open ? t.why : '', new RegExp(`^base_not_dev: the PR targets ${STACK}, not dev`));
  // Home in the browser hides it by the same mark.
  assert.equal(cardStale(d, staleContext(b)).stale, true);
  assert.deepEqual(needsYou(b.decisions, {}, staleContext(b)), []);
  // Nothing answered, posted or dropped: the stored board is untouched by the read.
  assert.equal(storedJson(db), before);
  assert.equal(d.answer, undefined);
  assert.deepEqual(d.post_comments.map((f: Json) => [f.n, f.status, f.body]), [[1, 'pending', `${BODY} (1)`], [2, 'pending', `${BODY} (2)`]]);
  // A write keeps the card and its findings but never stores the mark.
  write(db, (x) => { x.base_gated = { foo: 'bar' }; });
  const after = JSON.parse(storedJson(db));
  assert.equal(after.base_gated, undefined);
  assert.equal(after.decisions[0].post_comments.length, 2);
});

test('the UI board (boardFeed) and its In flight table leave the held card out; review rows say held, not with the bot', () => {
  const reviews = [{ repo: 'rows-backend', pr: N, verdict: 'Two findings.', comments: [
    { id: 'c1', severity: 'medium', path: 'app/Timecards.php', line: 11, context: 'Story.', body: BODY, status: 'pending' }] }];
  const db = boardDb([], reviews);
  setFeed(db, [teammate(STACK)]);
  const f = boardFeed(db);
  assert.deepEqual(f.base_gated, { [`qa-${N}-drafts`]: STACK }, 'the derived card is held');
  assert.deepEqual(needsYou(f.decisions, {}, staleContext(f)), []);
  assert.equal((f.task_table as Json[]).some((r) => String(r.label ?? '').includes(`qa-${N}-drafts`) || r.state === 'you'), false);
  const b = read(db);
  const v = rowVisibility(b, b.reviews[0], b.reviews[0].comments[0]);
  assert.equal(v.state, 'held');
  assert.match(rowVisibilityLabel(v), new RegExp(`^held, NOT visible to Eric on qa-${N}-drafts \\(base_not_dev: the PR targets ${STACK}`));
});

test('derived cards: a held card is reused, never duplicated, and a retarget to dev shows the same card once', () => {
  const reviews = [{ repo: 'rows-backend', pr: N, verdict: 'Findings.', comments: [
    { id: 'c1', severity: 'medium', path: 'app/Timecards.php', line: 11, context: 'Story.', body: BODY, status: 'pending' }] }];
  const db = boardDb([], reviews);
  setFeed(db, [teammate(STACK)]);
  // A write folds the derived card in; QA then adds a second finding while the PR is still not into dev.
  write(db);
  write(db, (x) => { x.reviews[0].comments.push({ id: 'c2', severity: 'low', path: 'app/Timecards.php', line: 40, context: 'Story 2.', body: 'Second.', status: 'pending' }); });
  let b = read(db);
  assert.deepEqual(qaCardsOf(b).map((d) => d.id), [`qa-${N}-drafts`]);
  assert.deepEqual(qaCardsOf(b)[0].post_comments.map((f: Json) => f.review), ['c1', 'c2']);
  assert.deepEqual(homeIds(b), []);
  // Retargeted to dev: the next view shows that one card with both drafts; a second view and a write add nothing.
  setFeed(db, [teammate('dev')]);
  b = read(db);
  assert.equal(b.base_gated, undefined);
  assert.deepEqual(homeIds(b), [`qa-${N}-drafts`]);
  write(db);
  b = read(db);
  assert.deepEqual(qaCardsOf(b).map((d) => d.id), [`qa-${N}-drafts`]);
  assert.deepEqual(homeIds(b), [`qa-${N}-drafts`]);
});

test("the base review-push-watch recorded wins over a stale feed (Eric no longer requested); dev bases and Eric's own PRs are never held", () => {
  const db = boardDb([draftCard(`qa-pr-${N}-drafts`), draftCard('qa-pr-2600-drafts', {}, 2600), draftCard('qa-pr-2700-drafts', {}, 2700)]);
  setFeed(db, [teammate('dev', 2600), { repo: 'rows-backend', number: 2700, base: 'ericb/stack', author: 'aribennett1' }]); // #2511 not in the feed
  assert.equal(read(db).base_gated, undefined, 'unknown base: never held');
  recordReviewBase(db, 'rows-backend', N, STACK, 'alexmglover');
  let b = read(db);
  assert.deepEqual(b.base_gated, { [`qa-pr-${N}-drafts`]: STACK });
  assert.deepEqual(homeIds(b), ['qa-pr-2600-drafts', 'qa-pr-2700-drafts']);
  recordReviewBase(db, 'rows-backend', N, 'dev', 'alexmglover');
  b = read(db);
  assert.equal(b.base_gated, undefined);
  assert.deepEqual(homeIds(b), [`qa-pr-${N}-drafts`, 'qa-pr-2600-drafts', 'qa-pr-2700-drafts']);
  // Eric's own PR recorded by the watcher on a non-dev base is still his: not held.
  recordReviewBase(db, 'rows-backend', 2700, 'ericb/stack', 'aribennett1');
  assert.equal(reviewCardBaseHold(db, draftCard('qa-pr-2700-drafts', {}, 2700)), null);
  // Not a review-comment card: a ready card or another bot's card is not this gate's business.
  assert.equal(reviewCardBaseHold(db, { ...draftCard('engineer-2511-x'), raised_by: 'Engineer' }), null);
});

test('review-push-watch records the base of a drafted teammate PR Eric is no longer requested on, so its draft card is held; a dry run records nothing', async () => {
  const reviews = [{ repo: 'rows-backend', pr: N, verdict: 'v', comments: [{ id: 'c1', severity: 'medium', path: 'app/Timecards.php', line: 11, context: 'Story.', body: BODY, status: 'pending', head: 'a1' }] }];
  const view = (base: string) => async (args: string[]) => {
    if (args[1] === 'list') return '[]'; // not in review-requested / reviewed-by: only the open draft brings it in
    if (args[1] === 'view') return JSON.stringify({ number: N, url: URL_, title: 'PR', headRefOid: 'a1', baseRefName: base, author: { login: 'alexmglover' }, state: 'OPEN' });
    return '';
  };
  const opts = { send: async () => true, now: () => new Date('2026-11-26T10:00:00.000Z'), config: loadReviewPushConfig({}), lastQaCall: null };
  const dry = boardDb([], reviews);
  await runReviewPushWatch(dry, { ...opts, gh: view(STACK), dryRun: true });
  assert.equal(reviewPrBase(dry, 'rows-backend', N), null);
  const db = boardDb([], reviews);
  await runReviewPushWatch(db, { ...opts, gh: view(STACK) });
  assert.deepEqual(reviewPrBase(db, 'rows-backend', N), { base: STACK, teammate: true });
  assert.deepEqual(read(db).base_gated, { [`qa-${N}-drafts`]: STACK });
  await runReviewPushWatch(db, { ...opts, gh: view('dev') });
  assert.equal(read(db).base_gated, undefined);
  assert.deepEqual(homeIds(read(db)), [`qa-${N}-drafts`]);
});

test('answered, settled and superseded draft cards stay closed with their own reason, held base or not, and are never re-shown on retarget', () => {
  const answered = draftCard(`qa-pr-${N}-drafts`, { answer: { answer: 'custom', answer_label: 'Not now', answered_by: 'app', answered_at: '2026-12-29T15:10:00.000Z' } });
  const settled = draftCard('qa-pr-1963-folded-migration', { post_comments: [finding(1, { status: 'posted' }), finding(2, { status: 'skipped' })] }, 1963);
  const superseded = draftCard('qa-pr-2600-drafts', { superseded_by: 'qa-pr-2600-drafts-2' }, 2600);
  const db = boardDb([answered, settled, superseded]);
  for (const base of [STACK, 'dev']) {
    setFeed(db, [teammate(base), teammate(base, 1963), teammate(base, 2600)]);
    const before = storedJson(db);
    const b = read(db);
    assert.equal(b.base_gated, undefined, base);
    assert.deepEqual(homeIds(b), [], base);
    assert.deepEqual(ericsTurn(b.decisions.find((d: Json) => d.id === `qa-pr-${N}-drafts`), b), { open: false, held: false, why: 'answered' }, base);
    assert.equal(ericsTurn(b.decisions.find((d: Json) => d.id === 'qa-pr-1963-folded-migration'), b).open, false, base);
    assert.equal(storedJson(db), before);
  }
});

// ---- ab raise / --check / ab reviews ------------------------------------------------------------------------------------------------------

function cli(feed: Json[]) {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-base-gate-drafts-')), 'board.db');
  const db = open(dbPath);
  setFeed(db, feed);
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '', AGENT_BOT: 'QA' };
  const run = (input: unknown, ...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8', input: typeof input === 'string' ? input : JSON.stringify(input) });
  return { db, run, setFeed: (rows: Json[]) => setFeed(db, rows) };
}
const RAISE = (id: string, n = N): Json => {
  const { created_at: _c, raised_by: _r, ...rest } = draftCard(id, { context: `QA drafted two comments on [#${n}](https://github.com/ROWSHR/rows-backend/pull/${n}) about confirming hours.` }, n);
  return rest;
};

test('ab raise --check says held, ab raise saves the draft card held (no POSTED line), and a retarget shows it once', () => {
  const e = cli([teammate(STACK)]);
  const chk = e.run(RAISE(`qa-pr-${N}-drafts`), 'raise', '-', '--bot', 'QA', '--check');
  assert.equal(chk.status, 0, chk.stderr);
  const c = JSON.parse(chk.stdout);
  assert.equal(c.held, true);
  assert.match(c.reason, new RegExp(`^base_not_dev: the PR targets ${STACK}, not dev`));
  const r = e.run(RAISE(`qa-pr-${N}-drafts`), 'raise', '-', '--bot', 'QA');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.held, true);
  assert.equal(out.posted, undefined);
  assert.doesNotMatch(r.stderr, /POSTED/);
  assert.match(r.stderr, /held off Eric's Home: base_not_dev.*Do NOT tell Eric/);
  let b = read(e.db);
  assert.deepEqual(b.base_gated, { [`qa-pr-${N}-drafts`]: STACK });
  assert.equal(b.decisions[0].post_comments.length, 2);
  e.setFeed([teammate('dev')]);
  b = read(e.db);
  assert.deepEqual(homeIds(b), [`qa-pr-${N}-drafts`]);
  assert.equal(qaCardsOf(b).length, 1);
});

test('ab raise on a dev base and on Eric\'s own PR posts as before', () => {
  const e = cli([teammate('dev', 2600), { repo: 'rows-backend', number: 2700, base: 'ericb/stack', author: 'aribennett1' }]);
  for (const n of [2600, 2700]) {
    const r = e.run(RAISE(`qa-pr-${n}-drafts`, n), 'raise', '-', '--bot', 'QA');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).held, undefined, String(n));
  }
  assert.deepEqual(homeIds(read(e.db)), ['qa-pr-2600-drafts', 'qa-pr-2700-drafts']);
});

test('ab reviews saves the drafts for a non-dev teammate PR and names the held card; the card shows once on retarget', () => {
  const e = cli([teammate(STACK)]);
  const input = JSON.stringify([{ repo: 'rows-backend', pr: N, verdict: 'One finding.', comments: [{ id: 'c1', severity: 'medium', path: 'app/Timecards.php', line: 11, context: 'Story for Eric.', body: BODY, status: 'pending' }] }]);
  const r = e.run('', 'reviews', input, '--no-gh');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).held_base_not_dev, [`qa-${N}-drafts`]);
  let b = read(e.db);
  assert.equal(b.reviews[0].comments[0].body, BODY);
  assert.deepEqual(homeIds(b), []);
  e.setFeed([teammate('dev')]);
  b = read(e.db);
  assert.deepEqual(homeIds(b), [`qa-${N}-drafts`]);
  const again = e.run('', 'reviews', input, '--no-gh');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).held_base_not_dev, undefined);
  assert.deepEqual(qaCardsOf(read(e.db)).map((d) => d.id), [`qa-${N}-drafts`]);
});
