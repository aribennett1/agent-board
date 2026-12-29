import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { reconcileThreads } from '../src/thread-reconcile.ts';
import { firstFindingCard } from '../src/pr-comment-card.ts';
import { isHomeQuestion } from '../src/card-lifecycle.ts';
import { lintRaise } from '../src/raise-core.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { getWork, reconcilePrWork, SUPERSEDED_CANCEL, SUPERSEDED_CANCEL_WAIT, workReport, type PrWorkDeps } from '../src/work-ledger.ts';
import { failedAtHead, _resetCiPatterns } from '../src/ci-checks.ts';

// GB-327 (Dec 28 2026): unresolved review threads with no open card, and a red rollup on a superseded cancelled check with no ledger item.
// The shapes below are the live ones: Cally (zedatrix) on rows-backend#2361 and #2743, Bugbot's repeat on #2446, Flaky Test Check (Run 7) on #2650.
type Json = Record<string, any>;
type Db = ReturnType<typeof open>;

const NOW = new Date('2026-12-28T15:00:00.000Z');
const IGNORE = new Set(['aribennett1']);
const prUrl = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;
const cUrl = (n: number, id: string) => `${prUrl(n)}#discussion_r${id}`;
const ref = (n: number) => ({ repo: 'rows-backend', number: n, link: prUrl(n) });

const comment = (n: number, id: string, login: string, createdAt: string, body = 'This needs a null guard before the lookup') => ({ author: { login }, body, url: cUrl(n, id), createdAt });
const thread = (comments: Json[], o: Json = {}) => ({ isResolved: false, isOutdated: false, path: 'app/Services/PayrollService.php', line: 42, ...o, comments: { nodes: comments } });
const prOf = (threads: Json[]) => ({ reviewThreads: { nodes: threads } });

const board = (db: Db): Json[] => { const r = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json | undefined; return r ? JSON.parse(r.json).decisions ?? [] : []; };
const card = (db: Db, id: string): Json => { const d = board(db).find((x) => x.id === id); assert.ok(d, `card ${id} is on the board`); return d; };
const putBoard = (db: Db, decisions: Json[]) => db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at")
  .run(JSON.stringify({ decisions }), new Date().toISOString() + Math.random());
/** The pr_watch_seen row pr-watch stored when it woke Engineer about the comment (sent long before this pass). */
const seen = (db: Db, n: number, id: string, author: string, o: { sentAt?: string | null; detail?: Json } = {}) =>
  db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, 'review_comment', ?, ?, ?, 'x', '2026-12-20T00:00:00.000Z', ?, 'sent', ?)")
    .run(`rows-backend#${n}`, cUrl(n, id), author, cUrl(n, id), o.sentAt === undefined ? '2026-12-26T18:00:00.000Z' : o.sentAt, JSON.stringify({ body: true, ...(o.detail ?? {}) }));
/** Engineer's handling placeholder, as ensurePlaceholder writes it. */
const placeholder = (n: number, id: string, o: Json = {}): Json => ({ id: `engineer-prc-${n}-${id}`, kind: 'statement', raised_by: 'Engineer', group: `rows-backend#${n}`, card_ref: prUrl(n),
  title: `New comment from zedatrix on #${n}`, context: `zedatrix wrote:\n\n"x"\n\n[the comment on GitHub](${cUrl(n, id)})`, question: `Engineer is handling a new note on #${n}. Nothing is needed from you yet.`, ...o });

test('#2361: an unanswered statement placeholder for an unresolved Cally thread is reopened as an open Home card, once; the console names it', () => {
  const db = open(':memory:');
  seen(db, 2361, '5057487185', 'zedatrix');
  putBoard(db, [placeholder(2361, '5057487185')]);
  const data = prOf([thread([comment(2361, '5057487185', 'zedatrix', '2026-12-20T16:00:00Z')])]);
  const lines: string[] = [];
  const r = reconcileThreads(db, ref(2361), data, NOW, IGNORE, { log: (l) => lines.push(l) });
  assert.deepEqual(r, [{ thread: '5057487185', action: 'reopened', card: 'engineer-prc-2361-5057487185' }]);
  assert.deepEqual(lines, ['pr-watch: thread reconcile rows-backend#2361 thread 5057487185: reopened engineer-prc-2361-5057487185']);
  const d = card(db, 'engineer-prc-2361-5057487185');
  assert.equal(d.kind, undefined, 'no longer a statement');
  assert.ok(isHomeQuestion(d));
  assert.equal(d.group, 'rows-backend#2361');
  assert.match(d.context, /still unresolved on GitHub/);
  assert.match(d.context, /^> This needs a null guard/m, 'the reviewer comment is quoted');
  assert.deepEqual(d.options.map((o: Json) => o.id), ['fix', 'explain', 'leave']);
  assert.equal(lintRaise(JSON.parse(JSON.stringify(d)), 'raise'), null, 'the reopened card passes ab raise as it is stored');
  const before = JSON.stringify(board(db));
  assert.deepEqual(reconcileThreads(db, ref(2361), data, NOW, IGNORE, { log: (l) => lines.push(l) }), [], 'second pass: nothing');
  assert.equal(JSON.stringify(board(db)), before);
  assert.equal(lines.length, 1);
});

test('#2361 5056998767: a card Eric answered is not reopened while no reviewer comment is newer than his answer; a newer one brings the thread back under -2', () => {
  const db = open(':memory:');
  seen(db, 2361, '5056998767', 'zedatrix');
  const answered = placeholder(2361, '5056998767', { kind: undefined, question: 'Fix the guard?', options: [{ id: 'fix', label: 'Fix it' }], answer: { answer: 'fix', answer_label: 'Fix it', answered_by: 'app', answered_at: '2026-12-27T14:00:00.000Z' } });
  putBoard(db, [answered]);
  const first = comment(2361, '5056998767', 'zedatrix', '2026-12-20T16:00:00Z');
  assert.deepEqual(reconcileThreads(db, ref(2361), prOf([thread([first])]), NOW, IGNORE, { log: () => {} }), []);
  assert.deepEqual(card(db, 'engineer-prc-2361-5056998767').answer.answer, 'fix', 'his answer stands');
  // Archived after his answer: still covered.
  db.prepare('INSERT INTO archive_cards (card_id, json, answered_at, archived_at) VALUES (?, ?, ?, ?)').run(answered.id, JSON.stringify(answered), answered.answer.answered_at, '2026-12-28T00:00:00Z');
  putBoard(db, []);
  assert.deepEqual(reconcileThreads(db, ref(2361), prOf([thread([first])]), NOW, IGNORE, { log: () => {} }), []);
  // Cally writes again after his answer.
  seen(db, 2361, '5099000001', 'zedatrix');
  const again = prOf([thread([first, comment(2361, '5099000001', 'zedatrix', '2026-12-27T20:00:00Z', 'Still crashes on an empty payload')])]);
  assert.deepEqual(reconcileThreads(db, ref(2361), again, NOW, IGNORE, { log: () => {} }), [{ thread: '5056998767', action: 'created', card: 'engineer-prc-2361-5056998767-2' }]);
});

test('any open Home card naming any comment of the thread covers it, whatever its id (a card Engineer raised later)', () => {
  const db = open(':memory:');
  seen(db, 2361, '5057487197', 'zedatrix');
  seen(db, 2361, '5064448221', 'zedatrix');
  // Thread 5057487197: Eric's account answered, then Cally's last comment 5064448221.
  const data = prOf([thread([comment(2361, '5057487197', 'zedatrix', '2026-12-20T16:00:00Z'), comment(2361, '5057487198', 'aribennett1', '2026-12-21T16:00:00Z'), comment(2361, '5064448221', 'zedatrix', '2026-12-22T16:00:00Z')])]);
  putBoard(db, [placeholder(2361, '5057487197'), { id: 'engineer-pr-2361-null-guard', raised_by: 'Engineer', group: 'rows-backend#2361', title: 'Null guard', question: 'Fix the guard?', context: `See ${cUrl(2361, '5064448221')}`, options: [{ id: 'fix', label: 'Fix' }] }]);
  assert.deepEqual(reconcileThreads(db, ref(2361), data, NOW, IGNORE, { log: () => {} }), []);
  assert.equal(card(db, 'engineer-prc-2361-5057487197').kind, 'statement', 'the placeholder stays as it was');
  // Once that card is settled, the thread's own placeholder (the root's) is reopened.
  putBoard(db, [placeholder(2361, '5057487197'), { ...board(db)[1], superseded_by: 'x' }]);
  assert.deepEqual(reconcileThreads(db, ref(2361), data, NOW, IGNORE, { log: () => {} }).map((x) => x.card), ['engineer-prc-2361-5057487197']);
  // A placeholder for the last comment is reopened when the root has none.
  const db2 = open(':memory:');
  seen(db2, 2361, '5057487197', 'zedatrix');
  seen(db2, 2361, '5064448221', 'zedatrix');
  putBoard(db2, [placeholder(2361, '5064448221')]);
  assert.deepEqual(reconcileThreads(db2, ref(2361), data, NOW, IGNORE, { log: () => {} }), [{ thread: '5057487197', action: 'reopened', card: 'engineer-prc-2361-5064448221' }]);
});

test('#2446: a Bugbot repeat whose first card was posted and closed gets its own open card; a still-open first card absorbs the repeat', () => {
  const db = open(':memory:');
  const P = 'app/Http/Resources/PositionsAndPay/PayOptionsResource.php';
  const first = { ...placeholder(2446, '4907238272'), kind: undefined, question: 'Post the reply?', options: [{ id: 'post', label: 'Post' }], posted: { url: cUrl(2446, '4907300000'), at: '2026-12-14T15:00:00.000Z' } };
  putBoard(db, [first]);
  assert.equal(firstFindingCard(db, 2446, [cUrl(2446, '4907238272')]), null, 'a posted first card absorbs nothing');
  seen(db, 2446, '4968297393', 'cursor', { sentAt: '2026-12-17T16:00:00.000Z', detail: { repeat_of: 'engineer-prc-2446-4907238272', path: P, line: 109 } });
  const data = prOf([thread([comment(2446, '4968297393', 'cursor', '2026-12-17T15:58:00Z', 'Hourly payer shown in pay options')], { path: P, line: 109 })]);
  assert.deepEqual(reconcileThreads(db, ref(2446), data, NOW, IGNORE, { log: () => {} }), [{ thread: '4968297393', action: 'created', card: 'engineer-prc-2446-4968297393' }]);
  const d = card(db, 'engineer-prc-2446-4968297393');
  assert.ok(isHomeQuestion(d) && !d.answer);
  assert.match(d.context, /PayOptionsResource\.php:109/);
  assert.deepEqual(reconcileThreads(db, ref(2446), data, NOW, IGNORE, { log: () => {} }), [], 'idempotent');

  const open2 = open(':memory:');
  putBoard(open2, [placeholder(2446, '4907238272')]);
  assert.equal(firstFindingCard(open2, 2446, [cUrl(2446, '4907238272')]), 'engineer-prc-2446-4907238272', 'an open first card still takes the repeat');
});

test('not reconciled: a thread whose last comment is Eric\'s account, a resolved thread, a thread still on its way; an outdated unresolved one is', () => {
  const db = open(':memory:');
  for (const id of ['5057487192', '5057487194', '5057487200', '5075184728']) seen(db, 2361, id, 'zedatrix');
  seen(db, 2361, '5075184736', 'zedatrix', { sentAt: '2026-12-28T14:30:00.000Z' }); // sent within the hour
  seen(db, 2361, '5064621822', 'zedatrix', { sentAt: null }); // pending: about to wake Engineer
  db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, state, woken_at, updated_at) VALUES ('k', 'pr', 'Engineer', 'prc:rows-backend/2361:5075184728', 'rows-backend#2361', 'x', 'waiting', '2026-12-28T10:00:00Z', '2026-12-28T10:00:00Z')").run();
  putBoard(db, ['5057487192', '5057487194', '5057487200', '5075184728', '5075184736', '5064621822'].map((id) => placeholder(2361, id)));
  const data = prOf([
    thread([comment(2361, '5057487192', 'zedatrix', '2026-12-20T16:00:00Z'), comment(2361, '5057487193', 'aribennett1', '2026-12-21T16:00:00Z')]),
    thread([comment(2361, '5057487194', 'zedatrix', '2026-12-20T16:01:00Z')], { isResolved: true }),
    thread([comment(2361, '5057487200', 'zedatrix', '2026-12-20T16:02:00Z')], { isOutdated: true, line: null, originalLine: 77 }),
    thread([comment(2361, '5075184728', 'zedatrix', '2026-12-26T16:00:00Z')]),
    thread([comment(2361, '5075184736', 'zedatrix', '2026-12-26T16:01:00Z')]),
    thread([comment(2361, '5064621822', 'zedatrix', '2026-12-24T16:00:00Z')]),
  ]);
  assert.deepEqual(reconcileThreads(db, ref(2361), data, NOW, IGNORE, { log: () => {} }), [{ thread: '5057487200', action: 'reopened', card: 'engineer-prc-2361-5057487200' }]);
  assert.match(card(db, 'engineer-prc-2361-5057487200').context, /:77 \(the diff has moved on/);
});

test('#2743 through pr-watch: Engineer closed the wake with an ab say, the placeholder is reopened on Home, nobody is woken, a second pass changes nothing', async () => {
  const db = open(':memory:');
  const C = cUrl(2743, '5057481702');
  db.prepare("INSERT INTO pr_watch_meta (key, value) VALUES ('seeded', '2026-12-01T00:00:00.000Z')").run();
  db.prepare("INSERT INTO pr_watch_prs (pr, seeded_at) VALUES ('rows-backend#2743', '2026-12-01T00:00:00.000Z')").run();
  seen(db, 2743, '5057481702', 'zedatrix');
  putBoard(db, [placeholder(2743, '5057481702')]);
  db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ op: 'say', at: '2026-12-26T18:05:00.000Z', bot: 'Engineer', ref: C, text: "Waiting on Ethan's ruling; no new card." }));
  const data = { url: prUrl(2743), headRefOid: 'b'.repeat(40), reviews: { nodes: [] }, comments: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
    reviewThreads: { nodes: [thread([comment(2743, '5057481702', 'zedatrix', '2026-12-20T16:00:00Z')])] } };
  const sent: PrWatchPayload[] = [];
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 2743 }], prData: () => data, work: false as const };
  await runPrWatch(db, NOW, async (p) => (sent.push(p), true), deps);
  const d = card(db, 'engineer-prc-2743-5057481702');
  assert.ok(isHomeQuestion(d), JSON.stringify(d));
  assert.equal(sent.length, 0, 'the reconcile wakes nobody');
  const before = JSON.stringify(board(db));
  await runPrWatch(db, new Date(NOW.getTime() + 5 * 60_000), async (p) => (sent.push(p), true), deps);
  assert.equal(JSON.stringify(board(db)), before);
  assert.equal(sent.length, 0);
});

// ── B: superseded cancelled checks and a red rollup ─────────────────────────
const dir = mkdtempSync(join(tmpdir(), 'gb327-'));
writeFileSync(join(dir, 'ci-patterns.json'), JSON.stringify({ platform: ['lost communication'], real: ['Failed asserting'], categories: {} }));
process.env.AB_CI_PATTERNS = join(dir, 'ci-patterns.json');
_resetCiPatterns();

const HEAD = '76b1a97bae' + '0'.repeat(30);
const RUN7 = 'Flaky Test Check (Run 7)';
const check = (name: string, conclusion: string | null, startedAt: string, run: number, job: number) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, startedAt,
  detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${run}/job/${job}` });
const cancelled7 = check(RUN7, 'CANCELLED', '2026-12-23T17:30:00Z', 51394532976, 158800305146);
const passed7 = check(RUN7, 'SUCCESS', '2026-12-23T17:31:00Z', 51394536103, 158800400000);
const green = [check('test', 'SUCCESS', '2026-12-23T17:00:00Z', 51394500000, 1), check('Flaky Test Check (Run 6)', 'SUCCESS', '2026-12-23T17:30:00Z', 51394532976, 2)];
const pr2650 = (rollup: string, checks: Json[]) => ({
  url: prUrl(2650), number: 2650, headRefOid: HEAD, isDraft: false, title: 'PR 2650', author: { login: 'aribennett1' }, mergeable: 'MERGEABLE', baseRefName: 'dev', headRefName: 'ericb/pr-2650',
  baseRef: { compare: { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: rollup, contexts: { nodes: checks } } } }] },
});
const ID7 = `ci:rows-backend/2650:${RUN7}`;

function ledger() {
  const db = open(':memory:');
  // The cancelled run was already rerun once (17:29 UTC Dec 23): the existing once-per-run rerun must not fire again.
  db.prepare("INSERT INTO pr_watch_meta (key, value) VALUES ('cancelled_rerun:51394532976', '2026-12-23T17:29:00.000Z')").run();
  const sends: Json[] = [];
  const reruns: string[] = [];
  const deps: PrWorkDeps = { lastCall: () => null, failureLog: async () => null, cancelAnnotations: async () => null, rerun: async () => true, rerunRun: async (_r, id) => (reruns.push(id), true),
    claudeRunning: () => false, phpCheckBranches: () => new Set(), send: async (p: Json) => (sends.push(p), true), own: true, ericPr: true };
  return { db, sends, reruns, pass: (data: Json, ms = 0) => reconcilePrWork(db, { repo: 'rows-backend', number: 2650 }, data, new Date(NOW.getTime() + ms), deps) };
}

test('#2650: a superseded cancelled Run 7 with the rollup FAILURE is an open ci: item (waiting, classified), wakes nobody; rollup SUCCESS resolves it', async () => {
  const checks = [...green, cancelled7, passed7];
  assert.deepEqual(failedAtHead(checks), [], 'wake and notice reading unchanged: nothing failed');
  const e = ledger();
  const r = await e.pass(pr2650('FAILURE', checks));
  const w = getWork(e.db, ID7)!;
  assert.equal(w.state, 'waiting');
  assert.equal(w.waiting_on, SUPERSEDED_CANCEL_WAIT);
  assert.equal(w.owner, 'script');
  const d = JSON.parse(w.detail!);
  assert.equal(d.rule, SUPERSEDED_CANCEL);
  assert.equal(d.note, 'cancelled; newer run of the same check passed; GitHub rollup FAILURE');
  assert.equal(d.cancelled_run, '51394532976');
  assert.deepEqual(r.waiting, [ID7]);
  assert.deepEqual([r.dispatched, e.sends, e.reruns], [[], [], []], 'no dispatch, no wake, no second rerun');
  assert.deepEqual(workReport(e.db, { now: NOW }).items.map((x) => x.id), [ID7], 'ab work shows it');

  await e.pass(pr2650('FAILURE', checks), 60_000);
  const transitions = () => (e.db.prepare('SELECT count(*) AS n FROM work_transitions WHERE item_id = ?').get(ID7) as Json).n;
  const t0 = transitions();
  await e.pass(pr2650('FAILURE', checks), 120_000);
  assert.equal(transitions(), t0, 'a pass with nothing new changes nothing');

  await e.pass(pr2650('SUCCESS', checks), 180_000);
  const done = getWork(e.db, ID7)!;
  assert.equal(done.state, 'resolved');
  assert.match(done.evidence!, /^superseded_cancel: GitHub rollup SUCCESS/);
  assert.equal(JSON.parse(done.detail!).rule, SUPERSEDED_CANCEL, 'the record keeps its classification');
  const t1 = transitions();
  await e.pass(pr2650('SUCCESS', checks), 240_000);
  assert.equal(transitions(), t1, 'stays resolved without churn');
  assert.deepEqual(e.sends, []);
});

test('#2650: with another open ci: item the superseded cancel is recorded resolved; a real failure of the same check later takes the id fresh, owned by Engineer', async () => {
  const e = ledger();
  const broken = check('test', 'FAILURE', '2026-12-23T17:00:00Z', 51394500000, 1);
  await e.pass(pr2650('FAILURE', [broken, cancelled7, passed7]));
  assert.ok(getWork(e.db, 'ci:rows-backend/2650:test'));
  const w = getWork(e.db, ID7)!;
  assert.equal(w.state, 'resolved');
  assert.match(w.evidence!, /covered by open ci:rows-backend\/2650:test/);

  // A newer Run 7 at the same head really fails: its own failure, classified like any other.
  const failed7 = check(RUN7, 'FAILURE', '2026-12-23T18:00:00Z', 51394600000, 158800500000);
  await e.pass(pr2650('FAILURE', [green[0], cancelled7, passed7, failed7]), 60_000);
  const real = getWork(e.db, ID7)!;
  assert.notEqual(real.state, 'resolved');
  assert.equal(real.owner, 'Engineer');
  assert.notEqual(JSON.parse(real.detail!).rule, SUPERSEDED_CANCEL);
});

test('the superseded-cancel record is only for pr-watch\'s own PRs (ericPr), like the cancelled-run rerun', async () => {
  const db = open(':memory:');
  await reconcilePrWork(db, { repo: 'rows-backend', number: 2650 }, pr2650('FAILURE', [...green, cancelled7, passed7]), NOW, { lastCall: () => null, failureLog: async () => null, rerunRun: async () => true });
  assert.equal(getWork(db, ID7), undefined);
});
