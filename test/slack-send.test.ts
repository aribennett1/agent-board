import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { SlackCallError, withPrefix, type SlackCall } from '../src/slack-send.ts';
import { SLACK_PREFIX } from '../src/slack-draft.ts';
import { env } from './helpers.ts';

// Synthetic fixtures only: Slack and the bot webhook are mocks. Nothing here reaches Slack or a real token.
type Json = Record<string, any>;
const TOKEN = 'xoxp-fake-token-for-tests';
const HOOK = { url: 'https://hooks.example.test/planner', auth: 'Bearer test' };
const DRAFT = `${SLACK_PREFIX}\n\nThe **review** is done. See [ROWS-9001](https://linear.app/rows/issue/ROWS-9001).`;
const EDITED = `${SLACK_PREFIX}\n\nEdited by Eric: ship it.`;
const THREAD = '1732650000.123456';
const LINK = (ts: string) => `https://rows.example.test/archives/C01234567/p${ts.replace('.', '')}`;
let tick = Date.now();
const nextAt = () => new Date((tick += 1000)).toISOString();

type Call = { method: string; params: Json; token: string };
function mockSlack(o: { fail?: (c: Call) => Error | Json | null; history?: Json[] } = {}) {
  const calls: Call[] = [];
  const state = { posts: 0, messages: o.history ?? ([] as Json[]) };
  const slack: SlackCall = async (method, params, token) => {
    const c = { method, params, token };
    calls.push(c);
    const f = o.fail?.(c);
    if (f instanceof Error) throw f;
    if (f) return f;
    if (method === 'auth.test') return { ok: true, user_id: 'UERIC0001' };
    if (method === 'chat.postMessage') {
      state.posts++;
      await new Promise((r) => setTimeout(r, 20));
      const ts = `1732650100.00010${state.posts}`;
      state.messages.push({ ts, user: 'UERIC0001', text: params.markdown_text });
      return { ok: true, ts, channel: params.channel };
    }
    if (method === 'chat.getPermalink') return { ok: true, permalink: LINK(params.message_ts) };
    if (method === 'conversations.replies' || method === 'conversations.history') return { ok: true, messages: state.messages };
    throw new Error(`unexpected slack call ${method}`);
  };
  return { slack, calls, state, posts: () => calls.filter((c) => c.method === 'chat.postMessage') };
}

const card = (extra: Json = {}, slack: Json = {}) => ({
  id: 'planner-rows-9001-slack', kind: 'slack_draft', title: 'Slack message to #product', raised_by: 'Planner', group: 'ROWS-9001', card_ref: 'https://linear.app/rows/issue/ROWS-9001',
  question: 'Send this message to #product?', options: [], created_at: '2026-11-26T10:00:00.000Z',
  slack: { channel_id: 'C01234567', channel: '#product', text: DRAFT, ...slack }, ...extra,
});

function setup(o: { slack?: ReturnType<typeof mockSlack>; token?: string | undefined; card?: Json } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'slack-send-'));
  const dbPath = join(dir, 'board.db');
  const e = env();
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [o.card ?? card()] }));
  const s = o.slack ?? mockSlack();
  const bot: Json[] = [];
  const app = createApp(db, e.clock, {
    ui: {
      dbPath, webhook: HOOK, fetchImpl: async (_u, init) => (bot.push(JSON.parse(init.body)), { ok: true, status: 200 }),
      slackSend: { slack: s.slack, env: { SLACK_USER_TOKEN: 'token' in o ? o.token : TOKEN } },
    },
  });
  const stored = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const cardNow = () => stored().decisions[0];
  const tap = (text: string | null = EDITED, extra: Json = {}) => app.request('/__ab/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'decision.answered', decision_id: 'planner-rows-9001-slack', answer: 'send', answer_label: 'Send to Slack', action: 'send', ...(text !== null ? { text } : {}), answered_at: nextAt(), ...extra }),
  });
  return { db, s, bot, tap, cardNow, stored };
}

test('posts Eric\'s edited text, not the bot draft, with markdown_text, as the token user; records ts, permalink and slack_posted; closes the card; tells the bot', async () => {
  const e = setup();
  const r = await e.tap();
  assert.equal(r.status, 200);
  const [post] = e.s.posts();
  assert.equal(post.token, TOKEN);
  assert.equal(post.params.markdown_text, EDITED);
  assert.equal('text' in post.params, false, 'markdown_text is never sent together with text');
  assert.equal(post.params.channel, 'C01234567');
  assert.equal('thread_ts' in post.params, false);
  const c = e.cardNow();
  assert.equal(c.slack_posted.ts, '1732650100.000101');
  assert.equal(c.slack_posted.permalink, LINK('1732650100.000101'));
  assert.equal(c.slack_posted.via, 'board');
  assert.equal(c.slack_posted.channel, 'C01234567');
  assert.equal(c.slack_posted.by, 'Planner');
  assert.equal(c.answer.action, 'send');
  assert.equal(c.slack_error, undefined);
  assert.equal(e.bot.length, 1);
  assert.equal(e.bot[0].event, 'slack.sent');
  assert.equal(e.bot[0].permalink, LINK('1732650100.000101'));
  assert.equal(e.bot[0].text, EDITED, 'his text, word for word');
  assert.match(e.bot[0].instruction, /already posted this to Slack as Eric/);
  assert.match(e.bot[0].instruction, /Do NOT post/);
  assert.equal(e.bot.some((p) => p.event === 'decision.answered'), false, 'no answer is relayed as an instruction to post');
  assert.equal(JSON.stringify(e.bot).includes(TOKEN), false);
  assert.equal(JSON.stringify(e.stored()).includes(TOKEN), false);
});

test('re-adds the prefix when Eric removed it', async () => {
  const e = setup();
  await e.tap('Just ship it.');
  assert.equal(e.s.posts()[0].params.markdown_text, `${SLACK_PREFIX}\n\nJust ship it.`);
  assert.equal(withPrefix(`  ${EDITED}  `), EDITED);
});

test('a Send with no text posts the draft as is', async () => {
  const e = setup();
  await e.tap(null);
  assert.equal(e.s.posts()[0].params.markdown_text, DRAFT);
});

test('posts in the thread when the card has thread_ts', async () => {
  const e = setup({ card: card({}, { thread_ts: THREAD }) });
  await e.tap();
  assert.equal(e.s.posts()[0].params.thread_ts, THREAD);
});

test('a second tap does not repost, with or without a client id', async () => {
  const e = setup();
  await e.tap();
  const again = await e.tap(EDITED + ' again');
  assert.equal(again.status, 200);
  assert.equal(e.s.posts().length, 1);
  assert.equal(e.bot.filter((p) => p.event === 'slack.sent').length, 1, 'the bot is told once');
  const viaClient = await e.tap(EDITED, { client_id: 'c-1' });
  assert.equal(viaClient.status, 200, 'the card is closed: the bot gets his text as a closed-card note');
  assert.equal(e.s.posts().length, 1);
  assert.equal(e.bot.filter((p) => p.event === 'item.message' && /ANSWER ON A CLOSED CARD/.test(p.text)).length, 1);
});

test('concurrent double tap posts once', async () => {
  const e = setup();
  const [a, b] = await Promise.all([e.tap(), e.tap()]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(e.s.posts().length, 1);
  assert.equal(e.bot.filter((p) => p.event === 'slack.sent').length, 1);
  const withIds = setup();
  const rs = await Promise.all([withIds.tap(EDITED, { client_id: 'a-1' }), withIds.tap(EDITED, { client_id: 'b-2' })]);
  assert.deepEqual(rs.map((r) => r.status), [200, 200]);
  assert.equal(withIds.s.posts().length, 1, 'the loser is a closed-card note, not a second post');
  assert.equal(withIds.bot.filter((p) => p.event === 'slack.sent').length, 1);
});

test('retry after an unknown failure adopts the identical message instead of reposting', async () => {
  let failOnce = true;
  const s = mockSlack({ fail: (c) => (c.method === 'chat.postMessage' && failOnce ? ((failOnce = false), new SlackCallError('could not reach Slack (timed out)', true)) : null) });
  // The first attempt reached Slack and the reply was lost: the message exists in the thread.
  s.state.messages.push({ ts: '1732650050.000200', user: 'UERIC0001', text: EDITED });
  s.state.messages.push({ ts: '1732650051.000300', user: 'UOTHER0002', text: 'something else' });
  const e = setup({ slack: s, card: card({}, { thread_ts: THREAD }) });
  const first = await e.tap();
  assert.equal(first.status, 422);
  assert.equal(e.cardNow().slack_error.maybe_posted, true);
  assert.match(e.cardNow().slack_error.message, /may have been posted/);
  assert.equal(e.cardNow().answer, undefined);
  assert.equal(e.bot.length, 0);
  const retry = await e.tap();
  assert.equal(retry.status, 200);
  assert.equal(e.s.posts().length, 1, 'only the failed attempt; the retry adopted');
  assert.ok(e.s.calls.some((c) => c.method === 'conversations.replies' && c.params.ts === THREAD));
  assert.ok(e.s.calls.some((c) => c.method === 'auth.test'));
  assert.equal(e.cardNow().slack_posted.ts, '1732650050.000200');
  assert.equal(e.cardNow().slack_error, undefined);
  assert.equal(e.bot[0].permalink, LINK('1732650050.000200'));
});

test('retry after an unknown failure with no message in Slack posts it, reading the channel history when there is no thread', async () => {
  let failOnce = true;
  const s = mockSlack({ fail: (c) => (c.method === 'chat.postMessage' && failOnce ? ((failOnce = false), new SlackCallError('Slack returned HTTP 502', true)) : null) });
  const e = setup({ slack: s });
  assert.equal((await e.tap()).status, 422);
  assert.equal((await e.tap()).status, 200);
  assert.ok(e.s.calls.some((c) => c.method === 'conversations.history'));
  assert.equal(e.s.posts().length, 2);
  assert.equal(e.cardNow().slack_posted.via, 'board');
});

test('Slack ok:false shows the error, keeps the card open and answerable, and never tells the bot to post', async () => {
  let bad = true;
  const s = mockSlack({ fail: (c) => (c.method === 'chat.postMessage' && bad ? { ok: false, error: 'channel_not_found' } : null) });
  const e = setup({ slack: s });
  const r = await e.tap(EDITED, { client_id: 'c-1' });
  assert.equal(r.status, 422);
  assert.equal((await r.json()).message, 'Slack refused it: channel_not_found');
  const c = e.cardNow();
  assert.equal(c.slack_error.message, 'Slack refused it: channel_not_found');
  assert.equal(c.slack_error.maybe_posted, undefined);
  assert.equal(c.answer, undefined);
  assert.equal(c.slack_posted, undefined);
  assert.equal(e.bot.length, 0);
  assert.equal(e.stored().asks.length, 0, 'the failed Send is not recorded as an answer');
  bad = false;
  const again = await e.tap(EDITED, { client_id: 'c-2' });
  assert.equal(again.status, 200, 'another tap goes through');
  assert.equal(e.cardNow().slack_error, undefined);
  assert.equal(e.bot[0].event, 'slack.sent');
});

test('not_in_channel: joins the channel, retries the post once, and succeeds', async () => {
  let joined = false;
  const s = mockSlack({
    fail: (c) => {
      if (c.method === 'conversations.join') { joined = true; return { ok: true, channel: { id: c.params.channel } }; }
      return c.method === 'chat.postMessage' && !joined ? { ok: false, error: 'not_in_channel' } : null;
    },
  });
  const e = setup({ slack: s });
  const r = await e.tap(EDITED, { client_id: 'c-1' });
  assert.equal(r.status, 200);
  const joins = s.calls.filter((c) => c.method === 'conversations.join');
  assert.equal(joins.length, 1);
  assert.equal(joins[0].params.channel, 'C01234567');
  assert.equal(s.posts().length, 2, 'one failed post and one retry');
  assert.equal(e.cardNow().slack_posted.via, 'board');
  assert.equal(e.cardNow().slack_error, undefined);
  assert.equal(e.bot[0].event, 'slack.sent');
});

const JOIN_ID = 'planner-rows-9001-slack-slack-join';
const joinFails = (joinError: string, postOk: () => boolean = () => false) => mockSlack({
  fail: (c) => (c.method === 'conversations.join' ? { ok: false, error: joinError } : c.method === 'chat.postMessage' && !postOk() ? { ok: false, error: 'not_in_channel' } : null),
});
const byId = (e: ReturnType<typeof setup>, id: string) => e.stored().decisions.find((d: Json) => d.id === id);

for (const [joinError, why] of [['missing_scope', /channels:write scope/], ['method_not_supported_for_channel_type', /private channel/]] as const) {
  test(`not_in_channel with a failed join (${joinError}): no retry, the exact join error, and a join card with the channel, the approved text, Send and Don't send`, async () => {
    const s = joinFails(joinError);
    const e = setup({ slack: s, card: card({}, { channel: '#documents', thread_ts: THREAD }) });
    const r = await e.tap(EDITED, { client_id: 'c-1' });
    assert.equal(r.status, 422);
    const msg = `Slack refused it: not_in_channel (auto-join failed: ${joinError})`;
    assert.equal((await r.json()).message, `${msg}. Join the channel in Slack, then tap Send to Slack on card ${JOIN_ID}.`);
    assert.equal(byId(e, 'planner-rows-9001-slack').slack_error.message, msg);
    assert.equal(byId(e, 'planner-rows-9001-slack').superseded_by, JOIN_ID, 'the background retry never posts the original again');
    assert.equal(s.calls.filter((c) => c.method === 'conversations.join').length, 1);
    assert.equal(s.posts().length, 1, 'no retry after a failed join');
    assert.equal(e.bot.length, 0);
    const j = byId(e, JOIN_ID);
    assert.equal(j.kind, 'slack_draft', 'a slack_draft card: Send to Slack and Don\'t send are its buttons');
    assert.deepEqual(j.options, []);
    assert.equal(j.raised_by, 'Planner');
    assert.equal(j.slack.channel, '#documents');
    assert.equal(j.slack.channel_id, 'C01234567');
    assert.equal(j.slack.thread_ts, THREAD);
    assert.equal(j.slack.text, EDITED, 'the exact approved text');
    assert.match(j.title, /Join #documents in Slack/);
    assert.match(j.context, /#documents \(C01234567\)/);
    assert.match(j.context, why);
    assert.equal(j.answer, undefined);
  });
}

test('the join card: Send retries with the approved text, stays open with the error while he is not in, and posts once he joined', async () => {
  let joined = false;
  const s = joinFails('missing_scope', () => joined);
  const e = setup({ slack: s, card: card({}, { channel: '#documents' }) });
  assert.equal((await e.tap(EDITED, { client_id: 'c-1' })).status, 422);
  const tapJoin = (cid: string) => e.tap(EDITED, { decision_id: JOIN_ID, client_id: cid });
  const still = await tapJoin('c-2');
  assert.equal(still.status, 422);
  assert.equal((await still.json()).message, 'Slack refused it: not_in_channel (auto-join failed: missing_scope)', 'no second join card for the join card');
  assert.equal(byId(e, JOIN_ID).answer, undefined, 'stays open for another tap');
  assert.equal(e.stored().decisions.filter((d: Json) => String(d.id).endsWith('-slack-join')).length, 1);
  joined = true;
  const ok = await tapJoin('c-3');
  assert.equal(ok.status, 200);
  const last = s.posts().at(-1)!;
  assert.equal(last.params.markdown_text, EDITED);
  assert.equal(last.params.channel, 'C01234567');
  const j = byId(e, JOIN_ID);
  assert.equal(j.slack_posted.via, 'board');
  assert.equal(j.answer.action, 'send');
  assert.equal(j.slack_error, undefined);
  assert.equal(e.bot.filter((p) => p.event === 'slack.sent').length, 1);
  assert.equal(e.bot[0].to_bot, 'Planner');
});

test("the join card: Don't send closes it without posting", async () => {
  const s = joinFails('missing_scope');
  const e = setup({ slack: s });
  await e.tap(EDITED, { client_id: 'c-1' });
  const before = s.posts().length;
  const r = await e.tap(null, { decision_id: JOIN_ID, action: 'decline', answer: 'decline', answer_label: "Don't send", client_id: 'c-2' });
  assert.equal(r.status, 200);
  assert.equal(s.posts().length, before);
  assert.equal(byId(e, JOIN_ID).answer.action, 'decline');
});

test('not_in_channel again after joining shows the retry error and stops (one join, one retry)', async () => {
  const s = mockSlack({
    fail: (c) => (c.method === 'conversations.join' ? { ok: false, error: 'already_in_channel' } : c.method === 'chat.postMessage' ? { ok: false, error: 'not_in_channel' } : null),
  });
  const e = setup({ slack: s });
  const r = await e.tap(EDITED, { client_id: 'c-1' });
  assert.equal(r.status, 422);
  assert.equal((await r.json()).message, 'Slack refused it: not_in_channel (after auto-joining the channel). Join the channel in Slack, then tap Send to Slack on card planner-rows-9001-slack-slack-join.');
  assert.match(byId(e, 'planner-rows-9001-slack-slack-join').context, /still said you are not in the channel/);
  assert.equal(s.calls.filter((c) => c.method === 'conversations.join').length, 1);
  assert.equal(s.posts().length, 2);
});

test('another Slack error (channel_not_found) never tries to join', async () => {
  const s = mockSlack({ fail: (c) => (c.method === 'chat.postMessage' ? { ok: false, error: 'channel_not_found' } : null) });
  const e = setup({ slack: s });
  assert.equal((await e.tap()).status, 422);
  assert.equal(s.calls.filter((c) => c.method === 'conversations.join').length, 0);
  assert.equal(s.posts().length, 1);
  assert.equal(e.stored().decisions.some((d: Json) => String(d.id).endsWith('-slack-join')), false, 'no join card');
});

test('an HTTP error from Slack fails the same way', async () => {
  const s = mockSlack({ fail: (c) => (c.method === 'chat.postMessage' ? new SlackCallError('Slack returned HTTP 429', false) : null) });
  const e = setup({ slack: s });
  assert.equal((await e.tap()).status, 422);
  assert.equal(e.cardNow().slack_error.message, 'Slack returned HTTP 429');
  assert.equal(e.cardNow().slack_error.maybe_posted, undefined);
  assert.equal(e.bot.length, 0);
});

test('a missing token gives a clear error, calls nothing, and relays nothing', async () => {
  const e = setup({ token: undefined });
  const r = await e.tap();
  assert.equal(r.status, 422);
  assert.equal(e.cardNow().slack_error.message, 'Slack Send is off: SLACK_USER_TOKEN is not set');
  assert.equal(e.s.calls.length, 0);
  assert.equal(e.bot.length, 0);
  assert.equal(e.cardNow().answer, undefined);
});

test('a failed permalink lookup still records the post', async () => {
  const s = mockSlack({ fail: (c) => (c.method === 'chat.getPermalink' ? { ok: false, error: 'message_not_found' } : null) });
  const e = setup({ slack: s });
  assert.equal((await e.tap()).status, 200);
  assert.equal(e.cardNow().slack_posted.permalink, undefined);
  assert.equal(e.bot[0].permalink, null);
});

test('Don\'t send and a revise note are relayed as before and never post', async () => {
  const e = setup();
  await e.tap(null, { action: 'decline', answer: 'decline', answer_label: "Don't send" });
  assert.equal(e.s.calls.length, 0);
  assert.equal(e.bot[0].event, 'decision.answered');
  assert.equal(e.bot[0].action, 'decline');
});
