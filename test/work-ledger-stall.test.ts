import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { getWork, observeWork, reconcilePrWork, setWork, workDue, type PrWorkDeps } from '../src/work-ledger.ts';
import { phpCheckTimeout } from '../src/php-check-queue.ts';

// GB-337, rows-backend#2446 (Dec 25-29 2026): a conflict blocked on a finished reply card, then a local merge whose pre-commit check timed out.
type Json = Record<string, any>;
const MIN = 60_000;
const T0 = Date.parse('2026-12-29T12:34:14.000Z');
const at = (ms: number) => new Date(T0 + ms);
const PR = 2446;
const HEAD = 'ff1ff19' + '0'.repeat(33);
const BRANCH = 'ericb/ROWS-6900-future-terminations';
const url = `https://github.com/ROWSHR/rows-backend/pull/${PR}`;
const ID = `conflict:rows-backend/${PR}`;

const conflict = (sha = HEAD): Json => ({
  url, number: PR, headRefOid: sha, headRefName: BRANCH, baseRefName: 'dev', baseRefOid: 'b'.repeat(40), isDraft: false, title: 'Future terminations', author: { login: 'aribennett1' },
  mergeable: 'CONFLICTING', baseRef: { compare: { behindBy: 3 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
});

function env(o: { cards?: Json[]; php?: (t: number) => boolean; timeout?: PrWorkDeps['localCheckTimeout'] } = {}) {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: o.cards ?? [], asks: [] }));
  const sent: Json[] = [], grok: Json[] = [];
  let now = T0;
  // Engineer keeps calling ab on this PR (busy), so after the lease the item is 'working', never redispatched: the stall clock is what notices.
  const deps: PrWorkDeps = {
    send: async (p) => (sent.push(p), true), grokSend: async (p) => (grok.push(p), true),
    lastCall: () => new Date(now - MIN).toISOString(), lastItemCall: () => new Date(now - MIN).toISOString(),
    claudeRunning: () => false, phpCheckBranches: () => (o.php?.(now) ? new Set([BRANCH]) : new Set()), localCheckTimeout: o.timeout ?? (() => null),
  };
  const pass = async (ms: number, data: Json = conflict()) => { now = T0 + ms; return reconcilePrWork(db, { repo: 'rows-backend', number: PR }, data, at(ms), deps); };
  const stuck = () => sent.filter((p) => p.event === 'work.stalled');
  const stall = () => JSON.parse(getWork(db, ID)?.detail ?? '{}').stall ?? {};
  return { db, sent, grok, pass, stuck, stall, setCards: (cards: Json[]) => db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify({ decisions: cards, asks: [] })) };
}

const replyCard = (posted: boolean): Json => ({
  id: 'engineer-prc-2446-5050320855-reply', raised_by: 'Engineer', card_ref: url, sha: 'ff1ff19', title: 'Reply to the review comment', question: 'Post this reply?',
  options: [{ id: 'post', label: 'Post' }], post_comments: [{ n: 1, body: 'Done, moved the check.', status: posted ? 'posted' : 'draft', answered: posted ? { action: 'post', at: '2026-12-24T23:00:00Z' } : undefined }],
});
const question = (id: string, extra: Json = {}): Json => ({ id, raised_by: 'Engineer', card_ref: url, sha: 'ff1ff19', title: 'Merge future terminations?', question: 'Keep both termination paths?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], ...extra });

test('#2446 regression: a reply card whose post_comments were all posted is not an open question, so the conflict leaves blocked/eric_card', async () => {
  const e = env({ cards: [replyCard(true)] });
  observeWork(e.db, { id: ID, kind: 'conflict', pr: `rows-backend#${PR}`, sha: HEAD, owner: 'Engineer', wake_key: `blk:rows-backend/${PR}:conflict:${HEAD}:conflict` }, '2026-12-25T15:41:00.000Z');
  setWork(e.db, ID, { state: 'blocked', waiting_on: 'eric_card' }, 'card_open', '2026-12-25T15:41:00.000Z');
  const r = await e.pass(0);
  const w = getWork(e.db, ID)!;
  assert.notDeepEqual([w.state, w.waiting_on], ['blocked', 'eric_card']);
  assert.deepEqual(r.dispatched, [ID], 'handed to Engineer again');
});

test('a reply card with a comment still to post, and a plain open question, still count as open (blocked on eric_card)', async () => {
  for (const card of [replyCard(false), question('engineer-pr-2446-merge-future-terminations')]) {
    const e = env({ cards: [card] });
    await e.pass(0);
    const w = getWork(e.db, ID)!;
    assert.deepEqual([w.state, w.waiting_on], ['blocked', 'eric_card'], card.id);
    assert.equal(e.sent.length, 0);
  }
});

test('stall: first miss wakes the owner once as stuck after 75 min with no push; second miss escalates to Grok Bot (no Home card); idempotent', async () => {
  const e = env();
  await e.pass(0);
  assert.equal(e.sent.filter((p) => p.event === 'work.dispatch').length, 1, 'the ordinary dispatch');
  for (let m = 15; m < 75; m += 15) await e.pass(m * MIN);
  assert.equal(e.stuck().length, 0, 'not before 75 min');
  assert.ok(workDue(e.db, `rows-backend#${PR}`, at(75 * MIN)), 'pr-watch reads the PR when the stall check is due');
  await e.pass(75 * MIN);
  assert.equal(e.stuck().length, 1, 'stuck wake at 75 min');
  assert.match(e.stuck()[0].text, /rows-backend#2446 merge conflict on #2446 at ff1ff19 is stuck: nothing pushed since 7:34 AM ET \(1\.3 h\)/);
  assert.equal(e.stuck()[0].stuck, true);
  assert.equal(e.stall().stage, 1);
  for (let m = 90; m < 150; m += 15) await e.pass(m * MIN);
  assert.equal(e.stuck().length, 1, 'one stuck wake per head');
  assert.equal(e.grok.length, 0, 'no escalation before 75 min after the stuck wake');
  const r = await e.pass(150 * MIN);
  assert.deepEqual(r.escalated, [ID]);
  assert.equal(getWork(e.db, ID)!.state, 'escalated');
  assert.equal(e.grok.length, 1);
  assert.match(e.grok[0].instruction, /merge conflict on #2446 unresolved on GitHub for 2\.5 h; Engineer was re-woken as stuck at 8:49 AM ET and nothing was pushed/);
  const cards = JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions as Json[];
  assert.equal(cards.length, 0, 'nothing on Eric\'s Home');
  for (let m = 165; m < 300; m += 15) await e.pass(m * MIN);
  assert.equal(e.grok.length, 1, 'escalated once');
  assert.equal(e.stuck().length, 1);
});

test('stall: a push (new head) resets the stall state', async () => {
  const e = env();
  await e.pass(0);
  for (let m = 15; m <= 75; m += 15) await e.pass(m * MIN);
  assert.equal(e.stall().stage, 1);
  const next = 'abc1234' + '1'.repeat(33);
  await e.pass(80 * MIN, conflict(next));
  assert.equal(e.stall().head, next);
  assert.equal(e.stall().stage, 0, 'a new head starts over');
  for (let m = 90; m < 155; m += 15) await e.pass(m * MIN, conflict(next));
  assert.equal(e.grok.length, 0, 'no escalation off the old head');
  assert.equal(e.stuck().length, 1);
  await e.pass(155 * MIN, conflict(next));
  assert.equal(e.stuck().length, 2, 'the new head gets its own stuck wake 75 min after its pickup');
});

test('stall: a real open Eric question at the head pauses the clock', async () => {
  const e = env({ cards: [question('engineer-pr-2446-merge-future-terminations')] });
  for (let m = 0; m <= 300; m += 15) await e.pass(m * MIN);
  assert.equal(getWork(e.db, ID)!.waiting_on, 'eric_card');
  assert.equal(e.stuck().length, 0);
  assert.equal(e.grok.length, 0);
  assert.equal(e.stall().paused, 'eric_question');
});

test('stall: a php-check job on the branch pauses the clock for at most 60 min', async () => {
  const e = env({ php: (t) => t > T0 }); // queued from just after the dispatch, and never ends
  await e.pass(0);
  for (let m = 15; m < 135; m += 15) await e.pass(m * MIN);
  assert.equal(e.stuck().length, 0, 'paused while the job runs, up to the cap');
  await e.pass(135 * MIN);
  assert.equal(e.stuck().length, 1, '75 min of clock = 135 min wall with a 60 min cap');
});

test('a php-check timeout on the branch is recorded on the item once per job, and named in the stuck wake and the escalation', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'gb337-')), 'queue.db');
  const q = new DatabaseSync(path);
  q.exec('CREATE TABLE jobs (id INTEGER PRIMARY KEY, branch TEXT, bot TEXT, checkout TEXT, status TEXT, exit_code INTEGER, summary TEXT, result_class TEXT, origin TEXT, created_at TEXT, finished_at TEXT)');
  const add = q.prepare('INSERT INTO jobs (id, branch, bot, status, exit_code, summary, result_class, origin, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  add.run(2580, BRANCH, 'hook', 'failed', 124, 'tests: timed out (194 files)', 'timeout', 'pre_commit', '2026-12-28T10:00:00Z', '2026-12-28T10:30:00Z'); // before the episode
  add.run(2585, BRANCH, 'hook', 'failed', 1, 'tests: failed (3 files, exit 1)', 'code_failure', 'pre_commit', '2026-12-29T15:00:00Z', '2026-12-29T15:10:00Z');
  add.run(2586, 'ericb/other', 'hook', 'failed', 124, 'tests: timed out', 'timeout', 'pre_commit', '2026-12-29T15:00:00Z', '2026-12-29T15:20:00Z');
  const e = env({ timeout: (b, s) => phpCheckTimeout(b, s, path) });
  await e.pass(0);
  assert.equal(JSON.parse(getWork(e.db, ID)!.detail!).local_check_timeout, undefined, 'no timeout on this branch since the episode began');
  add.run(2587, BRANCH, 'hook', 'failed', 124, 'tests: timed out (194 files)', null, 'pre_commit', '2026-12-29T13:30:00Z', '2026-12-29T13:46:00Z');
  for (let m = 15; m <= 75; m += 15) await e.pass(m * MIN);
  q.close();
  assert.deepEqual(JSON.parse(getWork(e.db, ID)!.detail!).local_check_timeout, { job: 2587, at: '2026-12-29T13:46:00Z', summary: 'tests: timed out (194 files)', origin: 'pre_commit' });
  const rows = e.db.prepare("SELECT evidence FROM work_transitions WHERE item_id = ? AND reason = 'local_check_timeout'").all(ID) as { evidence: string }[];
  assert.equal(rows.length, 1, 'one transition row per job');
  assert.match(rows[0].evidence, /php-check job 2587 .* timed out/);
  assert.match(e.stuck()[0].text, /local pre-commit check timed out at 8:46 AM ET \(php-check job 2587: tests: timed out \(194 files\)\)/);
  for (let m = 90; m <= 150; m += 15) await e.pass(m * MIN);
  assert.match(e.grok[0].instruction, /local pre-commit check timed out at 8:46 AM ET/);
});
