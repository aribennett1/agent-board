import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

const run = (db: string, ...args: string[]) =>
  execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' });

test('ab show / thread print each reply\'s exact at, and ab reply --at edits that reply', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-show-'));
  const db = join(dir, 'board.db');
  open(db).close();
  run(db, 'raise', '--bot', 'Planner', JSON.stringify({
    id: 'planner-show-demo', title: 'Demo widget sizing',
    context: 'The demo widget is too large on small screens because it never shrinks below its default width.',
    question: 'Shrink the widget?', what_happens_after: 'The assistant shrinks it.',
    options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }],
    priority: 'medium', group: 'ROWS-9001', card_ref: 'https://linear.app/rows/issue/ROWS-9001/widget',
  }));
  run(db, 'reply', 'planner-show-demo', 'first synthetic reply');
  run(db, 'reply', 'planner-show-demo', 'second synthetic reply');

  const json = JSON.parse(run(db, 'show', 'planner-show-demo', '--json'));
  assert.equal(json.id, 'planner-show-demo');
  assert.equal(json.replies.length, 2);
  const at: string = json.replies[0].at;
  assert.match(at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);

  for (const cmd of ['show', 'thread']) {
    const out = run(db, cmd, 'planner-show-demo');
    assert.match(out, /planner-show-demo/);
    assert.ok(out.includes(`[at ${at}] bot: first synthetic reply`), out);
    assert.ok(out.includes(`[at ${json.replies[1].at}] bot: second synthetic reply`), out);
  }

  const edited = JSON.parse(run(db, 'reply', 'planner-show-demo', '--at', at, 'edited text'));
  assert.equal(edited.edited, true);
  const after = JSON.parse(run(db, 'show', 'planner-show-demo', '--json'));
  assert.equal(after.replies[0].text, 'edited text');
  assert.equal(after.replies[1].text, 'second synthetic reply');
});
