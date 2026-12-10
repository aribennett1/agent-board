import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

// A push card whose sha is not the group's stamped SHA is hidden from Home the moment it lands (cardStale).
// ab raise used to print POSTED and exit 0 for it, so Engineer's push cards sat hidden (Dec 9-10 2026).
const run = (db: string, ...args: string[]) =>
  spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_NO_FORWARD: '1', AB_FILE: '' }, encoding: 'utf8' });
const card = (sha: string) => JSON.stringify({
  id: 'engineer-pr-9001-push-fix', title: 'Push the widget sizing fix',
  context: 'The demo widget is too large on small screens because it never shrinks below its default width.',
  question: 'Push commit ' + sha + ' to the widget branch?', what_happens_after: 'The engineer pushes the commit to the branch.',
  options: [{ id: 'push', label: 'Push ' + sha }, { id: 'hold', label: 'Hold' }], priority: 'medium', group: '#9001',
  card_ref: 'https://github.com/ROWSHR/rows-backend/pull/9001', sha,
});

test('ab raise: a push card stale on arrival (sha is not the stamped SHA) exits 3 and is not open; a stamped one posts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-stale-raise-'));
  const db = join(dir, 'board.db');
  open(db).close();
  assert.equal(run(db, 'stamp', '#9001', 'aaaaaaa1').status, 0);
  const hidden = run(db, 'raise', '--bot', 'Engineer', card('bbbbbbb2'));
  assert.equal(hidden.status, 3, hidden.stderr);
  assert.match(hidden.stderr, /hidden from Eric's Home as stale/);
  assert.doesNotMatch(hidden.stderr, /^POSTED/m);
  assert.equal(JSON.parse(run(db, 'show', 'engineer-pr-9001-push-fix', '--json').stdout).status, 'closed');
  assert.equal(run(db, 'stamp', '#9001', 'bbbbbbb2').status, 0);
  const ok = run(db, 'raise', '--bot', 'Engineer', card('bbbbbbb2'));
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /^POSTED card engineer-pr-9001-push-fix/m);
});
