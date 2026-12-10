import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { ACT_HEADER, ACT_PROOF, FYI_HEADER, trackActWake, withWake } from '../src/bot-wake.ts';
import { ACT_RETRY_MS, runRewakes, type RewakePayload } from '../src/rewake.ts';
import { autoNudgeLabel, taskTable } from '../src/task-table.ts';

// These tests cover the reminder mechanics, kept behind AB_LEGACY_REWAKE=1 (rollback). The default is no re-wakes: test/ecost-admin.test.ts.
process.env.AB_LEGACY_REWAKE ??= '1';

// Act-wake header and answered-card re-wake: an answer is tracked at delivery, shows auto-nudge in In flight,
// and is re-woken after 30 minutes unless a card reply lands. Synthetic fixtures only.

type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z'); // Thursday 5 AM ET
const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

test('an act wake leads with the ACTION REQUIRED header, lists item ids, and says what counts as proof; an fyi wake stays quiet', () => {
  const items = [
    { key: 'decision:c1', kind: 'answer', ref: 'decision:c1 – Eric\'s answer on "Push it?"', link: null },
    { key: 'decision:c2', kind: 'answer', ref: 'decision:c2 – Eric\'s answer on "Ship?"', link: 'https://example.test/c2' },
  ];
  const act = withWake({ event: 'decision.answered', instruction: 'Act on his words.' }, 'act', items);
  assert.equal(act.wake, 'act');
  assert.equal(
    act.instruction,
    `${ACT_HEADER}\n- decision:c1 – Eric's answer on "Push it?"\n- decision:c2 – Eric's answer on "Ship?" https://example.test/c2\n${ACT_PROOF}\n\nAct on his words.`,
  );
  assert.match(act.instruction, /decision:c1/);
  assert.match(act.instruction, /decision:c2/);
  assert.equal(act.instruction.startsWith(ACT_HEADER), true);
  assert.ok(act.instruction.includes(ACT_PROOF));
  const fyi = withWake({ event: 'decision.not_relevant', instruction: 'The card is closed.' }, 'fyi', items.slice(0, 1));
  assert.equal(fyi.wake, 'fyi');
  assert.ok(fyi.instruction.startsWith(`${FYI_HEADER}\n- decision:c1`));
  assert.equal(fyi.instruction.includes(ACT_PROOF), false);
  assert.equal(fyi.instruction.includes('ACTION REQUIRED'), false);
});

test('an answered-card wake is tracked at delivery: In flight shows auto-nudge, and it re-wakes after 30 minutes without a card reply', async () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(iso(T0 - 60 * MIN));
  const card = { id: 'c1', title: 'Push the cap fix', question: 'Push it?', options: [] };
  const ask = { id: 'c1:answer', at: iso(T0), item_key: 'decision:c1', label: 'Push the cap fix', kind: 'answer', text: 'Push it', to_bot: 'Engineer' };
  const put = (b: Json) => db.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(b));
  put({ decisions: [card], asks: [ask] });

  trackActWake(db, {
    bot: 'Engineer',
    item: { key: 'decision:c1', kind: 'answer', ref: 'decision:c1 – Eric\'s answer on "Push the cap fix"', link: null },
    askId: 'c1:answer',
    label: 'Push the cap fix',
    at: iso(T0),
  });
  const target = db.prepare("SELECT bot, item_key, state, retries, wake_kind, item_kind, woken_at FROM wake_targets").get() as Json;
  assert.deepEqual(
    { bot: target.bot, item_key: target.item_key, state: target.state, retries: target.retries, wake_kind: target.wake_kind, item_kind: target.item_kind, woken_at: target.woken_at },
    { bot: 'Engineer', item_key: 'decision:c1', state: 'waiting', retries: 0, wake_kind: 'act', item_kind: 'answer', woken_at: iso(T0) },
  );

  const rows = taskTable({
    now: new Date(T0 + MIN),
    decisions: [card], details: {}, mine: [], planner: [],
    targets: db.prepare('SELECT key, bot, kind, item_key, label, link, woken_at, retries, state, wake_kind FROM wake_targets').all() as Json[],
    outbox: [], entries: [],
  });
  const inflight = rows.find((r) => r.id.includes('decision:c1') || r.title === 'Push the cap fix');
  assert.ok(inflight, `expected an In flight row, got ${rows.map((r) => r.id).join(',')}`);
  assert.equal(inflight.state, 'working');
  assert.match(inflight.next?.label ?? '', /^auto-nudged 0×, next at /);
  assert.equal(inflight.next?.label, autoNudgeLabel(0, new Date(T0 + ACT_RETRY_MS), new Date(T0 + MIN)));

  const sent: RewakePayload[] = [];
  const run = (ms: number) => runRewakes(db, new Date(ms), async (p) => (sent.push(p as RewakePayload), true));
  assert.deepEqual(await run(T0 + ACT_RETRY_MS - MIN), []);
  assert.equal(sent.length, 0);

  assert.deepEqual(await run(T0 + ACT_RETRY_MS + MIN), []);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event, 'ask.rewake');
  assert.equal(sent[0].to_bot, 'Engineer');
  assert.equal(sent[0].item_key, 'decision:c1');
  assert.match(sent[0].instruction, /Reminder 1 of 3/);
  assert.ok(sent[0].instruction.startsWith(ACT_HEADER), sent[0].instruction);
  assert.ok(sent[0].instruction.includes(ACT_PROOF), sent[0].instruction);
  assert.equal((db.prepare("SELECT retries, state FROM wake_targets WHERE item_key = 'decision:c1'").get() as Json).retries, 1);

  // A card reply after the re-wake is proof: no further reminder.
  db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ at: iso(T0 + ACT_RETRY_MS + 2 * MIN), op: 'reply', key: 'decision:c1' }));
  assert.deepEqual(await run(T0 + ACT_RETRY_MS * 2 + MIN), []);
  assert.equal(sent.length, 1);
  assert.equal((db.prepare("SELECT state FROM wake_targets WHERE item_key = 'decision:c1'").get() as Json).state, 'acted');
});
