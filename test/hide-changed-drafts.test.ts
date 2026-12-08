import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { GhApiError } from '../src/gh.ts';
import { findingOnEricsTurn, hiddenFromEric } from '../src/card-lifecycle.ts';
import { declinedHit, hydrateRows } from '../src/review-rows.ts';
import { makeAutoPost, type GhRunner } from '../src/review-auto-post.ts';
import { hideChangedDrafts } from '../src/review-stale-drafts.ts';
import { runReviewPushWatch, type PushPayload } from '../src/review-push-watch.ts';
import { ACT_RETRY_MS, runRewakes } from '../src/rewake.ts';
import { allFindingsAnswered, needsYou, staleContext } from '../src/ui-modules.ts';
import { withSettled } from '../src/board-view.ts';
import { abEnv } from './helpers.ts';

// Synthetic fixtures only; gh and the QA webhook are mocks, every ab call runs on a temp board.
type Json = Record<string, any>;
const OLD = 'aaaaaaa1111111', NEW = 'bbbbbbb2222222';
const PATH = 'app/Http/Requests/PayBreakdownRequest.php';
const lines = (f: (i: number) => string) => Array.from({ length: 60 }, (_, i) => f(i)).join('\n');
const base = lines((i) => `    $value${i} = compute(${i}); // line ${i + 1}`);
const fixed = lines((i) => (i >= 19 && i <= 21 ? `    $fixed${i} = typedCollection(${i}); // changed` : `    $value${i} = compute(${i}); // line ${i + 1}`));
const BODY = 'What do you think about giving the new pay code collection a value type here?';
const BODY2 = 'What do you think about a guard clause before this second lookup?';
const T = '2026-12-03T12:00:00.000Z';

const row = (id: string, extra: Json = {}) => ({ id, severity: 'low', path: PATH, line: 20, body: BODY, status: 'pending', head: OLD, ...extra });
const board = (comments: Json[]): Json => ({
  updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] },
  reviews: [{ repo: 'rows-backend', pr: 1806, verdict: 'v', comments }],
  decisions: [{
    id: 'qa-1806-phpstan-codes', title: 'Review comments', group: '#1806', sha: OLD, card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1806', created_at: T,
    question: 'Which comments should be posted?', options: [], post_comments: comments.map((c, i) => ({ label: `#${i + 1} ${c.id}`, n: i + 1, review: c.id })),
  }],
});

function setup(comments: Json[]) {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'hide-')), 'board.db');
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board(comments)));
  const childEnv = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const runAb = async (args: string[]) => ({ code: spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: childEnv, encoding: 'utf8' }).status });
  const ab = (args: string[], input?: unknown) => {
    const r = spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: childEnv, encoding: 'utf8', ...(input ? { input: JSON.stringify(input) } : {}) });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const stored = (): Json => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const rowOf = (id: string) => stored().reviews[0].comments.find((c: Json) => c.id === id);
  const hydrated = () => hydrateRows(stored());
  const cardOf = () => withSettled(hydrated()).find((d) => d.id === 'qa-1806-phpstan-codes')!;
  const onHome = () => (needsYou(withSettled(hydrated()), {}, staleContext(hydrated())) as Json[]).some((d) => d.id === 'qa-1806-phpstan-codes' && !d.settled && !allFindingsAnswered(d, []));
  const finding = (id: string) => cardOf().post_comments.find((f: Json) => f.review === id);
  return { db, dbPath, runAb, ab, stored, rowOf, onHome, cardOf, finding };
}
// File text per commit; null = 404.
const files = (at: { [sha: string]: string | null }): GhRunner => async (args) => {
  const ref = /\?ref=([^&]+)/.exec(args[args.length - 1])?.[1] ?? '';
  if (!(ref in at)) throw new Error(`unexpected gh ${args.join(' ')}`);
  if (at[ref] === null) throw new GhApiError('HTTP 404', 404);
  return at[ref]!;
};

test('new head, same code: the comment stays visible and postable', async () => {
  const e = setup([row('c1')]);
  assert.deepEqual(await hideChangedDrafts({ db: e.db, runAb: e.runAb, gh: files({ [OLD]: base, [NEW]: base }) }, 'rows-backend', 1806, NEW), []);
  assert.equal(e.rowOf('c1').code_changed, undefined);
  assert.equal(findingOnEricsTurn(e.rowOf('c1')), true);
  assert.equal(e.onHome(), true);
});

test('changed code or a missing file hides the comment (row kept, not skipped) and the card leaves Home', async () => {
  for (const at of [{ [OLD]: base, [NEW]: fixed }, { [OLD]: base, [NEW]: null }]) {
    const e = setup([row('c1')]);
    assert.deepEqual(await hideChangedDrafts({ db: e.db, runAb: e.runAb, gh: files(at) }, 'rows-backend', 1806, NEW), ['c1']);
    const r = e.rowOf('c1');
    assert.equal(r.status, 'pending');
    assert.equal(r.body, BODY);
    assert.equal(r.code_changed.head, NEW);
    assert.equal(hiddenFromEric(r), true);
    assert.equal(findingOnEricsTurn(r), false);
    assert.equal(e.cardOf().settled, true);
    assert.equal(e.onHome(), false);
  }
});

test('two findings on one card: only the changed one hides, the other keeps Post and the card stays', async () => {
  const e = setup([row('c1'), row('c2', { body: BODY2, line: 50 })]);
  assert.deepEqual(await hideChangedDrafts({ db: e.db, runAb: e.runAb, gh: files({ [OLD]: base, [NEW]: fixed }) }, 'rows-backend', 1806, NEW), ['c1']);
  assert.equal(findingOnEricsTurn(e.finding('c1')), false);
  assert.equal(findingOnEricsTurn(e.finding('c2')), true);
  assert.equal(e.cardOf().settled, undefined);
  assert.equal(e.onHome(), true);
});

test('QA re-raises at the new head and lines: shown again, hide cleared, the old failed post does not stick', () => {
  const e = setup([row('c1', { answered: { at: T, action: 'post' }, auto_post: { state: 'failed', at: T, for: T, reason: 'anchor_changed' } })]);
  assert.equal(e.ab(['review-status', 'rows-backend#1806', 'c1', '--code-changed', NEW]).code, 0);
  assert.equal(hiddenFromEric(e.rowOf('c1')), true);
  assert.equal(e.ab(['review-status', 'rows-backend#1806', 'c1', '--line', '21', '--head', NEW]).code, 0);
  const r = e.rowOf('c1');
  assert.deepEqual([r.line, r.head, r.code_changed, r.answered, r.auto_post], [21, NEW, undefined, undefined, undefined]);
  assert.equal(e.onHome(), true);
  assert.equal(findingOnEricsTurn(e.finding('c1')), true);
});

test('ab reviews re-send: stays hidden when nothing was rechecked, shows again at a newer head', () => {
  const e = setup([row('c1')]);
  e.ab(['review-status', 'rows-backend#1806', 'c1', '--code-changed', NEW]);
  const send = (extra: Json) => e.ab(['reviews', '-'], [{ repo: 'rows-backend', pr: 1806, verdict: 'v', comments: [{ id: 'c1', severity: 'low', path: PATH, line: 20, context: 'Why.', body: BODY, status: 'pending', ...extra }] }]);
  assert.equal(send({}).code, 0);
  assert.equal(hiddenFromEric(e.rowOf('c1')), true);
  assert.equal(send({ head: NEW, line: 22 }).code, 0);
  assert.equal(e.rowOf('c1').code_changed, undefined);
  assert.equal(e.rowOf('c1').line, 22);
});

test('review-status --head alone also shows the comment again', () => {
  const e = setup([row('c1')]);
  assert.equal(e.ab(['review-status', 'rows-backend#1806', 'c1', '--code-changed', NEW]).code, 0);
  assert.equal(e.ab(['review-status', 'rows-backend#1806', 'c1', '--head', NEW]).code, 0);
  assert.equal(e.rowOf('c1').head, NEW);
  assert.equal(e.rowOf('c1').code_changed, undefined);
  assert.equal(e.onHome(), true);
});

test('QA marks it addressed: skipped with a note, by QA, never declined by Eric, no card', () => {
  const e = setup([row('c1')]);
  assert.equal(e.ab(['review-status', 'rows-backend#1806', 'c1', '--code-changed', NEW]).code, 0);
  assert.equal(e.ab(['review-status', 'rows-backend#1806', 'c1', 'addressed']).code, 2, 'needs a note');
  const r0 = e.ab(['review-status', 'rows-backend#1806', 'c1', 'addressed', '--note', `fixed at ${NEW}`]);
  assert.equal(r0.code, 0, r0.err);
  const r = e.rowOf('c1');
  assert.equal(r.status, 'skipped');
  assert.equal(r.note, `fixed at ${NEW}`);
  assert.equal(r.addressed.by, 'QA');
  assert.equal(r.declined, undefined);
  assert.equal(r.code_changed, undefined);
  assert.equal(declinedHit(e.stored().reviews[0].comments, { id: 'c9', path: PATH, line: 20, body: BODY }), undefined);
  assert.equal(e.onHome(), false);
});

test('a failed post with anchor_changed hides the comment at once (no Retry) and keeps it on the record', async () => {
  const answeredAt = T;
  const e = setup([row('c1', { answered: { at: answeredAt, action: 'post' } })]);
  const woke: Json[] = [];
  const gh: GhRunner = async (args) => {
    if (args[0] === 'pr') return `${NEW}\n`;
    if (args.includes('Accept: application/vnd.github.raw')) return files({ [OLD]: base, [NEW]: fixed })(args);
    if (args[0] === 'api' && args[1] === 'user') return 'eric\n';
    if (args.includes('--paginate')) return '[[]]';
    throw new Error(`no write expected: ${args.join(' ')}`);
  };
  const ap = makeAutoPost({ db: e.db, runAb: e.runAb, gh, wake: async (p) => void woke.push(p), telemetry: () => {} });
  ap.handle({ event: 'review.answer', repo: 'rows-backend', pr: 1806, comment_id: 'c1', action: 'post', answered_at: answeredAt });
  await ap.idle();
  const r = e.rowOf('c1');
  assert.equal(r.auto_post.reason, 'anchor_changed');
  assert.equal(r.code_changed.head, NEW);
  assert.equal(r.status, 'pending');
  assert.equal(findingOnEricsTurn(r), false);
  assert.equal(e.onHome(), false);
  assert.equal(woke.length, 1, 'QA is woken with the failed post, as before');
});

test('anchor_changed also hides the PR\'s other open comments under changed code and names them to QA, with no board-failure report', async () => {
  const answeredAt = T;
  const e = setup([row('c1', { answered: { at: answeredAt, action: 'post' } }), row('c2')]);
  const woke: Json[] = [];
  const gh: GhRunner = async (args) => {
    if (args[0] === 'pr') return `${NEW}\n`;
    if (args.includes('Accept: application/vnd.github.raw')) return files({ [OLD]: base, [NEW]: fixed })(args);
    if (args[0] === 'api' && args[1] === 'user') return 'eric\n';
    if (args.includes('--paginate')) return '[[]]';
    throw new Error(`no write expected: ${args.join(' ')}`);
  };
  const hide = (repo: string, pr: number, sha: string) => hideChangedDrafts({ db: e.db, runAb: e.runAb, gh: files({ [OLD]: base, [NEW]: fixed }) }, repo, pr, sha);
  const ap = makeAutoPost({ db: e.db, runAb: e.runAb, gh, wake: async (p) => void woke.push(p), telemetry: () => {}, hide });
  ap.handle({ event: 'review.answer', repo: 'rows-backend', pr: 1806, comment_id: 'c1', action: 'post', answered_at: answeredAt });
  await ap.idle();
  assert.equal(e.rowOf('c2').code_changed.head, NEW);
  assert.equal(findingOnEricsTurn(e.rowOf('c2')), false);
  assert.equal(woke.length, 1);
  assert.deepEqual(woke[0].hidden_comments, ['c2']);
});

test('review-push wake: a teammate PR with an open draft (not in the searches) is looked up, hidden comments are named, and QA is woken', async () => {
  const e = setup([row('c1')]);
  const sent: PushPayload[] = [];
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'pr' && args[1] === 'list') return '[]';
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 1806, url: 'https://github.com/ROWSHR/rows-backend/pull/1806', title: 'PR 1806', headRefOid: NEW, baseRefName: 'main', author: { login: 'abucurows' }, state: 'OPEN' });
    if (args[1]?.includes('/reviews')) return '';
    if (args[1]?.includes('/compare/')) return JSON.stringify({ total_commits: 1, commits: [{ sha: 'x1', parents: [{}], commit: { message: 'fix' } }] });
    if (args[1]?.includes('/commits')) return 'x1';
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const cfg = loadReviewPushConfig({});
  const hide = (repo: string, pr: number, sha: string) => hideChangedDrafts({ db: e.db, runAb: e.runAb, gh: files({ [OLD]: base, [NEW]: fixed }) }, repo, pr, sha);
  const NOW = new Date('2026-12-03T15:00:00.000Z');
  const r = await runReviewPushWatch(e.db, { gh, send: async (p) => (sent.push(p), true), now: () => NOW, config: cfg, hide });
  assert.equal(r.delivered, true);
  assert.ok(calls.some((c) => c[1] === 'view' && c[2] === '1806'));
  assert.deepEqual(sent[0].prs.map((p) => [p.number, p.hidden_comments]), [[1806, ['c1']]]);
  assert.match(sent[0].instruction, /addressed/);
  assert.equal(e.rowOf('c1').status, 'pending'); // hidden, not lost

  // QA does nothing: the target is still there, re-woken, then the stuck card. The board's own hide write does not count as QA acting.
  const sends: any[] = [];
  e.db.prepare("INSERT OR REPLACE INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run('2026-12-03T00:00:00.000Z');
  const at = NOW.getTime();
  await runRewakes(e.db, new Date(at + ACT_RETRY_MS + 60_000), async (p) => (sends.push(p), true));
  assert.equal(sends.length, 1, 'reminder 1 is sent');
  // QA acts on some other comment of the PR while c1 is still hidden: the target is not closed.
  e.db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ at: new Date(at + ACT_RETRY_MS + 90_000).toISOString(), op: 'review-status', pr: 'rows-backend#1806', comment: 'c9' }));
  await runRewakes(e.db, new Date(at + 2 * ACT_RETRY_MS + 120_000), async (p) => (sends.push(p), true));
  assert.equal(sends.length, 2, 'still re-woken while a hidden comment is left');
  assert.equal(e.db.prepare("SELECT state FROM wake_targets").all().map((t: any) => t.state).join(), 'waiting');
});
