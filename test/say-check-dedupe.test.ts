// DE-72: one statement covers every failed check of one PR head. Engineer said the same thing once per failed check, seconds apart, after one
// wake that carried all of them. Exact activity texts from Dec 31 2026 (board activity 5284-5295, 5334-5337).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { isFailedCheckRef, normalizeCheckLabels, postNotice } from '../src/notices.ts';

type Db = ReturnType<typeof open>;
const fresh = () => open(join(mkdtempSync(join(tmpdir(), 'ab-say-check-')), 'board.db'));
const withAsks = (db: Db, asks: unknown[]) => db.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'T')").run(JSON.stringify({ decisions: [], asks }));
const feedHeads = (db: Db, heads: Record<number, string>) => db.prepare("INSERT OR REPLACE INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'T')")
  .run(JSON.stringify({ mine: Object.entries(heads).map(([n, sha]) => ({ repo_full: 'ROWSHR/rows-backend', number: Number(n), head_sha: sha })) }));
const wakeAt = (db: Db, key: string, pr: string, at: string) =>
  db.prepare("INSERT OR REPLACE INTO wake_targets (key, kind, bot, item_key, pr, label, ask_ids, woken_at, retries, state, updated_at) VALUES (?, 'pr', 'Engineer', ?, ?, 'x', '[]', ?, 0, 'waiting', ?)").run('w:' + key, key, pr, at, at);
const sayAt = (db: Db, ref: string, text: string, at: string, o: Record<string, unknown> = {}) =>
  postNotice(db, { bot: 'Engineer', text, link: ref, itemKey: ref, kind: 'bot.statement', dedupe: true, at, ...o });
const statements = (db: Db) => (db.prepare("SELECT item_key FROM activity_log WHERE kind = 'bot.statement' ORDER BY id").all() as { item_key: string }[]).map((r) => r.item_key);
const isDup = (r: ReturnType<typeof postNotice>, first: ReturnType<typeof postNotice>) => {
  assert.equal(r.channel === 'activity' && r.reason, 'duplicate');
  assert.equal(r.channel === 'activity' && r.duplicate_of, first.channel === 'activity' ? first.activity_id : -1);
};
const chk = (pr: number, check: string) => 'chk:rows-backend/' + pr + ':' + encodeURIComponent(check);
const HEAD_2027 = '77ecacd5652b343d2da7368ef8fa41787ced12b1';
const HEAD_2104 = '5ae3bf19504baaf4732dd89c09b94a6da930e299';

const TXT_5334 = "This isn't flaky. [#2027](https://github.com/ROWSHR/rows-backend/pull/2027) at 77ecacd has 3 real failures from dev's new strict lazy-loading check, all in code or tests this PR added: PayPeriod::company in the carry-over test, and AccrualPolicy::accrualCategory in TimecardEntry.\n\nA fix with eager loads is being built and goes out under your standing OK for failing tests.";
const run2104 = (n: number) => 'Run ' + n + " on [#2104](https://github.com/ROWSHR/rows-backend/pull/2104) has 2 real failures in this PR's code. One is a JobApplication service test that hits the stale SSN link check, and the other is a controller test that dev's new strict lazy-loading check catches on companyPosition.\n\nA fix is being built, and it goes out under your standing OK for failing tests.";
const same2104 = (n: number) => 'Run ' + n + " on [#2104](https://github.com/ROWSHR/rows-backend/pull/2104) at 5ae3bf1 has the same 2 failures as the other runs: the stale SSN link check in a JobApplication service test, and dev's strict lazy-loading check on companyPosition. Both are being fixed at the root, and the fix goes out under your standing OK for failing tests.";
const TXT_5294 = 'Pushed 978e5ef on [#2104](https://github.com/ROWSHR/rows-backend/pull/2104). A test that came in with dev gave the linked employee a random SSN, so the stale link check correctly refused it; the test now uses the real SSN. The update response now eager loads companyPosition, and the response itself is unchanged.\n\nAll 600 tests in the four affected files pass locally. Pushed under your standing OK for failing tests.';

test('failed-check refs and label normalization', () => {
  for (const k of [chk(2104, 'Flaky Test Check (Run 9)'), 'ci:rows-backend/2104:test', 'blk:rows-backend/2104:failed_check:5ae3bf1:test', 'decision:engineer-prc-2104-blk-failed-check-flaky-test-check-run-9-5ae3bf1']) assert.ok(isFailedCheckRef(k), k);
  for (const k of ['claude:0a1c8067', 'blk:rows-backend/2104:conflict:5ae3bf1:conflict', 'pr:rows-backend/2104', null]) assert.ok(!isFailedCheckRef(k), String(k));
  assert.equal(normalizeCheckLabels(run2104(10)), normalizeCheckLabels(run2104(9)));
  assert.notEqual(normalizeCheckLabels(run2104(9)), normalizeCheckLabels(run2104(9).replace('2 real', '3 real')));
});

test('#2027 5334-5337: four identical Engineer statements on four failed checks of one head keep only the first', () => {
  const db = fresh();
  try {
    withAsks(db, []);
    feedHeads(db, { 2027: HEAD_2027 });
    // The one wake (bot_wake_log 3936, 07:51:12Z) that carried all four checks came before the first line.
    for (const c of ['Flaky Test Check (Run 1)', 'Flaky Test Check (Run 2)', 'Flaky Test Check (Run 10)', 'test']) wakeAt(db, chk(2027, c), 'rows-backend#2027', '2026-12-31T07:51:12.000Z');
    const a = sayAt(db, chk(2027, 'Flaky Test Check (Run 1)'), TXT_5334, '2026-12-31T07:51:48.726Z');
    isDup(sayAt(db, chk(2027, 'Flaky Test Check (Run 2)'), TXT_5334, '2026-12-31T07:51:51.666Z'), a);
    isDup(sayAt(db, chk(2027, 'Flaky Test Check (Run 10)'), TXT_5334, '2026-12-31T07:51:54.650Z'), a);
    isDup(sayAt(db, chk(2027, 'test'), TXT_5334, '2026-12-31T07:51:57.656Z'), a);
    assert.equal(statements(db).length, 1);
  } finally { db.close(); }
});

test('#2104: lines that differ only by the run label collapse (chk: refs, decision:...-blk-failed-check-... cards); identical push lines under claude: and chk: collapse', () => {
  const db = fresh();
  try {
    withAsks(db, []);
    feedHeads(db, { 2104: HEAD_2104 });
    const a = sayAt(db, chk(2104, 'Flaky Test Check (Run 10)'), run2104(10), '2026-12-31T02:07:01.707Z');
    isDup(sayAt(db, chk(2104, 'Flaky Test Check (Run 9)'), run2104(9), '2026-12-31T02:07:05.629Z'), a);
    const card = (n: number) => 'decision:engineer-prc-2104-blk-failed-check-flaky-test-check-run-' + n + '-5ae3bf1';
    const b = sayAt(db, card(1), same2104(1), '2026-12-31T02:24:16.077Z');
    isDup(sayAt(db, card(6), same2104(6), '2026-12-31T02:24:19.204Z'), b);
    isDup(sayAt(db, card(7), same2104(7), '2026-12-31T02:24:22.174Z'), b);
    isDup(sayAt(db, card(9), same2104(9), '2026-12-31T02:24:26.012Z'), b);
    const c = sayAt(db, 'claude:0a1c8067-3f66-4655-b948-7cd292a74ddd', TXT_5294, '2026-12-31T02:28:40.118Z');
    isDup(sayAt(db, chk(2104, 'Flaky Test Check (Run 10)'), TXT_5294, '2026-12-31T02:28:43.094Z'), c);
    assert.equal(statements(db).length, 3, 'one statement per distinct thing said');
  } finally { db.close(); }
});

test('a line that differs in substance, another head, another PR, another bot, or one Eric asked for (--answers / --eric-said) is kept', () => {
  const db = fresh();
  try {
    withAsks(db, [{ id: 'ask-ci', item_key: 'decision:eric-ci-question', at: '2026-12-31T02:00:00.000Z', kind: 'custom', text: 'What is failing on Run 9?' }]);
    feedHeads(db, { 2104: HEAD_2104, 2027: HEAD_2027 });
    sayAt(db, chk(2104, 'Flaky Test Check (Run 10)'), run2104(10), '2026-12-31T02:07:01.000Z');
    sayAt(db, chk(2104, 'Flaky Test Check (Run 9)'), run2104(9).replace('2 real failures', '3 real failures'), '2026-12-31T02:07:05.000Z');
    assert.equal(statements(db).length, 2, 'another count is another statement');
    sayAt(db, chk(2104, 'Flaky Test Check (Run 8)'), run2104(8), '2026-12-31T02:07:06.000Z', { bot: 'QA' });
    assert.equal(statements(db).length, 3, 'another bot');
    sayAt(db, chk(2027, 'Flaky Test Check (Run 7)'), run2104(7).replaceAll('2104', '2027'), '2026-12-31T02:07:07.000Z');
    assert.equal(statements(db).length, 4, 'another PR');
    const asked = sayAt(db, chk(2104, 'Flaky Test Check (Run 9)'), run2104(9), '2026-12-31T02:07:08.000Z', { answers: 'ask-ci' });
    assert.equal(asked.channel, 'notification', 'a line answering Eric (--answers) is never dropped');
    const said = sayAt(db, chk(2104, 'Flaky Test Check (Run 6)'), run2104(6), '2026-12-31T02:07:09.000Z', { ericSaid: 'Eric asked in chat for one line per run' });
    assert.equal(said.channel, 'notification', '--eric-said is never dropped');
    feedHeads(db, { 2104: '978e5ef000000000000000000000000000000000', 2027: HEAD_2027 });
    sayAt(db, chk(2104, 'Flaky Test Check (Run 5)'), run2104(5), '2026-12-31T02:07:10.000Z');
    assert.equal(statements(db).length, 5, 'a new head is its own line');
    sayAt(db, chk(2104, 'Flaky Test Check (Run 4)'), run2104(4), '2026-12-31T02:13:00.000Z');
    assert.equal(statements(db).length, 6, 'after the window a line is kept');
  } finally { db.close(); }
});

test('ab say: per-check duplicates collapse to one statement while every --ref keeps its completion record', () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-say-check-cli-')), 'board.db');
  const db = open(dbPath);
  try {
    feedHeads(db, { 2027: HEAD_2027 });
    const refs = ['Flaky Test Check (Run 1)', 'Flaky Test Check (Run 2)', 'Flaky Test Check (Run 10)', 'test'].map((c) => chk(2027, c));
    const outs = refs.map((ref) => {
      const r = spawnSync(process.execPath, ['bin/ab.mjs', 'say', '--bot', 'Engineer', '--ref', ref, '--text', TXT_5334], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      return JSON.parse(r.stdout.trim().split('\n').at(-1)!);
    });
    assert.deepEqual(outs.map((o) => !!o.deduped), [false, true, true, true]);
    const done = (db.prepare("SELECT item_key FROM completion_records WHERE outcome = 'done' ORDER BY id").all() as { item_key: string }[]).map((r) => r.item_key);
    assert.deepEqual(done, refs, 'proof per item still works');
    assert.equal((db.prepare("SELECT count(*) AS n FROM activity_log WHERE kind = 'bot.statement'").get() as { n: number }).n, 1);
  } finally { db.close(); }
});
