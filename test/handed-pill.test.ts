import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { clearLiveWorkCache, handedItems, liveRuns, liveWorkFor, type LiveWorkEnv } from '../src/live-work.ts';
import { botStatus } from '../src/bot-status.ts';
import { ensureWorkLedger } from '../src/work-ledger.ts';

// The "Handed to Engineer" pill: bot_status.handed lists PRs woken or dispatched to a bot that no live run is on yet. Synthetic data only (acme/app).

const NOW = new Date('2026-12-13T03:00:00.000Z'); // 10:00 PM ET on Dec 12
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
type Db = ReturnType<typeof open>;

function runsDir(runs: Record<string, Record<string, unknown>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'handed-runs-'));
  for (const [id, meta] of Object.entries(runs)) {
    mkdirSync(join(dir, id));
    writeFileSync(join(dir, id, 'meta.json'), JSON.stringify({ launch_id: id, bot: 'Engineer', status: 'running', ...meta }));
  }
  return dir;
}
const EMPTY = mkdtempSync(join(tmpdir(), 'handed-empty-'));
const envOf = (dir: string, o: Partial<LiveWorkEnv> & { alivePids?: number[] } = {}): LiveWorkEnv => ({
  runsDir: dir, now: NOW, runsCacheMs: 0, alive: (p) => (o.alivePids ?? []).includes(p), groupAlive: () => false, unpushed: () => null, worktrees: () => new Map(), ...o,
});
const prRow = (n: number) => ({ repo: 'app', repo_full: 'acme/app', number: n, title: 'Change ' + n, link: 'https://github.com/acme/app/pull/' + n, state: 'ready', ci: 'failing', branch: 'b-' + n, base: 'main', head_sha: 'aaa1111', updated_at: ago(600) });
function seed(mine: unknown[] | null): Db {
  const db = open(':memory:');
  ensureWorkLedger(db);
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify(mine ? { tickets: [], mine, others: [], github: { ok: true } } : {}), ago(0));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ updated_at: ago(0), decisions: [], glance: {} }), ago(0));
  return db;
}
let k = 0;
const wake = (db: Db, pr: string, at: string, o: { state?: string; bot?: string; kind?: string } = {}) =>
  db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, link, woken_at, state, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)")
    .run('k' + ++k, o.kind ?? 'pr', o.bot ?? 'Engineer', 'chk:' + pr, pr, 'PR ' + pr, at, o.state ?? 'waiting', at);
const work = (db: Db, pr: string, o: { state?: string; owner?: string; dispatched?: string | null } = {}) =>
  db.prepare("INSERT INTO work_items (id, kind, pr, owner, state, attempts, first_seen_at, updated_at, dispatched_at) VALUES (?, 'failed_check', ?, ?, ?, 0, ?, ?, ?)")
    .run('w' + ++k, pr, o.owner ?? 'Engineer', o.state ?? 'working', ago(3000), ago(0), o.dispatched === undefined ? ago(5) : o.dispatched);
const say = (db: Db, pr: string, at: string) =>
  db.prepare("INSERT INTO activity_log (at, bot, kind, category, item_key, pr, text, template, data, source) VALUES (?, 'Engineer', 'bot.statement', 'status', 'x', ?, 'on it', 't', '{}', 'bot')").run(at, pr);

test('handed: one entry per PR at its newest wake, oldest first; open wakes and dispatched working items both count', () => {
  const db = seed([prRow(10), prRow(11), prRow(15)]);
  wake(db, 'app#10', ago(25)); wake(db, 'app#10', ago(10)); // re-wake: the newer one counts
  wake(db, 'app#11', ago(19), { state: 'woken' });
  work(db, 'app#15'); // ledger dispatch, no wake row
  const h = handedItems(db, 'Engineer', [], [prRow(10), prRow(11), prRow(15)], envOf(EMPTY));
  assert.deepEqual(h.map((x) => [x.label, x.woken_at, x.stalled]), [['#11', ago(19), false], ['#10', ago(10), false], ['#15', ago(5), false]]);
  assert.equal(h[0].title, 'Change 11');
  assert.equal(h[0].link, 'https://github.com/acme/app/pull/11');
});

test('handed leaves out acted wakes, other bots, ask wakes, undispatched or non-working items, closed PRs and PRs with a live run', () => {
  clearLiveWorkCache();
  const feed = [prRow(10), prRow(20), prRow(21), prRow(22), prRow(23), prRow(24)];
  const db = seed(feed);
  wake(db, 'app#10', ago(5)); // the one that stays
  wake(db, 'app#20', ago(5), { state: 'acted' });
  wake(db, 'app#21', ago(5), { bot: 'QA' });
  work(db, 'app#22', { dispatched: null });
  work(db, 'app#23', { state: 'waiting' });
  wake(db, 'app#99', ago(5)); // not in feed.mine: closed or merged
  wake(db, 'app#24', ago(5)); // a live run is on it: green pill only
  const dir = runsDir({ r24: { pr: '24', branch: 'b-24', started_at: ago(3), monitor_pid: 524 } });
  const env = envOf(dir, { alivePids: [524] });
  const h = handedItems(db, 'Engineer', liveRuns(env), feed, env);
  assert.deepEqual(h.map((x) => x.label), ['#10']);
  // Without a feed list nothing is filtered as closed.
  assert.deepEqual(handedItems(db, 'Engineer', liveRuns(env), null, env).map((x) => x.label).sort(), ['#10', '#99']);
});

test('stalled: handed over 30 minutes ago with no say, note or unpushed commits since; agrees with the row chip', () => {
  const feed = [prRow(30), prRow(31), prRow(32), prRow(33)];
  const db = seed(feed);
  wake(db, 'app#30', ago(45)); // nothing since: stalled
  wake(db, 'app#31', ago(45)); say(db, 'app#31', ago(20)); // said something since: not stalled
  wake(db, 'app#32', ago(45)); // unpushed commits in its worktree: not stalled
  wake(db, 'app#33', ago(29)); // under 30 minutes: not stalled yet
  const env = envOf(EMPTY, { worktrees: () => new Map([['b-32', '/w/32']]), unpushed: (_wt, b) => (b === 'b-32' ? 2 : 0) });
  const h = Object.fromEntries(handedItems(db, 'Engineer', [], feed, env).map((x) => [x.label, x.stalled]));
  assert.deepEqual(h, { '#30': true, '#31': false, '#32': false, '#33': false });
  assert.equal(liveWorkFor(db, { repo: 'app', repo_full: 'acme/app', number: 30, branch: 'b-30' }, env, [])?.kind, 'not_picked_up');
  assert.equal(liveWorkFor(db, { repo: 'app', repo_full: 'acme/app', number: 31, branch: 'b-31' }, env, [])?.kind, 'working');
});

test('bot_status: handed shows with no live run, never repeats a live PR, and is absent when empty', () => {
  clearLiveWorkCache();
  const db = seed([prRow(40), prRow(41)]);
  wake(db, 'app#40', ago(12)); wake(db, 'app#41', ago(8));
  const none = Object.fromEntries(botStatus(db, envOf(EMPTY)).map((s) => [s.bot, s]));
  assert.equal(none.Engineer.live, undefined);
  assert.deepEqual(none.Engineer.handed?.map((h) => h.label), ['#40', '#41']);
  assert.equal(none.Engineer.state, 'working');
  assert.equal(none.QA.handed, undefined);

  clearLiveWorkCache();
  const dir = runsDir({ r41: { pr: '41', branch: 'b-41', started_at: ago(2), monitor_pid: 541 } });
  const withRun = Object.fromEntries(botStatus(db, envOf(dir, { alivePids: [541] })).map((s) => [s.bot, s]));
  assert.deepEqual(withRun.Engineer.live?.map((r) => r.pr), [41]);
  assert.deepEqual(withRun.Engineer.handed?.map((h) => h.label), ['#40']);
});
