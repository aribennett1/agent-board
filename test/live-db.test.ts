import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { SLACK_PREFIX } from '../src/slack-draft.ts';

// ab refuses to write when AGENT_BOARD_DB is not the database the live server serves (exit 2, board untouched).
// The "server" is a tiny node:http stub; AB_NO_SERVER is not set. All data is synthetic.

const run = (dbPath: string, url: string, extra: Record<string, string | undefined>, ...args: string[]) =>
  new Promise<{ code: number; out: string; stderr: string }>((resolve) => {
    execFile(process.execPath, ['bin/ab.mjs', ...args], { env: abEnv({ AGENT_BOARD_DB: dbPath, AB_URL: url, AB_FILE: '', AB_NO_GH: '1', ...extra }), encoding: 'utf8' },
      (err: any, out, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(out), stderr: String(stderr) }));
  });

const serve = async (payload: unknown) => {
  const srv: Server = createServer((req, res) => {
    if (req.url?.startsWith('/__ab/board')) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(payload)); } else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as any).port}`;
  return { url, close: () => new Promise<void>((r) => srv.close(() => r())) };
};

const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-livedb-')), 'board.db');
  open(dbPath).close();
  return dbPath;
};
const seed = (dbPath: string, decisions: unknown[]) => {
  const db = open(dbPath);
  try { db.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ decisions, updated_at: '2026-11-01T00:00:00.000Z' }), '2026-11-01T00:00:00.000Z'); } finally { db.close(); }
};
const decisionCount = (dbPath: string) => {
  const db = open(dbPath);
  try { const r = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined; return r ? JSON.parse(r.json).decisions.length : 0; } finally { db.close(); }
};
const noticeCount = (dbPath: string) => {
  const db = open(dbPath);
  try { return (db.prepare('SELECT COUNT(*) AS n FROM ui_notifications').get() as { n: number }).n; } finally { db.close(); }
};

const OTHER = { id: 'live-first', created_at: '2026-10-01T00:00:00.000Z', question: 'Live card?', options: [] };
const MINE = { id: 'local-first', created_at: '2026-10-02T00:00:00.000Z', question: 'Local card?', options: [] };
const TEXT = SLACK_PREFIX + '\n\nThe review of [ROWS-5207](https://linear.app/rows/issue/ROWS-5207) is done.';
const slackFlags = [
  'slack-draft', '--bot', 'QA', '--id', 'qa-slack-livedb', '--channel-id', 'C01234567', '--channel', '#qa-reviews', '--text', TEXT,
  '--why', 'QA finished the review and wants to post the result in the thread.', '--group', 'ROWS-5207',
  '--card-ref', 'https://linear.app/rows/issue/ROWS-5207/checkout-images',
];
const SAY = ['say', '--bot', 'Planner', '--text', 'Merged the checkout image fix and the page now loads quickly again.'];

test('slack-draft refuses (exit 2) when the live server serves a different database', async () => {
  const db = fresh(); seed(db, [MINE]);
  const s = await serve({ decisions: [OTHER], updated_at: 'x' });
  try {
    const r = await run(db, s.url, {}, ...slackFlags);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /AGENT_BOARD_DB/);
    assert.ok(r.stderr.includes(db), r.stderr);
    assert.ok(r.stderr.includes(s.url), r.stderr);
    assert.doesNotMatch(r.stderr, /server running/);
    assert.equal(decisionCount(db), 1);
  } finally { await s.close(); }
});

test('an empty local board against a non-empty live board is a different database', async () => {
  const db = fresh();
  const s = await serve({ decisions: [OTHER], updated_at: 'x' });
  try {
    const r = await run(db, s.url, {}, ...SAY);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /AGENT_BOARD_DB/);
    assert.ok(r.stderr.includes(db), r.stderr);
    assert.equal(noticeCount(db), 0);
  } finally { await s.close(); }
});

test('say refuses on a different earliest decision and writes no notice', async () => {
  const db = fresh(); seed(db, [MINE]);
  const s = await serve({ decisions: [OTHER], updated_at: 'x' });
  try {
    const r = await run(db, s.url, {}, ...SAY);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /AGENT_BOARD_DB/);
    assert.equal(noticeCount(db), 0);
  } finally { await s.close(); }
});

test('say is allowed when the earliest decision matches, even if counts differ', async () => {
  const db = fresh(); seed(db, [MINE]);
  const s = await serve({ decisions: [MINE, { ...OTHER, id: 'later', created_at: '2026-10-05T00:00:00.000Z' }], updated_at: 'x' });
  try {
    const r = await run(db, s.url, {}, ...SAY);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(noticeCount(db), 1);
  } finally { await s.close(); }
});

test('an unreachable server does not trigger the wrong-database refusal', async () => {
  const db = fresh(); seed(db, [MINE]);
  const s = await serve({}); const url = s.url; await s.close();
  const r = await run(db, url, {}, ...SAY);
  assert.equal(r.code, 0, r.stderr);
});

test('AB_NO_SERVER=1 skips the check', async () => {
  const db = fresh(); seed(db, [MINE]);
  const s = await serve({ decisions: [OTHER], updated_at: 'x' });
  try {
    const r = await run(db, s.url, { AB_NO_SERVER: '1' }, ...SAY);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(noticeCount(db), 1);
  } finally { await s.close(); }
});
