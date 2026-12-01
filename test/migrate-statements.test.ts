import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

// scripts/migrate-statements-to-notices.mjs against a temp DB only.

const run = (dbPath: string, ...args: string[]) =>
  execFileSync(process.execPath, ['scripts/migrate-statements-to-notices.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath }, encoding: 'utf8' });
const PR = 'https://github.com/ROWSHR/rows-backend/pull/2014';
const st = (id: string, bot: string, text: string, at: string, extra: object = {}) => ({ id, kind: 'statement', title: 'x', text, raised_by: bot, created_at: at, updated_at: at, ...extra });
const seed = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-mig-')), 'board.db');
  const db = open(dbPath);
  const real = { id: 'qa-real', title: 'Q', context: 'c', question: 'Q?', options: [], created_at: '2026-11-20T00:00:00Z' };
  const doc = { decisions: [
    st('qa-say-1', 'QA', 'Merged the fix today. More detail follows here.', '2026-11-26T10:00:00.000Z', { ref: PR }),
    st('planner-say-2', 'Planner', 'Plan is written and linked for review.', '2026-11-26T11:00:00.000Z', { answer: { text: 'ok' } }),
    real,
  ], asks: [], keep: 'me' };
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x')").run(JSON.stringify(doc));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('project', '{}', 'x')").run();
  db.close();
  return dbPath;
};
const state = (dbPath: string) => {
  const db = open(dbPath);
  try {
    return {
      doc: JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json),
      project: db.prepare("SELECT 1 FROM ui_doc WHERE key = 'project'").get(),
      notices: db.prepare('SELECT bot, text, link, title, created_at, cleared_at FROM ui_notifications ORDER BY created_at').all() as any[],
    };
  } finally { db.close(); }
};

test('dry run prints the plan and changes nothing', () => {
  const p = seed();
  const out = run(p, '--dry-run');
  assert.match(out, /\[dry run\].*qa-say-1/);
  assert.match(out, /would migrate 2/);
  const s = state(p);
  assert.equal(s.doc.decisions.length, 3);
  assert.deepEqual(s.notices, []);
});

test('migrates statements to notices, keeps everything else, and is idempotent', () => {
  const p = seed();
  run(p);
  const s = state(p);
  assert.deepEqual(s.doc.decisions.map((d: any) => d.id), ['qa-real']);
  assert.equal(s.doc.keep, 'me');
  assert.ok(s.project, 'other doc rows survive');
  assert.equal(s.notices.length, 2);
  const [a, b] = s.notices;
  assert.deepEqual([a.bot, a.link, a.title, a.created_at, a.cleared_at], ['QA', PR, 'Merged the fix today.', '2026-11-26T10:00:00.000Z', null]);
  assert.equal(a.text, 'Merged the fix today. More detail follows here.');
  assert.equal(b.bot, 'Planner');
  assert.ok(b.cleared_at, 'an already-answered statement carries over as dismissed');
  assert.match(run(p), /nothing to do/);
  assert.equal(state(p).notices.length, 2);
});

test('a notice already present (a crash after insert) is not duplicated', () => {
  const p = seed();
  const db = open(p);
  db.prepare('INSERT INTO ui_notifications (bot, text, title, created_at) VALUES (?, ?, ?, ?)').run('QA', 'Merged the fix today. More detail follows here.', 'Merged the fix today.', '2026-11-26T10:00:00.000Z');
  db.close();
  run(p);
  const s = state(p);
  assert.equal(s.notices.length, 2);
  assert.deepEqual(s.doc.decisions.map((d: any) => d.id), ['qa-real']);
});

test('requires AGENT_BOARD_DB', () => {
  assert.throws(() => execFileSync(process.execPath, ['scripts/migrate-statements-to-notices.mjs'], { env: { ...abEnv(), AGENT_BOARD_DB: '' }, stdio: 'pipe' }));
});
