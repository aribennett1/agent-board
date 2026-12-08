import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { listNotes } from '../src/page-notes.ts';
import { NOTICE_TAIL } from '../src/notices.ts';
import { abEnv } from './helpers.ts';
import { cardToMarkdown } from '../scripts/migrate-cards-to-notes.mjs';

// The one-off that moves the pods prep cards to the Notes tab. Synthetic cards only; a temp DB, never the live one.

const card = {
  id: 'grok-pods-demo', title: 'Pods prep: Demo team', raised_by: 'Grok Bot', context: 'Prep for the demo team call, 2 tickets.',
  details: [{ label: 'Demo ticket one', items: ['What it is: a demo.', 'Waiting on: the vendor.'] }, 'A plain bullet'],
  question: 'Anything to change?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
};

test('cardToMarkdown: context, then one bullet per details entry with its items nested', () => {
  assert.equal(cardToMarkdown(card), 'Prep for the demo team call, 2 tickets.\n\n- **Demo ticket one**\n  - What it is: a demo.\n  - Waiting on: the vendor.\n- A plain bullet\n');
});

test('the script posts the note under the card id, clears the card (restorable), notices once, and a re-run does nothing', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'ab-mig-')), 'board.db');
  const db = open(path);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ updated_at: 'x', decisions: [card], glance: { waiting: [], tickets: [], others: [], mine: [] } }), 'x');
  db.close();
  const run = (...a: string[]) => spawnSync(process.execPath, ['scripts/migrate-cards-to-notes.mjs', ...a], { env: { ...abEnv(), AGENT_BOARD_DB: path, AB_NO_SERVER: '1' }, encoding: 'utf8' });
  const dry = run('--dry-run', 'grok-pods-demo');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Demo ticket one/);
  const r = run('grok-pods-demo');
  assert.equal(r.status, 0, r.stderr);
  const after = open(path);
  try {
    const [n] = listNotes(after);
    assert.deepEqual([n.id, n.bot, n.title, n.body], ['grok-pods-demo', 'Grok Bot', 'Pods prep: Demo team', cardToMarkdown(card).trim()]);
    assert.deepEqual(JSON.parse((after.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json).decisions, []);
    const tomb = JSON.parse((after.prepare("SELECT json FROM ui_tombstones WHERE card_id = 'grok-pods-demo'").get() as any).json);
    assert.deepEqual([tomb.reason, tomb.card.id], ['moved to the Notes tab', 'grok-pods-demo']);
    const notices = after.prepare("SELECT text FROM ui_notifications WHERE text LIKE '%Notes tab%'").all() as { text: string }[];
    assert.equal(notices.length, 1);
    assert.ok(notices[0].text.endsWith(NOTICE_TAIL));
  } finally { after.close(); }
  const again = run('grok-pods-demo');
  assert.match(again.stdout, /already moved/);
  const last = open(path);
  try { assert.equal((last.prepare("SELECT COUNT(*) AS n FROM ui_notifications WHERE text LIKE '%Notes tab%'").get() as { n: number }).n, 1); } finally { last.close(); }
});
