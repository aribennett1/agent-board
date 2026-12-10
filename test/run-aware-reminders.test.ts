import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { sendWake, type WakeTarget } from '../src/bot-wake.ts';
import { openTelemetryDb, _resetTelemetryForTests } from '../src/telemetry.ts';
import { runRewakes, unresponsiveCardId, ACT_RETRY_MS, MAX_BUSY_HOLD_MS, type BotRewakePayload, type RewakePayload } from '../src/rewake.ts';
import { runStateOf, BUSY_WINDOW_MS } from '../src/bot-activity.ts';
import { waitLine } from '../src/task-table.ts';

// These tests cover the reminder mechanics, kept behind AB_LEGACY_REWAKE=1 (rollback). The default is no re-wakes: test/ecost-admin.test.ts.
process.env.AB_LEGACY_REWAKE ??= '1';

// Run-aware reminders (Eric, Dec 4 2026, card grok-rewake-busy-bot): the reminder check reads the bot's ab calls (telemetry bot_turns).
// Busy (an ab call in the last 10 min) waits; never started re-wakes; ran-and-went-quiet sends the reminder. Synthetic fixtures.

type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z'); // Thursday 5 AM ET
const MIN = 60_000;
const DUE = T0 + ACT_RETRY_MS + MIN;
const iso = (ms: number) => new Date(ms).toISOString();
const PR = (n: number) => ({ kind: 'pr', bot: 'Engineer', item_key: `pr:rows-backend/${n}`, pr: `rows-backend#${n}`, link: `https://github.com/ROWSHR/rows-backend/pull/${n}`, label: `#${n} failed check`, wake_kind: 'act' }) as WakeTarget;

let tel = '';
beforeEach(() => {
  tel = join(mkdtempSync(join(tmpdir(), 'run-aware-')), 'telemetry.db');
  process.env.TELEMETRY_DB = tel;
  delete process.env.AB_TELEMETRY_DISABLE;
  _resetTelemetryForTests();
});

let inv = 0;
/** One ab call by `bot` at `ms` (its own turn row, as src/telemetry-turns.ts writes it). */
function abCall(bot: string, ms: number) {
  const db = openTelemetryDb(tel);
  try {
    db.prepare(`INSERT INTO bot_turns (bot, invocation_id, started_at, last_seen_at, start_hash, end_hash, start_cards_hash, start_heads_hash, start_ci_hash, end_cards_hash, end_heads_hash, end_ci_hash)
      VALUES (?, ?, ?, ?, 'h', 'h', 'h', 'h', 'h', 'h', 'h', 'h')`).run(bot, `inv-${++inv}`, iso(ms), iso(ms));
  } finally { db.close(); }
}

function setup() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(iso(T0 - 60 * MIN));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: (RewakePayload | BotRewakePayload)[] = [];
  const send = async (p: RewakePayload | BotRewakePayload) => (sent.push(p), true);
  const board = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json) as Json;
  return {
    db, sent,
    run: (ms: number) => runRewakes(db, new Date(ms), send),
    wake: (at: number, targets: WakeTarget[] = [PR(9027)]) => sendWake({ db, send: async () => true, payload: {}, task: 'pr-watch', bot: 'engineer', at: iso(at), refs: targets.map((t) => t.item_key), okLine: 'ok', failLine: 'fail', targets }),
    cards: (prefix: string) => (board().decisions as Json[]).filter((d) => d.id.startsWith(prefix)),
  };
}

const lastNoticeText = (db: any): string => {
  const rows = db.prepare('SELECT * FROM ui_notifications ORDER BY rowid DESC LIMIT 1').all() as Json[];
  return String(rows[0]?.text ?? rows[0]?.json ?? '');
};

test('runStateOf: not started, busy, quiet, unknown', () => {
  const woke = iso(T0), now = new Date(T0 + 40 * MIN);
  assert.equal(runStateOf(null, woke, now), 'not-started');
  assert.equal(runStateOf(iso(T0 - MIN), woke, now), 'not-started', 'a call before the wake is not this run');
  assert.equal(runStateOf(iso(now.getTime() - BUSY_WINDOW_MS + MIN), woke, now), 'busy');
  assert.equal(runStateOf(iso(T0 + 5 * MIN), woke, now), 'quiet');
  assert.equal(runStateOf(undefined, woke, now), 'unknown', 'telemetry off keeps the old behavior');
});

test('busy bot: the due reminder waits while it runs ab, then goes once it has been quiet 10 minutes', async () => {
  const e = setup();
  await e.wake(T0);
  abCall('Engineer', DUE - 3 * MIN);
  await e.run(DUE);
  assert.equal(e.sent.length, 0, 'busy: no reminder');
  await e.run(DUE - 3 * MIN + BUSY_WINDOW_MS - MIN);
  assert.equal(e.sent.length, 0, 'still inside the busy window');
  await e.run(DUE - 3 * MIN + BUSY_WINDOW_MS + MIN);
  assert.equal(e.sent.length, 1, 'quiet now: reminder 1 goes');
  assert.match(lastNoticeText(e.db), /Engineer ran after its last wake but did not act on the item\. Woke it again on #9027 failed check: reminder 1 of 3/);
});

test('never started: no ab call since the wake sends the reminder on time and says so', async () => {
  const e = setup();
  abCall('Engineer', T0 - 5 * MIN);
  await e.wake(T0);
  await e.run(DUE);
  assert.equal(e.sent.length, 1);
  assert.match(lastNoticeText(e.db), /Engineer has not started a run in the 30 minutes since its last wake\./);
});

test('a bot that never stops calling ab still gets its reminder once the busy hold runs out', async () => {
  const e = setup();
  await e.wake(T0);
  abCall('Engineer', DUE);
  await e.run(DUE + MIN);
  assert.equal(e.sent.length, 0, 'busy: held');
  const late = T0 + ACT_RETRY_MS + MAX_BUSY_HOLD_MS + MIN;
  abCall('Engineer', late - MIN);
  await e.run(late);
  assert.equal(e.sent.length, 1);
});

test('not-responding card keys off "no run started": a bot running ab between wakes is not unresponsive', async () => {
  const e = setup();
  await e.wake(T0, [PR(1)]);
  abCall('Engineer', T0 + 2 * MIN);
  await e.run(DUE); // reminder 1 (quiet since T0+2), the 2nd delivered wake
  abCall('Engineer', DUE + 2 * MIN);
  await e.run(DUE + ACT_RETRY_MS + MIN);
  assert.equal(e.cards(unresponsiveCardId('Engineer')).length, 0, 'it ran: no card');
  assert.equal(e.sent.length, 2, 'reminder 2 went instead');
});

test('In flight wait line shows the 3 states', () => {
  const woke = iso(T0), now = new Date(T0 + 40 * MIN);
  assert.equal(waitLine(null, woke, now), 'Run not started since the wake');
  assert.match(waitLine(iso(now.getTime() - 2 * MIN), woke, now), /^Busy, last ab call \d+:\d\d [AP]M ET$/);
  assert.equal(waitLine(iso(T0 + 5 * MIN), woke, now), 'Ran, but no reply on this yet');
  assert.equal(waitLine(undefined, woke, now), 'No reply since the wake');
});
