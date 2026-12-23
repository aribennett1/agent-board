import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { addIdea, listIdeas, rollupIdeas } from '../src/ideas.ts';

type Json = Record<string, any>;
const evening = new Date('2026-12-23T23:00:00Z'); // 6 PM ET
const board = (db: ReturnType<typeof open>) => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json) as Json;
const fresh = () => { const db = open(':memory:'); db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] })); return db; };

test('one card per bot per day, nothing on quiet days or before 5 PM, duplicates and declined ideas dropped', () => {
  const db = fresh();
  const roll = (at: Date) => rollupIdeas(db, at, { cost: () => 150 });
  assert.deepEqual(roll(evening), []);
  addIdea(db, { bot: 'QA', text: 'Script the merge tree comparison for merge only pushes', fix: 'command' }, evening.toISOString());
  assert.ok(addIdea(db, { bot: 'Engineer', text: 'script the merge tree comparison for merge-only pushes' }, evening.toISOString()).duplicate_of);
  assert.deepEqual(roll(new Date('2026-12-23T15:00:00Z')), []);
  assert.deepEqual(roll(evening), ['grok-idea-qa-2026-12-23']);
  assert.match(board(db).decisions[0].context, /QA cost \$1\.50/);
  addIdea(db, { bot: 'QA', text: 'Lint the card before raising it' }, evening.toISOString());
  assert.deepEqual(roll(evening), [], 'one card a day');
  const b = board(db);
  b.decisions[0].answer = { answer: 'no', answer_label: 'No', answered_at: evening.toISOString() };
  db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b));
  const next = new Date('2026-12-24T23:00:00Z');
  assert.deepEqual(roll(next), ['grok-idea-qa-2026-12-24']);
  assert.ok(listIdeas(db).some((i) => i.status === 'declined'));
});
