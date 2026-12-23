// Eric, Dec 23 2026: a bot may post a notification that points at a card when it states Eric authorized it (--eric-said "..."),
// alongside the existing reply-to-his-question notifications. Anything else still goes to the activity log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { env, abEnv } from './helpers.ts';

const CARD = 'engineer-pr-2400-retry-copy';
const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8', stdio: 'pipe' })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') + String(err.stdout ?? '') };
  }
};
function seed() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-authz-notify-')), 'board.db');
  const db = open(dbPath);
  const at = new Date(Date.now() - 60_000).toISOString();
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({
    decisions: [{ id: CARD, title: 'Retry copy', context: 'The retry message is unclear.', question: 'Use the new copy?', raised_by: 'Engineer', status: 'open', created_at: at, options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }] }],
    asks: [{ id: 'ask-q', item_key: 'pr:rows-backend/2400', at, kind: 'custom', text: 'Synthetic: did the tests pass?' }],
  }), at);
  db.close();
  return dbPath;
}
const rows = (dbPath: string) => {
  const db = open(dbPath);
  const n = db.prepare('SELECT id, bot, text, link FROM ui_notifications ORDER BY id').all() as { id: number; bot: string; text: string; link: string | null }[];
  const o = db.prepare('SELECT notification_id, ask_id FROM notification_origins ORDER BY notification_id').all();
  const a = (db.prepare("SELECT count(*) AS c FROM activity_log WHERE kind = 'bot.statement'").get() as { c: number }).c;
  db.close();
  return { n, o, a };
};

test('a bot notification with neither an Eric question nor --eric-said still goes to the activity log only', () => {
  const dbPath = seed();
  const r = ab(dbPath, 'notify', '--bot', 'Engineer', '--text', 'The retry copy on this card is ready for another look.', '--ref', CARD);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.channel, 'activity');
  const s = rows(dbPath);
  assert.equal(s.n.length, 0);
  assert.equal(s.a, 1);
});

test('--eric-said posts a real notification linked to the card it points at, with no origin ask row', async () => {
  const dbPath = seed();
  const r = ab(dbPath, 'notify', '--bot', 'Engineer', '--text', 'The retry copy on this card changed as you asked on the call.', '--ref', CARD, '--eric-said', 'Eric asked on the Dec 23 voice call for a notification pointing at this card');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.out.id, JSON.stringify(r.out));
  const s = rows(dbPath);
  assert.equal(s.n.length, 1);
  assert.equal(s.n[0].link, CARD);
  assert.equal(s.o.length, 0);
  const db = open(dbPath);
  const app = createApp(db, env().clock, { ui: { webhook: { url: 'https://hooks.example.test/p', auth: 'Bearer x' }, fetchImpl: async () => ({ ok: true, status: 200 }) } });
  const feed = await (await app.request('/__ab/board')).json();
  assert.equal(feed.notifications.length, 1);
  assert.equal(feed.notifications[0].link, CARD);
});

test('a reply to Eric\'s board question still becomes a notification linked to that ask, unchanged', () => {
  const dbPath = seed();
  const r = ab(dbPath, 'notify', '--bot', 'Engineer', '--text', 'Yes, all the tests passed on the latest commit.', '--answers', 'ask-q');
  assert.equal(r.code, 0, r.stderr);
  const s = rows(dbPath);
  assert.equal(s.n.length, 1);
  assert.deepEqual(s.o.map((x: any) => x.ask_id), ['ask-q']);
  // and --eric-said on an answer keeps the answer path (origin row still written)
  const dbPath2 = seed();
  const r2 = ab(dbPath2, 'notify', '--bot', 'Engineer', '--text', 'Yes, all the tests passed on the latest commit.', '--answers', 'ask-q', '--eric-said', 'voice call');
  assert.equal(r2.code, 0, r2.stderr);
  assert.deepEqual(rows(dbPath2).o.map((x: any) => x.ask_id), ['ask-q']);
});

test('a blank --eric-said is refused', () => {
  const dbPath = seed();
  const r = ab(dbPath, 'notify', '--bot', 'Engineer', '--text', 'The retry copy on this card changed.', '--ref', CARD, '--eric-said', '  ');
  assert.equal(r.code, 2);
  assert.equal(rows(dbPath).n.length, 0);
});

// Eric, Dec 23 2026 3:23 PM ET: a no_question log tells the bot how to make it a notification when Eric authorized it outside the board.
test('a no_question log hints at --eric-said and --ref; the short rules and say/notify help show --eric-said with an example', () => {
  const dbPath = seed();
  const r = ab(dbPath, 'say', '--bot', 'QA', '--text', 'A new card is up for your review now.');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.reason, 'no_question');
  assert.match(r.out.note, /send it again with --eric-said "<what Eric said, where\/when>" and --ref <card id>/);
  const run = (...args: string[]) => execFileSync(process.execPath, ['bin/ab.mjs', ...args, '--fresh'], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' });
  for (const out of [run('rules'), run('say', '--help'), run('notify', '--help')]) {
    assert.match(out, /--eric-said/);
    assert.match(out, /--eric-said "Eric asked on the call"/);
  }
});
