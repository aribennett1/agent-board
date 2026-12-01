import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { sendWake } from '../src/bot-wake.ts';
import { REWAKE_AFTER_MS, runRewakes, type BotRewakePayload, type RewakePayload } from '../src/rewake.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z'); // Thursday 5 AM ET
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const TAIL = '(This action was performed via scheduled script, not a bot.)';
const LINK = 'https://github.com/ROWSHR/rows-backend/pull/2027';

function setup(board: Json = { decisions: [], asks: [] }) {
  const db = open(':memory:');
  db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(iso(T0 - 60 * MIN));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board));
  const sent: (RewakePayload | BotRewakePayload)[] = [];
  let ok = true;
  const send = async (p: RewakePayload | BotRewakePayload) => (sent.push(p), ok);
  return {
    db, sent, setOk: (v: boolean) => void (ok = v),
    run: (ms: number) => runRewakes(db, new Date(ms), send),
    log: (e: Json) => db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify(e)),
    notes: () => db.prepare('SELECT * FROM ui_notifications ORDER BY id').all() as Json[],
    target: () => db.prepare('SELECT * FROM wake_targets').all() as Json[],
    // A watcher wake accepted by the webhook, as pr-watch records it.
    watcherWake: (at: number, bot: 'Engineer' | 'QA' = 'Engineer', ok = true) =>
      sendWake({ db, send: async () => ok, payload: {}, task: 'pr-watch', bot: bot.toLowerCase(), at: iso(at), refs: ['rows-backend#2027:failed_check:x'], okLine: 'ok', failLine: 'fail',
        targets: [{ kind: 'pr', bot, item_key: 'pr:rows-backend/2027', pr: 'rows-backend#2027', link: LINK, label: '#2027 failed check test' }] }),
  };
}

const card = (id: string, extra: Json = {}) => ({ id, title: id, question: 'Push it?', options: [], ...extra });
const answer = (id: string, at: number) => ({ id: `${id}:answer`, at: iso(at), item_key: `decision:${id}`, label: 'Plan approval', kind: 'answer', text: 'Send to QA', to_bot: 'Planner' });

test('an answer nobody acts on: 3 reminders 30 minutes apart, each with a notice and a wake log row, then a last notice and nothing more', async () => {
  const e = setup({ decisions: [card('planner-ROWS-9001-approve')], asks: [answer('planner-ROWS-9001-approve', T0)] });
  const at = (n: number) => T0 + n * (REWAKE_AFTER_MS + MIN);
  for (let n = 1; n <= 3; n++) {
    await e.run(at(n));
    assert.equal(e.sent.length, n);
    assert.match((e.sent[n - 1] as RewakePayload).instruction, new RegExp(`Reminder ${n} of 3`));
  }
  const live = e.notes().filter((n) => !n.cleared_at);
  assert.equal(live.length, 1);
  assert.match(live[0].text, /reminder 3 of 3\. Last try\. /);
  assert.ok(live[0].text.endsWith(TAIL));
  assert.match(e.notes()[0].text, /Next retry about 6:\d\d AM ET/);
  await e.run(at(3) + REWAKE_AFTER_MS + MIN);
  const last = e.notes().filter((n) => !n.cleared_at);
  assert.equal(last.length, 1);
  assert.match(last[0].text, /^Planner never acted on Plan approval after 3 reminders\. You may want to message it directly\. /);
  assert.ok(last[0].text.endsWith(TAIL));
  await e.run(at(3) + 10 * REWAKE_AFTER_MS);
  assert.equal(e.sent.length, 3, 'never more than 3 retries');
  assert.equal(e.notes().length, 4);
  assert.equal(e.db.prepare("SELECT count(*) AS n FROM bot_wake_log WHERE task = 'rewake'").get()!.n, 3);
});

test('the bot acting stops the retries and clears the notice', async () => {
  const e = setup({ decisions: [card('c1')], asks: [answer('c1', T0)] });
  await e.run(T0 + 31 * MIN);
  await e.run(T0 + 62 * MIN);
  assert.equal(e.sent.length, 2);
  e.log({ at: iso(T0 + 70 * MIN), op: 'reply', key: 'decision:c1' });
  await e.run(T0 + 95 * MIN);
  assert.equal(e.sent.length, 2);
  assert.equal(e.notes().filter((n) => !n.cleared_at).length, 0);
  assert.equal(e.target()[0].state, 'acted');
});

test('a PR wake registers through sendWake; no bot write in 30 minutes wakes the same bot again, naming the PR and the next try', async () => {
  const e = setup();
  await e.watcherWake(T0);
  assert.equal(e.target().length, 1);
  assert.deepEqual(await e.run(T0 + 29 * MIN), []);
  assert.equal(e.sent.length, 0);
  await e.run(T0 + 31 * MIN);
  assert.equal(e.sent.length, 1);
  const p = e.sent[0] as BotRewakePayload;
  assert.equal(p.event, 'bot.rewake');
  assert.equal(p.to_bot, 'Engineer');
  assert.equal(p.link, LINK);
  assert.match(p.instruction, /Reminder 1 of 3.*#2027 failed check test.*ab reply or ab raise/);
  const [n] = e.notes();
  assert.equal(n.link, LINK);
  assert.match(n.text, /^Engineer did not act 30 minutes after its last wake\. Woke it again on #2027 failed check test: reminder 1 of 3\. Next retry about 6:\d\d AM ET\./);
  assert.ok(n.text.endsWith(TAIL));
  const rows = e.db.prepare("SELECT task, bot, ok, refs FROM bot_wake_log ORDER BY id").all() as Json[];
  assert.deepEqual(rows.map((r) => [r.task, r.bot, r.ok]), [['pr-watch', 'engineer', 1], ['rewake', 'engineer', 1]]);
  assert.deepEqual(JSON.parse(rows[1].refs), ['rows-backend#2027', 'reminder 1']);
});

test('a PR target counts only a write by the woken bot that names the PR', async () => {
  const cases: [string, Json, boolean][] = [
    ['reply on the PR thread', { at: iso(T0 + 5 * MIN), op: 'reply', key: 'pr:rows-backend/2027', bot: 'Engineer' }, true],
    ['review-status on the PR', { at: iso(T0 + 5 * MIN), op: 'review-status', pr: 'rows-backend#2027', bot: 'Engineer' }, true],
    ['raise of a card whose card_ref is the PR', { at: iso(T0 + 5 * MIN), op: 'raise', id: 'engineer-fix', bot: 'Engineer' }, true],
    ['clear of a card whose id names the PR', { at: iso(T0 + 5 * MIN), op: 'clear', id: 'engineer-pr-2027-push', bot: 'Engineer' }, true],
    ['another bot', { at: iso(T0 + 5 * MIN), op: 'review-status', pr: 'rows-backend#2027', bot: 'QA' }, false],
    ['another PR', { at: iso(T0 + 5 * MIN), op: 'review-status', pr: 'rows-backend#2028', bot: 'Engineer' }, false],
    ['before the wake', { at: iso(T0 - 5 * MIN), op: 'review-status', pr: 'rows-backend#2027', bot: 'Engineer' }, false],
  ];
  for (const [name, entry, acted] of cases) {
    const e = setup({ decisions: [card('engineer-fix', { card_ref: LINK })], asks: [] });
    await e.watcherWake(T0);
    e.log(entry);
    await e.run(T0 + 31 * MIN);
    assert.equal(e.sent.length, acted ? 0 : 1, name);
    assert.equal(e.target()[0].state, acted ? 'acted' : 'waiting', name);
  }
  const n = setup();
  await n.watcherWake(T0);
  n.db.prepare('INSERT INTO ui_notifications (bot, text, link, created_at) VALUES (?, ?, ?, ?)').run('Engineer', 'Looking at the check', LINK, iso(T0 + MIN));
  await n.run(T0 + 31 * MIN);
  assert.equal(n.sent.length, 0, 'a notify linking the PR counts');
});

test('a refused watcher wake registers nothing (the watcher retries it itself); a newer wake for the same PR restarts the clock', async () => {
  const e = setup();
  assert.equal(await e.watcherWake(T0, 'Engineer', false), false);
  assert.equal(e.target().length, 0);
  await e.watcherWake(T0 + MIN);
  await e.run(T0 + 30 * MIN);
  assert.equal(e.sent.length, 0, '30 minutes run from the newest wake at T0+1');
  await e.watcherWake(T0 + 35 * MIN);
  assert.equal(e.target().length, 1);
  assert.equal(e.target()[0].retries, 0);
});

test('PR retries: a refused webhook counts, the 3rd retry says last try, the final notice follows, and it survives a restart', async () => {
  const e = setup();
  await e.watcherWake(T0, 'QA');
  e.setOk(false);
  const step = REWAKE_AFTER_MS + MIN;
  await e.run(T0 + step);
  assert.match(e.notes()[0].text, /^QA's webhook did not accept reminder 1 of 3 on #2027 failed check test\. Next retry about/);
  e.setOk(true);
  await e.run(T0 + 2 * step);
  await e.run(T0 + 3 * step);
  assert.equal(e.sent.length, 3);
  assert.match(e.notes().filter((n) => !n.cleared_at)[0].text, /Last try\./);
  await e.run(T0 + 4 * step);
  assert.match(e.notes().filter((n) => !n.cleared_at)[0].text, /^QA never acted on #2027 failed check test after 3 reminders\. You may want to message it directly\./);
  await e.run(T0 + 20 * step);
  assert.equal(e.sent.length, 3);
});

test('Shabbos: no PR retries or notices Friday 1 PM to Saturday 9 PM ET; the clock resumes after', async () => {
  const e = setup();
  const fri = Date.parse('2026-11-27T17:40:00Z'); // Fri 12:40 PM ET
  await e.watcherWake(fri);
  await e.run(Date.parse('2026-11-28T15:00:00Z')); // Saturday morning
  assert.equal(e.sent.length, 0);
  assert.equal(e.notes().length, 0);
  await e.run(Date.parse('2026-11-29T02:01:00Z')); // Sat 9:01 PM ET
  assert.equal(e.sent.length, 1);
  assert.match(e.notes()[0].text, /Next retry about 9:\d\d PM ET/);
});

test('the next retry time shown skips Shabbos', async () => {
  const e = setup();
  const t = Date.parse('2026-11-27T17:40:00Z'); // Fri 12:40 PM ET
  await e.watcherWake(t - 30 * MIN);
  await e.run(t); // the wake is 30 minutes old
  assert.equal(e.sent.length, 1);
  assert.match(e.notes()[0].text, /Next retry about 9:\d\d PM ET/, 'Saturday 9 PM, not 1:20 PM Friday');
});
