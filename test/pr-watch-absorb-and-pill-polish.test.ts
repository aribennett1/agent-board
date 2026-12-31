import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { ABSORB_MS, runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { decideWork, getWork, STALLED_UNSENT_MS, type ExecFacts } from '../src/work-ledger.ts';
import { checksRunning, ciState, CI_HOLD_CAP_MS } from '../src/ci-checks.ts';
import { checksOf } from '../src/feed.ts';
import { noteExpiry, withMyStatus } from '../src/my-pr-inputs.ts';
import { botStatus } from '../src/bot-status.ts';
import type { LiveWorkEnv } from '../src/live-work.ts';
import { liveTitle, shortElapsed, type LiveRunInfo } from '../ui/src/liveWork.ts';

// Six board fixes (Eric, dr eggbot chat t133u, Dec 12 2026): wake and ledger bugs behind rows-backend#2095 and #2025, and the In flight polish. Synthetic data.

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-07T15:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const URL = 'https://github.com/ROWSHR/rows-backend/pull/2095';
const comment = (n: number) => ({ author: { login: 'abucurows' }, body: 'Please look', url: `${URL}#discussion_r${n}`, createdAt: 'x' });
const check = (name: string, conclusion: string | null, status = conclusion ? 'COMPLETED' : 'IN_PROGRESS') => ({ __typename: 'CheckRun', name, conclusion, status, detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${name.length}/job/1` });
const queued = (name: string) => check(name, null, 'QUEUED');
function pr(o: { comments?: Json[]; checks?: Json[]; sha?: string } = {}): Json {
  return {
    url: URL, number: 2095, headRefOid: o.sha ?? 'aaaaaaa1', title: 'PR 2095', author: { login: 'aribennett1' }, mergeable: 'MERGEABLE', baseRefName: 'dev', headRefName: 'b',
    reviewThreads: { nodes: [{ comments: { nodes: o.comments ?? [] } }] }, reviews: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [] } } } }] },
  };
}
function setup(initial: Json = pr(), sendOk: (p: PrWatchPayload) => boolean = () => true) {
  const db = open(':memory:');
  let data: Json = initial;
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), sendOk(p));
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 2095 }], prData: () => data };
  return { db, sent, set: (d: Json) => void (data = d), run: (ms: number) => runPrWatch(db, at(ms), send, deps) };
}
const wakesOf = (sent: PrWatchPayload[]) => sent.filter((p) => p.event === 'pr.watch');
const kindsOf = (p: PrWatchPayload) => p.prs.flatMap((g) => g.events.map((e) => e.kind));

// 1. Absorb per event

test('a new failed check on a PR an open wake named for a comment gets its own act wake; another comment still waits', async () => {
  const e = setup();
  await e.run(0);
  e.set(pr({ comments: [comment(1)] }));
  await e.run(5 * MIN);
  assert.equal(wakesOf(e.sent).length, 1);
  e.set(pr({ comments: [comment(1)], checks: [check('test', 'FAILURE')] }));
  await e.run(10 * MIN);
  const w = wakesOf(e.sent);
  assert.equal(w.length, 2, 'the failure is not absorbed by the comment wake');
  assert.deepEqual(kindsOf(w[1]), ['failed_check']);
  e.set(pr({ comments: [comment(1), comment(2)], checks: [check('test', 'FAILURE')] }));
  const r = await e.run(11 * MIN);
  assert.deepEqual([wakesOf(e.sent).length, r.pending], [2, 1], 'a second comment is still held inside the window');
  await e.run(10 * MIN + ABSORB_MS + MIN);
  assert.equal(wakesOf(e.sent).length, 3);
});

test('a second failed check (another name) at the same head joins the open CI wake while Engineer works it; once Engineer is done, one follow-up wake lists it', async () => {
  // DE-72 follow-up (Eric, Dec 31 2026): failures of one PR and head are one CI wake; a later one is merged into it, not a duplicate wake.
  const e = setup();
  await e.run(0);
  e.set(pr({ checks: [check('test', 'FAILURE')] }));
  await e.run(5 * MIN);
  e.set(pr({ checks: [check('test', 'FAILURE'), check('phpstan', 'FAILURE')] }));
  const r = await e.run(7 * MIN);
  assert.equal(wakesOf(e.sent).length, 1, 'merged into the open CI wake of this head');
  assert.equal(r.pending, 1, 'phpstan waits on that wake');
  assert.equal(getWork(e.db, 'ci:rows-backend/2095:phpstan')!.state, 'assigned', 'the ledger counts it as covered, not unowned');
  await e.run(20 * MIN);
  assert.equal(e.sent.length, 1, 'no ledger dispatch on top (stalled_unsent does not fire while the CI wake is open)');
  // Engineer finished the first wake (its target closed by a board write) while phpstan still fails: one follow-up wake lists only phpstan.
  e.db.prepare("UPDATE wake_targets SET state = 'acted'").run();
  await e.run(22 * MIN);
  assert.equal(e.sent.length, 2, 'one follow-up wake');
  const items = ((e.sent[1] as Json).items ?? (e.sent[1] as Json).wake?.items ?? []) as Json[];
  assert.deepEqual(items.map((i) => decodeURIComponent(String(i.key))), ['chk:rows-backend/2095:phpstan'], 'listing only the newly failed check');
  await e.run(30 * MIN);
  assert.equal(e.sent.length, 2, 'and only one');
});

test('a wake recorded before event keys existed (PR names only) still absorbs that PR\'s comments but never its failed checks', async () => {
  const e = setup();
  await e.run(0);
  e.db.prepare("INSERT OR IGNORE INTO tasks (id, title, state) VALUES ('pr-watch', 'w', 'building')").run();
  e.db.prepare("INSERT INTO wakes (task_id, bot, reason, event_ids, cycle, sent_at, send_ok, created_at) VALUES ('pr-watch', 'engineer', 'pr_watch', ?, 1, ?, 1, ?)").run(JSON.stringify(['rows-backend#2095']), at(4 * MIN).toISOString(), at(4 * MIN).toISOString());
  e.set(pr({ comments: [comment(1)] }));
  const r1 = await e.run(5 * MIN);
  assert.deepEqual([wakesOf(e.sent).length, r1.pending], [0, 1], 'comment held');
  e.set(pr({ comments: [comment(1)], checks: [check('test', 'FAILURE')] }));
  await e.run(6 * MIN);
  assert.equal(wakesOf(e.sent).length, 1);
  assert.deepEqual(kindsOf(wakesOf(e.sent)[0]), ['failed_check']);
});

// 2. The unsent-row deadlock and the stalled_unsent invariant

const base: ExecFacts = { now: T0, activeTarget: false, dispatchedAt: null, leaseUntil: null, lastCall: null, claudeRunning: false, waitingOn: null, cardOpen: false, attempts: 0, nextTryAt: null };

test('decideWork: a failed check unsent for over 10 minutes dispatches even while CI runs; fresh, targeted, leased or exhausted ones do not', () => {
  const stale = { ...base, waitingOn: 'ci_running', unsentSince: T0 - STALLED_UNSENT_MS - MIN };
  assert.deepEqual([decideWork(stale).action, decideWork(stale).reason], ['dispatch', 'stalled_unsent']);
  assert.equal(decideWork({ ...stale, unsentSince: T0 - 5 * MIN }).action, 'none', 'only 5 minutes unsent: the CI wait stands');
  assert.equal(decideWork({ ...stale, activeTarget: true }).reason, 'external_wait', 'Engineer was woken: not silent');
  assert.equal(decideWork({ ...stale, leaseUntil: T0 + MIN }).reason, 'external_wait');
  assert.equal(decideWork({ ...stale, attempts: 3 }).reason, 'external_wait', 'budget spent: the escalation path owns it');
  assert.equal(decideWork({ ...stale, cardOpen: true }).reason, 'card_open');
  assert.equal(decideWork({ ...stale, claudeRunning: true }).reason, 'claude_running');
});

test('the deadlock: an unsent failed check that pr-watch keeps pending is dispatched by the ledger after 2 minutes, and its row is marked sent', async () => {
  const e = setup(pr(), (p) => (p.event as string) === 'work.dispatch');
  await e.run(0);
  e.set(pr({ checks: [check('test', 'FAILURE')] }));
  await e.run(5 * MIN); // pr-watch's wake is refused: the row stays unsent; inside 2 minutes the ledger treats it as pr-watch's
  assert.equal(e.sent.filter((p) => (p.event as string) === 'work.dispatch').length, 0);
  await e.run(8 * MIN);
  assert.equal(e.sent.filter((p) => (p.event as string) === 'work.dispatch').length, 1, 'the ledger stopped waiting on the unsent row');
  assert.equal((e.db.prepare("SELECT count(*) AS n FROM pr_watch_seen WHERE sent_at IS NULL").get() as Json).n, 0, 'and pr-watch will not wake it a second time');
  assert.equal(getWork(e.db, 'ci:rows-backend/2095:test')!.state, 'assigned');
});

// 3. QUEUED checks and the CI hold cap

test('checksRunning and ciState: queued and fail-fast CANCELLED checks do not hold a failure; a started one does', () => {
  const run5 = check('Flaky Test Check (Run 5)', 'FAILURE');
  const cancelled = check('Flaky Test Check (Run 1)', 'CANCELLED');
  const data = (...checks: Json[]) => pr({ checks });
  assert.equal(checksRunning(data(run5, cancelled, queued('test'))), false);
  assert.equal(checksRunning(data(run5, check('test', null))), true);
  assert.equal(checksRunning(data(run5, { ...queued('test'), status: 'WAITING' })), false);
  const ci = ciState(data(run5, cancelled, queued('test')));
  assert.deepEqual([ci.running, ci.active, ci.queuedOnly, ci.failed.map((f) => f.name)], [['test'], [], true, ['Flaky Test Check (Run 5)']]);
  assert.deepEqual(ciState(data(run5, check('test', null))).active, ['test']);
});

test('rows-backend#2025: Run 5 failed, nine cancelled, `test` QUEUED: Engineer is woken on Run 5 at once, not held', async () => {
  const e = setup();
  await e.run(0);
  const cancelled = Array.from({ length: 4 }, (_, i) => check(`Flaky Test Check (Run ${i + 1})`, 'CANCELLED'));
  e.set(pr({ checks: [...cancelled, check('Flaky Test Check (Run 5)', 'FAILURE'), queued('test')] }));
  await e.run(5 * MIN);
  const w = wakesOf(e.sent);
  assert.equal(w.length, 1);
  assert.deepEqual(w[0].prs[0].events.map((x) => x.check), ['Flaky Test Check (Run 5)']);
  const item = getWork(e.db, 'ci:rows-backend/2095:Flaky Test Check (Run 5)');
  assert.notEqual(item?.waiting_on, 'ci_running');
});

test('on a PR based on dev a failure is not held while another check runs: Engineer is woken at once and the ledger does not wait on CI', async () => {
  // Eric, Dec 31 2026 10:49 AM ET: "if there's a CI check, the board should be notifying engineer" (rows-backend#2446: held 20 minutes while `test` ran).
  const e = setup();
  await e.run(0);
  e.set(pr({ checks: [check('phpstan', 'FAILURE'), check('test', null)] }));
  await e.run(5 * MIN);
  assert.equal(wakesOf(e.sent).length, 1, 'woken in the pass that saw the failure');
  assert.deepEqual(wakesOf(e.sent)[0].prs[0].events.map((x) => x.check), ['phpstan']);
  assert.notEqual(getWork(e.db, 'ci:rows-backend/2095:phpstan')!.waiting_on, 'ci_running');
  assert.equal((e.db.prepare("SELECT count(*) AS n FROM pr_watch_meta WHERE key LIKE 'ci_hold%'").get() as Json).n, 0, 'no hold marker');
});

test('on a PR not based on dev the old hold is unchanged: a failure next to a running check is held, for at most 20 minutes', async () => {
  const notDev = (o: Parameters<typeof pr>[0]) => ({ ...pr(o), baseRefName: 'ericb/base' });
  const e = setup(notDev({}));
  await e.run(0);
  e.set(notDev({ checks: [check('phpstan', 'FAILURE'), check('test', null)] }));
  await e.run(5 * MIN);
  await e.run(5 * MIN + CI_HOLD_CAP_MS - MIN);
  assert.equal((e.db.prepare("SELECT count(*) AS n FROM pr_watch_seen WHERE kind = 'failed_check'").get() as Json).n, 0, 'held while CI runs');
  await e.run(5 * MIN + CI_HOLD_CAP_MS + MIN);
  assert.equal((e.db.prepare("SELECT count(*) AS n FROM pr_watch_seen WHERE kind = 'failed_check'").get() as Json).n, 1, 'recorded after the cap');
  assert.equal(e.sent.length, 0, 'a PR not based on dev is hands-off: nobody is woken (unchanged)');
});

// 5. FAILURE ranks over CANCELLED

test('checksOf lists real failures first and leaves a fail-fast CANCELLED sibling out of the list and the count; cancelled alone still shows', () => {
  const roll = (...nodes: Json[]) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE', contexts: { nodes } } } }] } });
  const c = checksOf(roll(check('Flaky Test Check (Run 1)', 'CANCELLED'), check('Flaky Test Check (Run 2)', 'CANCELLED'), check('Flaky Test Check (Run 5)', 'FAILURE'), check('lint', 'TIMED_OUT'), { __typename: 'StatusContext', context: 'ci/x', state: 'ERROR' }, check('act', 'ACTION_REQUIRED'))).checks;
  assert.deepEqual(c.failing, ['Flaky Test Check (Run 5)', 'lint', 'act', 'ci/x']);
  assert.equal(c.failed, 4, 'cancelled siblings are not counted as failures');
  const only = checksOf(roll(check('Flaky Test Check (Run 1)', 'CANCELLED'))).checks;
  assert.deepEqual([only.failing, only.failed], [['Flaky Test Check (Run 1)'], 1]);
});

// 6. SHA-less notes expire

test('noteExpiry: a note with no recorded head expires when a push or a failed check landed after it; one with a head is not touched by these', () => {
  const old = { set_at: '2026-12-09T15:00:00.000Z' };
  assert.equal(noteExpiry(old, 'h', null, undefined, { failedAt: '2026-12-12T22:10:00.000Z' }), 'check');
  assert.equal(noteExpiry(old, 'h', null, undefined, { committedAt: '2026-12-12T22:00:00.000Z' }), 'head');
  assert.equal(noteExpiry(old, 'h', null, undefined, { committedAt: '2026-12-08T22:00:00.000Z', failedAt: '2026-12-08T22:10:00.000Z' }), null, 'older evidence does not expire it');
  assert.equal(noteExpiry({ ...old, head_sha: 'h' }, 'h', null, undefined, { failedAt: '2026-12-12T22:10:00.000Z' }), null);
});

test('withMyStatus: the Dec 9 SHA-less "Waiting on you" note is dropped once a check failed after it, and falls back to the newest say', () => {
  const db = open(':memory:');
  const row = { repo: 'rows-backend', repo_full: 'ROWSHR/rows-backend', number: 2095, title: 'Change', link: URL, state: 'ready', ci: 'failing', branch: 'b', base: 'dev', head_sha: 'aaa1111', head_committed_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-12T20:00:00.000Z', checks: { passed: 1, failed: 1, pending: 0, failing: ['test'] }, unresolved_count: 0, mergeable: 'MERGEABLE' };
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ tickets: [], mine: [row], others: [], github: { ok: true } }), '2026-12-12T22:00:00.000Z');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ updated_at: 'x', decisions: [], glance: {} }), 'x');
  db.prepare("INSERT INTO pr_notes (pr, bot, waiting_on, note, card, set_at, head_sha) VALUES ('rowshr/rows-backend#2095', 'Engineer', '[\"eric\"]', 'Waiting on you', NULL, '2026-12-09T15:00:00.000Z', NULL)").run();
  const env: LiveWorkEnv = { runsDir: '/nonexistent', now: at(0), runsCacheMs: 0, alive: () => false, groupAlive: () => false, unpushed: () => null, worktrees: () => new Map() };
  const mine = () => withMyStatus(db, { decisions: [] }, [row], [], [], new Date('2026-12-12T23:00:00.000Z'), () => undefined, env);
  assert.equal(mine()[0].my_status.note.expired, undefined, 'nothing newer yet: the note stands');
  db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery) VALUES ('rows-backend#2095', 'failed_check', 'aaa1111:test', 'board', 'u', 'test', '2026-12-12T22:10:00.000Z', NULL, NULL)").run();
  assert.equal(mine()[0].my_status.note.expired, 'check');
  db.prepare('DELETE FROM pr_watch_seen').run();
  assert.equal(withMyStatus(db, { decisions: [] }, [{ ...row, head_committed_at: '2026-12-12T21:00:00.000Z' }], [], [], new Date('2026-12-12T23:00:00.000Z'), () => undefined, env)[0].my_status.note.expired, 'head', 'a newer push expires it too');
});

// 4. Per-run times in the green pill

const NOW = Date.parse('2026-12-13T03:00:00.000Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const info = (pr: number | null, min: number, o: Partial<LiveRunInfo> = {}): LiveRunInfo => ({ launch_id: `r${pr}`, bot: 'Engineer', pr, ticket: null, title: null, link: null, branch: null, since: ago(min), ...o });

test('shortElapsed: <1m, minutes, hours, days', () => {
  assert.deepEqual([0, 30_000, 2 * MIN, 35 * MIN, 60 * MIN, 65 * MIN, 25 * 60 * MIN, 48 * 60 * MIN].map(shortElapsed), ['<1m', '<1m', '2m', '35m', '1h', '1h 5m', '1d 1h', '2d']);
});

test('liveTitle: each run carries its own time; a ticket-only run says no PR', () => {
  assert.equal(liveTitle([info(2095, 2), info(2328, 35), info(2315, 42), info(null, 60, { ticket: 'ROWS-6810' })], NOW), 'Fixing 4 PRs: #2095 (2m), #2328 (35m), #2315 (42m), ROWS-6810 (no PR, 1h)');
  assert.equal(liveTitle([info(10, 20, { title: 'Round half up' })], NOW), 'Fixing #10 Round half up (20m)');
  assert.equal(liveTitle([info(null, 65, { ticket: 'ROWS-6810' })], NOW), 'Fixing ROWS-6810 (no PR, 1h 5m)');
  assert.equal(liveTitle([info(null, 0)], NOW), 'Fixing a run (no PR, <1m)');
});

test('bot_status current.title carries the per-run times; since stays the earliest start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'runs-'));
  for (const [id, pr, min] of [['r1', 10, 20], ['r2', 77, 5]] as const) {
    mkdirSync(join(dir, id));
    writeFileSync(join(dir, id, 'meta.json'), JSON.stringify({ launch_id: id, bot: 'Engineer', status: 'running', pr: String(pr), ticket: 'ROWS-1', branch: `b-${pr}`, started_at: ago(min), monitor_pid: 100 + pr, claude_pid: 200 + pr }));
  }
  const db = open(':memory:');
  const env: LiveWorkEnv = { runsDir: dir, now: new Date(NOW), runsCacheMs: 0, alive: () => true, groupAlive: () => false, unpushed: () => null, worktrees: () => new Map() };
  const e = botStatus(db, env).find((b) => b.bot === 'Engineer')!;
  assert.equal(e.current?.title, 'Fixing 2 PRs: #77 (5m), #10 (20m)');
  assert.equal(e.current?.since, ago(20));
});
