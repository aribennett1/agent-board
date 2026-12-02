import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { cardEverExisted } from '../src/card-write.ts';
import { commentCovered, placeholderId, relatedForSupersede } from '../src/pr-comment-card.ts';

// commentCovered looks at live cards and stored decisions, not at a placeholder id that only used to exist.
// relatedForSupersede is the same-PR / same-comment check ab supersede uses.

type Json = Record<string, any>;
const URL = 'https://github.com/ROWSHR/rows-backend/pull/2014#discussion_r99';
const PR = 'https://github.com/ROWSHR/rows-backend/pull/2014';
const ID = placeholderId(2014, '99');

const fresh = () => open(':memory:');
const setBoard = (db: ReturnType<typeof open>, decisions: Json[]) => {
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now') ON CONFLICT(key) DO UPDATE SET json = excluded.json")
    .run(JSON.stringify({ decisions }));
};

test('a comment with no GitHub id counts as covered; an unknown comment does not', () => {
  const db = fresh();
  assert.equal(commentCovered(db, 'https://github.com/ROWSHR/rows-backend/pull/2014', 2014), true);
  assert.equal(commentCovered(db, URL, 2014), false);
});

test('a live placeholder or re-raised question covers the comment; a superseded one does not', () => {
  const db = fresh();
  setBoard(db, [{ id: ID, kind: 'statement', title: 'Handling', question: 'Nothing needed yet.', context: 'Engineer is on it.', raised_by: 'Engineer' }]);
  assert.equal(commentCovered(db, URL, 2014), true);

  setBoard(db, [{ id: ID, title: 'Post the reply?', question: 'Which way should totals round?', context: `See ${URL}`, raised_by: 'Engineer' }]);
  assert.equal(commentCovered(db, URL, 2014), true);

  setBoard(db, [{ id: ID, title: 'Old', question: 'Which way should totals round?', context: URL, superseded_by: 'other', raised_by: 'Engineer' }]);
  assert.equal(commentCovered(db, URL, 2014), false);
});

test('a placeholder id that only used to exist (tombstone) does not cover the comment', () => {
  const db = fresh();
  db.prepare('INSERT INTO ui_tombstones (card_id, json) VALUES (?, ?)').run(ID, JSON.stringify({ id: ID }));
  assert.equal(cardEverExisted(db, ID), true);
  assert.equal(commentCovered(db, URL, 2014), false);
});

test('an archived answered card that names the comment still covers it', () => {
  const db = fresh();
  db.prepare('INSERT INTO archive_cards (card_id, json, answered_at, archived_at) VALUES (?, ?, ?, ?)')
    .run(ID, JSON.stringify({ id: ID, answer: { answer: 'a' }, context: URL, title: 'Done', question: 'Which way should totals round?' }), 'now', 'now');
  assert.equal(cardEverExisted(db, ID), true);
  assert.equal(commentCovered(db, URL, 2014), true);
});

test('relatedForSupersede is true only for the same comment or, with no comment, the same PR or group', () => {
  const a = { id: 'engineer-prc-2014-99', group: 'rows-backend#2014', card_ref: PR };
  const same = { id: 'engineer-prc-2014-99-2', group: 'rows-backend#2014', card_ref: PR };
  const otherComment = { id: 'engineer-prc-2014-100', group: 'rows-backend#2014', card_ref: PR };
  const otherPr = { id: 'engineer-prc-2015-99', group: 'rows-backend#2015', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2015' };
  const ticketA = { id: 'planner-rows-1', group: 'ROWS-1' };
  const ticketB = { id: 'planner-rows-2', group: 'ROWS-2' };
  const ticketA2 = { id: 'planner-rows-1b', group: 'ROWS-1' };
  assert.equal(relatedForSupersede(a, same), true);
  assert.equal(relatedForSupersede(a, otherComment), false);
  assert.equal(relatedForSupersede(a, otherPr), false);
  assert.equal(relatedForSupersede(ticketA, ticketA2), true);
  assert.equal(relatedForSupersede(ticketA, ticketB), false);
});
