import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botPosts, postedSince, postExists, confirmPost } from '../src/bot-posts.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { open } from '../src/db.ts';

// The board decides whether a bot posted, from stored rows only. Synthetic data, in-memory DB.

const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `Title ${id}`, question: 'Q?', options: [], created_at: '2026-11-26T10:00:00.000Z', ...extra });
const mk = (decisions: unknown[]) => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x')").run(JSON.stringify({ decisions }));
  return db;
};
const note = (db: ReturnType<typeof open>, bot: string, text: string, at: string, link: string | null = null, cleared: string | null = null, title: string | null = null) =>
  Number(db.prepare('INSERT INTO ui_notifications (bot, text, link, title, created_at, cleared_at) VALUES (?, ?, ?, ?, ?, ?)').run(bot, text, link, title, at, cleared).lastInsertRowid);

test('latest post per bot across cards, re-raises, notifications, cleared notices and kept card JSON', () => {
  const db = mk([
    card('planner-a', { raised_by: 'Planner', created_at: '2026-11-26T10:00:00.000Z', reraised_at: '2026-11-26T13:00:00.000Z' }),
    card('qa-a', { created_at: '2026-11-26T11:00:00.000Z' }),
    card('task:x:1', { raised_by: 'QA', created_at: '2026-11-27T00:00:00.000Z' }),
  ]);
  note(db, 'QA', 'Checked the page and all is fine.', '2026-11-26T12:00:00.000Z', null, '2026-11-26T12:05:00.000Z');
  note(db, 'Engineer', 'Merged the fix for the cache today.', '2026-11-26T09:00:00.000Z', 'qa-a', null, 'Merged fix');
  db.prepare('INSERT INTO archive_ui_notifications (id, bot, text, created_at, archived_at) VALUES (900, ?, ?, ?, ?)').run('dr eggbot', 'Archived first line\nsecond', '2026-11-25T09:00:00.000Z', 'z');
  db.prepare('INSERT INTO ui_tombstones (card_id, json) VALUES (?, ?)').run('grok-c', JSON.stringify({ id: 'grok-c', at: 'x', card: card('grok-c', { created_at: '2026-11-26T08:00:00.000Z' }) }));
  db.prepare('INSERT INTO archive_cards (card_id, json, archived_at) VALUES (?, ?, ?)').run('eng-old', JSON.stringify(card('engineer-old', { created_at: '2026-11-20T00:00:00.000Z' })), 'z');
  const by = Object.fromEntries(botPosts(db).map((p) => [p.bot, p]));
  assert.deepEqual(Object.keys(by).sort(), ['Engineer', 'Grok Bot', 'Planner', 'QA', 'dr eggbot']);
  assert.deepEqual([by.Planner.kind, by.Planner.id, by.Planner.at, by.Planner.link], ['card', 'planner-a', '2026-11-26T13:00:00.000Z', '#decision/planner-a']);
  assert.deepEqual([by.QA.kind, by.QA.at], ['notice', '2026-11-26T12:00:00.000Z'], 'a cleared notice still counts; the task: card is skipped');
  assert.equal(by.Engineer.kind, 'notice');
  assert.equal(by.Engineer.title, 'Merged fix');
  assert.equal(by.Engineer.link, 'qa-a');
  assert.equal(by['dr eggbot'].title, 'Archived first line');
  assert.equal(by['Grok Bot'].id, 'grok-c');
  assert.deepEqual(boardFeed(db).bot_posts, botPosts(db));
});

test('a bot with no post is absent', () => {
  const db = mk([card('planner-a')]);
  assert.deepEqual(botPosts(db).map((p) => p.bot), ['Planner']);
  assert.deepEqual(botPosts(open(':memory:')), []);
});

test('postedSince only sees posts after the time, by that bot', () => {
  const db = mk([card('qa-a')]);
  note(db, 'QA', 'Second update goes right here.', '2026-11-26T12:00:00.000Z');
  assert.equal(postedSince(db, 'QA', '2026-11-26T10:30:00.000Z')?.kind, 'notice');
  assert.equal(postedSince(db, 'QA', '2026-11-26T09:00:00.000Z')?.kind, 'notice', 'newest wins');
  assert.equal(postedSince(db, 'QA', '2026-11-26T12:00:00.000Z'), null, 'strictly after');
  assert.equal(postedSince(db, 'Planner', '2026-01-01T00:00:00.000Z'), null);
});

test('postExists reads rows back and is false for a missing id; confirmPost builds the link', () => {
  const db = mk([card('qa-a')]);
  const id = note(db, 'QA', 'Something was said by the bot.', '2026-11-26T12:00:00.000Z');
  assert.equal(postExists(db, 'card', 'qa-a'), true);
  assert.equal(postExists(db, 'card', 'qa-missing'), false);
  assert.equal(postExists(db, 'notice', String(id)), true);
  assert.equal(postExists(db, 'notice', '999'), false);
  assert.deepEqual(confirmPost(db, 'card', 'qa-a', 'QA', 'T', 'http://b:1/'), { kind: 'card', id: 'qa-a', at: 'T', link: 'http://b:1/#decision/qa-a' });
  assert.equal(confirmPost(db, 'notice', '999', 'QA', 'T', 'http://b:1'), null);
});

test('text claims never create a post: "Posted to the board" in a notification does not credit another bot', () => {
  const db = mk([]);
  note(db, 'Engineer', 'QA says: Posted to the board. Planner also posted a card.', '2026-11-26T12:00:00.000Z');
  assert.deepEqual(botPosts(db).map((p) => p.bot), ['Engineer']);
  assert.equal(postedSince(db, 'QA', '2026-01-01T00:00:00.000Z'), null);
  assert.equal(postedSince(db, 'Planner', '2026-01-01T00:00:00.000Z'), null);
});
