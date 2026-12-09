import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { isYourTurn } from '../src/card-lifecycle.ts';
import { taskTable } from '../src/task-table.ts';
import { abEnv } from './helpers.ts';

// A bot reply on an answered card: refused without --status (rule reply_needs_status); waiting:eric puts the card back on
// his turn (Home and In flight) until he answers again. Old waiting:* tags in history never reopen anything.

type Json = Record<string, any>;
const HOOK = { url: 'https://hooks.example.test/path', auth: 'Bearer t' };
const tick = () => new Promise((r) => setTimeout(r, 15));
const CARD = JSON.stringify({
  id: 'grok-rings-card', title: 'Reviewer rings on PR rows', priority: 'medium',
  context: 'Each PR row can show a ring per reviewer so you see who still owes a review at a glance.',
  question: 'Should PR rows show a ring per reviewer?', what_happens_after: 'The assistant adds the rings to PR rows.',
  options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }],
});

function setup() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-waiting-')), 'board.db');
  const db = open(dbPath);
  const up: Json[] = [];
  const app = createApp(db, { now: () => new Date() }, {
    ui: { webhook: HOOK, dbPath, timeZone: 'UTC', fetchImpl: async (_u: string, init: any) => (up.push(JSON.parse(init.body)), { ok: true, status: 200 }) },
  } as any);
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const cli = (...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8' });
  const answer = (client: string, text: string) => app.request('/__ab/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Host: 'board.test', 'X-Client-Id': client },
    body: JSON.stringify({ event: 'decision.answered', decision_id: 'grok-rings-card', answer: 'custom', answer_label: text, custom_text: text, answered_by: 'app', answered_at: new Date().toISOString() }),
  });
  const board = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json) as Json;
  const card = () => (board().decisions as Json[]).find((d) => d.id === 'grok-rings-card')!;
  const inFlight = () => taskTable({ now: new Date(), decisions: board().decisions, details: board().details ?? {}, mine: [], planner: [], targets: [], outbox: [], entries: [] });
  const message = (client: string, text: string) => app.request('/__ab/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Host: 'board.test', 'X-Client-Id': client },
    body: JSON.stringify({ event: 'item.message', message_id: `m-${client}`, item_id: 'grok-rings-card', item_section: 'decision', item_title: 'Reviewer rings on PR rows', text, sent_at: new Date().toISOString(), to_bot: 'Planner' }),
  });
  return { cli, answer, message, card, board, inFlight, up };
}

async function answered() {
  const e = setup();
  { const r = e.cli('raise', '--bot', 'Grok Bot', CARD); assert.equal(r.status, 0, r.stderr); }
  await tick();
  assert.equal((await e.answer('client-a', 'Only for my PRs')).status, 200);
  await tick();
  assert.equal(e.card().answer.custom_text, 'Only for my PRs');
  return e;
}

test('a reply on an answered card with no --status is refused by name, and the thread is untouched', async () => {
  const e = await answered();
  const r = e.cli('reply', 'decision:grok-rings-card', 'Waiting on you for the ring colors.');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /NOT POSTED: reply: card grok-rings-card is already answered, so a reply on it needs --status: working, done, passed:assistant, passed:ops or waiting:<who>/);
  assert.equal(e.card().answer.custom_text, 'Only for my PRs');
  // a --status reply goes through; done (or waiting on someone else) keeps the card closed
  for (const s of ['done', 'waiting:qa']) {
    const ok = e.cli('reply', 'decision:grok-rings-card', 'Noted.', '--status', s);
    assert.equal(ok.status, 0, ok.stderr);
  }
  assert.equal(e.card().answer.custom_text, 'Only for my PRs');
  assert.deepEqual(e.inFlight().filter((x) => x.state === 'you'), []);
});

test('waiting:eric on an answered card puts the card back on Home and In flight until he answers again', async () => {
  const e = await answered();
  const r = e.cli('reply', 'decision:grok-rings-card', 'Which ring colors do you want?', '--status', 'waiting:eric');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).reopened, true);
  const d = e.card();
  assert.equal(d.answer, undefined);
  assert.equal(d.reopened.answer.custom_text, 'Only for my PRs', 'his old answer is kept');
  assert.ok(isYourTurn(d));
  assert.equal(e.inFlight().filter((x) => x.state === 'you').length, 1);
  // his next answer closes it again, as on any open card (the claim from his first answer does not count)
  assert.equal((await e.answer('client-b', 'Green and gray')).status, 200);
  await tick();
  assert.equal(e.card().answer.custom_text, 'Green and gray');
  assert.ok(!isYourTurn(e.card()));
  assert.deepEqual(e.inFlight().filter((x) => x.state === 'you'), []);
});

test('waiting:eric with a --question keeps an answered card closed: the question alone is his turn (ROWS-5016, Dec 9 2026)', async () => {
  const e = await answered();
  const r = e.cli('reply', 'decision:grok-rings-card', 'One more thing on the rings.', '--status', 'waiting:eric',
    '--question', 'Green or gray rings?', '--option', 'Green', '--option', 'Gray', '--context', 'The ring color for a missing review.');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).reopened, undefined);
  assert.equal(e.card().answer.custom_text, 'Only for my PRs', 'his answer stays, so the card is not asked twice');
  assert.equal(e.card().reopened, undefined);
});

test('his answer to a question asked on an answered card is stored as its answer, not a closed-card note (planner-rows-6296-plan-qa1, Dec 9 2026)', async () => {
  const e = await answered();
  const q = 'Is the plan itself OK to send to Engineer?';
  const r = e.cli('reply', 'decision:grok-rings-card', 'Got it: nobody touches the branch.', '--status', 'waiting:eric', '--question', q, '--option', 'OK, send to Engineer', '--option', 'Changes needed', '--context', 'Your answer settled the branch question, not the plan.');
  assert.equal(r.status, 0, r.stderr);
  const qid = (e.board().details['decision:grok-rings-card'].thread as Json[]).find((t) => t.question)!.question.id;
  e.up.length = 0;
  for (const [client, words] of [['c-explain', 'Please explain this better'], ['c-ok', 'OK, send to Engineer']]) {
    assert.equal((await e.message(client, `Answer to "${q}": ${words}`)).status, 200);
    await tick();
  }
  const asks = (e.board().asks as Json[]).filter((a) => a.item_key === 'decision:grok-rings-card' && a.reply_to === qid);
  assert.deepEqual(asks.map((a) => [a.kind, a.text]), [['answer', 'Please explain this better'], ['answer', 'OK, send to Engineer']]);
  assert.ok(e.up.every((p) => !/ANSWER ON A CLOSED CARD/.test(String(p.text))), 'the bot hears his words, not a closed-card note');
  assert.equal(e.card().answer.custom_text, 'Only for my PRs', 'a message never replaces the card answer');
  // a plain note from the reply box is conversation too
  assert.equal((await e.message('c-yes', 'Yes')).status, 200);
  assert.ok(!/ANSWER ON A CLOSED CARD/.test(String(e.up.at(-1)!.text)));
});

test('old waiting:eric tags already in a thread never reopen an answered card', () => {
  const d = { id: 'old', title: 'Old card', question: 'Q?', options: [], created_at: '2026-11-30T10:00:00.000Z', answer: { answer: 'a', answered_at: '2026-11-30T11:00:00.000Z' } };
  const details = { 'decision:old': { thread: [{ from: 'bot', at: '2026-12-01T09:00:00.000Z', text: 'x', status: 'waiting:eric' }] } };
  assert.ok(!isYourTurn(d));
  const rows = taskTable({ now: new Date('2026-12-02T12:00:00.000Z'), decisions: [d], details, mine: [], planner: [], targets: [], outbox: [], entries: [] });
  assert.deepEqual(rows.filter((x) => x.state === 'you'), []);
});

test('a reply on an open card needs no --status', async () => {
  const e = setup();
  { const r = e.cli('raise', '--bot', 'Grok Bot', CARD); assert.equal(r.status, 0, r.stderr); }
  const r = e.cli('reply', 'decision:grok-rings-card', 'Still looking into the colors.');
  assert.equal(r.status, 0, r.stderr);
});
