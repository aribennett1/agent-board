// Eric, Dec 23 2026: "if a notification is linked to a card and the card is dismissed, the notification's automatically dismissed
// also." A one-time side effect of the card leaving Eric's Home: a notification posted later about the closed card stays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

const CARD = 'engineer-pr-2400-retry-copy';
const OTHER = 'engineer-pr-2401-other-copy';
const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8', stdio: 'pipe' })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') + String(err.stdout ?? '') };
  }
};
const card = (id: string, at: string) => ({ id, title: 'Retry copy', context: 'The retry message is unclear.', question: 'Use the new copy?', raised_by: 'Engineer', status: 'open', created_at: at, options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }] });
function seed() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-notice-card-dismiss-')), 'board.db');
  const db = open(dbPath);
  const at = new Date(Date.now() - 60_000).toISOString();
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ decisions: [card(CARD, at), card(OTHER, at)], asks: [] }), at);
  db.close();
  return dbPath;
}
const notify = (dbPath: string, ref: string) => {
  const r = ab(dbPath, 'notify', '--bot', 'Engineer', '--text', 'The retry copy on this card changed as you asked on the call.', '--ref', ref, '--eric-said', 'Eric asked for a notification pointing at this card');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.out?.id, JSON.stringify(r.out));
  return Number(r.out.id);
};
const cleared = (dbPath: string, id: number) => {
  const db = open(dbPath);
  const row = db.prepare('SELECT link, cleared_at FROM ui_notifications WHERE id = ?').get(id) as { link: string | null; cleared_at: string | null };
  db.close();
  return row;
};

test('ab clear on a card dismisses the notifications linked to it, and leaves notifications on other cards', () => {
  const dbPath = seed();
  const n = notify(dbPath, CARD);
  const other = notify(dbPath, OTHER);
  assert.equal(cleared(dbPath, n).link, CARD);
  const r = ab(dbPath, 'clear', CARD, '--reason', 'Not relevant anymore');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(cleared(dbPath, n).cleared_at, 'linked notification dismissed with its card');
  assert.equal(cleared(dbPath, other).cleared_at, null, 'a notification on another open card stays');
});

test('answering a card dismisses the notifications linked to it', () => {
  const dbPath = seed();
  const n = notify(dbPath, CARD);
  const r = ab(dbPath, 'answer', CARD, 'a', '--by', 'app');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(cleared(dbPath, n).cleared_at, 'linked notification dismissed when the card was answered');
});

test('a notification posted after the card left Home stays visible', () => {
  const dbPath = seed();
  const r = ab(dbPath, 'clear', CARD, '--reason', 'Not relevant anymore');
  assert.equal(r.code, 0, r.stderr);
  const late = notify(dbPath, CARD);
  assert.equal(cleared(dbPath, late).cleared_at, null);
  // Later board writes (another card answered) do not dismiss it either: only the transition does.
  const a = ab(dbPath, 'answer', OTHER, 'b', '--by', 'app');
  assert.equal(a.code, 0, a.stderr);
  assert.equal(cleared(dbPath, late).cleared_at, null, 'posted onto an already-closed card: stays');
});

// Dec 24 2026 (Eric, "No link"): QA notified with --ref pr:rows-backend/2718 and the feed showed the raw key.
test('a PR ref is stored as that PR\'s open card id, and the notice goes when the card is cleared', () => {
  const dbPath = seed();
  const n = notify(dbPath, 'pr:rows-backend/2400');
  assert.equal(cleared(dbPath, n).link, CARD, 'pr:rows-backend/2400 resolved to engineer-pr-2400-retry-copy');
  const m = notify(dbPath, 'mypr:rows-backend/2401');
  assert.equal(cleared(dbPath, m).link, OTHER);
  const none = notify(dbPath, 'pr:rows-backend/9999');
  assert.equal(cleared(dbPath, none).link, 'pr:rows-backend/9999', 'no open card on that PR: the key is kept');
  const r = ab(dbPath, 'clear', CARD, '--reason', 'Not relevant anymore');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(cleared(dbPath, n).cleared_at);
  assert.equal(cleared(dbPath, m).cleared_at, null);
  assert.equal(cleared(dbPath, none).cleared_at, null);
});

test('a notice still linked by PR key is dismissed when the last open card on that PR leaves Home', () => {
  const dbPath = seed();
  const db = open(dbPath);
  const at = new Date().toISOString();
  const ins = db.prepare('INSERT INTO ui_notifications (bot, text, next_update, link, title, created_at) VALUES (?, ?, NULL, ?, NULL, ?)');
  const legacy = Number(ins.run('QA', 'Ready for your look.', 'pr:rows-backend/2400', at).lastInsertRowid);
  const url = Number(ins.run('QA', 'Ready for your look.', 'https://github.com/ROWSHR/rows-backend/pull/2400', at).lastInsertRowid);
  const other = Number(ins.run('QA', 'Ready for your look.', 'pr:rows-backend/2401', at).lastInsertRowid);
  db.close();
  const r = ab(dbPath, 'clear', CARD, '--reason', 'Not relevant anymore');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(cleared(dbPath, legacy).cleared_at, 'pr: key of the cleared card dismissed');
  assert.equal(cleared(dbPath, url).cleared_at, null, 'an explicit GitHub URL link is left alone');
  assert.equal(cleared(dbPath, other).cleared_at, null, 'another PR stays');
});
