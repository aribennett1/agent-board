import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { boardVersion } from '../src/version.ts';
import { liveView, boardDeltas } from '../src/board-view.ts';
import { needsYou } from '../src/ui-modules.ts';
import { dismissNote, editNote, listNoteItems, listNotes, noteError, postNote, restoreNote, setNoteItems, useBotVersion } from '../src/page-notes.ts';
import { abEnv, env } from './helpers.ts';

// Notes (ab note, the Notes tab): general notes with an edit-versus-re-post rule, dismiss with a tombstone, and a CLI that matches ab say's style.
// Fixtures are synthetic: no real ticket, person or PR data.

const T1 = '2026-12-08T12:00:00.000Z';
const T2 = '2026-12-08T13:00:00.000Z';
const T3 = '2026-12-08T14:00:00.000Z';
const note = (extra: Record<string, string> = {}) => ({ id: 'grok-prep-demo', bot: 'Grok Bot', title: 'Prep notes (demo)', body: '- First: waiting on the vendor.\n- Second: done.', ...extra });

test('a first post creates the note: the body is the bot\'s, nothing is edited or dismissed', () => {
  const { db } = env();
  const r = postNote(db, note(), T1);
  assert.equal(r.status, 'created');
  assert.deepEqual({ ...r.note }, { id: 'grok-prep-demo', bot: 'Grok Bot', title: 'Prep notes (demo)', body: '- First: waiting on the vendor.\n- Second: done.', bot_body: '- First: waiting on the vendor.\n- Second: done.', posted_at: T1, created_at: T1, edited_at: null, cleared_at: null });
});

test('re-post: before an edit it replaces the body; the same content again changes nothing, not even the time', () => {
  const { db } = env();
  postNote(db, note(), T1);
  assert.equal(postNote(db, note(), T2).status, 'unchanged');
  assert.equal(listNotes(db)[0].posted_at, T1);
  const r = postNote(db, note({ body: '- New text.', title: 'Prep notes v2' }), T2);
  assert.equal(r.status, 'updated');
  assert.equal(r.kept_edit, false);
  assert.deepEqual([r.note.body, r.note.bot_body, r.note.title, r.note.posted_at, r.note.created_at], ['- New text.', '- New text.', 'Prep notes v2', T2, T1]);
});

test('re-post after Eric edited: his body stays, only the bot\'s latest version and time change', () => {
  const { db } = env();
  postNote(db, note(), T1);
  editNote(db, 'grok-prep-demo', '- My own words.', T2);
  const r = postNote(db, note({ body: '- Bot v2.' }), T3);
  assert.equal(r.status, 'updated');
  assert.equal(r.kept_edit, true);
  assert.deepEqual([r.note.body, r.note.bot_body, r.note.edited_at, r.note.posted_at], ['- My own words.', '- Bot v2.', T2, T3]);
  // He can take the bot's version: that drops his edit, so the next re-post replaces the body again.
  assert.equal(useBotVersion(db, 'grok-prep-demo')!.body, '- Bot v2.');
  assert.equal(listNotes(db)[0].edited_at, null);
  assert.equal(postNote(db, note({ body: '- Bot v3.' }), T3).note.body, '- Bot v3.');
});

test('an edit that equals the bot\'s version is not an edit; a blank edit and an unknown id are refused', () => {
  const { db } = env();
  postNote(db, note(), T1);
  assert.equal(editNote(db, 'grok-prep-demo', note().body, T2)!.edited_at, null);
  assert.equal(editNote(db, 'grok-prep-demo', '   ', T2), null);
  assert.equal(editNote(db, 'grok-nope', 'text', T2), null);
});

test('dismiss keeps a tombstone and restore undoes it; a re-post of a dismissed note is saved but stays dismissed', () => {
  const { db } = env();
  postNote(db, note(), T1);
  editNote(db, 'grok-prep-demo', '- Mine.', T2);
  assert.equal(dismissNote(db, 'grok-prep-demo', T2, 'not relevant'), true);
  assert.equal(dismissNote(db, 'grok-prep-demo', T2), false);
  const tomb = db.prepare("SELECT card_id, json FROM ui_tombstones WHERE card_id = 'note:grok-prep-demo'").get() as { card_id: string; json: string };
  const line = JSON.parse(tomb.json);
  assert.deepEqual([line.id, line.reason, line.at, line.note.body, line.note.edited_at], ['note:grok-prep-demo', 'not relevant', T2, '- Mine.', T2]);
  const r = postNote(db, note({ body: '- Bot v2.' }), T3);
  assert.equal(r.note.cleared_at, T2);
  assert.equal(r.note.bot_body, '- Bot v2.');
  assert.equal(restoreNote(db, 'grok-prep-demo', T3), true);
  assert.equal(restoreNote(db, 'grok-prep-demo', T3), false);
  const back = listNotes(db)[0];
  assert.deepEqual([back.cleared_at, back.body], [null, '- Mine.']);
  const marks = (db.prepare("SELECT json FROM ui_tombstones WHERE card_id = 'note:grok-prep-demo' ORDER BY id").all() as { json: string }[]).map((t) => JSON.parse(t.json));
  assert.deepEqual(marks.map((m) => Boolean(m.restored)), [false, true]);
});

test('listNotes: live notes newest post first, then the most recent dismissed ones', () => {
  const { db } = env();
  postNote(db, note({ id: 'grok-a' }), T1);
  postNote(db, note({ id: 'grok-b' }), T2);
  postNote(db, note({ id: 'grok-c' }), T3);
  dismissNote(db, 'grok-b', T3);
  assert.deepEqual(listNotes(db).map((n) => n.id), ['grok-c', 'grok-a', 'grok-b']);
});

test('noteError: bot, id and its prefix, title and body rules', () => {
  const rule = (extra: Record<string, unknown>) => noteError({ ...note(), ...extra } as any)?.rule;
  assert.equal(noteError(note()), null);
  assert.equal(rule({ bot: undefined }), 'no_bot');
  assert.equal(rule({ bot: 'Nobody' }), 'bad_bot');
  assert.equal(rule({ id: 'Bad Id' }), 'bad_id');
  assert.equal(rule({ id: 'qa-prep-demo' }), 'bad_id_prefix');
  assert.equal(rule({ title: '  ' }), 'note_no_title');
  assert.equal(rule({ title: 'x'.repeat(101) }), 'note_bad_title');
  assert.equal(rule({ body: ' \n' }), 'note_no_body');
});

// ---- the board feed, version, routes

const setup = () => {
  const e = env();
  const app = createApp(e.db, e.clock, { ui: { webhook: null, assistantName: 'Helper', timeZone: 'UTC', runAb: async () => ({ code: 0 }) } });
  const post = (path: string, body: unknown) => app.request(path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  return { ...e, app, post };
};

test('the board feed carries notes next to, never inside, the cards: no card, nothing your turn', async () => {
  const e = setup();
  postNote(e.db, note(), T1);
  const full = boardFeed(e.db);
  assert.deepEqual(full.page_notes.map((n: any) => n.id), ['grok-prep-demo']);
  assert.deepEqual(full.decisions, []);
  assert.deepEqual(needsYou(full.decisions, {}, {}), []);
  const live = liveView(full);
  assert.equal(live.page_notes.length, 1);
  assert.deepEqual(live.decisions, []);
});

test('a note change moves the board version and goes out as a delta', () => {
  const e = setup();
  const before = boardVersion(e.db);
  postNote(e.db, note(), T1);
  const v1 = boardVersion(e.db);
  assert.notEqual(before, v1);
  editNote(e.db, 'grok-prep-demo', '- Mine.', T2);
  assert.notEqual(boardVersion(e.db), v1);
  const deltas = boardDeltas();
  const first: any = deltas(liveView(boardFeed(e.db)));
  postNote(e.db, note({ id: 'grok-other' }), T3);
  const next: any = deltas(liveView(boardFeed(e.db)), first.rev);
  assert.equal(next.delta, true);
  assert.deepEqual(Object.keys(next.set).filter((k) => k.startsWith('page_notes')).length, 1);
});

test('POST /__ab/notes/<action>: edit, reset, dismiss and restore change the note and never wake a bot', async () => {
  const e = setup();
  postNote(e.db, note(), T1);
  const id = 'grok-prep-demo';
  assert.equal((await e.post('/__ab/notes/edit', { id, body: '- Mine.' })).status, 200);
  assert.equal(listNotes(e.db)[0].body, '- Mine.');
  assert.equal((await e.post('/__ab/notes/edit', { id, body: '  ' })).status, 400);
  assert.equal((await e.post('/__ab/notes/edit', { id: 'grok-nope', body: 'x' })).status, 404);
  assert.equal((await e.post('/__ab/notes/dismiss', { id })).status, 200);
  assert.equal(listNotes(e.db)[0].cleared_at !== null, true);
  assert.equal((await e.post('/__ab/notes/dismiss', { id })).status, 404);
  assert.equal(JSON.parse((e.db.prepare("SELECT json FROM ui_tombstones WHERE card_id = ?").get(`note:${id}`) as any).json).reason, 'not relevant');
  assert.equal((await e.post('/__ab/notes/restore', { id })).status, 200);
  assert.equal((await e.post('/__ab/notes/reset', { id })).status, 200);
  assert.equal(listNotes(e.db)[0].body, note().body);
  assert.equal((await e.post('/__ab/notes/nope', { id })).status, 404);
  assert.equal((await e.post('/__ab/notes/edit', 'not json')).status, 400);
  assert.equal(e.sent.length, 0);
});

// ---- sub-cards (GB-335): Eric's flag and collapse state per note item, in ui_page_note_items

const PODS = 'Intro line.\n\n- **Pay rule**\n  - Noah linked ROWS-7506.\n  - Links: [ROWS-6810](https://x/6810) · [PR #1](https://x/pr/1)\n- **Tax rule**\n  - Links: [ROWS-7000](https://x/7000)';

test('POST /__ab/notes/item saves flag and collapse state, never touches the note, never wakes a bot, never a turn', async () => {
  const e = setup();
  postNote(e.db, note({ body: PODS }), T1);
  const id = 'grok-prep-demo';
  const before = listNotes(e.db)[0];
  const v = boardVersion(e.db);
  assert.equal((await e.post('/__ab/notes/item', { id, key: 'ROWS-6810', flagged: true })).status, 200);
  assert.equal((await e.post('/__ab/notes/item', { id, keys: ['ROWS-6810', 'ROWS-7000'], collapsed: true })).status, 200);
  assert.deepEqual(listNoteItems(e.db), { [id]: { 'ROWS-6810': { flagged: true, collapsed: true }, 'ROWS-7000': { flagged: false, collapsed: true } } });
  assert.notEqual(boardVersion(e.db), v, 'another device picks the change up on its next refresh');
  // Expand all: back to the default, so only the flagged item keeps a row.
  assert.equal((await e.post('/__ab/notes/item', { id, keys: ['ROWS-6810', 'ROWS-7000'], collapsed: false })).status, 200);
  assert.deepEqual(listNoteItems(e.db), { [id]: { 'ROWS-6810': { flagged: true, collapsed: false } } });
  const after = listNotes(e.db)[0];
  assert.deepEqual([after.posted_at, after.edited_at, after.body], [before.posted_at, before.edited_at, before.body]);
  const full = boardFeed(e.db);
  assert.deepEqual(full.note_items, { [id]: { 'ROWS-6810': { flagged: true, collapsed: false } } });
  assert.deepEqual(liveView(full).note_items, full.note_items);
  assert.deepEqual(needsYou(full.decisions, {}, {}), []);
  assert.equal(e.sent.length, 0);
});

test('POST /__ab/notes/item validates: 400 for bad shapes, 404 for no such note, 415 for non-JSON', async () => {
  const e = setup();
  postNote(e.db, note({ body: PODS }), T1);
  const id = 'grok-prep-demo';
  for (const bad of [
    { id, key: 'ROWS-1' },
    { id, key: 'ROWS-1', flagged: 'yes' },
    { id, key: 'ROWS-1', collapsed: 1 },
    { id, key: '', flagged: true },
    { id, key: 'x'.repeat(121), flagged: true },
    { id, keys: [], collapsed: true },
    { id, keys: ['a', 2], collapsed: true },
    { key: 'ROWS-1', flagged: true },
  ]) assert.equal((await e.post('/__ab/notes/item', bad)).status, 400, JSON.stringify(bad));
  assert.equal((await e.post('/__ab/notes/item', 'not json')).status, 400);
  assert.equal((await e.post('/__ab/notes/item', { id: 'grok-nope', key: 'ROWS-1', flagged: true })).status, 404);
  const r = await e.app.request('/__ab/notes/item', { method: 'POST', body: '{}', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(r.status, 415);
  assert.deepEqual(listNoteItems(e.db), {});
});

test('item state survives a re-post of the same note id, an edit, a dismiss and a restore', () => {
  const e = setup();
  const id = 'grok-prep-demo';
  postNote(e.db, note({ body: PODS }), T1);
  setNoteItems(e.db, id, ['ROWS-6810'], { flagged: true }, T1);
  setNoteItems(e.db, id, ['ROWS-7000'], { collapsed: true }, T1);
  const want = { [id]: { 'ROWS-6810': { flagged: true, collapsed: false }, 'ROWS-7000': { flagged: false, collapsed: true } } };
  // The weekly redo: new text, items reordered, the keys (each item's Links-line ticket) still match.
  assert.equal(postNote(e.db, note({ body: PODS.replace('Pay rule', 'Pay rule (updated)') }), T2).status, 'updated');
  assert.deepEqual(listNoteItems(e.db), want);
  editNote(e.db, id, '- Mine.', T2);
  assert.deepEqual(listNoteItems(e.db), want);
  dismissNote(e.db, id, T3);
  assert.deepEqual(listNoteItems(e.db), want);
  assert.equal(setNoteItems(e.db, id, ['ROWS-6810'], { flagged: false }, T3), true, 'a dismissed note still takes item state');
  restoreNote(e.db, id, T3);
  assert.deepEqual(listNoteItems(e.db), { [id]: { 'ROWS-7000': { flagged: false, collapsed: true } } });
});

// ---- the ab CLI (a temp DB, telemetry off, never the live board)

const ab = (dbPath: string, args: string[], input = '') => {
  const r = spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8', input });
  let out: any = null;
  try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { code: r.status, out, stderr: r.stderr };
};
const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-note-')), 'board.db');
  open(dbPath).close();
  return dbPath;
};
const rows = (dbPath: string) => {
  const db = open(dbPath);
  try { return listNotes(db); } finally { db.close(); }
};
const BODY = '- [ROWS-1234](https://linear.app/rows/issue/ROWS-1234): waiting on the vendor.\n  - Open: the rounding rule.\n';
const post = (db: string, extra: string[] = [], body = BODY) => ab(db, ['note', 'grok-prep-demo', '--title', 'Prep notes (demo)', '--bot', 'Grok Bot', ...extra], body);

test('ab note posts the body from stdin, reads it back, and posts the same id again as a replacement', () => {
  const db = fresh();
  const a = post(db);
  assert.equal(a.code, 0, a.stderr);
  assert.deepEqual([a.out.status, a.out.id, a.out.kept_edit, a.out.dismissed, a.out.posted.kind], ['created', 'grok-prep-demo', false, false, 'note']);
  assert.match(a.stderr, /^POSTED note grok-prep-demo \S+ \S+#notes$/m);
  assert.equal(rows(db)[0].body, BODY.trim());
  assert.equal(post(db).out.status, 'unchanged');
  assert.equal(post(db, [], '- Changed.').out.status, 'updated');
  assert.equal(rows(db).length, 1);
});

test('ab note --check lints and writes nothing; --body gives the text without stdin; bare ticket ids are linked', () => {
  const db = fresh();
  const c = post(db, ['--check']);
  assert.equal(c.code, 0, c.stderr);
  assert.equal(c.out.check, true);
  assert.deepEqual(rows(db), []);
  const bad = post(db, ['--check'], '  ');
  assert.equal(bad.code, 1);
  assert.equal(bad.out.rule, 'note_no_body');
  const r = ab(db, ['note', 'grok-prep-demo', '--title', 'Demo', '--bot', 'Grok Bot', '--body', '- Waiting on ROWS-4321.']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(rows(db)[0].body, /\[ROWS-4321\]\(https:\/\/linear\.app\/rows\/issue\/ROWS-4321/);
});

test('ab note refusals exit 2 and write nothing: no body, no title, wrong prefix, no bot, extra argument', () => {
  const db = fresh();
  for (const [args, input] of [
    [['note', 'grok-prep-demo', '--title', 'T', '--bot', 'Grok Bot'], ' '],
    [['note', 'grok-prep-demo', '--bot', 'Grok Bot'], 'text'],
    [['note', 'qa-prep-demo', '--title', 'T', '--bot', 'Grok Bot'], 'text'],
    [['note', 'grok-prep-demo', '--title', 'T'], 'text'],
    [['note', 'grok-prep-demo', 'extra', '--title', 'T', '--bot', 'Grok Bot'], 'text'],
  ] as [string[], string][]) {
    const r = ab(db, args, input);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /NOT POSTED|unexpected argument/);
  }
  assert.deepEqual(rows(db), []);
});

test('a bot re-post after Eric\'s edit keeps his text and says so; a dismissed note stays dismissed; --dismiss and --restore work', () => {
  const db = fresh();
  post(db);
  const d = open(db);
  editNote(d, 'grok-prep-demo', '- Mine.', T2);
  d.close();
  const r = post(db, [], '- Bot v2.');
  assert.equal(r.out.kept_edit, true);
  assert.match(r.stderr, /Eric edited this note, so his text stays/);
  assert.deepEqual([rows(db)[0].body, rows(db)[0].bot_body], ['- Mine.', '- Bot v2.']);
  assert.equal(ab(db, ['note', 'grok-prep-demo', '--dismiss', '--reason', 'old']).out.status, 'dismissed');
  assert.equal(ab(db, ['note', 'grok-prep-demo', '--dismiss']).code, 5);
  const again = post(db, [], '- Bot v3.');
  assert.equal(again.out.dismissed, true);
  assert.match(again.stderr, /stays hidden/);
  assert.equal(ab(db, ['note', 'grok-prep-demo', '--restore']).out.status, 'restored');
  assert.equal(ab(db, ['note', 'grok-prep-demo', '--restore']).code, 5);
  assert.deepEqual([rows(db)[0].cleared_at, rows(db)[0].body, rows(db)[0].bot_body], [null, '- Mine.', '- Bot v3.']);
});

test('ab note is in the help and a note is not a card or a notification', () => {
  const r = execFileSync(process.execPath, ['bin/ab.mjs', 'help', 'note'], { env: abEnv(), encoding: 'utf8' });
  assert.match(r, /^\s+ab note <id> --title/);
  assert.match(r, /does NOT overwrite his text/);
  const db = fresh();
  post(db);
  const d = open(db);
  try {
    assert.equal((d.prepare('SELECT COUNT(*) AS n FROM ui_notifications').get() as { n: number }).n, 0);
    assert.equal(JSON.parse((d.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any)?.json ?? '{"decisions":[]}').decisions.length, 0);
  } finally { d.close(); }
});

test('notes have no size limit: a body over 20,000 characters posts, and Eric can save an edit that long (Eric, Dec 15 2026)', async () => {
  const e = setup();
  const long = '- Line of prep notes.\n'.repeat(1_500);
  assert.ok(long.length > 20_000);
  assert.equal(noteError(note({ body: long })), null);
  assert.equal(postNote(e.db, note({ body: long }), T1).note.body, long.trim());
  const mine = '- My edit.\n'.repeat(2_500);
  assert.ok(mine.length > 20_000);
  assert.equal((await e.post('/__ab/notes/edit', { id: 'grok-prep-demo', body: mine })).status, 200);
  assert.equal(listNotes(e.db)[0].body, mine.trim());
  const cli = ab(fresh(), ['note', 'grok-prep-cli', '--title', 'Prep notes (demo)', '--bot', 'Grok Bot', '--check'], long);
  assert.equal(cli.code, 0, cli.stderr);
});
