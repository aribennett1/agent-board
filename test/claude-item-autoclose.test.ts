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
  assert.deepEqual(claudeRun('claude:' + ID, runs), { ended_at: iso(T0 + 3 * MIN), head_after: HEAD, pr: PR });
  assert.deepEqual(claudeRun('claude:nope', runs), { ended_at: null, head_after: null, pr: null });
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
