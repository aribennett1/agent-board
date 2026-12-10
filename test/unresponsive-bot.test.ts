import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { sendWake, recordWakeTarget, NOTICE_TAIL, type WakeTarget } from '../src/bot-wake.ts';
import { postNotice } from '../src/notices.ts';
import { closedCardNote } from '../src/card-lifecycle.ts';
import { runRewakes, stuckCardId, unresponsiveCardId, REWAKE_AFTER_MS, type BotRewakePayload, type RewakePayload } from '../src/rewake.ts';

// These tests cover the reminder mechanics, kept behind AB_LEGACY_REWAKE=1 (rollback). The default is no re-wakes: test/ecost-admin.test.ts.
process.env.AB_LEGACY_REWAKE ??= '1';

// A bot whose webhook says 200 but never takes a turn (Dec 3, 2026): after 2 delivered wakes with no board write by that bot, re-waking stops and
// ONE grok-unresponsive-<bot> card replaces the per-item reminders and stuck cards. Synthetic fixtures, in-memory DBs.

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

test('a bot silent through 2 delivered wakes: one grok-unresponsive card, no more wakes, no per-item stuck cards, targets stay waiting', async () => {
  const e = setup();
  await e.wake(T0, [PR(1), PR(2)]);
  await e.run(T0 + STEP); // reminder 1: the 2nd delivered wake
  assert.equal(e.sent.length, 1);
  await e.run(T0 + 2 * STEP);
  assert.equal(e.sent.length, 1, 'no further re-wake');
  const [card, ...more] = e.cards('grok-unresponsive-');
  assert.equal(more.length, 0);
  assert.equal(card.id, ENG);
  assert.deepEqual([card.raised_by, card.priority], ['Grok Bot', 'high']);
  assert.ok(card.context.endsWith(NOTICE_TAIL));
  assert.match(card.context, /pr:rows-backend\/1, pr:rows-backend\/2/);
  assert.match(card.context, /Last delivered wakes: 5:00 AM ET, 5:31 AM ET\./);
  await e.run(T0 + 20 * STEP);
  assert.equal(e.sent.length, 1);
  assert.equal(e.cards('grok-unresponsive-').length, 1, 'never a duplicate');
  assert.equal(e.cards('grok-stuck-').length, 0);
  assert.deepEqual(e.targets().map((t) => [t.state, t.retries]), [['waiting', 1], ['waiting', 1]]);
});

test('raising the unresponsive card folds the bot\'s open stuck cards into it', async () => {
  const e = setup();
  e.putCard({ id: stuckCardId('Engineer', 'pr:rows-backend/1'), raised_by: 'Grok Bot' });
  e.putCard({ id: stuckCardId('QA', 'pr:rows-backend/5'), raised_by: 'Grok Bot' });
  await e.wake(T0);
  await e.run(T0 + STEP);
  await e.run(T0 + 2 * STEP);
  const stuck = e.cards('grok-stuck-');
  assert.equal(stuck.find((d) => d.id === stuckCardId('Engineer', 'pr:rows-backend/1'))!.superseded_by, ENG);
  assert.equal(stuck.find((d) => d.id === stuckCardId('QA', 'pr:rows-backend/5'))!.superseded_by, undefined, 'another bot\'s card is left alone');
});

test('script notices and script log rows are not the bot writing; a reply, raise or notice by the bot closes the card, and it can be raised again', async () => {
  const e = setup();
  await e.wake(T0);
  await e.run(T0 + STEP);
  await e.run(T0 + 2 * STEP);
  assert.equal(e.cards(ENG).length, 1);
  // Not writes: Grok Bot's own reminder notice, a script log row naming the bot, a notice ending in the tail.
  e.log({ op: 'raise', id: 'x', by: 'script', bot: 'Engineer', at: iso(T0 + 2 * STEP + MIN) });
  postNotice(e.db, { bot: 'Engineer', text: `reminder text ${NOTICE_TAIL}`, at: iso(T0 + 2 * STEP + 2 * MIN) });
  await e.run(T0 + 3 * STEP);
  assert.equal(e.cards(ENG)[0].answer, undefined, 'still open');
  const rewoken = e.sent.length;
  // The bot says something (not about the waiting item): the card closes, in either case of name.
  postNotice(e.db, { bot: 'Engineer', text: 'Looking at the failing check now.', at: iso(T0 + 3 * STEP + MIN) });
  await e.run(T0 + 3 * STEP + 2 * MIN);
  const closed = e.cards(ENG)[0];
  assert.equal(closed.answer.answered_by, 'script');
  // Re-waking resumes in the same pass for the item that is still waiting.
  assert.equal(e.sent.length, rewoken + 1, 're-waking resumes');
  await e.run(T0 + 4 * STEP + 2 * MIN);
  assert.equal(e.sent.length, rewoken + 2);
  // It goes silent again (2 delivered wakes since its write): same id, open again, and nothing more is sent.
  await e.run(T0 + 5 * STEP + 2 * MIN);
  const again = e.cards(ENG);
  assert.equal(again.length, 1);
  assert.equal(again[0].answer, undefined, 'reopened');
  assert.equal(e.sent.length, rewoken + 2);
  assert.equal(e.targets()[0].state, 'waiting');
});

test('a reply or raise by the bot (any case of its name) closes the card', async () => {
  for (const op of ['reply', 'raise']) {
    const e = setup();
    await e.wake(T0);
    await e.run(T0 + STEP);
    await e.run(T0 + 2 * STEP);
    e.log({ op, key: 'decision:elsewhere', id: 'elsewhere', at: iso(T0 + 2 * STEP + MIN), bot: 'engineer' });
    await e.run(T0 + 2 * STEP + 2 * MIN);
    assert.equal(e.cards(ENG)[0].answer.answered_by, 'script', op);
  }
});

test('a bot that writes on other items is not unresponsive: the per-item retries and the stuck card still happen', async () => {
  const e = setup();
  await e.wake(T0);
  for (let n = 1; n <= 4; n++) {
    e.log({ op: 'reply', key: 'decision:elsewhere', at: iso(T0 + n * STEP - MIN), bot: 'Engineer' });
    await e.run(T0 + n * STEP);
  }
  assert.equal(e.sent.length, 3);
  assert.equal(e.cards('grok-unresponsive-').length, 0);
  assert.equal(e.targets()[0].state, 'gave-up');
  assert.equal(e.cards('grok-stuck-').length, 1);
});

test('only one delivered wake and no writes: the normal reminder still goes out', async () => {
  const e = setup();
  await e.wake(T0);
  await e.run(T0 + STEP);
  assert.equal(e.sent.length, 1);
  assert.equal(e.cards('grok-unresponsive-').length, 0);
});

// Eric's answer on the unresponsive card sticks while the bot stays silent (Dec 3, 2026: he was asked 3 times).
const silent = async (e: ReturnType<typeof setup>) => { await e.wake(T0); await e.run(T0 + STEP); await e.run(T0 + 2 * STEP); };
const ASKED = T0 + 2 * STEP + MIN;
const said = (kind: string, text: string) => ({ id: `${ENG}:answer`, at: iso(ASKED), item_key: `decision:${ENG}`, kind, text });

test('Eric answers the open card and the bot stays silent: the answered card stays, is not reopened, and no wake goes out', async () => {
  const e = setup();
  await silent(e);
  e.answerCard(ASKED);
  e.ask(said('answer', "I'll restart it"));
  const sent = e.sent.length;
  for (let n = 3; n <= 6; n++) await e.run(T0 + n * STEP);

  const cards = e.cards(ENG);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].answer.answered_by, 'eric');
  // Only his answer itself is followed up (ask.rewake on the card); the waiting PR is not re-woken.
  assert.deepEqual(e.sent.slice(sent).filter((p) => p.item_key !== `decision:${ENG}`), []);
});

test('his answer on a closed card, stored as a closed-card note, counts the same', async () => {
  const e = setup();
  await silent(e);
  e.answerCard(ASKED);
  e.ask(said('note', closedCardNote({ id: ENG, title: 'Engineer is not taking turns' }, "I'll restart it")));
  await e.run(T0 + 3 * STEP);
  await e.run(T0 + 4 * STEP);
  assert.equal(e.cards(ENG).length, 1);
  assert.equal(e.cards(ENG)[0].answer.answered_by, 'eric');
});

test('after his answer the bot writes and goes silent again: the card is reopened and quotes what he said', async () => {
  const e = setup();
  await silent(e);
  e.answerCard(ASKED);
  e.ask(said('answer', "I'll restart it"));
  await e.run(T0 + 3 * STEP);
  postNotice(e.db, { bot: 'Engineer', text: 'Back, looking at it.', at: iso(T0 + 3 * STEP + MIN) });
  await e.run(T0 + 4 * STEP);
  await e.run(T0 + 5 * STEP);
  await e.run(T0 + 6 * STEP);
  const [card, ...more] = e.cards(ENG);
  assert.equal(more.length, 0);
  assert.equal(card.answer, undefined, 'reopened');
  assert.match(card.context, /you answered: "I'll restart it"\./);
  assert.ok(card.context.endsWith(NOTICE_TAIL));
});

test('a script auto-close (the bot recovered, no ask from Eric) then silence again: reopened with no "you answered" line', async () => {
  const e = setup();
  await silent(e);
  postNotice(e.db, { bot: 'Engineer', text: 'Back, looking at it.', at: iso(ASKED) });
  await e.run(T0 + 3 * STEP);
  assert.equal(e.cards(ENG)[0].answer.answered_by, 'script');
  await e.run(T0 + 4 * STEP);
  await e.run(T0 + 5 * STEP);
  await e.run(T0 + 6 * STEP);
  const [card] = e.cards(ENG);
  assert.equal(card.answer, undefined, 'reopened');
  assert.doesNotMatch(card.context, /you answered/);
});
