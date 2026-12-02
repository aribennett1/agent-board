import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { addTask, addNote } from '../src/board.ts';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { boardVersion } from '../src/version.ts';
import { deliveryLogEntry, payloadText, WEBHOOK_EVENTS } from '../src/ui-routes.ts';
import { ACT_HEADER, ACT_PROOF } from '../src/wake-kind.ts';
import { env, abEnv } from './helpers.ts';

const HOOK = { url: 'https://hooks.example.test/s3cr3t-path', auth: 'Bearer s3cr3t-token' };

function setup(opts: { webhook?: boolean; status?: number; repliesDir?: string} = {}) {
  const e = env();
  const up: { url: string; headers: Record<string, string>; body: any }[] = [];
  const ab: string[][] = [];
  const dist = mkdtempSync(join(tmpdir(), 'ab-dist-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><html><head><title>Board</title></head><body></body></html>');
  writeFileSync(join(dist, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(dist, 'favicon-needs.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle fill="#e11d48"/></svg>');
  const app = createApp(e.db, e.clock, {
    ui: {
      webhook: opts.webhook === false ? null : HOOK, distDir: dist, assistantName: 'Helper', timeZone: 'UTC', repliesDir: opts.repliesDir,
      fetchImpl: async (url, init) => (up.push({ url, headers: init.headers, body: JSON.parse(init.body) }), { ok: (opts.status ?? 200) < 400, status: opts.status ?? 200 }),
      runAb: async (args) => (ab.push(args), { code: 0 }),
    },
  });
  const post = (path: string, body: unknown, ct = 'application/json') => app.request(path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'Content-Type': ct, Host: 'board.test' } });
  const put = (key: 'board' | 'project', doc: unknown) => e.db.prepare('INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run(key, JSON.stringify(doc), 'now');
  return { ...e, app, up, ab, post, put };
}

const card = (id: string, extra: object = {}) => ({ id, title: id.replace(/-/g, ' '), context: 'ctx', question: `Q ${id}?`, what_happens_after: 'then', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], created_at: '2026-11-26T09:00:00Z', ...extra });

test('decision cards with options, priority, glance sections and the project tab come from the board feed', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', decisions: [card('d1', { priority: 'high' })], glance: { waiting: [{ title: 'PR 1', who: 'Sam' }], tickets: [], others: [], mine: [] }, details: { 'ticket:PROJ-1': { summary: 's' } } });
  e.put('project', { title: 'Relaunch', updated_at: 'x', parent: { id: 'PROJ-1', url: '' }, milestones: [] });
  const feed = await (await e.app.request('/__ab/board')).json();
  assert.equal(feed.decisions[0].options.length, 2);
  assert.equal(feed.decisions[0].priority, 'high');
  assert.equal(feed.glance.waiting[0].title, 'PR 1');
  // A detail no card, row or topic points at is not rendered, so the live board leaves it out; ?view=all keeps it.
  assert.equal(feed.details['ticket:PROJ-1'], undefined);
  assert.ok((await (await e.app.request('/__ab/board?view=all')).json()).details['ticket:PROJ-1']);
  assert.equal(feed.project.title, 'Relaunch');
  assert.equal((await e.app.request('/__ab/board')).headers.get('cache-control'), 'no-store');
});

test('an empty board still serves a valid feed', async () => {
  const feed = await (await setup().app.request('/__ab/board')).json();
  assert.deepEqual(feed.decisions, []);
  assert.deepEqual(Object.keys(feed.glance).sort(), ['mine', 'others', 'tickets', 'waiting']);
});

test('tasks waiting on a person and open cards show up as decision cards', async () => {
  const e = setup();
  addTask(e.db, { id: 'T1', title: 'Ship it', state: 'waiting_human' }, e.clock);
  addNote(e.db, { task: 'T1', author: 'planner', kind: 'question', body: 'Which database?' }, e.clock);
  const feed = await (await e.app.request('/__ab/board')).json();
  const d = feed.decisions.find((x: any) => x.id.startsWith('task:T1:'));
  assert.equal(d.question, 'Which database?');
  assert.equal(d.priority, 'high');
});

test('the version hash covers the board document, so the 10-second poll sees UI-only changes', async () => {
  const e = setup();
  const a = boardVersion(e.db);
  e.put('board', { updated_at: 'x', decisions: [card('d1')], glance: {} });
  const b = boardVersion(e.db);
  assert.notEqual(a, b);
  assert.equal(boardVersion(e.db), b);
  e.put('project', { title: 'P', updated_at: 'x', parent: { id: '', url: '' }, milestones: [] });
  assert.notEqual(boardVersion(e.db), b);
});

test('decision.answered is forwarded with the server-side URL and auth, and the reply holds neither', async () => {
  const e = setup();
  const payload = { event: 'decision.answered', decision_id: 'd1', answer: 'a', answer_label: 'A', answered_at: 'now' };
  const r = await e.post('/__ab/webhook', payload);
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.deepEqual(JSON.parse(text), { status: 200 });
  assert.equal(e.up.length, 1);
  assert.equal(e.up[0].url, HOOK.url);
  assert.equal(e.up[0].headers.Authorization, HOOK.auth);
  const ref = `decision:d1 – Eric's answer on "d1" (answered card: ab reply d1 needs --status done|working|waiting:eric, or a --question)`;
  assert.deepEqual(e.up[0].body, { ...payload, wake: 'act', items: [{ key: 'decision:d1', kind: 'answer', ref, link: null, proof: 'ab say --ref decision:d1' }], instruction: `${ACT_HEADER}\n- ${ref}\n${ACT_PROOF}` });
  const target = e.db.prepare('SELECT bot, item_key, state, retries, wake_kind, item_kind FROM wake_targets').get() as any;
  assert.deepEqual({ ...target }, { bot: 'Grok Bot', item_key: 'decision:d1', state: 'waiting', retries: 0, wake_kind: 'act', item_kind: 'answer' });
  assert.deepEqual(e.db.prepare('SELECT ask_id, bot, item_key, state FROM ask_rewakes').all().map((r) => ({ ...r })), [{ ask_id: 'd1:answer', bot: 'Grok Bot', item_key: 'decision:d1', state: 'woken' }]);
  assert.doesNotMatch(text, /s3cr3t/);
  for (const path of ['/', '/__ab/config', '/__ab/board']) assert.doesNotMatch(await (await e.app.request(path)).text(), /s3cr3t/, path);
});

test('every webhook event keeps the local board names: answered, message, clarify, not relevant, review answer', async () => {
  assert.deepEqual([...WEBHOOK_EVENTS].sort(), ['decision.answered', 'decision.clarify', 'decision.not_relevant', 'item.message', 'review.answer']);
  const e = setup();
  for (const event of WEBHOOK_EVENTS) assert.equal((await e.post('/__ab/webhook', { event, decision_id: 'd', text: 'hi', message_id: `m-${event}`, item_id: 'i', item_section: 'tickets' })).status, 200);
  assert.deepEqual(e.up.map((u) => u.body.event).sort(), [...WEBHOOK_EVENTS].sort());
});

test('free text from a card, a thread reply or a review field reaches the webhook unchanged', async () => {
  const e = setup();
  await e.post('/__ab/webhook', { event: 'decision.answered', decision_id: 'd1', answer: 'custom', answer_label: 'custom', custom_text: 'do it my way' });
  await e.post('/__ab/webhook', { event: 'item.message', message_id: 'm1', item_id: 'ticket:PROJ-1', item_section: 'tickets', text: 'a thread reply' });
  await e.post('/__ab/webhook', { event: 'review.answer', decision_id: 'r1', text: 'soften this' });
  assert.deepEqual(e.up.map((u) => payloadText(u.body)), ['do it my way', 'a thread reply', 'soften this']);
});

test('a retried item.message is never sent twice', async () => {
  const e = setup();
  const m = { event: 'item.message', message_id: 'm1', item_id: 'i', item_section: 'tickets', text: 'hi' };
  await e.post('/__ab/webhook', m);
  assert.deepEqual(await (await e.post('/__ab/webhook', m)).json(), { status: 200 });
  assert.equal(e.up.length, 1);
});

test('webhook failures: bad input 400, wrong type 415, unknown event 400, no webhook 503, receiver down 502, receiver error passed on', async () => {
  const e = setup();
  assert.equal((await e.post('/__ab/webhook', 'nope')).status, 400);
  assert.equal((await e.post('/__ab/webhook', { event: 'x.y' })).status, 400);
  assert.equal((await e.post('/__ab/webhook', '{}', 'text/plain')).status, 415);
  assert.equal(e.up.length, 0);
  const off = setup({ webhook: false });
  assert.equal((await off.post('/__ab/webhook', { event: 'decision.clarify', decision_id: 'd1' })).status, 503);
  const bad = setup({ status: 500 });
  assert.deepEqual(await (await bad.post('/__ab/webhook', { event: 'decision.clarify', decision_id: 'd1' })).json(), { status: 500 });
});

test('answering a task question on the board adds a human note that wakes the owner and removes the card', async () => {
  const e = setup({ webhook: false });
  addTask(e.db, { id: 'T1', title: 'Ship it', state: 'waiting_human' }, e.clock);
  addNote(e.db, { task: 'T1', author: 'planner', kind: 'question', body: 'Which database?' }, e.clock);
  const id = (await (await e.app.request('/__ab/board')).json()).decisions.find((x: any) => x.id.startsWith('task:T1:')).id;
  const r = await e.post('/__ab/webhook', { event: 'decision.answered', decision_id: id, answer: 'pg', answer_label: 'Postgres' });
  assert.equal(r.status, 200);
  const notes = e.db.prepare("SELECT author, kind, body FROM notes WHERE task_id = 'T1' AND author = 'human'").all();
  assert.deepEqual(notes.map((n) => ({ ...n })), [{ author: 'human', kind: 'answer', body: 'Postgres' }]);
  assert.equal((await (await e.app.request('/__ab/board')).json()).decisions.length, 0);
});

test('"Not relevant anymore" and priority: board-derived cards are handled in SQLite, ab cards go through ab', async () => {
  const e = setup();
  addTask(e.db, { id: 'T1', title: 'Ship it', state: 'waiting_human' }, e.clock);
  addNote(e.db, { task: 'T1', author: 'planner', kind: 'question', body: 'Which?' }, e.clock);
  const id = (await (await e.app.request('/__ab/board')).json()).decisions[0].id;
  assert.equal((await e.post('/__ab/priority', { id, priority: 'low' })).status, 200);
  assert.equal((await (await e.app.request('/__ab/board')).json()).decisions[0].priority, 'low');
  assert.equal((await e.post('/__ab/clear', { id })).status, 200);
  assert.equal((await (await e.app.request('/__ab/board')).json()).decisions.length, 0);
  assert.deepEqual(e.ab, []);
  assert.equal((await e.post('/__ab/priority', { id: 'plain', priority: 'high' })).status, 200);
  assert.equal((await e.post('/__ab/clear', { id: 'plain' })).status, 200);
  assert.deepEqual(e.ab, [['priority', 'plain', 'high'], ['clear', 'plain', '--reason', 'not relevant']]);
  assert.equal((await e.post('/__ab/priority', { id: 'plain', priority: 'urgent' })).status, 400);
  assert.equal((await e.post('/__ab/clear', {})).status, 400);
});

test('the delivery log keeps only known fields: no URL, auth value or message text', async () => {
  const e = setup();
  const ok = { event: 'item.message', message_id: 'm1', item_id: 'i', item_section: 'tickets', http: 200, via: 'fallback', attempt: 1, status: 'delivered', at: 'now', text: 'secret words', url: HOOK.url };
  assert.equal((await e.post('/__ab/delivery-log', ok)).status, 204);
  const row = (e.db.prepare('SELECT json FROM ui_delivery_log').get() as { json: string }).json;
  assert.doesNotMatch(row, /secret words|s3cr3t/);
  assert.equal((await e.post('/__ab/delivery-log', { ...ok, status: 'weird' })).status, 400);
  assert.equal(deliveryLogEntry('x'), null);
});

test('config and the built page: assistant name and time zone are injected, the red-dot favicons are served', async () => {
  const e = setup();
  assert.deepEqual(await (await e.app.request('/__ab/config')).json(), { assistantName: 'Helper', timeZone: 'UTC', webhookConfigured: true });
  const html = await (await e.app.request('/')).text();
  assert.match(html, /__AB_CONFIG__=\{"assistantName":"Helper"/);
  assert.match(await (await e.app.request('/favicon-needs.svg')).text(), /#e11d48/);
  assert.equal((await e.app.request('/../etc/passwd')).status, 404);
});

const answerOf = (id: string, client_id?: string, extra: object = {}) => ({ event: 'decision.answered', decision_id: id, answer: 'a', answer_label: 'A', answered_by: 'app', answered_at: '2026-11-30T10:00:00Z', ...(client_id ? { client_id } : {}), ...extra });

test('the same client_id twice applies once and returns the first reply, even when both arrive together', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', decisions: [card('d1')], glance: { waiting: [], tickets: [], others: [], mine: [] } });
  const [r1, r2] = await Promise.all([e.post('/__ab/webhook', answerOf('d1', 'c-1')), e.post('/__ab/webhook', answerOf('d1', 'c-1'))]);
  assert.deepEqual([r1.status, await r1.json()], [200, { status: 200 }]);
  assert.deepEqual([r2.status, await r2.json()], [200, { status: 200 }]);
  const r3 = await e.post('/__ab/webhook', answerOf('d1', 'c-1'));
  assert.deepEqual([r3.status, await r3.json()], [200, { status: 200 }]);
  assert.equal(e.up.length, 1);
  assert.equal(e.ab.length, 1);
  assert.equal((e.db.prepare('SELECT COUNT(*) AS n FROM client_writes').get() as any).n, 1);
});

test('the outbox sends its client id in the X-Client-Id header, and it dedupes the same way', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', decisions: [card('d1')], glance: { waiting: [], tickets: [], others: [], mine: [] } });
  const send = () => e.app.request('/__ab/webhook', { method: 'POST', body: JSON.stringify(answerOf('d1')), headers: { 'Content-Type': 'application/json', Host: 'board.test', 'X-Client-Id': 'hdr-1' } });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal(e.up.length, 1);
  assert.equal((e.db.prepare('SELECT client_id FROM client_writes').get() as any).client_id, 'hdr-1');
});

test('a task answer with a client_id adds one note, however often it is sent', async () => {
  const e = setup();
  addTask(e.db, { id: 't1', title: 'T', state: 'waiting_human' }, e.clock);
  addNote(e.db, { task: 't1', author: 'planner', kind: 'question', body: 'Which?' }, e.clock);
  const id = (await (await e.app.request('/__ab/board')).json()).decisions.find((x: any) => x.id.startsWith('task:t1:')).id;
  for (let i = 0; i < 3; i++) assert.equal((await e.post('/__ab/webhook', answerOf(id, 'c-task', { answer: 'custom', answer_label: 'Blue', custom_text: 'Blue' }))).status, 200);
  assert.equal((e.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE task_id = 't1' AND author = 'human'").get() as any).n, 1);
});

const closedDeliveries = (e: ReturnType<typeof setup>) => (e.db.prepare('SELECT json FROM ui_delivery_log ORDER BY id').all() as { json: string }[]).map((r) => JSON.parse(r.json)).filter((x) => x.outcome === 'closed_card_note');
const noteOf = (e: ReturnType<typeof setup>, i = -1) => e.up.at(i)!.body;
const BOARD = { glance: { waiting: [], tickets: [], others: [], mine: [] } };

test('an answer on a closed card goes to its owner as a note with his words, the card id and title, and the card stays closed', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', ...BOARD, decisions: [card('open'), card('done', { answer: { answer: 'a' }, raised_by: 'Planner' }), card('old', { superseded_by: 'new' }), card('new')] });
  e.db.prepare('INSERT INTO archive_cards (card_id, json, archived_at) VALUES (?, ?, ?)').run('gone', JSON.stringify({ id: 'gone', title: 'Gone card' }), 'x');
  for (const id of ['done', 'old', 'gone']) {
    const r = await e.post('/__ab/webhook', answerOf(id, `c-${id}`, { answer: 'custom', answer_label: 'Ship it, "quoted" & done', custom_text: 'Ship it, "quoted" & done' }));
    assert.deepEqual([r.status, await r.json()], [200, { status: 200 }], id);
    const n = noteOf(e);
    assert.equal(n.event, 'item.message');
    assert.equal(n.item_id, id);
    assert.match(n.text, new RegExp(`closed card[\\s\\S]*${id}`, 'i'));
    assert.ok(n.text.includes(`"${id === 'gone' ? 'Gone card' : id}"`), n.text);
    assert.ok(n.text.endsWith('Ship it, "quoted" & done'), n.text);
  }
  assert.equal(e.up.length, 3);
  assert.equal(e.up[0].body.to_bot, 'Planner'); // the owner of the closed card
  // the notes are recorded as asks, the card is not given an answer, and the delivery log says what happened
  assert.deepEqual(e.ab.map((a) => a[0]), ['ask', 'ask', 'ask']);
  assert.ok(e.ab.every((a, i) => !JSON.stringify(a).includes('decision.answered') && i >= 0));
  assert.deepEqual(closedDeliveries(e).map((x) => [x.item_id, x.status, x.http]), [['done', 'delivered', 200], ['old', 'delivered', 200], ['gone', 'delivered', 200]]);
  const finals = e.db.prepare('SELECT client_id FROM client_writes WHERE final = 1').all();
  assert.deepEqual(finals, []);
  // the replacement card is untouched and still open
  assert.equal((await e.post('/__ab/webhook', answerOf('new', 'c-new'))).status, 200);
  assert.equal(noteOf(e).event, 'decision.answered');
});

test('the same client_id again on a closed card gets the same reply and no second note', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', ...BOARD, decisions: [card('done', { answer: { answer: 'a' } })] });
  const send = () => e.post('/__ab/webhook', answerOf('done', 'c-dup', { answer: 'custom', answer_label: 'Later', custom_text: 'Later' }));
  const [r1, r2] = await Promise.all([send(), send()]);
  assert.deepEqual([r1.status, await r1.json(), r2.status, await r2.json()], [200, { status: 200 }, 200, { status: 200 }]);
  assert.equal((await send()).status, 200);
  assert.equal(e.up.length, 1);
  assert.equal(e.ab.length, 1);
  assert.equal(closedDeliveries(e).length, 1);
});

test('a note, a review answer and a Not relevant on a closed card are delivered as closed-card notes too', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', ...BOARD, decisions: [card('old', { superseded_by: 'new' }), card('new')] });
  const note = await e.post('/__ab/webhook', { event: 'item.message', message_id: 'm1', item_id: 'old', item_section: 'decision', text: 'hi there', sent_at: 'x', client_id: 'c-note' });
  assert.equal(note.status, 200);
  const rev = await e.post('/__ab/webhook', { event: 'review.answer', decision_id: 'old:1', card_id: 'old', finding: 1, repo: 'o/r', pr: 1, comment_id: 'x', action: 'post', answered_at: 'x', client_id: 'c-rev' });
  assert.equal(rev.status, 200);
  const nr = await e.post('/__ab/webhook', { event: 'decision.not_relevant', decision_id: 'old', cleared_at: 'x', client_id: 'c-nr' });
  assert.equal(nr.status, 200);
  assert.ok(noteOf(e, 0).text.endsWith('hi there'));
  assert.match(noteOf(e, 1).text, /closed card[\s\S]*post/i);
  assert.match(noteOf(e, 2).text, /Not relevant anymore\.$/);
  assert.equal(closedDeliveries(e).length, 3);
});

test('a closed card answer with no route to the owner is not delivered (503), keeps its closed mark for the retry and is never stored as the card answer', async () => {
  const e = setup({ webhook: false });
  e.put('board', { updated_at: 'x', ...BOARD, decisions: [card('done', { answer: { answer: 'a' } })] });
  const send = () => e.post('/__ab/webhook', answerOf('done', 'c-retry', { answer: 'custom', answer_label: 'Later', custom_text: 'Later' }));
  assert.equal((await send()).status, 503);
  assert.equal((await send()).status, 503);
  const w = e.db.prepare("SELECT final, closed FROM client_writes WHERE client_id = 'c-retry'").get() as any;
  assert.deepEqual([w.final, w.closed], [0, 1]);
  assert.ok(e.ab.every((a) => !JSON.stringify(a).includes('decision.answered')));
  assert.deepEqual(closedDeliveries(e).map((x) => x.status), ['failed', 'failed']);
});

test('a second client answering a card the first already answered is delivered as a closed-card note, the first stays applied', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', decisions: [card('d1')], glance: { waiting: [], tickets: [], others: [], mine: [] } });
  assert.equal((await e.post('/__ab/webhook', answerOf('d1', 'c-first'))).status, 200);
  const r = await e.post('/__ab/webhook', answerOf('d1', 'c-second', { answer: 'b', answer_label: 'B' }));
  assert.deepEqual([r.status, await r.json()], [200, { status: 200 }]);
  assert.equal(e.up.length, 2);
  assert.equal(e.up[0].body.event, 'decision.answered');
  assert.match(noteOf(e).text, /closed card[\s\S]*d1[\s\S]*B$/i);
  assert.equal((await e.post('/__ab/webhook', answerOf('d1', 'c-first'))).status, 200);
  assert.equal(e.up.length, 2);
});

test('an answer on a closed derived task card becomes a note on the task and wakes its owner, and the card stays closed', async () => {
  const e = setup();
  addTask(e.db, { id: 't2', title: 'Task two', state: 'waiting_human' }, e.clock);
  addNote(e.db, { task: 't2', author: 'planner', kind: 'question', body: 'Which?' }, e.clock);
  const id = (await (await e.app.request('/__ab/board')).json()).decisions.find((x: any) => x.id.startsWith('task:t2:')).id;
  assert.equal((await e.post('/__ab/webhook', answerOf(id, 'c-a'))).status, 200);
  const notes = () => e.db.prepare("SELECT kind, body FROM notes WHERE task_id = 't2' AND author = 'human' ORDER BY id").all() as { kind: string; body: string }[];
  assert.equal(notes().length, 1);
  const late = () => e.post('/__ab/webhook', answerOf(id, 'c-b', { answer: 'custom', answer_label: 'Blue', custom_text: 'Blue' }));
  assert.deepEqual([(await late()).status, (await late()).status], [200, 200]);
  assert.equal(notes().length, 2);
  assert.equal(notes()[1].kind, 'info');
  assert.match(notes()[1].body, new RegExp(`closed card[\\s\\S]*Task two[\\s\\S]*${id}[\\s\\S]*Blue$`, 'i'));
  assert.equal(e.up.length, 1, 'only the first answer was forwarded');
  assert.equal(closedDeliveries(e).length, 1);
  assert.equal((await (await e.app.request('/__ab/board')).json()).decisions.some((x: any) => x.id === id), false);
});

test('a cross-site write to the board routes is refused', async () => {
  const e = setup();
  const r = await e.app.request('/__ab/webhook', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Host: 'board.test', Origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
  assert.equal(e.up.length, 0);
});

test('ab CLI: raise writes a decision card with options and a diagram into SQLite, the feed serves it, clear and restore round-trip', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-cli-'));
  const dbPath = join(dir, 'board.db');
  open(dbPath).close();
  const run = (...args: string[]) => execFileSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'ab.mjs'), ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1' }, encoding: 'utf8' });
  run('raise', '--bot', 'Planner', JSON.stringify(card('planner-card-one', {
    context: 'The checkout page is slow because it loads every product image at full size before the page can be used.',
    question: 'Should we compress the images?', what_happens_after: 'The assistant starts compressing them.',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    priority: 'medium',
    group: 'ROWS-5207',
    card_ref: 'https://linear.app/rows/issue/ROWS-5207/checkout-images',
  })));
  const db = open(dbPath);
  const e = env();
  const app = createApp(db, e.clock);
  const feed = await (await app.request('/__ab/board')).json();
  assert.equal(feed.decisions[0].id, 'planner-card-one');
  assert.match(feed.decisions[0].svg, /<svg/);
  run('clear', 'planner-card-one', '--reason', 'not relevant');
  assert.equal((await (await app.request('/__ab/board')).json()).decisions.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ui_tombstones').get()?.n, 1);
  run('restore', 'planner-card-one');
  assert.equal((await (await app.request('/__ab/board')).json()).decisions.length, 1);
});

test('GET /replies serves an mp4 as video/mp4 and honors a Range request with 206', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-replies-'));
  const body = Buffer.from('0123456789'.repeat(20)); // 200 bytes
  writeFileSync(join(dir, 'clip-1.mp4'), body);
  writeFileSync(join(dir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const e = setup({ repliesDir: dir });
  const full = await e.app.request('/replies/clip-1.mp4');
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(Buffer.from(await full.arrayBuffer()).length, 200);

  const part = await e.app.request('/replies/clip-1.mp4', { headers: { Range: 'bytes=0-99' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-type'), 'video/mp4');
  assert.equal(part.headers.get('accept-ranges'), 'bytes');
  assert.equal(part.headers.get('content-range'), 'bytes 0-99/200');
  const slice = Buffer.from(await part.arrayBuffer());
  assert.equal(slice.length, 100);
  assert.deepEqual(slice, body.subarray(0, 100));

  const open = await e.app.request('/replies/clip-1.mp4', { headers: { Range: 'bytes=150-' } });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get('content-range'), 'bytes 150-199/200');
  assert.equal(Buffer.from(await open.arrayBuffer()).length, 50);

  const bad = await e.app.request('/replies/clip-1.mp4', { headers: { Range: 'bytes=500-600' } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('content-range'), 'bytes */200');

  const png = await e.app.request('/replies/pic.png');
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.equal((await e.app.request('/replies/missing.mp4')).status, 404);
  assert.equal((await e.app.request('/replies/../clip-1.mp4')).status, 404);
});

test('the slim board keeps a card video as a /replies URL, not file bytes', async () => {
  const e = setup();
  e.put('board', {
    updated_at: 'x',
    decisions: [card('planner-video-card', {
      video: '/replies/planner-video-card-1.mp4',
      raised_by: 'Planner',
      group: 'ROWS-5207',
    })],
    glance: { waiting: [], tickets: [], others: [], mine: [] },
  });
  const feed = await (await e.app.request('/__ab/board')).json();
  const d = feed.decisions.find((x: any) => x.id === 'planner-video-card');
  assert.equal(d.video, '/replies/planner-video-card-1.mp4');
  assert.equal(JSON.stringify(feed).includes('ftyp'), false);
});

const finRev = (cardId: string, cid: string, finding: number | null, action = 'post') => ({ event: 'review.answer', decision_id: `${cardId}:${finding ?? 'all'}`, card_id: cardId, ...(finding === null ? { comment_id: 'all' } : { finding }), repo: 'o/r', pr: 1, action, answered_at: 'x', client_id: cid });
const finState = (e: ReturnType<typeof setup>, cid: string) => e.db.prepare('SELECT final, closed FROM client_writes WHERE client_id = ?').get(cid) as any;

test('per-finding review card: Post on finding 2 is applied after Post on finding 1 from another client', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', ...BOARD, decisions: [card('rv')] });
  assert.equal((await e.post('/__ab/webhook', finRev('rv', 'f1', 1))).status, 200);
  assert.equal((await e.post('/__ab/webhook', finRev('rv', 'f2', 2))).status, 200);
  assert.equal(closedDeliveries(e).length, 0);
  assert.deepEqual([finState(e, 'f1').closed, finState(e, 'f2').closed], [0, 0]);
  assert.equal(e.up.length, 2);
});

test('per-finding review card: the same finding from a second client is a closed-card note', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', ...BOARD, decisions: [card('rv')] });
  await e.post('/__ab/webhook', finRev('rv', 'f1', 1));
  await e.post('/__ab/webhook', finRev('rv', 'f1b', 1));
  assert.equal(closedDeliveries(e).length, 1);
  assert.equal(finState(e, 'f1b').closed, 1);
});

test('per-finding review card: skip-all then a per-finding post is closed', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', ...BOARD, decisions: [card('rv')] });
  await e.post('/__ab/webhook', finRev('rv', 'all1', null, 'skip'));
  await e.post('/__ab/webhook', finRev('rv', 'f2', 2));
  assert.equal(finState(e, 'f2').closed, 1);
  assert.equal(closedDeliveries(e).length, 1);
});

test('per-finding review card: a per-finding post then skip-all is closed', async () => {
  const e = setup();
  e.put('board', { updated_at: 'x', ...BOARD, decisions: [card('rv')] });
  await e.post('/__ab/webhook', finRev('rv', 'f1', 1));
  await e.post('/__ab/webhook', finRev('rv', 'all1', null, 'skip'));
  assert.equal(finState(e, 'all1').closed, 1);
  assert.equal(closedDeliveries(e).length, 1);
});
