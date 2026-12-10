import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { hiddenCardIds } from '../src/notice-card-ids.ts';

// ab say / notify / note refuse text that names a bot card id Eric cannot see waiting on him. Synthetic ids only; a temp DB, never the live one.

type Json = Record<string, any>;
const SHA_A = 'a'.repeat(40), SHA_B = 'b'.repeat(40);
const card = (id: string, extra: Json = {}) => ({ id, raised_by: 'Engineer', title: id, context: 'ctx', question: 'Q?', options: [], ...extra });
const BOARD = {
  decisions: [
    card('engineer-pr-9001-push-aaaa111'),                                                     // open
    card('engineer-pr-9002-push-bbbb222', { group: 'pr:9002', sha: SHA_A }),                   // stale: the stamp moved
    card('engineer-pr-9003-review-cccc333', { answer: { chosen: 'x' } }),                      // answered
    card('engineer-pr-9004-push-dddd444', { superseded_by: 'engineer-pr-9001-push-aaaa111' }), // superseded
  ],
  asks: [], details: {}, stamps: { 'pr:9002': SHA_B }, heads: {},
};
const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-ids-')), 'board.db');
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(BOARD));
  db.prepare("INSERT INTO ui_tombstones (card_id, json) VALUES (?, ?)").run('engineer-pr-9005-gone-eeee555', JSON.stringify({ id: 'engineer-pr-9005-gone-eeee555', reason: 'cleared', at: 'now' }));
  db.prepare("INSERT INTO archive_cards (card_id, json, archived_at) VALUES (?, '{}', 'now')").run('engineer-pr-9006-old-ffff666');
  db.close();
  return dbPath;
};
const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' })), stderr: '' };
  } catch (err: any) {
    let out: any = null;
    try { out = JSON.parse(String(err.stdout ?? '')); } catch { /* not JSON */ }
    return { code: typeof err.status === 'number' ? err.status : 1, out, stderr: String(err.stderr ?? '') };
  }
};
const say = (db: string, text: string, cmd = 'say') => ab(db, cmd, '--bot', 'Engineer', '--text', text);
const notices = (dbPath: string) => {
  const db = open(dbPath);
  try { return db.prepare("SELECT text FROM ui_notifications WHERE text NOT LIKE '%refused by the linter%'").all() as { text: string }[]; } finally { db.close(); }
};
const WORDS = 'These builds still have no draft pull request yet today:';

test('say and notify post a text that names only an open card', () => {
  const db = fresh();
  assert.equal(say(db, `${WORDS} engineer-pr-9001-push-aaaa111.`).code, 0);
  assert.equal(say(db, `${WORDS} engineer-PR-9001-push-AAAA111`, 'notify').code, 0);
  assert.equal(notices(db).length, 2);
});

test('say refuses every hidden, answered, superseded, cleared, archived or missing id, names each, writes nothing, exits 2', () => {
  const db = fresh();
  const bad: Record<string, RegExp> = {
    'engineer-pr-9002-push-bbbb222': /Stamped SHA moved/, 'engineer-pr-9003-review-cccc333': /answered/, 'engineer-pr-9004-push-dddd444': /Superseded/,
    'engineer-pr-9005-gone-eeee555': /cleared/, 'engineer-pr-9006-old-ffff666': /archived/, 'engineer-pr-9999-nothing-here': /no such card/,
  };
  const r = say(db, `${WORDS}\n\n- ${Object.keys(bad).join('\n- ')}\n- engineer-pr-9001-push-aaaa111`);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /NOT POSTED/);
  assert.equal(r.out.ok, false);
  assert.equal(r.out.exit, 2);
  assert.equal(r.out.errors.length, Object.keys(bad).length);
  for (const [id, why] of Object.entries(bad)) {
    const e = r.out.errors.find((x: Json) => x.message.includes(id));
    assert.ok(e, id);
    assert.equal(e.code, 'card_not_open');
    assert.equal(e.field, 'text');
    assert.match(e.message, why);
  }
  assert.ok(!r.out.errors.some((x: Json) => x.message.startsWith('card engineer-pr-9001')));
  assert.deepEqual(notices(db), []);
});

test('an id in --title, or an uppercase id, is checked too; note and --check refuse the same way', () => {
  const db = fresh();
  assert.equal(ab(db, 'say', '--bot', 'Engineer', '--title', 'Waiting on engineer-pr-9002-push-bbbb222.', '--text', WORDS + ' nothing else here today.').code, 2);
  assert.equal(say(db, `${WORDS} Engineer-PR-9003-Review-CCCC333`).code, 2);
  const check = ab(db, 'say', '--check', '--bot', 'Engineer', '--text', `${WORDS} engineer-pr-9002-push-bbbb222`);
  assert.equal(check.code, 1);
  assert.equal(check.out.errors[0].code, 'card_not_open');
  const note = ab(db, 'note', 'engineer-note-synthetic', '--bot', 'Engineer', '--title', 'Builds waiting', '--body', `${WORDS} engineer-pr-9002-push-bbbb222`);
  assert.equal(note.code, 2);
  assert.equal(note.out.errors[0].code, 'card_not_open');
  assert.deepEqual(notices(db), []);
});

test('paths, URLs, branches, file names, skills and commands are not card ids', () => {
  const b = BOARD as Json;
  const none = () => null;
  for (const t of [
    'see https://example.test/tree/engineer-pr-9002-push-bbbb222 and /tmp/engineer-pr-9002-push-bbbb222/x', 'branch engineer/pr-9002-push', 'file engineer-pr-9002-push-bbbb222.json',
    'skill engineer-plan-and-verify and ab qa-record and qa-finding', 'the grok-bot, eggbot-style notes', 'user@engineer-pr-9002-push-bbbb222',
  ]) assert.deepEqual(hiddenCardIds([t], b, none), [], t);
  assert.deepEqual(hiddenCardIds(['ends the sentence engineer-pr-9002-push-bbbb222.'], b, none).map((x) => x.id), ['engineer-pr-9002-push-bbbb222']);
});
