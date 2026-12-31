import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { sendWake, NOTICE_TAIL } from '../src/bot-wake.ts';
import { ACT_RETRY_MS, REWAKE_AFTER_MS, runRewakes, type BotRewakePayload, type RewakePayload } from '../src/rewake.ts';

// These tests cover the reminder mechanics, kept behind AB_LEGACY_REWAKE=1 (rollback). The default is no re-wakes: test/ecost-admin.test.ts.
process.env.AB_LEGACY_REWAKE ??= '1';

type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z'); // Thursday 5 AM ET
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const TAIL = '(This action was performed via scheduled script, not a bot.)';
const LINK = 'https://github.com/ROWSHR/rows-backend/pull/9027';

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
    notes: () => db.prepare("SELECT id, bot, text, json_extract(data, '$.link') AS link, at AS created_at FROM activity_log WHERE source = 'script' ORDER BY id").all() as Json[],
    target: () => db.prepare('SELECT * FROM wake_targets').all() as Json[],
    // A watcher wake accepted by the webhook, as pr-watch records it.
    watcherWake: (at: number, bot: 'Engineer' | 'QA' = 'Engineer', ok = true) =>
      sendWake({ db, send: async () => ok, payload: {}, task: 'pr-watch', bot: bot.toLowerCase(), at: iso(at), refs: ['rows-backend#9027:failed_check:x'], okLine: 'ok', failLine: 'fail',
        targets: [{ kind: 'pr', bot, item_key: 'pr:rows-backend/9027', pr: 'rows-backend#9027', link: LINK, label: '#9027 failed check test' }] }),
  };
}

const card = (id: string, extra: Json = {}) => ({ id, title: id, question: 'Push it?', options: [], ...extra });
const answer = (id: string, at: number) => ({ id: `${id}:answer`, at: iso(at), item_key: `decision:${id}`, label: 'Plan approval', kind: 'answer', text: 'Send to QA', to_bot: 'Planner' });

test('an answer nobody acts on (act): 3 reminders 30 minutes apart, each with a notice and a wake log row, then handed back to Planner (activity log + one wake), no card for Eric, and nothing more', async () => {
  const e = setup({ decisions: [card('planner-ROWS-9001-approve')], asks: [answer('planner-ROWS-9001-approve', T0)] });
  const at = (n: number) => T0 + n * (ACT_RETRY_MS + MIN);
  // Planner keeps writing on another item, so it is slow on this one, not silent (a silent bot gets the unresponsive card instead: test/unresponsive-bot.test.ts).
  const busy = (ms: number) => e.log({ op: 'reply', key: 'decision:other', at: iso(ms - 1), bot: 'Planner' });
  for (let n = 1; n <= 3; n++) {
    busy(at(n));
    await e.run(at(n));
    assert.equal(e.sent.length, n);
    assert.match((e.sent[n - 1] as RewakePayload).instruction, new RegExp(`Reminder ${n} of 3`));
  }
  // Each reminder is an activity-log row (never a notification); the newest is the last try.
  const last = e.notes().at(-1)!;
  assert.match(last.text, /reminder 3 of 3\. Last try\. /);
  assert.ok(last.text.endsWith(TAIL));
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM ui_notifications').get() as Json).n, 0);
  assert.match(e.notes()[0].text, /Next retry about 6:\d\d AM ET/);
  busy(at(3) + ACT_RETRY_MS + MIN);
  await e.run(at(3) + ACT_RETRY_MS + MIN);
  // No stuck card for Eric (Dec 14 2026, card grok-stuck-engineer-c86c4af481): one script statement in the activity log and one wake to Planner.
  const cards = JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json).decisions.filter((d: Json) => /^grok-(stuck|unresponsive)-/.test(d.id));
  assert.equal(cards.length, 0);
  const told = e.notes().at(-1)!;
  assert.match(told.text, /^Planner has not acted on 1 item after 4 wakes: Plan approval/);
  assert.ok(told.text.endsWith(NOTICE_TAIL));
  assert.equal((e.sent[3] as any).event, 'bot.stuck');
  assert.deepEqual((e.sent[3] as any).items.map((i: Json) => i.key), ['decision:planner-ROWS-9001-approve']);
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM ui_notifications').get() as Json).n, 0);
  await e.run(at(3) + 10 * ACT_RETRY_MS);
  assert.equal(e.sent.length, 4, 'never more than 3 retries, then the one hand-back');
  assert.equal(e.db.prepare("SELECT count(*) AS n FROM bot_wake_log WHERE task = 'rewake'").get()!.n, 3);
  assert.equal(e.target()[0].state, 'gave-up');
});

test('the bot acting stops the retries (reminders were activity rows, never notifications)', async () => {
  const e = setup({ decisions: [card('c1')], asks: [answer('c1', T0)] });
  await e.run(T0 + 31 * MIN);
  await e.run(T0 + 62 * MIN);
  assert.equal(e.sent.length, 2);
  e.log({ at: iso(T0 + 65 * MIN), op: 'reply', key: 'decision:c1' });
  await e.run(T0 + 100 * MIN);
  assert.equal(e.sent.length, 2);
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM ui_notifications').get() as Json).n, 0);
  assert.equal(e.target()[0].state, 'acted');
});

test('an fyi PR wake registers its target; no bot write in 30 minutes wakes the same bot again, naming the PR and the next try', async () => {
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
  assert.match(p.instruction, /Reminder 1 of 3.*#9027 failed check test.*ab reply or ab raise/);
  const [n] = e.notes();
  assert.equal(n.link, LINK);
  // Real elapsed time since the wake (the pass runs at 31 minutes), not the backoff interval.
  assert.match(n.text, /^Engineer did not act 31 minutes after its last wake\. Woke it again on #9027 failed check test: reminder 1 of 3\. Next retry about 6:\d\d AM ET\./);
  assert.ok(n.text.endsWith(TAIL));
  const rows = e.db.prepare("SELECT task, bot, ok, refs FROM bot_wake_log ORDER BY id").all() as Json[];
  assert.deepEqual(rows.map((r) => [r.task, r.bot, r.ok]), [['pr-watch', 'engineer', 1], ['rewake', 'engineer', 1]]);
  assert.deepEqual(JSON.parse(rows[1].refs), ['rows-backend#9027', 'reminder 1']);
});

test('a PR target counts only a write by the woken bot that names the PR', async () => {
  const cases: [string, Json, boolean][] = [
    ['reply on the PR thread', { at: iso(T0 + 5 * MIN), op: 'reply', key: 'pr:rows-backend/9027', bot: 'Engineer' }, true],
    ['review-status on the PR', { at: iso(T0 + 5 * MIN), op: 'review-status', pr: 'rows-backend#9027', bot: 'Engineer' }, true],
    ['raise of a card whose card_ref is the PR', { at: iso(T0 + 5 * MIN), op: 'raise', id: 'engineer-fix', bot: 'Engineer' }, true],
    ['clear of a card whose id names the PR', { at: iso(T0 + 5 * MIN), op: 'clear', id: 'engineer-pr-9027-push', bot: 'Engineer' }, true],
    ['another bot', { at: iso(T0 + 5 * MIN), op: 'review-status', pr: 'rows-backend#9027', bot: 'QA' }, false],
    ['another PR', { at: iso(T0 + 5 * MIN), op: 'review-status', pr: 'rows-backend#2028', bot: 'Engineer' }, false],
    ['before the wake', { at: iso(T0 - 5 * MIN), op: 'review-status', pr: 'rows-backend#9027', bot: 'Engineer' }, false],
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
  const busy = (ms: number) => e.log({ op: 'reply', key: 'decision:other', at: iso(ms - 1), bot: 'QA' }); // QA writes elsewhere: slow, not silent
  busy(T0 + step);
  await e.run(T0 + step);
  assert.match(e.notes()[0].text, /^QA's webhook did not accept reminder 1 of 3 on #9027 failed check test\. Next retry about/);
  e.setOk(true);
  busy(T0 + 2 * step);
  await e.run(T0 + 2 * step);
  busy(T0 + 3 * step);
  await e.run(T0 + 3 * step);
  assert.equal(e.sent.length, 3);
  assert.match(e.notes().at(-1)!.text, /Last try\./);
  busy(T0 + 4 * step);
  await e.run(T0 + 4 * step);
  assert.match(e.notes().at(-1)!.text, /^QA has not acted on 1 item after 4 wakes: #9027 failed check test .*Handed back to QA/);
  await e.run(T0 + 20 * step);
  assert.equal(e.sent.length, 3, 'an fyi item is only noted in the activity log: no extra wake');
});

// No Shabbos lock (Eric, Dec 12 2026 8:59 PM ET: "Lift the whole thing").
test('PR retries and notices run on Saturday like any day', async () => {
  const e = setup();
  const fri = Date.parse('2026-11-27T17:40:00Z'); // Fri 12:40 PM ET
  await e.watcherWake(fri);
  await e.run(Date.parse('2026-11-28T15:00:00Z')); // Saturday morning
  assert.equal(e.sent.length, 1);
  assert.equal(e.notes().length, 1);
});

test('the next retry time shown is not pushed past Shabbos', async () => {
  const e = setup();
  const t = Date.parse('2026-11-27T17:40:00Z'); // Fri 12:40 PM ET
  await e.watcherWake(t - 30 * MIN);
  await e.run(t); // the wake is 30 minutes old
  assert.equal(e.sent.length, 1);
  assert.match(e.notes()[0].text, /Next retry about 1:\d\d PM ET/);
});
