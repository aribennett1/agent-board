// One shared last-try reminder per item (Eric, Dec 17 2026 10:18 AM ET, card eggbot-bots-reminder-cap: "Yes, share one count per item").
// Dec 16-17 2026: Engineer got "reminder 1 of 1, last try" three times for one item (#1838 review 6380099080 at 4:21, 4:28 and 5:10 PM ET), from the
// "ran but did not act" and "did not act in 60 minutes" reminders and from box-pause recovery. Now every path shares one last try per bot and item key.
// Default (non-legacy) mode. Synthetic fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { hadLastTry, markLastTry, recordWakeTarget, wakeBot } from '../src/bot-wake.ts';
import { runRewakes } from '../src/rewake.ts';

delete process.env.AB_LEGACY_REWAKE;
delete process.env.AB_TS_WATCH_STATE;
type Json = Record<string, any>;
const MIN = 60_000;
const BASE = Date.parse('2026-12-16T21:00:00.000Z');
const at = (min: number) => new Date(BASE + min * MIN).toISOString();
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };
const KEY = 'prc:rows-backend/1838:r6380099080';
const item = { key: KEY, kind: 'review', ref: 'rows-backend#1838 review 6380099080', label: '#1838 review 6380099080', pr: 'rows-backend#1838', comment_id: 'r6380099080', link: 'https://github.com/ROWSHR/rows-backend/pull/1838#pullrequestreview-6380099080', sha: 'c'.repeat(40) };

function setup() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: Json[] = [];
  return {
    db, sent,
    reminders: () => sent.filter((p) => p.event === 'bot.rewake' || p.event === 'ask.rewake'),
    // Engineer keeps taking turns on other cards but never handles the item: never silent, never busy at the due time.
    run: (min: number) => {
      db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ op: 'raise', bot: 'Engineer', id: 'other-' + min, at: at(min - 15) }));
      return quiet(() => runRewakes(db, new Date(at(min)), async (p) => (sent.push(p as Json), true)));
    },
    wake: (min: number) => quiet(() => wakeBot({ db, send: async () => true, kind: 'act', bot: 'engineer', task: 'pr-watch', at: at(min), refs: [KEY], items: [item], payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'fail' } as any)),
    recovery: (min: number, secs: number) => db.prepare("INSERT INTO activity_log (at, bot, kind, category, text, template, source) VALUES (?, 'Grok Bot', 'bot.statement', 'recovery', ?, 'script', 'script')")
      .run(at(min), `Tailscale on the box was restarted (box paused for ${secs}s). Result: back online after 2s.`),
  };
}

test('after the regular last try, a box-pause recovery sends no second last try for the same item', async () => {
  const e = setup();
  await e.wake(0);
  await e.run(31);
  assert.equal(e.reminders().length, 1, 'the one last try');
  assert.ok(hadLastTry(e.db, { bot: 'Engineer', item_key: KEY }));
  e.recovery(38, 300);
  await e.run(40);
  assert.equal(e.reminders().length, 1, 'recovery skips an item that already had its last try');
});

test('a recovery re-wake IS the last try: the regular reminder never sends another one, the item is handed back', async () => {
  const e = setup();
  await e.wake(0);
  e.recovery(9, 240);
  await e.run(10);
  assert.equal(e.reminders().length, 1, 'recovery re-wake');
  assert.equal(e.reminders()[0].reminder, 1);
  await e.run(80);
  await e.run(200);
  assert.equal(e.reminders().length, 1, 'no "1 of 1" again from the regular path');
  assert.equal((e.db.prepare('SELECT state FROM wake_targets').get() as Json).state, 'gave-up');
});

test('two targets for one item (an ask: and a pr: target with the same item key) share one last try', async () => {
  const e = setup();
  for (const kind of ['ask', 'pr'] as const) recordWakeTarget(e.db, { kind, bot: 'Engineer', item_key: KEY, pr: item.pr, label: item.label, link: item.link, wake_kind: 'act', item_kind: 'review', item_ref: item.ref, comment_id: item.comment_id } as any, at(0));
  await e.run(31);
  await e.run(32);
  await e.run(100);
  const items = e.reminders().flatMap((p) => String(p.item).split(', '));
  assert.equal(items.length, 1, 'one last try for the item, not one per target: ' + JSON.stringify(e.reminders().map((p) => p.item)));
});

test('a failed check re-armed on a new head is a new episode and gets its own last try', async () => {
  const e = setup();
  const chk = { kind: 'pr' as const, bot: 'Engineer' as const, item_key: 'chk:rows-backend/1838:test', pr: 'rows-backend#1838', label: '#1838 failed check "test"', link: null, wake_kind: 'act' as const, sha: 'a'.repeat(40) };
  recordWakeTarget(e.db, chk as any, at(0));
  markLastTry(e.db, chk, at(31));
  e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run();
  recordWakeTarget(e.db, { ...chk, sha: 'b'.repeat(40) } as any, at(120));
  assert.equal(hadLastTry(e.db, chk), false, 'the new head starts clean');
});
