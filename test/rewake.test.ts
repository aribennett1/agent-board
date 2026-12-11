import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { inShabbos, makeRewakeSend, ACT_RETRY_MS, REWAKE_AFTER_MS, runRewakes, type BotRewakePayload, type RewakePayload } from '../src/rewake.ts';

// These tests cover the reminder mechanics, kept behind AB_LEGACY_REWAKE=1 (rollback). The default is no re-wakes: test/ecost-admin.test.ts.
process.env.AB_LEGACY_REWAKE ??= '1';

type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z'); // Thursday 5 AM ET
const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

function setup(board: Json, sendOk = true) {
  const db = open(':memory:');
  db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(iso(T0 - 60 * MIN));
  const put = (b: Json) => db.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(b));
  put(board);
  const sent: (RewakePayload | BotRewakePayload)[] = [];
  let ok = sendOk;
  const send = async (p: RewakePayload | BotRewakePayload) => (sent.push(p), ok);
  const log = (e: Json) => db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify(e));
  const notes = () => db.prepare("SELECT id, bot, text, json_extract(data, '$.link') AS link, json_extract(data, '$.title') AS title, at AS created_at, NULL AS cleared_at FROM activity_log WHERE source = 'script' ORDER BY id").all() as Json[];
  const run = (ms: number) => runRewakes(db, new Date(ms), send);
  return { db, put, sent, send, log, notes, run, setOk: (v: boolean) => void (ok = v) };
}

const card = (id: string, extra: Json = {}) => ({ id, title: id, question: 'Push it?', options: [], ...extra });
const answer = (id: string, at: number, extra: Json = {}) => ({ id: `${id}:answer`, at: iso(at), item_key: `decision:${id}`, label: 'Push the cap fix', kind: 'answer', text: 'Push 7d4f3f241', to_bot: 'Engineer', ...extra });
const draftNote = (at: number) => ({ id: `review:rows-backend#1994:c3:note:${iso(at)}`, at: iso(at), item_key: 'pr:rows-backend/1994', label: 'rows-backend #1994', link: 'https://github.com/ROWSHR/rows-backend/pull/1994', kind: 'review', text: 'Note on c3: Nope, we only say updateQuietly(), remember?', ref: 'rows-backend#1994:c3' });
const draft = (status = 'pending') => ({ repo: 'rows-backend', pr: 1994, verdict: 'v', comments: [{ id: 'c3', severity: 'low', path: 'a.php', line: 1, body: 'x', status }] });

test('no bot write 30 minutes after his answer: that bot is re-woken, he gets one notification naming the bot and the next try, and a restart never repeats it', async () => {
  const e = setup({ decisions: [card('engineer-pr-1838-push')], asks: [answer('engineer-pr-1838-push', T0)] });
  assert.deepEqual(await e.run(T0 + ACT_RETRY_MS - MIN), []);
  assert.equal(e.sent.length, 0);
  assert.deepEqual(await e.run(T0 + ACT_RETRY_MS + MIN), ['engineer-pr-1838-push:answer']);
  assert.equal(e.sent.length, 1);
  const p = e.sent[0] as RewakePayload;
  assert.equal(p.event, 'ask.rewake');
  assert.equal(p.to_bot, 'Engineer');
  assert.equal(p.item_key, 'decision:engineer-pr-1838-push');
  assert.deepEqual(p.asks.map((a) => a.text), ['Push 7d4f3f241']);
  assert.match(p.instruction, /Reminder 1 of 3/);
  assert.match(p.instruction, /ab reply or ab raise/);
  const n = e.notes();
  assert.equal(n.length, 1);
  assert.match(n[0].text, /^Engineer did not act 30 minutes after its last wake\. Woke it again on Push the cap fix \(you said "Push 7d4f3f241"\): reminder 1 of 3\. Next retry about 6:\d\d AM ET\. Nothing needed from you\. \(This action was performed via scheduled script, not a bot\.\)$/);
  assert.deepEqual(e.db.prepare("SELECT task, bot, ok, refs FROM bot_wake_log").all().map((r: any) => [r.task, r.bot, r.ok, JSON.parse(r.refs)]), [['rewake', 'engineer', 1, ['decision:engineer-pr-1838-push', 'reminder 1']]]);
  await e.run(T0 + ACT_RETRY_MS + 2 * MIN);
  const again = await runRewakes(open(':memory:'), new Date(T0), e.send); // an unrelated board does nothing
  assert.deepEqual(again, []);
});

test('a reply, a review-status, a rewritten draft, a clear or a notify counts as handled, and only for its own item', async () => {
  const cases: [string, (e: ReturnType<typeof setup>) => void][] = [
    ['thread reply', (e) => e.put({ decisions: [card('c1')], asks: [answer('c1', T0)], details: { 'decision:c1': { thread: [{ at: iso(T0 + MIN), from: 'bot', text: 'Pushed.' }] } } })],
    ['ab clear', (e) => e.log({ at: iso(T0 + MIN), op: 'clear', id: 'c1' })],
    ['notify linking it', (e) => {
      e.put({ decisions: [card('c1')], asks: [answer('c1', T0, { link: 'https://github.com/ROWSHR/rows-backend/pull/1838' })] });
      e.db.prepare('INSERT INTO ui_notifications (bot, text, link, created_at) VALUES (?, ?, ?, ?)').run('Engineer', 'Pushed', 'https://github.com/ROWSHR/rows-backend/pull/1838', iso(T0 + MIN));
    }],
  ];
  for (const [name, act] of cases) {
    const e = setup({ decisions: [card('c1')], asks: [answer('c1', T0)] });
    act(e);
    assert.deepEqual(await e.run(T0 + ACT_RETRY_MS + MIN), [], name);
    assert.equal(e.sent.length, 0, name);
    assert.equal(e.notes().filter((n) => n.bot === 'Grok Bot').length, 0, name);
  }
  // One item's proof never closes another: a follow-up card in the same group, or a reply on a sibling card, leaves this item waiting.
  const sib = setup({ decisions: [card('c1', { group: 'PR 1838' }), card('c1-2', { group: 'PR 1838' })], asks: [answer('c1', T0)] });
  sib.log({ at: iso(T0 + MIN), op: 'raise', id: 'c1-2', live: true });
  sib.log({ at: iso(T0 + MIN), op: 'reply', key: 'decision:c1-2' });
  assert.deepEqual(await sib.run(T0 + ACT_RETRY_MS + 2 * MIN), ['c1:answer']);
  // A Reviews-tab draft note goes to QA, and review-status or a rewrite on that PR handles it.
  for (const act of [
    (e: ReturnType<typeof setup>) => e.log({ at: iso(T0 + MIN), op: 'review-status', pr: 'rows-backend#1994', comment: 'c3' }),
    (e: ReturnType<typeof setup>) => e.log({ at: iso(T0 + MIN), op: 'reviews', count: 1, prs: ['rows-backend#1994'], replace: false, live: true }),
    (e: ReturnType<typeof setup>) => e.put({ decisions: [], reviews: [{ ...draft(), comments: [{ ...draft().comments[0], revision_at: iso(T0 + MIN) }] }], asks: [draftNote(T0)] }),
  ]) {
    const e = setup({ decisions: [], reviews: [draft()], asks: [draftNote(T0)] });
    act(e);
    assert.deepEqual(await e.run(T0 + ACT_RETRY_MS + MIN), []);
  }
  const e = setup({ decisions: [], reviews: [draft()], asks: [draftNote(T0)] });
  e.log({ at: iso(T0 - MIN), op: 'review-status', pr: 'rows-backend#1994', comment: 'c3' }); // before his note: does not count
  e.log({ at: iso(T0 + MIN), op: 'reply', key: 'pr:rows-backend/1986' }); // another PR: does not count
  await e.run(T0 + ACT_RETRY_MS + MIN);
  assert.deepEqual(e.sent.map((p) => [p.to_bot, p.item_key]), [['QA', 'pr:rows-backend/1994']]);
});

test('a write on a card whose repeat_of chain leads to the answered card is proof for it; a plain sibling is not', async () => {
  const board = (extra: Json[] = []) => ({ decisions: [card('c1', { group: 'PR 1838' }), card('c1-v2', { group: 'PR 1838', repeat_of: 'c1' }), card('c1-sib', { group: 'PR 1838' }), ...extra], asks: [answer('c1', T0)] });
  const cases: [string, Json, (e: ReturnType<typeof setup>) => void][] = [
    ['reply on repeat card', board(), (e) => e.put({ ...board(), details: { 'decision:c1-v2': { thread: [{ at: iso(T0 + MIN), from: 'bot', text: 'On it.' }] } } })],
    ['raise of repeat card', board(), (e) => e.log({ at: iso(T0 + MIN), op: 'raise', id: 'c1-v2', repeat_of: 'c1', live: true })],
    ['two-step chain', board([card('c1-v3', { group: 'PR 1838', repeat_of: 'c1-v2' })]), (e) => e.log({ at: iso(T0 + MIN), op: 'reply', key: 'decision:c1-v3' })],
  ];
  for (const [name, b, act] of cases) {
    const e = setup(b);
    act(e);
    assert.deepEqual(await e.run(T0 + ACT_RETRY_MS + 2 * MIN), [], name);
    assert.equal(e.sent.length, 0, name);
    assert.equal(e.notes().length, 0, name);
  }
  const cyc = setup({ decisions: [card('c1', { repeat_of: 'c1-v2' }), card('c1-v2', { repeat_of: 'c1' })], asks: [answer('c1', T0)] });
  cyc.log({ at: iso(T0 + MIN), op: 'reply', key: 'decision:c1-v2' });
  await cyc.run(T0 + ACT_RETRY_MS + 2 * MIN); // a cycle does not hang
  const sib = setup(board());
  sib.log({ at: iso(T0 + MIN), op: 'raise', id: 'c1-sib', live: true });
  sib.log({ at: iso(T0 + MIN), op: 'reply', key: 'decision:c1-sib' });
  assert.deepEqual(await sib.run(T0 + ACT_RETRY_MS + 2 * MIN), ['c1:answer']);
});

test('a closed item is never re-woken: card gone or superseded, draft comment posted or skipped', async () => {
  for (const board of [
    { decisions: [], asks: [answer('c1', T0)] },
    { decisions: [card('c1', { superseded_by: 'c2' })], asks: [answer('c1', T0)] },
    { decisions: [], reviews: [draft('posted')], asks: [draftNote(T0)] },
    { decisions: [], reviews: [draft('skipped')], asks: [draftNote(T0)] },
  ]) {
    const e = setup(board);
    assert.deepEqual(await e.run(T0 + ACT_RETRY_MS + MIN), []);
    assert.equal(e.sent.length, 0);
  }
});

test('several answers on one item from him make one re-wake that carries all his words', async () => {
  const e = setup({ decisions: [], reviews: [draft()], asks: [draftNote(T0), { ...draftNote(T0 + MIN), id: 'review:rows-backend#1994:c3:note:2', text: 'Note on c3: and keep the suggestion' }] });
  await e.run(T0 + ACT_RETRY_MS + 2 * MIN);
  assert.equal(e.sent.length, 1);
  assert.equal((e.sent[0] as RewakePayload).asks.length, 2);
  assert.equal(e.notes().length, 1);
});

test('Shabbos: nothing fires Friday 1 PM to Saturday 9 PM ET; a deadline inside waits until it ends', async () => {
  assert.equal(inShabbos(new Date('2026-11-27T17:59:00Z')), false); // Fri 12:59 PM ET
  assert.equal(inShabbos(new Date('2026-11-27T18:00:00Z')), true); // Fri 1 PM ET
  assert.equal(inShabbos(new Date('2026-11-29T01:59:00Z')), true); // Sat 8:59 PM ET
  assert.equal(inShabbos(new Date('2026-11-29T02:00:00Z')), false); // Sat 9 PM ET
  const fri = Date.parse('2026-11-27T17:55:00Z'); // Fri 12:55 PM ET: the 30 minute deadline falls inside Shabbos
  const e = setup({ decisions: [card('c1')], asks: [answer('c1', fri)] });
  await e.run(fri + ACT_RETRY_MS);
  await e.run(Date.parse('2026-11-28T18:00:00Z'));
  assert.equal(e.sent.length, 0);
  await e.run(Date.parse('2026-11-29T02:01:00Z'));
  assert.equal(e.sent.length, 1);
});

test('answers from before the backstop first ran, Not relevant clicks and task cards never count', async () => {
  const e = setup({ decisions: [card('c1'), card('c2')], asks: [answer('c1', T0 - 2 * 60 * MIN), { ...answer('c2', T0), id: 'c2:not-relevant', kind: 'click' }] });
  assert.deepEqual(await e.run(T0 + 5 * ACT_RETRY_MS), []);
  const fresh = open(':memory:');
  fresh.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [card('c1')], asks: [answer('c1', T0)] }));
  assert.deepEqual(await runRewakes(fresh, new Date(T0 + 5 * ACT_RETRY_MS), e.send), [], 'the first pass sets the start; older answers are skipped');
});

test('a refused webhook uses up a retry and is tried again 30 minutes later, with one notice per miss', async () => {
  const e = setup({ decisions: [card('c1')], asks: [answer('c1', T0)] }, false);
  const t1 = T0 + ACT_RETRY_MS + MIN;
  await e.run(t1);
  await e.run(t1 + 5 * MIN);
  assert.equal(e.sent.length, 1, 'no hammering between retries');
  assert.match(e.notes()[0].text, /^Engineer's webhook did not accept reminder 1 of 3 on Push the cap fix/);
  e.setOk(true);
  await e.run(t1 + ACT_RETRY_MS);
  assert.equal(e.sent.length, 2);
  assert.match((e.sent[1] as RewakePayload).instruction, /Reminder 2 of 3/);
  // Reminders are activity-log rows (src/notices.ts), never notifications: one row per miss, the newest names reminder 2.
  assert.match(e.notes().at(-1)!.text, /reminder 2 of 3/);
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM ui_notifications').get() as Json).n, 0);
});

test('the re-wake is logged to the activity log, never a notification; once the bot writes on the item nothing more is sent', async () => {
  const e = setup({ decisions: [card('c1')], asks: [answer('c1', T0)] });
  await e.run(T0 + ACT_RETRY_MS + MIN);
  assert.equal(e.notes().length, 1);
  e.log({ at: iso(T0 + ACT_RETRY_MS + 2 * MIN), op: 'reply', key: 'decision:c1' });
  await e.run(T0 + ACT_RETRY_MS + 3 * MIN);
  await e.run(T0 + 3 * ACT_RETRY_MS);
  assert.equal(e.sent.length, 1);
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM ui_notifications').get() as Json).n, 0);
});

test('the re-wake goes to the bot\'s own webhook (Grok Bot to its board webhook), and the delivery log holds no URL or secret', async () => {
  const db = open(':memory:');
  const envFile = join(mkdtempSync(join(tmpdir(), 'ab-env-')), '.env');
  writeFileSync(envFile, 'AB_WEBHOOK_URL_QA=https://qa.example.test/q-secret\nAB_WEBHOOK_SECRET_QA=Bearer qa-secret\nAGENT_BOARD_WEBHOOK_URL=https://grok.example.test/g-secret\nAGENT_BOARD_WEBHOOK_AUTH=Bearer grok-secret\n');
  const up: Json[] = [];
  const send = makeRewakeSend(db, { envFile, fetchImpl: (async (url: string, init: Json) => (up.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) }), { ok: true, status: 200 })) as any });
  const p = (bot: any) => ({ event: 'ask.rewake' as const, to_bot: bot, item_key: 'pr:rows-backend/1994', item: 'x', link: null, reminder: 1, of: 3, asks: [], instruction: 'i', read_more: 'r' });
  assert.equal(await send(p('QA')), true);
  assert.equal(await send(p('Grok Bot')), true);
  assert.deepEqual(up.map((u) => [u.url, u.auth]), [['https://qa.example.test/q-secret', 'Bearer qa-secret'], ['https://grok.example.test/g-secret', 'Bearer grok-secret']]);
  assert.equal(await send(p('Planner')), false, 'a bot with no hook gets nothing, never Grok Bot');
  assert.equal(up.length, 2);
  const logged = (db.prepare('SELECT json FROM ui_delivery_log').all() as Json[]).map((r) => r.json).join('\n');
  assert.doesNotMatch(logged, /secret|example\.test/);
  assert.match(logged, /"event":"ask.rewake","item_key":"pr:rows-backend\/1994"/);
});

test('an ab say notification linking the card counts as acting; one with no ref does not', async () => {
  for (const [link, acted] of [['c1', true], [null, false], ['c-other', false]] as const) {
    const e = setup({ decisions: [card('c1')], asks: [answer('c1', T0)] });
    e.db.prepare('INSERT INTO ui_notifications (bot, text, link, title, created_at) VALUES (?, ?, ?, ?, ?)').run('Engineer', 'Pushed the change as asked.', link, 'Pushed the change as asked.', iso(T0 + MIN));
    await e.run(T0 + REWAKE_AFTER_MS + MIN);
    assert.equal(e.sent.length, acted ? 0 : 1, String(link));
  }
  // A say by another bot, or one made before the wake, does not count either.
  const e = setup({ decisions: [card('c1')], asks: [answer('c1', T0)] });
  e.db.prepare('INSERT INTO ui_notifications (bot, text, link, created_at) VALUES (?, ?, ?, ?)').run('QA', 'Pushed the change as asked.', 'c1', iso(T0 + MIN));
  e.db.prepare('INSERT INTO ui_notifications (bot, text, link, created_at) VALUES (?, ?, ?, ?)').run('Engineer', 'Pushed the change as asked.', 'c1', iso(T0 - MIN));
  await e.run(T0 + REWAKE_AFTER_MS + MIN);
  assert.equal(e.sent.length, 1);
});

test('the act wait is 30 minutes, the same as fyi (Eric, Nov 30 2026)', () => {
  assert.equal(ACT_RETRY_MS, 30 * MIN);
  assert.equal(ACT_RETRY_MS, REWAKE_AFTER_MS);
});

test("a new commit on the card's PR, or Engineer posting the card's comment, counts as acting; a commit on another PR does not", async () => {
  const PR = 'https://github.com/ROWSHR/rows-backend/pull/2122';
  const commit = (e: ReturnType<typeof setup>, pr: string, at: number) =>
    e.db.prepare("INSERT INTO ticket_events (ticket, kind, at, detail, source_key) VALUES ('ROWS-1', 'pr.commit', ?, ?, ?)").run(iso(at), JSON.stringify({ pr, sha: 'abc' }), `k:${pr}:${at}`);
  const board = { decisions: [card('engineer-pr-2122-x', { card_ref: PR })], asks: [answer('engineer-pr-2122-x', T0)] };
  const c = setup(board);
  commit(c, 'rows-backend#2122', T0 + 5 * MIN);
  assert.deepEqual(await c.run(T0 + ACT_RETRY_MS + MIN), [], 'commit on its PR');
  assert.equal(c.sent.length, 0);
  const old = setup(board);
  commit(old, 'rows-backend#2122', T0 - MIN);
  commit(old, 'rows-backend#2076', T0 + 5 * MIN);
  assert.deepEqual(await old.run(T0 + ACT_RETRY_MS + MIN), ['engineer-pr-2122-x:answer'], 'an older commit or another PR is not proof');
  const p = setup(board);
  p.log({ at: iso(T0 + MIN), bot: 'Engineer', op: 'posted', id: 'engineer-pr-2122-x', url: `${PR}#discussion_r1` });
  assert.deepEqual(await p.run(T0 + ACT_RETRY_MS + MIN), [], 'posted from the card');
});

test('a grouped reminder links no PR when items differ, keeps each reminder number, and proof on one item keeps the notice for the rest', async () => {
  const A = 'https://github.com/ROWSHR/rows-backend/pull/2122';
  const B = 'https://github.com/ROWSHR/rows-backend/pull/2076';
  const e = setup({ decisions: [card('a', { card_ref: A }), card('b', { card_ref: B })], asks: [answer('a', T0, { label: 'Item A', link: A })] });
  await e.run(T0 + ACT_RETRY_MS + MIN); // A: reminder 1
  e.put({ decisions: [card('a', { card_ref: A }), card('b', { card_ref: B })], asks: [answer('a', T0, { label: 'Item A', link: A }), answer('b', T0 + ACT_RETRY_MS + MIN, { label: 'Item B', link: B })] });
  await e.run(T0 + 2 * (ACT_RETRY_MS + MIN)); // B: reminder 1, A: reminder 2, one webhook
  const last = e.notes().at(-1)!;
  assert.equal(last.link, null);
  assert.match(last.text, /Item A \(reminder 2 of 3\)/);
  assert.match(last.text, /Item B \(reminder 1 of 3\)/);
  e.log({ at: iso(T0 + 2 * (ACT_RETRY_MS + MIN) + MIN), op: 'reply', key: 'decision:a' });
  await e.run(T0 + 2 * (ACT_RETRY_MS + MIN) + 2 * MIN);
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM ui_notifications').get() as Json).n, 0, 'reminders never become notifications');
});
