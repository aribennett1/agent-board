import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { liveRuns, liveWorkFor, clearLiveWorkCache, type LiveWorkEnv } from '../src/live-work.ts';
import { botStatus } from '../src/bot-status.ts';
import { withMyStatus, noteExpiry, newestSay, sayLine } from '../src/my-pr-inputs.ts';
import { taskTableOf, type TaskRow } from '../src/task-table.ts';
import { liveView, watcherDownOf } from '../src/board-view.ts';
import { savePrNote } from '../src/pr-note.ts';
import { watcherDown, watcherText } from '../src/watcher-down.ts';

// Live work chips, bot_status from live runs, In flight note expiry, and the watcher-down banner. Synthetic data only (acme/app).

const NOW = new Date('2026-12-13T03:00:00.000Z'); // 10:00 PM ET on Dec 12
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
type Db = ReturnType<typeof open>;

function runsDir(runs: Record<string, Record<string, unknown> & { result?: boolean }>): string {
  const dir = mkdtempSync(join(tmpdir(), 'runs-'));
  for (const [id, { result, ...meta }] of Object.entries(runs)) {
    mkdirSync(join(dir, id));
    writeFileSync(join(dir, id, 'meta.json'), JSON.stringify({ launch_id: id, bot: 'Engineer', status: 'running', ...meta }));
    if (result) writeFileSync(join(dir, id, 'result.json'), '{}');
  }
  mkdirSync(join(dir, 'lock-abc'));
  return dir;
}
const envOf = (dir: string, o: Partial<LiveWorkEnv> & { alivePids?: number[] } = {}): LiveWorkEnv => ({
  runsDir: dir, now: NOW, runsCacheMs: 0,
  alive: (p) => (o.alivePids ?? []).includes(p), groupAlive: () => false,
  unpushed: () => null, worktrees: () => new Map(), ...o,
});
const EMPTY = mkdtempSync(join(tmpdir(), 'runs-empty-'));
const run = (pr: number, extra: Record<string, unknown> = {}) => ({ pr: String(pr), ticket: 'ROWS-1', branch: `b-${pr}`, worktree: `/w/${pr}`, started_at: '2026-12-13T02:40:00.000Z', monitor_pid: 100 + pr, claude_pid: 200 + pr, ...extra });
const prRow = (n = 10, over: Record<string, unknown> = {}) => ({ repo: 'app', repo_full: 'acme/app', number: n, title: `Change ${n}`, link: `https://github.com/acme/app/pull/${n}`, state: 'ready', ci: 'passing', branch: `b-${n}`, base: 'main', head_sha: 'aaa1111', updated_at: ago(600), checks: { passed: 1, failed: 0, pending: 0, failing: [] }, unresolved_count: 0, mergeable: 'MERGEABLE', ...over });
function seed(mine: unknown[] = []): Db {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ tickets: [], mine, others: [], github: { ok: true } }), ago(0));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ updated_at: ago(0), decisions: [], glance: {} }), ago(0));
  return db;
}
const wake = (db: Db, o: { at: string; state?: string; bot?: string; pr?: string }) =>
  db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, link, woken_at, state, updated_at) VALUES (?, 'pr', ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(`k-${Math.random()}`, o.bot ?? 'Engineer', `pr:app/10`, o.pr ?? 'app#10', 'PR 10', 'https://github.com/acme/app/pull/10', o.at, o.state ?? 'woken', o.at);
const say = (db: Db, o: { at: string; text: string; bot?: string; pr?: string }) =>
  db.prepare("INSERT INTO activity_log (at, bot, kind, category, item_key, pr, text, template, data, source) VALUES (?, ?, 'bot.statement', 'status', ?, ?, ?, 't', '{}', 'bot')")
    .run(o.at, o.bot ?? 'Engineer', 'pr:app/10', o.pr ?? 'app#10', o.text);

// 1. Live Claude runs and the chip

test('a run with no result.json and a live pid is live; finished, dead, reaped and lock entries are not', () => {
  const dir = runsDir({
    live: run(10), finished: { ...run(11), result: true }, dead: run(12, { started_at: ago(30), monitor_pid: 999, claude_pid: 998 }),
    reaped: run(13, { status: 'dead' }), young: run(14, { started_at: ago(1), monitor_pid: 997, claude_pid: 996 }),
  });
  const runs = liveRuns(envOf(dir, { alivePids: [110, 210] }));
  assert.deepEqual(runs.map((r) => r.launch_id).sort(), ['live', 'young']); // young: inside the 120 s grace claude-launch --reap gives a fresh run
  assert.equal(runs.find((r) => r.launch_id === 'live')!.pr, 10);
});

test('a missing runs directory has no live runs', () => {
  assert.deepEqual(liveRuns(envOf('/nonexistent/claude-runs')), []);
});

test('a live run on the PR is the chip: "Engineer: fixing since 9:40 PM" (New York time)', () => {
  const db = seed();
  const env = envOf(runsDir({ r1: run(10) }), { alivePids: [110] });
  const w = liveWorkFor(db, prRow(), env);
  assert.deepEqual([w?.kind, w?.label, w?.since], ['fixing', 'Engineer: fixing since 9:40 PM', '2026-12-13T02:40:00.000Z']);
  assert.equal(liveWorkFor(db, prRow(11), env), null, 'another PR has no chip');
});

test('a run that named no PR matches by branch', () => {
  const env = envOf(runsDir({ r1: run(10, { pr: null, branch: 'b-10' }) }), { alivePids: [110] });
  assert.equal(liveWorkFor(seed(), prRow(), env)?.kind, 'fixing');
});

test('unpushed commits in the PR worktree are the chip when no run is live; a live run beats them', () => {
  const db = seed();
  const env = envOf(EMPTY, { worktrees: () => new Map([['b-10', '/w/10']]), unpushed: (wt, b) => (wt === '/w/10' && b === 'b-10' ? 2 : null) });
  const w = liveWorkFor(db, prRow(), env);
  assert.deepEqual([w?.kind, w?.label, w?.commits], ['unpushed', 'Engineer: 2 unpushed commits', 2]);
  const both = envOf(runsDir({ r1: run(10) }), { alivePids: [110], worktrees: env.worktrees, unpushed: env.unpushed });
  assert.equal(liveWorkFor(db, prRow(), both)?.kind, 'fixing');
  assert.equal(liveWorkFor(db, prRow(), { ...env, unpushed: () => 0 }), null);
  assert.equal(liveWorkFor(db, prRow(), { ...env, unpushed: () => 1 })?.label, 'Engineer: 1 unpushed commit');
});

test('ledger: assigned inside 30 minutes, not picked up after, working once the bot did anything on the PR since the wake', () => {
  const env = envOf(EMPTY);
  const fresh = seed(); wake(fresh, { at: ago(10) });
  assert.deepEqual([liveWorkFor(fresh, prRow(), env)?.kind, liveWorkFor(fresh, prRow(), env)?.label], ['assigned', 'Engineer: woken 9:50 PM, not started']);
  const old = seed(); wake(old, { at: ago(80) });
  const stuck = liveWorkFor(old, prRow(), env);
  assert.deepEqual([stuck?.kind, stuck?.label], ['not_picked_up', 'Not picked up: Engineer woken 8:40 PM, 1h 20m ago']);
  say(old, { at: ago(5), text: 'Looking at it' });
  assert.equal(liveWorkFor(old, prRow(), env)?.kind, 'working');
  assert.equal(liveWorkFor(seed(), prRow(), env), null, 'no wake, no chip');
  const closed = seed(); wake(closed, { at: ago(80), state: 'acted' });
  assert.equal(liveWorkFor(closed, prRow(), env), null);
});

test('withMyStatus puts live_work on the row, and only on rows somebody is on', () => {
  const db = seed([prRow(10), prRow(11)]);
  const env = envOf(runsDir({ r1: run(10) }), { alivePids: [110] });
  const rows = withMyStatus(db, { decisions: [] }, [prRow(10), prRow(11)], [], [], NOW, () => undefined, env);
  assert.equal(rows[0].live_work?.kind, 'fixing');
  assert.equal('live_work' in rows[1], false);
});

// 2. bot_status

test('Engineer is working while any run is live, listing the PRs, even when every wake target is acted', () => {
  const db = seed([prRow(10, { title: 'Round half up' })]);
  wake(db, { at: ago(120), state: 'acted' });
  const idle = botStatus(db, envOf(EMPTY)).find((b) => b.bot === 'Engineer')!;
  assert.equal(idle.state, 'idle');
  const env = envOf(runsDir({ r1: run(10), r2: run(77, { started_at: '2026-12-13T02:50:00.000Z' }) }), { alivePids: [110, 177] });
  const two = botStatus(db, env).find((b) => b.bot === 'Engineer')!;
  assert.equal(two.state, 'working');
  assert.equal(two.current?.title, 'Fixing 2 PRs: #77 (10m), #10 (20m)');
  assert.equal(two.current?.since, '2026-12-13T02:40:00.000Z');
  assert.deepEqual(two.live?.map((r) => r.pr).sort(), [10, 77]);
  const one = botStatus(db, envOf(runsDir({ r1: run(10) }), { alivePids: [110] })).find((b) => b.bot === 'Engineer')!;
  assert.deepEqual([one.state, one.current?.title, one.current?.link], ['working', 'Fixing #10 Round half up (20m)', 'https://github.com/acme/app/pull/10']);
  assert.equal(botStatus(db, env).find((b) => b.bot === 'QA')!.state, 'idle');
});

// 3. In flight progress: expire ab pr-status notes, fall back to ab say

const mineRow = (note: Record<string, unknown> | undefined, sayV?: Record<string, unknown>) => ({
  repo: 'app', repo_full: 'acme/app', number: 10, title: 'Change 10', link: 'https://github.com/acme/app/pull/10', state: 'ready', updated_at: ago(30),
  my_status: { stage: 'ready', blockers: [{ who: 'ci', label: 'lint failing' }], stalled: null, unattended: null, ...(note ? { note } : {}), ...(sayV ? { say: sayV } : {}) },
});
const inflight = (mine: unknown[], db: Db = open(':memory:')): TaskRow[] => taskTableOf(db, { decisions: [], details: {} }, { mine }, NOW);
const note = (extra: Record<string, unknown> = {}) => ({ bot: 'Engineer', text: 'Pushed the fix, waiting on CI', set_at: ago(90), card: null, kinds: ['ci'], stale: false, ...extra });
const sayV = { bot: 'Engineer', text: 'Verified php -l and pushed #10', at: ago(20) };

test('a current note is the progress text, even when an older say exists', () => {
  assert.equal(inflight([mineRow(note(), { ...sayV, at: ago(200) })])[0].progress, 'Pushed the fix, waiting on CI');
});

test('a note the head moved past, or that a newer say overtook, gives way to the newest say', () => {
  assert.equal(inflight([mineRow(note({ expired: 'head' }), sayV)])[0].progress, 'Verified php -l and pushed #10');
  assert.equal(inflight([mineRow(note({ expired: 'say' }), sayV)])[0].progress, 'Verified php -l and pushed #10');
  assert.equal(inflight([mineRow(note({ expired: 'head' }))])[0].progress, null, 'expired and no say: nothing stale is shown');
  assert.equal(inflight([mineRow(undefined, sayV)])[0].progress, 'Verified php -l and pushed #10');
});

test('noteExpiry: head moved (recorded head), newer say, legacy note by the push ledger, else current', () => {
  const n = { set_at: ago(60), head_sha: 'aaa1111' };
  const newer = { bot: 'Engineer', text: 'x', at: ago(10) };
  assert.equal(noteExpiry(n, 'bbb2222', null), 'head');
  assert.equal(noteExpiry(n, 'aaa1111', null), null);
  assert.equal(noteExpiry(n, 'aaa1111', newer), 'say');
  assert.equal(noteExpiry(n, 'aaa1111', { ...newer, at: ago(120) }), null, 'an older say does not expire it');
  assert.equal(noteExpiry({ set_at: ago(60) }, 'bbb2222', null), null, 'a note with no recorded head and no ledger is left alone');
  assert.equal(noteExpiry({ set_at: ago(60) }, 'bbb2222', null, { last_sha: 'bbb2222', updated_at: ago(30) }), 'head');
  assert.equal(noteExpiry({ set_at: ago(60) }, 'bbb2222', null, { last_sha: 'bbb2222', updated_at: ago(90) }), null);
  assert.equal(noteExpiry(undefined, 'a', newer), null);
});

test('ab pr-status records the head the feed saw; withMyStatus expires the note after a push and carries the newest say', () => {
  const db = seed([prRow(10)]);
  savePrNote(db, 'acme/app', 10, { bot: 'Engineer', waiting_on: ['ci'], note: 'Pushed, waiting on CI', card: null }, new Date(Date.now() - 3_600_000));
  assert.equal((db.prepare('SELECT head_sha FROM pr_notes').get() as any).head_sha, 'aaa1111');
  const at = new Date(Date.now() + 1000);
  const same = withMyStatus(db, { decisions: [] }, [prRow(10)], [], [], at, () => undefined, envOf(EMPTY));
  assert.equal(same[0].my_status.note.expired, undefined);
  const pushed = withMyStatus(db, { decisions: [] }, [prRow(10, { head_sha: 'ccc3333' })], [], [], at, () => undefined, envOf(EMPTY));
  assert.equal(pushed[0].my_status.note.expired, 'head');
  say(db, { at: new Date(Date.now() - 60_000).toISOString(), text: '[#10](https://github.com/acme/app/pull/10) is **green** again.\nsecond line', bot: 'QA' });
  say(db, { at: new Date(Date.now() - 30_000).toISOString(), text: 'board noise', bot: 'Grok Bot' });
  const said = withMyStatus(db, { decisions: [] }, [prRow(10)], [], [], at, () => undefined, envOf(EMPTY));
  assert.equal(said[0].my_status.note.expired, 'say');
  assert.deepEqual([said[0].my_status.say.bot, said[0].my_status.say.text], ['QA', '#10 is green again.']);
});

test('newestSay ignores bots that only talk about the board and PRs it was not about; sayLine is one plain line', () => {
  const db = seed();
  say(db, { at: ago(5), text: 'infra', bot: 'dr eggbot' });
  say(db, { at: ago(4), text: 'other pr', pr: 'app#11' });
  assert.equal(newestSay(db, prRow()), null);
  say(db, { at: ago(3), text: 'Resolved the conflict on #10' });
  assert.equal(newestSay(db, prRow())?.text, 'Resolved the conflict on #10');
  assert.equal(sayLine('  \n**Bold** [link](http://x) `code`\nnext'), 'Bold link code');
});

test('the In flight row carries the PR\'s live_work chip', () => {
  const lw = { kind: 'fixing', bot: 'Engineer', label: 'Engineer: fixing since 9:40 PM', since: ago(20) };
  const rows = inflight([{ ...mineRow(note()), live_work: lw }]);
  assert.deepEqual(rows[0].live_work, lw);
  assert.equal(inflight([mineRow(note())])[0].live_work, undefined);
});

// 4. watcher down

const synced = (db: Db, at: string) => db.prepare("INSERT INTO pr_watch_meta (key, value) VALUES ('last_sync', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(at);
const unsentEvent = (db: Db, id: string, sent: string | null = null) =>
  db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, snippet, first_seen, sent_at) VALUES ('app#10', 'failed_check', ?, 'ci', 's', ?, ?)").run(id, ago(30), sent);

test('watcherDown: stale after ten minutes, with the unsent count; fresh, exactly ten minutes and never-synced are not down', () => {
  const db = open(':memory:');
  assert.equal(watcherDown(db, NOW), null, 'never synced');
  synced(db, ago(9));
  assert.equal(watcherDown(db, NOW), null);
  synced(db, ago(10));
  assert.equal(watcherDown(db, NOW), null, 'exactly ten minutes is not over');
  synced(db, ago(47));
  unsentEvent(db, '1'); unsentEvent(db, '2'); unsentEvent(db, '3', ago(5));
  assert.deepEqual(watcherDown(db, NOW), { since: ago(47), unsent: 2 });
  assert.equal(watcherText({ since: ago(47), unsent: 2 }, NOW.getTime()), 'PR watcher down since 9:13 PM, 2 events unsent');
  assert.equal(watcherText({ since: ago(47), unsent: 1 }, NOW.getTime()), 'PR watcher down since 9:13 PM, 1 event unsent');
  assert.equal(watcherText({ since: ago(47), unsent: 0 }, NOW.getTime()), 'PR watcher down since 9:13 PM');
  assert.equal(watcherText({ since: ago(47), unsent: null }, NOW.getTime()), 'PR watcher down since 9:13 PM');
});

test('a down watcher is a red In flight row and a watcher_down field in the live board; it is gone once it syncs', () => {
  const db = open(':memory:');
  synced(db, ago(47));
  unsentEvent(db, '1');
  const rows = taskTableOf(db, { decisions: [], details: {} }, {}, NOW);
  assert.deepEqual([rows[0].id, rows[0].state, rows[0].unsent, rows[0].progress], ['watcher:down', 'stuck', 1, 'PR watcher down since 9:13 PM, 1 event unsent']);
  const v = liveView({ decisions: [], details: {}, task_table: rows, feed: { watch_synced_at: ago(47) } }, NOW);
  assert.deepEqual(v.watcher_down, { since: ago(47), unsent: 1 });
  synced(db, ago(1));
  assert.equal(taskTableOf(db, { decisions: [], details: {} }, {}, NOW).some((r) => r.id === 'watcher:down'), false);
  assert.equal('watcher_down' in liveView({ decisions: [], details: {}, task_table: [], feed: { watch_synced_at: ago(1) } }, NOW), false);
});

test('liveView without the In flight row still flags a stale feed.watch_synced_at (count unknown); no sync time, no banner', () => {
  assert.deepEqual(liveView({ decisions: [], details: {}, feed: { watch_synced_at: ago(11) } }, NOW).watcher_down, { since: ago(11), unsent: null });
  assert.equal('watcher_down' in liveView({ decisions: [], details: {}, feed: { watch_synced_at: ago(10) } }, NOW), false);
  assert.equal('watcher_down' in liveView({ decisions: [], details: {}, feed: null }, NOW), false);
  assert.equal(watcherDownOf({}, NOW), null);
});

test.after(() => clearLiveWorkCache());
