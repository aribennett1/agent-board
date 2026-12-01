import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { abEnv } from './helpers.ts';

// A bot re-raises a card id (ab raise replaces it) after Eric answered a copy of it. The new copy must take his answer;
// two clients answering the SAME current copy: the later one goes to the bot as a closed-card note, and a re-raise never drops an unread answer.

type Json = Record<string, any>;
const HOOK = { url: 'https://hooks.example.test/path', auth: 'Bearer t' };
const CONTEXT = 'The checkout page is slow because it loads every product image at full size before the page can be used.';
const raiseJson = (id: string, v: 1 | 2) => JSON.stringify({
  id, title: 'Checkout image compression', context: v === 1 ? CONTEXT : `${CONTEXT} Only the product grid needs it now.`,
  question: v === 1 ? 'Should we compress the images?' : 'Should we compress only the grid images?',
  priority: 'medium', what_happens_after: 'The assistant starts compressing them.', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }],
});
const tick = () => new Promise((r) => setTimeout(r, 15));

function setup() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-reraise-')), 'board.db');
  const db = open(dbPath);
  const up: Json[] = [];
  const app = createApp(db, { now: () => new Date() }, {
    ui: { webhook: HOOK, dbPath, timeZone: 'UTC', fetchImpl: async (_u: string, init: any) => (up.push(JSON.parse(init.body)), { ok: true, status: 200 }) },
  } as any);
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const cli = (...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8' });
  const raise = (id: string, v: 1 | 2) => cli('raise', '--bot', 'Planner', raiseJson(id, v));
  const send = (client: string, id: string, text: string) => app.request('/__ab/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Host: 'board.test', 'X-Client-Id': client },
    body: JSON.stringify({ event: 'decision.answered', decision_id: id, answer: 'custom', answer_label: text, custom_text: text, answered_by: 'app', answered_at: new Date().toISOString() }),
  });
  const card = (id: string) => (JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json).decisions as Json[]).find((d) => d.id === id)!;
  return { db, up, cli, raise, send, card, dbPath };
}

test('an answer after a re-raise reaches the new copy, though a claim from the old copy exists; the same copy still races', async () => {
  const e = setup();
  { const r0 = e.raise('planner-card-1', 1); assert.equal(r0.status, 0, r0.stderr); }
  await tick();
  assert.equal((await e.send('client-a', 'planner-card-1', 'Yes, but keep the hero image')).status, 200);
  await tick();
  const r = e.raise('planner-card-1', 2);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(e.card('planner-card-1').answer, undefined, 'reopened');
  await tick();
  e.up.length = 0;
  const res = await e.send('client-b', 'planner-card-1', 'Only the grid, thanks');
  assert.deepEqual([res.status, await res.json()], [200, { status: 200 }]);
  assert.equal(e.up.length, 1);
  assert.equal(e.up[0].custom_text, 'Only the grid, thanks');
  assert.equal(e.card('planner-card-1').answer.custom_text, 'Only the grid, thanks');
  const ctx = e.cli('context', '--bot', 'Planner', '--no-mark');
  assert.match(ctx.stdout, /Only the grid, thanks/);
  const third = await e.send('client-c', 'planner-card-1', 'Something else');
  assert.deepEqual([third.status, await third.json()], [200, { status: 200 }]);
  // not the card's answer: the bot hears it as a note on the closed card
  assert.equal(e.card('planner-card-1').answer.custom_text, 'Only the grid, thanks');
  assert.equal(e.up.length, 2);
  assert.equal(e.up[1].event, 'item.message');
  assert.match(e.up[1].text, /ANSWER ON A CLOSED CARD[\s\S]*planner-card-1[\s\S]*Something else$/);
});

test('a client that rendered the old copy answers after the re-raise: delivered', async () => {
  const e = setup();
  { const r0 = e.raise('planner-card-2', 1); assert.equal(r0.status, 0, r0.stderr); }
  await tick();
  assert.equal(e.raise('planner-card-2', 2).status, 0);
  await tick();
  const res = await e.send('client-old', 'planner-card-2', 'Go ahead');
  assert.equal(res.status, 200);
  assert.equal(e.up[0].custom_text, 'Go ahead');
  assert.equal(e.card('planner-card-2').answer.custom_text, 'Go ahead');
});

test('an answer on a cleared card goes to the bot as a closed-card note, not as the card\'s answer', async () => {
  const e = setup();
  { const r0 = e.raise('planner-card-3', 1); assert.equal(r0.status, 0, r0.stderr); }
  await tick();
  assert.equal((await e.send('client-a', 'planner-card-3', 'Yes')).status, 200);
  assert.equal(e.cli('clear', 'planner-card-3', '--reason', 'obsolete').status, 0);
  e.up.length = 0;
  const res = await e.send('client-b', 'planner-card-3', 'late');
  assert.deepEqual([res.status, await res.json()], [200, { status: 200 }]);
  assert.equal(e.up.length, 1);
  assert.equal(e.up[0].event, 'item.message');
  assert.match(e.up[0].text, /ANSWER ON A CLOSED CARD[\s\S]*late$/);
});

test('a re-raise before the bot read his answer prints it (unread_answers + stderr) and it stays NEW in ab context', async () => {
  const e = setup();
  { const r0 = e.raise('planner-card-4', 1); assert.equal(r0.status, 0, r0.stderr); }
  await tick();
  assert.equal((await e.send('client-a', 'planner-card-4', 'Yes, but keep the hero image')).status, 200);
  await tick();
  const r = e.raise('planner-card-4', 2);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.unread_answers.map((a: Json) => a.text), ['Yes, but keep the hero image']);
  assert.match(r.stderr, /before you read his answer.*Yes, but keep the hero image/);
  assert.match(e.cli('context', '--bot', 'Planner', '--no-mark').stdout, /NEW .*Yes, but keep the hero image/);
  // once the bot read it, a later re-raise says nothing
  e.cli('context', '--bot', 'Planner');
  await tick();
  assert.equal((await e.send('client-b', 'planner-card-4', 'Only the grid')).status, 200);
  await tick();
  e.cli('context', '--bot', 'Planner');
  await tick();
  assert.equal(JSON.parse(e.raise('planner-card-4', 1).stdout).unread_answers, undefined);
});
