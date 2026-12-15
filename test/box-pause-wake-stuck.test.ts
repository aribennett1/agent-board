// Box pauses and wake.stuck (Eric, Dec 15 2026 2:16 PM ET, card eggbot-bots-wake-stuck-box-pause: "Yes, build it").
// Dec 15 2026: the box was paused 12:49-1:09, 1:09-1:54 and 1:56-2:06 PM ET. Engineer's reminder at 1:08 PM failed during a pause, its retry was
// delivered at 1:54 PM as the box came back, and at 1:54 PM the board said "Engineer is not taking turns" and stopped re-waking it, 18 items waiting.
// Now wakes delivered in a box pause do not count toward wake.stuck, and after a recovery each bot gets one re-wake on the items whose last wake
// landed in the pause. Default (non-legacy) mode. Synthetic fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { wakeBot } from '../src/bot-wake.ts';
import { runRewakes, STUCK_KIND } from '../src/rewake.ts';
import { boxPauses, inBoxPause } from '../src/box-pause.ts';

delete process.env.AB_LEGACY_REWAKE;
delete process.env.AB_TS_WATCH_STATE;
type Json = Record<string, any>;
const MIN = 60_000;
// Minutes are counted from 12:45 PM ET (17:45 UTC), Engineer's last write before the pauses.
const BASE = Date.parse('2026-12-15T17:45:00.000Z');
const at = (min: number) => new Date(BASE + min * MIN).toISOString();
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };
const item = (n: number, id: string) => ({ key: `prc:rows-backend/${n}:${id}`, kind: 'comment', ref: `rows-backend#${n} comment ${id}`, label: `#${n} comment ${id}`, pr: `rows-backend#${n}`, comment_id: id, link: `https://github.com/ROWSHR/rows-backend/pull/${n}#discussion_r${id}`, sha: 'c'.repeat(40) });

function setup() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: Json[] = [];
  return {
    db, sent,
    run: (min: number, ok = true) => quiet(() => runRewakes(db, new Date(at(min)), async (p) => (sent.push(p as Json), ok))),
    // Engineer's last board write, at 12:45 PM ET.
    wrote: (min: number) => db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ op: 'say', bot: 'Engineer', at: at(min) })),
    wake: (min: number, items: Json[], bot = 'engineer') => quiet(() => wakeBot({ db, send: async () => true, kind: 'act', bot, task: 'pr-watch', at: at(min), refs: items.map((i) => i.key), items, payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'fail' } as any)),
    recovery: (min: number, secs: number) => db.prepare("INSERT INTO activity_log (at, bot, kind, category, text, template, source) VALUES (?, 'Grok Bot', 'bot.statement', 'recovery', ?, 'script', 'script')")
      .run(at(min), `Tailscale on the box was restarted (box paused for ${secs}s). Result: back online after 2s.`),
    targets: () => db.prepare('SELECT item_key, state, retries, rewoken_at FROM wake_targets ORDER BY rowid').all() as Json[],
    stuck: () => db.prepare('SELECT text FROM activity_log WHERE kind = ? ORDER BY id').all(STUCK_KIND) as Json[],
    home: () => (JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions as Json[]).filter((d) => /^grok-(stuck|unresponsive)-/.test(d.id)),
  };
}
const rewakes = (e: ReturnType<typeof setup>) => e.sent.filter((p) => p.event !== 'bot.stuck');

test('boxPauses: a recovery line "box paused for Ns" is the window before it; with no line yet, a stale watchdog last pass is the pause just ended', () => {
  const e = setup();
  e.recovery(69.9, 2744); // 1:54:57 PM ET, paused for 2744s: from 1:09 PM ET
  const w = boxPauses(e.db, new Date(at(80)));
  assert.equal(w.length, 1);
  assert.ok(inBoxPause(w, at(69)), '1:54 PM delivery is in the pause');
  assert.ok(!inBoxPause(w, at(2)), '12:47 PM delivery is before it');
});

test('wakes delivered during a box pause do not make a bot "not taking turns"; after the recovery its pending items get one re-wake, no Home card', async () => {
  const e = setup();
  e.wrote(0);
  await e.wake(2, [item(2446, '1'), item(2378, '2')]); // 12:47 PM ET, delivered
  await e.run(33, false); // reminder due: the webhook did not accept it (box paused)
  assert.deepEqual(e.targets().map((t) => t.retries), [1, 1]);
  await e.run(69); // 1:54 PM ET, box just back, no recovery line yet: the outbox retry is not modelled; the stuck check sees 2 delivered wakes
  // Without the fix this pass writes "Engineer is not taking turns". Here the 1:54 PM delivery is not modelled, so add it as the live log has it.
  e.db.prepare("INSERT INTO bot_wake_log (task, bot, at, ok, refs, kind) VALUES ('rewake', 'engineer', ?, 1, '[]', 'act')").run(at(69));
  e.recovery(69.9, 2744);
  const before = rewakes(e).length;
  await e.run(95); // the items are due again: the old code called Engineer "not taking turns" here
  assert.equal(e.stuck().length, 0, 'no wake.stuck: the 1:54 PM wake landed in the pause');
  assert.equal(rewakes(e).length, before + 1, 'one re-wake for the pending items');
  assert.deepEqual(rewakes(e).at(-1)!.items.map((i: Json) => i.key).sort(), ['prc:rows-backend/2378:2', 'prc:rows-backend/2446:1']);
  assert.deepEqual(e.targets().map((t) => [t.state, t.retries]), [['waiting', 1], ['waiting', 1]]);
  await e.run(97);
  assert.equal(rewakes(e).length, before + 1, 'once per recovery');
  assert.equal(e.home().length, 0, 'never a card on Eric\'s Home');
});

test('a bot that really took no turn outside any pause is still "not taking turns"', async () => {
  const e = setup();
  e.wrote(0);
  await e.wake(2, [item(2446, '1')]);
  await e.run(33); // reminder delivered, outside a pause
  await e.run(94);
  assert.equal(e.stuck().length, 1);
  assert.match(e.stuck()[0].text, /Engineer is not taking turns/);
  assert.equal(e.home().length, 0);
});

test('before the recovery line is written, the watchdog state file shows the pause just ended: no wake.stuck, and one re-wake', async () => {
  const e = setup();
  const dir = mkdtempSync(join(tmpdir(), 'box-pause-'));
  const state = join(dir, 'tailscale-watch.state');
  writeFileSync(state, `fails=0\nlast_restart=0\nlast_pass=${Math.floor(Date.parse(at(24)) / 1000)}\n`); // last pass 1:09 PM ET
  process.env.AB_TS_WATCH_STATE = state;
  try {
    e.wrote(0);
    await e.wake(2, [item(2446, '1'), item(2378, '2')]);
    await e.run(33, false);
    e.db.prepare("INSERT INTO bot_wake_log (task, bot, at, ok, refs, kind) VALUES ('rewake', 'engineer', ?, 1, '[]', 'act')").run(at(69));
    const before = rewakes(e).length;
    await e.run(95); // 2:20 PM ET, no recovery line in the log
    assert.equal(e.stuck().length, 0, 'the state file alone shows the pause');
    assert.equal(rewakes(e).length, before + 1, 'one re-wake');
    // The recovery line for the same pause arrives: not a second re-wake.
    e.recovery(69.9, 2744);
    writeFileSync(state, `fails=0\nlast_restart=0\nlast_pass=${Math.floor(Date.parse(at(95)) / 1000)}\n`);
    await e.run(97);
    assert.equal(rewakes(e).length, before + 1, 'once per recovery');
    assert.equal(e.home().length, 0);
  } finally { delete process.env.AB_TS_WATCH_STATE; }
});
