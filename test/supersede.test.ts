import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv, PRC_SHOWS } from './helpers.ts';

// ab supersede <id> --by <id> refuses to close a live unanswered question against a card for a different PR or comment,
// unless --force is passed.

type Json = Record<string, any>;
const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') };
  }
};
const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-supersede-')), 'board.db');
  open(dbPath).close();
  return dbPath;
};
const boardOf = (db: string) => JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
const CONTEXT = 'A review comment landed on the totals code and Engineer drafted a reply.' + PRC_SHOWS;
const card = (id: string, pr: number) => JSON.stringify({
  id, raised_by: 'Engineer', priority: 'medium', title: `Totals reply on #${pr}`,
  context: CONTEXT, question: 'Which way should totals round?',
  what_happens_after: 'Engineer applies the choice and updates the code.',
  options: [{ id: 'a', label: 'Round up' }, { id: 'b', label: 'Round down' }],
  group: `rows-backend#${pr}`, card_ref: `https://github.com/ROWSHR/rows-backend/pull/${pr}`,
});

test('supersede refuses an unrelated live question and allows it with --force; same-comment is allowed', () => {
  const db = fresh();
  const a = 'engineer-prc-2014-99';
  const b = 'engineer-prc-2014-99-2';
  const c = 'engineer-prc-2015-88';
  for (const [id, pr] of [[a, 2014], [b, 2014], [c, 2015]] as const) {
    const r = ab(db, 'raise', '--bot', 'Engineer', card(id, pr));
    assert.equal(r.code, 0, r.stderr);
  }

  const refused = ab(db, 'supersede', a, '--by', c);
  assert.equal(refused.code, 2, refused.stderr);
  assert.match(refused.stderr, /not about the same PR or comment/);
  assert.match(refused.stderr, /--force/);
  assert.equal(boardOf(db).decisions.find((d: Json) => d.id === a)?.superseded_by, undefined);

  const okSame = ab(db, 'supersede', a, '--by', b);
  assert.equal(okSame.code, 0, okSame.stderr);
  assert.equal(boardOf(db).decisions.find((d: Json) => d.id === a)?.superseded_by, b);

  const forced = ab(db, 'supersede', b, '--by', c, '--force');
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(boardOf(db).decisions.find((d: Json) => d.id === b)?.superseded_by, c);
});
