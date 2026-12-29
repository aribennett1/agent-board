// An answered card that gets its last-try reminder and is still unhandled after the next wait ends gave-up with a wake.stuck statement naming it
// (de68 #3, Dec 29 2026: Eric answered engineer-pr-2797-flake-vs-2820 at 9:15 AM ET, the "Last try" reminder went at 9:16 AM ET, activity 4581;
// that one was handled, so this checks the path an unhandled one takes, as ask:QA:decision:qa-pr-2507-review did on Dec 21, wake.stuck 3335).
// Default (non-legacy) rewake mode. Synthetic board rows only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { maxRetries, runRewakes, STUCK_KIND } from '../src/rewake.ts';

delete process.env.AB_LEGACY_REWAKE;
type Json = Record<string, any>;
const ANSWERED = Date.parse('2026-12-29T14:15:00.000Z'); // 9:15 AM ET
const at = (min: number) => new Date(ANSWERED + min * 60_000).toISOString();
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };
const CARD = 'engineer-pr-2797-flake-vs-2820';

test('an answered card unhandled after its last-try reminder and the next wait ends gave-up, and a wake.stuck statement names it', async () => {
  assert.equal(maxRetries(), 1);
  const db = open(':memory:');
  db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(at(-60));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({
    decisions: [{ id: CARD, title: 'Flake or real failure on #2797 vs #2820?', question: 'Which?', options: [], raised_by: 'Engineer' }],
    asks: [{ id: `${CARD}:answer`, at: at(0), item_key: `decision:${CARD}`, label: 'Flake or real failure on #2797 vs #2820?', kind: 'answer', text: 'Treat it as a flake and rerun.', to_bot: 'Engineer' }],
  }));
  const reminders: Json[] = [], told: Json[] = [];
  // Engineer keeps taking turns elsewhere (not silent) but never acts on the card.
  const tick = (min: number) => {
    db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ op: 'raise', bot: 'Engineer', id: `other-${min}`, at: at(min - 1) }));
    return quiet(() => runRewakes(db, new Date(at(min)), async (p) => (((p as Json).event === 'bot.stuck' ? told : reminders).push(p as Json), true)));
  };
  const target = () => db.prepare("SELECT kind, item_kind, state, retries FROM wake_targets WHERE item_key = ?").get(`decision:${CARD}`) as Json;

  await tick(31);
  assert.equal(reminders.length, 1, 'one reminder after the act wait');
  assert.match(String(reminders[0].instruction ?? ''), /Reminder 1 of 1/, 'it is the only (last) reminder');
  assert.ok((db.prepare("SELECT text FROM activity_log WHERE source = 'script'").all() as Json[]).some((r) => /Last try\./.test(r.text)), 'the notice says "Last try." as activity 4581 did');
  assert.deepEqual({ ...target() }, { kind: 'ask', item_kind: 'answer', state: 'waiting', retries: 1 });
  await tick(60);
  assert.equal(target().state, 'waiting', 'still inside the next wait');
  await tick(31 + 61);
  assert.equal(reminders.length, 1, 'no second reminder');
  assert.equal(target().state, 'gave-up');
  const stuck = db.prepare('SELECT text, data FROM activity_log WHERE kind = ?').all(STUCK_KIND) as Json[];
  assert.equal(stuck.length, 1);
  assert.match(stuck[0].text, /Flake or real failure on #2797 vs #2820\?/);
  assert.deepEqual(JSON.parse(stuck[0].data).items, [`decision:${CARD}`]);
  assert.equal(told.length, 1, 'handed back to Engineer once');
  assert.equal(told[0].item_key, `decision:${CARD}`);
});
