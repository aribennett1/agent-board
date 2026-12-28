import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { recordWakeTarget } from '../src/bot-wake.ts';
import { claudeItemDone, claudeRun } from '../src/claude-item.ts';
import { runRewakes } from '../src/rewake.ts';
import { saveHandoff } from '../src/item-brief.ts';

// Card eggbot-bots-claude-item-autoclose (Eric, Dec 17 2026 2:02 PM ET): a "Claude Code finished" item closes once the run's work is pushed or handed off.
delete process.env.AB_LEGACY_REWAKE;
const runs = mkdtempSync(join(tmpdir(), 'claude-runs-'));
process.env.CLAUDE_RUNS_DIR = runs;

const MIN = 60_000;
const T0 = Date.parse('2026-12-17T15:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const ID = '9b5c8b6f-8688-4dea-b8f7-8c777cc33c4d';
const HEAD = '0e8005aada903b853b686a9dd20d81540c6629db';
const PR = 'rows-backend#2104';

function run(id = ID, endedAt = iso(T0 + 3 * MIN), head = HEAD) {
  mkdirSync(join(runs, id), { recursive: true });
  writeFileSync(join(runs, id, 'meta.json'), JSON.stringify({ launch_id: id, ended_at: endedAt }));
  writeFileSync(join(runs, id, 'result.json'), JSON.stringify({ launch_id: id, status: 'ok', head_after: head, pr: '2104' }));
}

function setup(pr = PR, id = ID, wokenAt = T0 + 5 * MIN) {
  const db = open(':memory:');
  db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(iso(T0 - 60 * MIN));
  db.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const key = 'claude:' + id;
  recordWakeTarget(db, { kind: 'pr', bot: 'Engineer', item_key: key, pr, label: 'Claude Code finished on ROWS-5832', wake_kind: 'act', item_kind: 'claude_code', item_ref: key }, iso(wokenAt));
  const target = { bot: 'Engineer', item_key: key, pr, woken_at: iso(wokenAt) };
  const commit = (prName: string, at: number, sha: string) =>
    db.prepare("INSERT INTO ticket_events (ticket, kind, at, detail, source_key) VALUES ('ROWS-5832', 'pr.commit', ?, ?, ?)").run(iso(at), JSON.stringify({ pr: prName, sha }), 'k:' + prName + ':' + at + sha);
  const handoff = (item: string, bot: string, at: number) => saveHandoff(db, { item, bot, note: 'Merged dev, pushed.', head_sha: null, at: iso(at) });
  const sent: unknown[] = [];
  const pass = (ms: number) => runRewakes(db, new Date(ms), async (p) => (sent.push(p), true));
  const state = () => (db.prepare('SELECT state FROM wake_targets WHERE item_key = ?').get(key) as { state: string }).state;
  return { db, target, commit, handoff, sent, pass, state };
}

test('the run files give its end time and head; a missing run gives nulls', () => {
  run();
  const none = { command: null, work_category: null, bot: null, repo: null, worktree: null };
  assert.deepEqual(claudeRun('claude:' + ID, runs), { ended_at: iso(T0 + 3 * MIN), head_after: HEAD, pr: PR, ticket: null, branch: null, ...none });
  assert.deepEqual(claudeRun('claude:nope', runs), { ended_at: null, head_after: null, pr: null, ticket: null, branch: null, ...none });
  assert.deepEqual(claudeRun('ticket:ROWS-1', runs), { ended_at: null, head_after: null, pr: null });
});

test('push: a commit on the PR after the run ended closes the item, even one that landed before the wake', () => {
  run();
  const e = setup();
  assert.equal(claudeItemDone(e.db, e.target, runs), null);
  e.commit(PR, T0 + 4 * MIN, 'abc1234'); // after the run ended (3 min), before the wake (5 min)
  assert.equal(claudeItemDone(e.db, e.target, runs), 'pushed');
});

test("push: the PR's head becoming the run's head closes it", () => {
  run();
  const e = setup();
  e.commit(PR, T0 - 10 * MIN, HEAD.slice(0, 10));
  assert.equal(claudeItemDone(e.db, e.target, runs), 'pushed');
});

test('handoff: Engineer writing ab handoff on the PR after the run ended closes it', () => {
  run();
  const e = setup();
  e.handoff(PR, 'Engineer', T0 + 6 * MIN);
  assert.equal(claudeItemDone(e.db, e.target, runs), 'handoff');
});

test('negative: an unrelated PR, another bot, an old handoff, or an old commit leaves it open', () => {
  run();
  const e = setup();
  e.commit('rows-backend#2384', T0 + 6 * MIN, 'abc1234'); // another PR
  e.commit(PR, T0 + 1 * MIN, 'def5678'); // the PR, but before the run ended: not this run's push
  e.handoff('rows-backend#2384', 'Engineer', T0 + 6 * MIN); // another PR
  e.handoff(PR, 'QA', T0 + 6 * MIN); // another bot
  e.handoff(PR, 'Engineer', T0 + 1 * MIN); // written while the run was still going
  assert.equal(claudeItemDone(e.db, e.target, runs), null);
  assert.equal(claudeItemDone(e.db, { ...e.target, item_key: 'chk:rows-backend/2104:test' }, runs), null, 'only claude: items');
});

test('an older target with no PR uses the run\'s own PR', () => {
  run();
  const e = setup();
  e.commit(PR, T0 + 4 * MIN, 'abc1234');
  assert.equal(claudeItemDone(e.db, { ...e.target, pr: null }, runs), 'pushed');
});

test('a waiting item with its work pushed closes as acted and never sends a reminder', async () => {
  run();
  const e = setup();
  e.commit(PR, T0 + 4 * MIN, 'abc1234');
  await e.pass(T0 + 5 * MIN + 3 * 60 * MIN);
  assert.equal(e.state(), 'acted');
  assert.equal(e.sent.length, 0);
});

test('a waiting item with a handoff closes as acted; with neither it is still handled the old way (not closed by this)', async () => {
  run();
  const a = setup();
  a.handoff(PR, 'Engineer', T0 + 8 * MIN);
  await a.pass(T0 + 3 * 60 * MIN);
  assert.equal(a.state(), 'acted');
  assert.equal(a.sent.length, 0);

  const other = '11111111-2222-3333-4444-555555555555';
  run(other, iso(T0 + 3 * MIN), 'f'.repeat(40));
  const b = setup(PR, other);
  await b.pass(T0 + 3 * 60 * MIN);
  assert.notEqual(b.state(), 'acted', 'nothing pushed or handed off: stays open for the reminder or stuck path');
});

// EGG-DEC24-2: runs launched before the PR existed (pr null; ROWS-7304 runs 265cb002 / 36d79cf8, draft #2721 opened Dec 23 2026 5:46 PM ET)
// stayed open and got a reminder. The PR opened later for the run's ticket, with the run's head or on its branch, now closes them.
const NOPR_ID = '36d79cf8-e42e-41c1-858a-4987a189c867';
const NOPR_HEAD = '48a29a89f39c1d2e3f4a5b6c7d8e9f0a1b2c3d4e';
const BRANCH = 'ericb/ROWS-7304-require-standard-hours-to-activate';
function runNoPr(id = NOPR_ID, head = NOPR_HEAD) {
  mkdirSync(join(runs, id), { recursive: true });
  writeFileSync(join(runs, id, 'meta.json'), JSON.stringify({ launch_id: id, ended_at: iso(T0 + 3 * MIN), pr: null, ticket: 'ROWS-7304', branch: BRANCH }));
  writeFileSync(join(runs, id, 'result.json'), JSON.stringify({ launch_id: id, status: 'ok', head_after: head, pr: null, ticket: 'ROWS-7304', branch: BRANCH }));
}
function setupNoPr(id = NOPR_ID) {
  const e = setup(null as unknown as string, id);
  const ev = (ticket: string, kind: string, prName: string, at: number, sha: string) =>
    e.db.prepare('INSERT INTO ticket_events (ticket, kind, at, detail, source_key) VALUES (?, ?, ?, ?, ?)').run(ticket, kind, iso(at), JSON.stringify({ pr: prName, link: 'https://github.com/o/' + prName, sha }), 'k:' + kind + prName + at + sha);
  const feed = (prs: object[]) => e.db.prepare("INSERT OR REPLACE INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'now')").run(JSON.stringify({ mine: prs, others: [] }));
  return { ...e, ev, feed };
}

test('no PR: the run reads its ticket and branch from meta.json', () => {
  runNoPr();
  assert.deepEqual(claudeRun('claude:' + NOPR_ID, runs), { ended_at: iso(T0 + 3 * MIN), head_after: NOPR_HEAD, pr: null, ticket: 'ROWS-7304', branch: BRANCH, command: null, work_category: null, bot: null, repo: null, worktree: null });
});

test('no PR: a pr.opened for the run\'s ticket after the run ended, at the run\'s head, closes it as pushed', async () => {
  runNoPr();
  const e = setupNoPr();
  assert.equal(claudeItemDone(e.db, e.target, runs), null);
  e.ev('ROWS-7304', 'pr.opened', 'rows-backend#2721', T0 + 4 * 60 * MIN, NOPR_HEAD);
  assert.equal(claudeItemDone(e.db, e.target, runs), 'pushed');
  await e.pass(T0 + 5 * MIN + 5 * 60 * MIN);
  assert.equal(e.state(), 'acted');
  assert.equal(e.sent.length, 0, 'no reminder');
});

test('no PR: a PR opened on the run\'s branch (feed) with later commits on top also closes it; a handoff on that PR closes it too', () => {
  runNoPr();
  const e = setupNoPr();
  e.ev('ROWS-7304', 'pr.opened', 'rows-backend#2721', T0 + 60 * MIN, 'c'.repeat(40));
  assert.equal(claudeItemDone(e.db, e.target, runs), null, 'other head and no feed row: not provably this run\'s PR');
  e.feed([{ repo: 'rows-backend', number: 2721, branch: BRANCH, head_sha: 'c'.repeat(40) }]);
  assert.equal(claudeItemDone(e.db, e.target, runs), 'pushed');

  const other = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  runNoPr(other);
  const h = setupNoPr(other);
  h.ev('ROWS-7304', 'pr.opened', 'rows-backend#2721', T0 - 60 * MIN, NOPR_HEAD.slice(0, 12)); // opened before the run ended
  assert.equal(claudeItemDone(h.db, h.target, runs), 'pushed', 'its head is the run\'s head');
});

test('no PR: no later PR leaves it open; another ticket\'s PR at the same time, or another PR on the ticket with other commits, does not close it', () => {
  runNoPr();
  const e = setupNoPr();
  assert.equal(claudeItemDone(e.db, e.target, runs), null);
  e.ev('ROWS-9999', 'pr.opened', 'rows-backend#2800', T0 + 60 * MIN, 'd'.repeat(40)); // unrelated ticket
  e.ev('ROWS-9999', 'pr.commit', 'rows-backend#2800', T0 + 61 * MIN, 'e'.repeat(40));
  e.ev('ROWS-7304', 'pr.opened', 'widgets#12', T0 + 60 * MIN, 'f'.repeat(40)); // same ticket, other head, not on the run's branch
  e.feed([{ repo: 'rows-backend', number: 2800, branch: BRANCH, head_sha: 'e'.repeat(40) }, { repo: 'widgets', number: 12, branch: 'someone/ROWS-7304-other', head_sha: 'f'.repeat(40) }]);
  e.handoff('rows-backend#2800', 'Engineer', T0 + 62 * MIN);
  assert.equal(claudeItemDone(e.db, e.target, runs), null);
});

test('an item the board already gave up on closes once its work is pushed, so it leaves the stuck lists', async () => {
  run();
  const e = setup();
  e.db.prepare("UPDATE wake_targets SET state = 'gave-up', cause = 'no change after re-wake' WHERE item_key = ?").run(e.target.item_key);
  await e.pass(T0 + 3 * 60 * MIN);
  assert.equal(e.state(), 'gave-up', 'no push or handoff yet');
  e.handoff(PR, 'Engineer', T0 + 3 * 60 * MIN + MIN);
  await e.pass(T0 + 3 * 60 * MIN + 2 * MIN);
  assert.equal(e.state(), 'acted');
});
