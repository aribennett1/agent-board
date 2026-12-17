import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.ts';
import { handsToOf } from '../src/routing.ts';
import { handsToError, raiseShapeError } from '../src/raise-core.ts';
import { env } from './helpers.ts';

// Direct handoff: a plain pick of an option with hands_to goes straight to the bot that does the work (no intermediary turn for the card's author).
const HOOKS = {
  AB_WEBHOOK_URL_PLANNER: 'https://planner.example.test/p', AB_WEBHOOK_SECRET_PLANNER: 'Bearer p',
  AB_WEBHOOK_URL_ENGINEER: 'https://engineer.example.test/e', AB_WEBHOOK_SECRET_ENGINEER: 'Bearer e',
  AB_WEBHOOK_URL_QA: 'https://qa.example.test/q', AB_WEBHOOK_SECRET_QA: 'Bearer q',
};
function setup() {
  const e = env();
  const envFile = join(mkdtempSync(join(tmpdir(), 'ab-env-')), '.env');
  writeFileSync(envFile, Object.entries(HOOKS).map(([k, v]) => k + '=' + v).join('\n') + '\n');
  const up: { url: string; body: any }[] = [];
  const app = createApp(e.db, e.clock, { ui: { webhook: null, envFile, timeZone: 'UTC', runAb: async () => ({ code: 0 }), fetchImpl: async (url: string, init: any) => (up.push({ url, body: JSON.parse(init.body) }), { ok: true, status: 200 }) } } as any);
  const post = (body: unknown) => app.request('/__ab/webhook', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Host: 'board.test' } });
  e.db.prepare('INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run('board', JSON.stringify({ decisions: [PLAN], glance: { waiting: [], tickets: [] } }), 'now');
  return { up, post };
}
const PLAN = { id: 'planner-rows-7070-plan', raised_by: 'Planner', title: 'Plan', context: 'c', question: 'Build it?', what_happens_after: 'Engineer builds the plan',
  options: [{ id: 'build', label: 'Yes, build it', hands_to: 'Engineer' }, { id: 'rethink', label: 'Rethink the plan' }] };
const pick = (answer: string, extra: object = {}) => ({ event: 'decision.answered', decision_id: PLAN.id, answer, answer_label: answer, ...extra });

test('a plain pick of a hands_to option goes straight to that bot; other picks, typed answers and revises go to the author', async () => {
  const e = setup();
  await e.post(pick('build'));
  await e.post(pick('rethink'));
  await e.post(pick('build', { custom_text: 'Yes, but keep the old endpoint' }));
  assert.deepEqual(e.up.map((u) => u.url), [HOOKS.AB_WEBHOOK_URL_ENGINEER, HOOKS.AB_WEBHOOK_URL_PLANNER, HOOKS.AB_WEBHOOK_URL_PLANNER]);
  assert.equal(e.up[0].body.decision_id, PLAN.id, 'the doer gets the card id (ab brief <card> has the plan)');
});

test('handsToOf ignores multi-select, revise and send, and unknown bots', () => {
  assert.equal(handsToOf(PLAN, pick('build')), 'Engineer');
  assert.equal(handsToOf(PLAN, pick('build', { action: 'revise' })), undefined);
  assert.equal(handsToOf(PLAN, { ...pick('build'), answer: ['build'] }), undefined);
  assert.equal(handsToOf({ options: [{ id: 'x', hands_to: 'Somebody' }] }, { event: 'decision.answered', answer: 'x' }), undefined);
  assert.equal(handsToOf(undefined, pick('build')), undefined);
});

test('hands_to is validated at raise: a board bot, not the author, single choice, never on a GitHub post option', () => {
  assert.equal(handsToError(PLAN), null);
  assert.match(String(handsToError({ ...PLAN, options: [{ id: 'a', hands_to: 'Bob' }, { id: 'b' }] })), /must be one of/);
  assert.match(String(handsToError({ ...PLAN, options: [{ id: 'a', hands_to: 'Planner' }, { id: 'b' }] })), /own author/);
  assert.match(String(handsToError({ ...PLAN, multiSelect: true })), /single-choice/);
  assert.match(String(handsToError({ ...PLAN, options: [{ id: 'a', hands_to: 'QA', post_text: 'hi' }, { id: 'b' }] })), /posts to GitHub/);
  const r = raiseShapeError({ ...PLAN, priority: 'high', options: [{ id: 'a', label: 'A', hands_to: 'Planner' }, { id: 'b', label: 'B' }] }, 'raise');
  assert.equal(r?.rule, 'bad_options');
});
