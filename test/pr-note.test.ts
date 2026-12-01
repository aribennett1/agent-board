import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { parsePrNote, parsePrRef, readPrNotes, savePrNote, NOTE_MAX } from '../src/pr-note.ts';
import { boardFeed } from '../src/ui-routes.ts';

test('a PR can be named four ways, default repo ROWSHR/rows-backend', () => {
  assert.deepEqual(parsePrRef('2114'), { repo: 'ROWSHR/rows-backend', number: 2114 });
  assert.deepEqual(parsePrRef('#2114'), { repo: 'ROWSHR/rows-backend', number: 2114 });
  assert.deepEqual(parsePrRef('acme/widgets#12'), { repo: 'acme/widgets', number: 12 });
  assert.deepEqual(parsePrRef('https://github.com/acme/widgets/pull/12/files'), { repo: 'acme/widgets', number: 12 });
  assert.deepEqual(parsePrRef('widgets#12'), { repo: 'ROWSHR/widgets', number: 12 });
  for (const bad of ['', 'abc', '0', 'http://github.com/a/b/pull/1', 'acme/widgets', '12abc']) assert.equal(parsePrRef(bad), null, bad);
});

test('parsePrNote checks every argument and names the problem', () => {
  const ok = parsePrNote(['12', '--waiting-on', 'qa', '--note', '  needs   a QA look ', '--card', 'c1', '--bot', 'QA']);
  assert.deepEqual(ok, { ok: true, repo: 'ROWSHR/rows-backend', number: 12, waiting_on: 'qa', note: 'needs a QA look', card: 'c1', bot: 'QA' });
  assert.deepEqual(parsePrNote(['12', '--note', 'x', '--waiting-on', 'eric']), { ok: true, repo: 'ROWSHR/rows-backend', number: 12, waiting_on: 'eric', note: 'x', card: null, bot: 'Engineer' });
  const err = (args: string[]) => { const r = parsePrNote(args); assert.equal(r.ok, false); return (r as { error: string }).error; };
  assert.match(err(['--waiting-on', 'qa', '--note', 'x']), /PR is required/);
  assert.match(err(['12', '13', '--waiting-on', 'qa', '--note', 'x']), /exactly one PR/);
  assert.match(err(['nope', '--waiting-on', 'qa', '--note', 'x']), /not a PR/);
  assert.match(err(['12', '--note', 'x']), /--waiting-on must be one of/);
  assert.match(err(['12', '--waiting-on', 'me', '--note', 'x']), /--waiting-on must be one of/);
  assert.match(err(['12', '--waiting-on', 'qa']), /--note is required/);
  assert.match(err(['12', '--waiting-on', 'qa', '--note', '   ']), /cannot be blank/);
  assert.match(err(['12', '--waiting-on', 'qa', '--note', 'x'.repeat(NOTE_MAX + 1)]), /keep it to 280/);
  assert.match(err(['12', '--waiting-on', 'qa', '--note']), /missing its value/);
  assert.match(err(['12', '--waiting-on', 'qa', '--note', 'x', '--card', '']), /cannot be blank/);
  assert.match(err(['12', '--waiting-on', 'qa', '--note', 'x', '--wat', '1']), /unknown option --wat/);
  assert.match(err(['12']), /usage: ab pr-status/);
});

test('savePrNote keeps one row per PR, newest wins, any owner/repo case', () => {
  const db = open(':memory:');
  savePrNote(db, 'Acme/Widgets', 12, { bot: 'Engineer', waiting_on: 'qa', note: 'first', card: null }, new Date('2026-11-30T10:00:00Z'));
  savePrNote(db, 'acme/widgets', 12, { bot: 'QA', waiting_on: 'eric', note: 'second', card: 'c1' }, new Date('2026-11-30T11:00:00Z'));
  const all = [...readPrNotes(db).values()].map((r) => ({ ...r }));
  assert.deepEqual(all, [{ pr: 'acme/widgets#12', bot: 'QA', waiting_on: 'eric', note: 'second', card: 'c1', set_at: '2026-11-30T11:00:00.000Z' }]);
});

const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', 'pr-status', ...args], { env: { ...process.env, AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') };
  }
};

test('ab pr-status writes the note into the board DB and refuses bad input without writing', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ab-prnote-')), 'board.db');
  const good = ab(file, '#2114', '--waiting-on', 'ci', '--note', 'rerunning contract-tests', '--bot', 'Engineer');
  assert.equal(good.code, 0);
  assert.equal(good.out.pr, 'rowshr/rows-backend#2114');
  const bad = ab(file, '2114', '--waiting-on', 'nobody', '--note', 'x');
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /usage: ab pr-status/);
  assert.equal(ab(file, '2114', '--waiting-on', 'qa', '--note', 'x', '--card', 'missing').code, 5);
  ab(file, '2114', '--waiting-on', 'qa', '--note', 'handed to QA');
  const db = open(file);
  const rows = [...readPrNotes(db).values()];
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].waiting_on, rows[0].note, rows[0].bot], ['qa', 'handed to QA', 'Engineer']);
});

// boardFeed puts the status on every My PR row: from the stored feed, the board's cards and the note.
const feedRow = (over: Record<string, unknown>) => ({
  repo: 'widgets', repo_full: 'acme/widgets', number: 12, title: 'ROWS-77 Add rounding', link: 'https://github.com/acme/widgets/pull/12', author: 'eric', who: 'Involves you',
  state: 'ready', ci: 'passing', checks: { passed: 3, failed: 0, pending: 0, failing: [] }, unresolved_count: 0, mergeable: 'MERGEABLE', branch: 'rows-77', base: 'dev',
  head_sha: 'abc1234', updated_at: new Date(Date.now() - 3_600_000).toISOString(), ...over,
});
function seed(mine: unknown[], decisions: unknown[] = []) {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ tickets: [], mine, others: [], github: { ok: true } }), new Date().toISOString());
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ updated_at: new Date().toISOString(), decisions, glance: {} }), new Date().toISOString());
  return db;
}
const mineOf = (db: ReturnType<typeof open>) => boardFeed(db).glance.mine as Record<string, any>[];

test('boardFeed: an open card tied by ticket or link waits on Eric; answered ones do not; nothing is stored', () => {
  const open_ = { id: 'push-ok', title: 'Push the rounding fix?', group: 'ROWS-77', created_at: '2026-11-30T12:00:00Z' };
  const db = seed([feedRow({}), feedRow({ number: 13, title: 'Other', branch: 'other', link: 'https://github.com/acme/widgets/pull/13' })], [open_, { id: 'done', title: 'Old', card_ref: 'https://github.com/acme/widgets/pull/13', answer: { answer: 'yes' } }]);
  const [a, b] = mineOf(db);
  assert.deepEqual([a.my_status.waiting_on, a.my_status.blockers[0].link], ['eric', '#decision/push-ok']);
  assert.equal(b.my_status.waiting_on, 'reviewers');
  const stored = JSON.parse((db.prepare("SELECT json FROM ui_feed WHERE key = 'feed'").get() as { json: string }).json);
  assert.equal(stored.mine[0].my_status, undefined);
});

test('boardFeed: the stored note decides when nothing else does, and a stale one is marked', () => {
  const db = seed([feedRow({})]);
  savePrNote(db, 'acme/widgets', 12, { bot: 'Engineer', waiting_on: 'product', note: 'asked about rounding', card: null }, new Date());
  const s = mineOf(db)[0].my_status;
  assert.deepEqual([s.waiting_on, s.note.text, s.note.stale], ['product', 'asked about rounding', false]);
  const old = seed([feedRow({})]);
  savePrNote(old, 'acme/widgets', 12, { bot: 'Engineer', waiting_on: 'product', note: 'old', card: null }, new Date(Date.now() - 2 * 86_400_000));
  assert.equal(mineOf(old)[0].my_status.note.stale, true);
});

test('boardFeed: a PR stacked on another open PR of Eric\'s', () => {
  const db = seed([feedRow({ number: 14, branch: 'top', base: 'bottom', title: 'Top', link: 'https://github.com/acme/widgets/pull/14' }), feedRow({ number: 13, branch: 'bottom', title: 'Bottom', ci: 'failing', checks: { passed: 0, failed: 1, pending: 0, failing: ['lint'] }, link: 'https://github.com/acme/widgets/pull/13' })]);
  const [top] = mineOf(db);
  assert.equal(top.my_status.waiting_on, 'base');
  assert.match(top.my_status.blockers[0].label, /#13 \(not merged\), which is waiting on CI/);
});
