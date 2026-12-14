import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { sendWake, recordWakeTarget, NOTICE_TAIL, type WakeTarget } from '../src/bot-wake.ts';
import { postNotice } from '../src/notices.ts';
import { runRewakes, unresponsiveCardId, REWAKE_AFTER_MS, STUCK_KIND, type BotRewakePayload, type RewakePayload } from '../src/rewake.ts';

// These tests cover the reminder mechanics, kept behind AB_LEGACY_REWAKE=1 (rollback). The default is no re-wakes: test/ecost-admin.test.ts.
process.env.AB_LEGACY_REWAKE ??= '1';

// A bot whose webhook says 200 but never takes a turn (Dec 3, 2026): after 2 delivered wakes with no board write by that bot, re-waking stops. Since
// Dec 14 2026 (Eric, card grok-stuck-engineer-c86c4af481: "I don't want to see these cards") that is one activity statement and one wake to the bot
// per silent stretch, never a card on Eric's Home; an old open grok-unresponsive card still closes when the bot writes. Synthetic fixtures, in-memory DBs.

type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z'); // Thursday 5 AM ET
const MIN = 60_000;
const STEP = REWAKE_AFTER_MS + MIN;
const iso = (ms: number) => new Date(ms).toISOString();
const PR = (n: number) => ({ kind: 'pr', bot: 'Engineer', item_key: `pr:rows-backend/${n}`, pr: `rows-backend#${n}`, link: `https://github.com/ROWSHR/rows-backend/pull/${n}`, label: `#${n} failed check`, wake_kind: 'act' }) as WakeTarget;

function setup() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(iso(T0 - 60 * MIN));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: (RewakePayload | BotRewakePayload)[] = [];
  const send = async (p: RewakePayload | BotRewakePayload) => (sent.push(p), true);
  const board = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json) as Json;
  return {
    db, sent, board,
    run: (ms: number) => runRewakes(db, new Date(ms), send),
    log: (e: Json) => db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify(e)),
    cards: (prefix: string) => (board().decisions as Json[]).filter((d) => d.id.startsWith(prefix)),
    putCard: (d: Json) => { const b = board(); b.decisions.push({ question: 'Q?', options: [], title: d.id, ...d }); db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b)); },
    wake: (at: number, targets: WakeTarget[] = [PR(9027)], bot = 'engineer') => sendWake({ db, send: async () => true, payload: {}, task: 'pr-watch', bot, at: iso(at), refs: targets.map((t) => t.item_key), okLine: 'ok', failLine: 'fail', targets }),
    ask: (a: Json) => { const b = board(); b.asks.push(a); db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b)); },
    answerCard: (at: number) => { const b = board(); b.decisions.find((d: Json) => d.id === ENG).answer = { answered_by: 'eric', answered_at: iso(at), answer_label: "I'll restart it" }; db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b)); },
    targets: () => db.prepare('SELECT * FROM wake_targets ORDER BY rowid').all() as Json[],
  };
}
const ENG = unresponsiveCardId('Engineer');

test('recordWakeTarget: a later wake keeps the retries of a waiting target, and leaves gave-up and closed targets alone', () => {
  const e = setup();
  const t = PR(1);
  recordWakeTarget(e.db, t, iso(T0));
  e.db.prepare("UPDATE wake_targets SET retries = 2 WHERE item_key = ?").run(t.item_key);
  recordWakeTarget(e.db, { ...t, label: 'new label' }, iso(T0 + 5 * MIN));
  const [w] = e.targets();
  assert.deepEqual([w.retries, w.state, w.label, w.woken_at], [2, 'waiting', 'new label', iso(T0 + 5 * MIN)], 'label and clock update, retries stay');
  for (const state of ['gave-up', 'closed']) {
    e.db.prepare('UPDATE wake_targets SET state = ?, retries = 3 WHERE item_key = ?').run(state, t.item_key);
    recordWakeTarget(e.db, { ...t, label: 'again' }, iso(T0 + 9 * MIN));
    const [x] = e.targets();
    assert.deepEqual([x.state, x.retries, x.label, x.woken_at], [state, 3, 'new label', iso(T0 + 5 * MIN)], state);
  }
});

const statements = (e: ReturnType<typeof setup>) => e.db.prepare('SELECT bot, text, data FROM activity_log WHERE kind = ? ORDER BY id').all(STUCK_KIND) as Json[];
const homeCards = (e: ReturnType<typeof setup>) => (e.board().decisions as Json[]).filter((d) => /^grok-(stuck|unresponsive)-/.test(d.id));

test('a bot silent through 2 delivered wakes: no card for Eric; one activity statement and one wake to the bot; no more re-wakes; targets stay waiting', async () => {
  const e = setup();
  await e.wake(T0, [PR(1), PR(2)]);
  await e.run(T0 + STEP); // reminder 1: the 2nd delivered wake
  assert.equal(e.sent.length, 1);
  await e.run(T0 + 2 * STEP);
  assert.equal(homeCards(e).length, 0, 'never a Home card');
  const [st, ...more] = statements(e);
  assert.equal(more.length, 0);
  assert.equal(st.bot, 'Grok Bot');
  assert.match(st.text, /^Engineer is not taking turns: woken 2 times/);
  assert.match(st.text, /pr:rows-backend\/1, pr:rows-backend\/2/);
  assert.match(st.text, /Last delivered wakes: 5:00 AM ET, 5:31 AM ET\./);
  assert.ok(st.text.endsWith(NOTICE_TAIL));
  assert.equal(e.sent.length, 2, 'one wake to the bot itself');
  const told = e.sent[1] as Json;
  assert.equal(told.event, 'bot.stuck');
  assert.deepEqual(told.items.map((i: Json) => i.key), ['pr:rows-backend/1', 'pr:rows-backend/2']);
  assert.match(told.instruction, /paused re-waking you/);
  await e.run(T0 + 20 * STEP);
  assert.equal(e.sent.length, 2, 'no re-wake and no second hand-back while it stays silent');
  assert.equal(statements(e).length, 1, 'once per silent stretch');
  assert.deepEqual(e.targets().map((t) => [t.state, t.retries]), [['waiting', 1], ['waiting', 1]]);
});

test('script notices and script log rows are not the bot writing; once it writes, re-waking resumes; silent again is a new stretch with a new statement', async () => {
  const e = setup();
  await e.wake(T0);
  await e.run(T0 + STEP);
  await e.run(T0 + 2 * STEP);
  assert.equal(statements(e).length, 1);
  // Not writes: Grok Bot's own reminder notice, a script log row naming the bot, a notice ending in the tail.
  e.log({ op: 'raise', id: 'x', by: 'script', bot: 'Engineer', at: iso(T0 + 2 * STEP + MIN) });
  postNotice(e.db, { bot: 'Engineer', text: `reminder text ${NOTICE_TAIL}`, at: iso(T0 + 2 * STEP + 2 * MIN) });
  const before = e.sent.length;
  await e.run(T0 + 3 * STEP);
  assert.equal(e.sent.length, before, 'still silent: nothing sent');
  // The bot says something (not about the waiting item): re-waking resumes in the same pass.
  postNotice(e.db, { bot: 'Engineer', text: 'Looking at the failing check now.', at: iso(T0 + 3 * STEP + MIN) });
  await e.run(T0 + 3 * STEP + 2 * MIN);
  assert.equal(e.sent.length, before + 1, 're-waking resumes');
  assert.equal((e.sent.at(-1) as Json).event, 'bot.rewake');
  await e.run(T0 + 4 * STEP + 2 * MIN);
  assert.equal(e.sent.length, before + 2);
  // Silent again (2 delivered wakes since its write): a new statement and one hand-back wake, still no card.
  await e.run(T0 + 5 * STEP + 2 * MIN);
  assert.equal(statements(e).length, 2);
  assert.equal((e.sent.at(-1) as Json).event, 'bot.stuck');
  assert.equal(homeCards(e).length, 0);
  assert.equal(e.targets()[0].state, 'waiting');
});

test('an old open grok-unresponsive card (from before Dec 14 2026) closes once the bot writes, in any case of its name', async () => {
  for (const op of ['reply', 'raise']) {
    const e = setup();
    e.putCard({ id: ENG, raised_by: 'Grok Bot', created_at: iso(T0) });
    e.log({ op, key: 'decision:elsewhere', id: 'elsewhere', at: iso(T0 + MIN), bot: 'engineer' });
    await e.run(T0 + 2 * MIN);
    assert.equal(e.cards(ENG)[0].answer.answered_by, 'script', op);
  }
});

test('a bot that writes on other items is not unresponsive: the per-item retries happen, then the items are handed back with no card', async () => {
  const e = setup();
  await e.wake(T0);
  for (let n = 1; n <= 4; n++) {
    e.log({ op: 'reply', key: 'decision:elsewhere', at: iso(T0 + n * STEP - MIN), bot: 'Engineer' });
    await e.run(T0 + n * STEP);
  }
  assert.equal(e.sent.length, 4, '3 reminders, then the hand-back wake');
  assert.equal((e.sent[3] as Json).event, 'bot.stuck');
  assert.equal(e.targets()[0].state, 'gave-up');
  assert.equal(homeCards(e).length, 0);
  const [st] = statements(e);
  assert.match(st.text, /^Engineer has not acted on 1 item after 4 wakes: #9027 failed check/);
});

test('only one delivered wake and no writes: the normal reminder still goes out', async () => {
  const e = setup();
  await e.wake(T0);
  await e.run(T0 + STEP);
  assert.equal(e.sent.length, 1);
  assert.equal(statements(e).length, 0);
});
