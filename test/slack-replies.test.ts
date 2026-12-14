import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { checkSlackReplies, loadSlackToken, type SlackFetch, type SlackReplyPayload } from '../src/slack-replies.ts';
import { REWAKE_AFTER_MS, runRewakes } from '../src/rewake.ts';

type Json = Record<string, any>;
const NOW = new Date('2026-11-26T20:00:00.000Z'); // Thursday 3 PM ET
const POSTED = String(Math.floor(NOW.getTime() / 1000) - 3600) + '.000100';
const TOKEN = 'xoxb-fake-token-for-tests';

function setup(replies: Json[] = []) {
  const db = open(':memory:');
  const card = { id: 'planner-rows-9001-slack', title: 'Slack message to #product', raised_by: 'Planner', kind: 'slack_draft', group: 'ROWS-9001', slack_posted: { channel: 'C01234567', ts: POSTED, permalink: 'https://rows.example.test/archives/C01234567/p1', by: 'Planner' } };
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [card], asks: [] }));
  const calls: { url: string; auth: string }[] = [];
  let thread = replies;
  let respond: Json | null = null;
  const fetchImpl: SlackFetch = async (url, init) => (calls.push({ url, auth: init.headers.Authorization }), { ok: true, status: 200, json: async () => respond ?? { ok: true, messages: [{ ts: POSTED, bot_id: 'B1', text: 'posted' }, ...thread] } });
  const sent: SlackReplyPayload[] = [];
  let ok = true;
  const send = async (p: SlackReplyPayload) => (sent.push(p), ok);
  return {
    db, calls, sent, setThread: (t: Json[]) => void (thread = t), setOk: (v: boolean) => void (ok = v), setRespond: (r: Json | null) => void (respond = r),
    check: (now = NOW, token: string | null = TOKEN) => checkSlackReplies(db, now, { token, fetchImpl, send }),
  };
}

test('no token: it does nothing, never calls Slack, and loadSlackToken reads only AB_SLACK_BOT_TOKEN', async () => {
  const e = setup([{ ts: `${Number(POSTED) + 5}`, user: 'UALICE0001', text: 'Yes' }]);
  assert.deepEqual(await e.check(NOW, null), []);
  assert.equal(e.calls.length, 0);
  assert.equal(loadSlackToken({}), null);
  assert.equal(loadSlackToken({ AB_SLACK_BOT_TOKEN: '  ' }), null);
  assert.equal(loadSlackToken({ AB_SLACK_BOT_TOKEN: ' tok ' }), 'tok');
});

test('a new non-bot reply wakes the posting bot once, through sendWake, and is not sent again', async () => {
  const reply = { ts: `${Number(POSTED) + 600}`, user: 'UALICE0001', text: 'Approved, go ahead.' };
  const e = setup([{ ts: `${Number(POSTED) + 60}`, bot_id: 'B1', text: 'bot follow-up' }, reply]);
  assert.deepEqual(await e.check(), ['planner-rows-9001-slack']);
  assert.match(e.calls[0].url, /^https:\/\/slack\.com\/api\/conversations\.replies\?channel=C01234567&ts=/);
  assert.equal(e.calls[0].auth, `Bearer ${TOKEN}`);
  assert.equal(e.sent.length, 1);
  assert.equal(e.sent[0].to_bot, 'Planner');
  assert.equal(e.sent[0].item_key, 'decision:planner-rows-9001-slack');
  assert.equal((e.sent[0] as any).wake, 'act');
  assert.match((e.sent[0] as any).instruction, /^ACTION REQUIRED in this run: this is not an FYI. Work each item below before ending; staying silent is a failure.\n- decision:planner-rows-9001-slack – a product reply in Slack/);
  assert.deepEqual((e.sent[0] as any).items.map((i: any) => [i.key, i.kind]), [['decision:planner-rows-9001-slack', 'slack_reply']]);
  assert.deepEqual(e.sent[0].replies, [{ ts: reply.ts, user: 'UALICE0001', text: 'Approved, go ahead.' }]);
  assert.equal(e.db.prepare("SELECT count(*) AS n FROM bot_wake_log WHERE task = 'slack-replies' AND ok = 1").get()!.n, 1);
  assert.equal(JSON.stringify(e.db.prepare('SELECT * FROM bot_wake_log').all()).includes(TOKEN), false, 'the token is never stored');
  assert.deepEqual(await e.check(), [], 'the same reply is not handed over twice');
  const later = { ts: `${Number(POSTED) + 900}`, user: 'UBOB0000002', text: 'Also, ship Monday.' };
  e.setThread([reply, later]);
  assert.deepEqual(await e.check(), ['planner-rows-9001-slack']);
  assert.deepEqual(e.sent[1].replies.map((r) => r.text), ['Also, ship Monday.']);
});

test('the wake is followed until the bot acts: one redispatch, then the silent bot is stated in the activity log and told, with no card for Eric', async () => {
  const e = setup([{ ts: `${Number(POSTED) + 600}`, user: 'UALICE0001', text: 'Yes' }]);
  await e.check();
  const t = (e.db.prepare('SELECT * FROM wake_targets').all() as Json[])[0];
  assert.equal(t.bot, 'Planner');
  assert.equal(t.item_key, 'decision:planner-rows-9001-slack');
  assert.match(t.label, /a product reply in Slack on "Slack message to #product"/);
  const resent: Json[] = [];
  const later = new Date(NOW.getTime() + REWAKE_AFTER_MS + 60_000);
  e.db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(NOW.toISOString());
  const send = async (p: Json) => (resent.push(p), true);
  const stuck = () => (JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json).decisions as Json[]).filter((d) => String(d.id).startsWith('grok-stuck-planner'));
  // t1254u §10: a bot that is not busy and left the item is handed it again, a bounded number of times with growing waits, before Eric sees it.
  await runRewakes(e.db, later, send);
  assert.equal(resent.length, 1, 'one redispatch after the first wait');
  assert.equal(stuck().length, 0, 'not on Eric yet');
  for (const h of [2, 5, 10]) await runRewakes(e.db, new Date(later.getTime() + h * 3_600_000), send);
  const ids = (JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json).decisions as Json[]).map((d) => String(d.id));
  assert.deepEqual(resent.map((p) => p.event), ['bot.rewake', 'bot.stuck'], 'two delivered wakes and no board write from Planner: no more re-wakes, one hand-back');
  assert.deepEqual(ids.filter((id) => id.startsWith('grok-')), [], 'no card for Eric (Dec 14 2026)');
  const said = e.db.prepare("SELECT text FROM activity_log WHERE kind = 'wake.stuck'").all() as Json[];
  assert.equal(said.length, 1);
  assert.match(said[0].text, /^Planner is not taking turns/);
});

test('a refused wake or a Slack error leaves the reply for the next check; Friday afternoon checks like any day', async () => {
  const e = setup([{ ts: `${Number(POSTED) + 600}`, user: 'UALICE0001', text: 'Yes' }]);
  e.setOk(false);
  assert.deepEqual(await e.check(), []);
  e.setOk(true);
  assert.deepEqual(await e.check(), ['planner-rows-9001-slack'], 'retried after the refusal');
  const f = setup();
  f.setRespond({ ok: false, error: 'not_in_channel' });
  assert.deepEqual(await f.check(), []);
  assert.equal(f.sent.length, 0);
  const g = setup([{ ts: `${Number(POSTED) + 600}`, user: 'UALICE0001', text: 'Yes' }]);
  assert.deepEqual(await g.check(new Date('2026-11-27T19:00:00Z')), ['planner-rows-9001-slack']); // Fri 2 PM ET: no Shabbos lock
});

test('SLACK_USER_TOKEN is preferred over AB_SLACK_BOT_TOKEN, and neither means off', () => {
  assert.equal(loadSlackToken({ SLACK_USER_TOKEN: ' xoxp-u ', AB_SLACK_BOT_TOKEN: 'xoxb-b' }), 'xoxp-u');
  assert.equal(loadSlackToken({ SLACK_USER_TOKEN: '  ', AB_SLACK_BOT_TOKEN: 'xoxb-b' }), 'xoxb-b');
  assert.equal(loadSlackToken({ SLACK_USER_TOKEN: '' }), null);
});

test('with a user token Eric\'s own messages do not wake the bot, other people\'s do', async () => {
  const USER = 'xoxp-fake-user-token-for-tests';
  const own = { ts: `${Number(POSTED) + 60}`, user: 'UERIC0001', text: 'Following up myself.' };
  const e = setup([own]);
  const calls: string[] = [];
  const fetchImpl: SlackFetch = async (url, init) => {
    calls.push(url);
    assert.equal(init.headers.Authorization, `Bearer ${USER}`);
    if (url.includes('auth.test')) return { ok: true, status: 200, json: async () => ({ ok: true, user_id: 'UERIC0001' }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, messages: [{ ts: POSTED, user: 'UERIC0001', text: 'posted' }, ...thread()] }) };
  };
  let thread = () => [own];
  const check = () => checkSlackReplies(e.db, NOW, { token: USER, fetchImpl, send: async (p) => (e.sent.push(p), true) });
  assert.deepEqual(await check(), []);
  assert.equal(e.sent.length, 0);
  const other = { ts: `${Number(POSTED) + 120}`, user: 'UALICE0001', text: 'Looks good.' };
  thread = () => [own, other];
  assert.deepEqual(await check(), ['planner-rows-9001-slack']);
  assert.deepEqual(e.sent[0].replies, [{ ts: other.ts, user: 'UALICE0001', text: 'Looks good.' }]);
  assert.equal(calls.filter((u) => u.includes('auth.test')).length, 1, 'whose token it is is looked up once');
});

test('a post that went into an existing thread is read by the thread root, not its own ts (Slack says thread_not_found for a reply ts)', async () => {
  const ROOT = `${Number(POSTED) - 86400}.113359`;
  const db = open(':memory:');
  const card = { id: 'planner-rows-6384-noah-pay-date', title: 'Pay date question', raised_by: 'Planner', kind: 'slack_draft', slack: { channel_id: 'C01234567', thread_ts: ROOT }, slack_posted: { channel: 'C01234567', ts: POSTED, by: 'Planner' } };
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [card], asks: [] }));
  const reply = { ts: `${Number(POSTED) + 300}`, user: 'UNOAH0001', thread_ts: ROOT, text: 'B please' };
  const fetchImpl: SlackFetch = async (url) => {
    const ts = new URL(url).searchParams.get('ts');
    if (ts !== ROOT) return { ok: true, status: 200, json: async () => ({ ok: false, error: 'thread_not_found' }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, messages: [{ ts: ROOT, user: 'UOLD0001', text: 'root' }, { ts: POSTED, bot_id: 'B1', thread_ts: ROOT, text: 'posted' }, reply] }) };
  };
  const sent: SlackReplyPayload[] = [];
  assert.deepEqual(await checkSlackReplies(db, NOW, { token: TOKEN, fetchImpl, send: async (p) => (sent.push(p), true) }), ['planner-rows-6384-noah-pay-date']);
  assert.deepEqual(sent[0].replies.map((r) => r.text), ['B please'], 'the old root and the post itself are not replies');
  assert.equal(sent[0].thread_ts, ROOT);
});

test('a read that throws is retried, and one that keeps throwing stops the pass with one network report instead of failing every thread', async () => {
  const db = open(':memory:');
  // Three threads (one post each): cards in one thread share a single read and wake (slackThreads).
  const cards = ['a', 'b', 'c'].map((x, i) => ({ id: `planner-rows-900${x}-slack`, title: 'Q', raised_by: 'Planner', kind: 'slack_draft', slack_posted: { channel: 'C01234567', ts: `${Number(POSTED) + i + 1}`, by: 'Planner' } }));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: cards, asks: [] }));
  const reply = { ts: `${Number(POSTED) + 60}`, user: 'UALICE0001', text: 'Yes' };
  let throws = 1, calls = 0;
  const fetchImpl: SlackFetch = async () => {
    calls++;
    if (throws-- > 0) throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => ({ ok: true, messages: [reply] }) };
  };
  const sent: SlackReplyPayload[] = [];
  const deps = { token: TOKEN, fetchImpl, send: async (p: SlackReplyPayload) => (sent.push(p), true), retryDelaysMs: [0, 0] };
  assert.equal((await checkSlackReplies(db, NOW, deps)).length, 3, 'one blip is retried and every thread is still read');
  assert.equal(calls, 4);
  throws = 99; calls = 0;
  db.prepare('DELETE FROM slack_reply_seen').run();
  assert.deepEqual(await checkSlackReplies(db, NOW, deps), []);
  assert.equal(calls, 3, 'the first thread is tried three times, then the pass stops');
});

test('missing_scope on a DM is reported once with the scope to add, then DMs are skipped until the retry window passes', async () => {
  const e = setup([{ ts: `${Number(POSTED) + 600}`, user: 'UALICE0001', text: 'Yes' }]);
  const row = e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string };
  const doc = JSON.parse(row.json);
  doc.decisions[0].slack_posted.channel = 'D0FAKEDM01';
  e.db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(doc));
  e.setRespond({ ok: false, error: 'missing_scope' });
  const tok = 'xoxb-scope-test-token';
  assert.deepEqual(await e.check(NOW, tok), []);
  assert.equal(e.calls.length, 1);
  assert.deepEqual(await e.check(new Date(NOW.getTime() + 600_000), tok), []);
  assert.equal(e.calls.length, 1, 'skipped inside the retry window');
  assert.equal((e.db.prepare('SELECT COUNT(*) n FROM slack_scope_gaps').get() as { n: number }).n, 1, 'the gap survives a server restart');
  e.setRespond(null);
  assert.deepEqual(await e.check(new Date(NOW.getTime() + 7 * 3_600_000), tok), ['planner-rows-9001-slack'], 'read again after the window');
  assert.equal(e.calls.length, 2);
  assert.equal((e.db.prepare('SELECT COUNT(*) n FROM slack_scope_gaps').get() as { n: number }).n, 0, 'a read that works clears the gap');
});
