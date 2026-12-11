import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { ghWrite, GhApiError } from '../src/gh.ts';
import { realGh } from '../src/review-auto-post.ts';
import { GH_NONCE_ENV, mayWrite, mintGhPostNonce } from '../src/gh-post-nonce.ts';

// The board's own posts keep working behind eric-skills' gh-guard shim, and a bot's own `gh` comment/review call is refused.
// Synthetic only: the "real gh" is a recording script; nothing reaches GitHub.
const SHIM_SRC = process.env.GH_GUARD_SRC ?? '/workspace/eric-skills/hooks/bin/gh-guard';
const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), 'gh-guard-'));
const nonces = join(root, 'nonces');
const log = join(root, 'gh.ndjson');
const saved = { PATH: process.env.PATH, nonce: process.env.AB_GH_NONCE_DIR, nonceVar: process.env[GH_NONCE_ENV] };

const FAKE_GH = `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: a, nonce_leaked: process.env.ERIC_GH_POST_NONCE ?? null }) + '\\n');
let input = '';
if (a.includes('--input')) input = fs.readFileSync(0, 'utf8');
if (input.includes('FAIL')) { process.stderr.write('gh: Bad gateway (HTTP 502)'); process.exit(1); }
if (a[0] === 'api' && a[1] === 'user') process.stdout.write('eric-login\\n');
else if (a.includes('--slurp')) process.stdout.write('[[]]');
else if (a.includes('POST')) process.stdout.write(JSON.stringify({ id: 9001, html_url: 'https://github.example.test/c/9001', user: { login: 'eric-login' }, body: JSON.parse(input || '{}').body }));
else process.stdout.write('{}');
`;

before(() => {
  mkdirSync(join(root, 'real'));
  mkdirSync(join(root, 'shim'));
  writeFileSync(join(root, 'real', 'gh'), FAKE_GH);
  chmodSync(join(root, 'real', 'gh'), 0o755);
  writeFileSync(join(root, 'shim', 'gh'), readFileSync(SHIM_SRC, 'utf8').replace('Path("/workspace/agent-board-data/gh-post-nonce")', `Path(${JSON.stringify(nonces)})`).replace('Path("/workspace/agent-board-data/gh-guard-refusals.ndjson")', `Path(${JSON.stringify(join(root, 'refusals.ndjson'))})`));
  chmodSync(join(root, 'shim', 'gh'), 0o755);
  process.env.PATH = `${join(root, 'shim')}:${join(root, 'real')}:${saved.PATH}`;
  process.env.AB_GH_NONCE_DIR = nonces;
  delete process.env[GH_NONCE_ENV];
});
after(() => {
  process.env.PATH = saved.PATH;
  if (saved.nonce === undefined) delete process.env.AB_GH_NONCE_DIR; else process.env.AB_GH_NONCE_DIR = saved.nonce;
  rmSync(root, { recursive: true, force: true });
});
const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; nonce_leaked: string | null }) : []);
const reset = () => rmSync(log, { force: true });
const leftovers = () => (existsSync(nonces) ? readdirSync(nonces) : []);

test('the board posts a top-level comment and a thread reply through the shim; no nonce is left or leaked', async () => {
  reset();
  for (const to of ['repos/ROWSHR/rows-backend/issues/12/comments', 'repos/ROWSHR/rows-backend/pulls/12/comments/5/replies', 'repos/ROWSHR/rows-backend/pulls/12/comments']) {
    const out = JSON.parse(await realGh(['api', '--method', 'POST', to, '--input', '-'], JSON.stringify({ body: 'Eric approved this exact text.' })));
    assert.equal(out.body, 'Eric approved this exact text.');
  }
  const c = calls();
  assert.equal(c.length, 3, 'all three reached the real gh');
  assert.ok(c.every((x) => x.nonce_leaked === null), 'the nonce variable is stripped before the real gh runs');
  assert.deepEqual(leftovers(), []);
});

test("a bot's own gh comment, review and API post are refused, and the real gh never runs", async () => {
  reset();
  const attempts: string[][] = [
    ['pr', 'comment', '12', '--body', 'x'],
    ['pr', 'review', '12', '--approve'],
    ['issue', 'comment', '5', '-b', 'x'],
    ['api', '-f', 'body=x', 'repos/ROWSHR/rows-backend/issues/12/comments'],
    ['api', '--method', 'PATCH', 'repos/ROWSHR/rows-backend/pulls/comments/77', '-f', 'body=x'],
    ['api', '--method', 'POST', 'repos/ROWSHR/rows-backend/pulls/12/reviews', '-f', 'event=COMMENT'],
  ];
  for (const a of attempts) await assert.rejects(run('gh', a), (e: any) => e.code === 1 && /gh-guard: refused/.test(e.stderr), a.join(' '));
  assert.deepEqual(calls(), []);
});

test('setting the nonce variable alone, or reusing a spent nonce, does not get a bot through', async () => {
  reset();
  const args = ['pr', 'comment', '12', '--body', 'x'];
  await assert.rejects(run('gh', args, { env: { ...process.env, [GH_NONCE_ENV]: 'a'.repeat(32) } }), /gh-guard: refused/);
  const n = mintGhPostNonce(args, 'test');
  await run('gh', args, { env: { ...process.env, [GH_NONCE_ENV]: n.id } });
  assert.equal(calls().length, 1);
  await assert.rejects(run('gh', args, { env: { ...process.env, [GH_NONCE_ENV]: n.id } }), /gh-guard: refused/);
  assert.equal(calls().length, 1);
});

test('reads and non-comment writes need no nonce and are untouched', async () => {
  reset();
  await run('gh', ['pr', 'view', '12', '--json', 'comments,reviews']);
  await run('gh', ['api', '--paginate', '--slurp', 'repos/ROWSHR/rows-backend/pulls/12/comments?per_page=100']);
  await run('gh', ['pr', 'ready', '12']);
  assert.equal(calls().length, 3);
  assert.equal(mayWrite(['api', 'user']), false);
  assert.equal(mayWrite(['api', 'user'], '{}'), true);
  assert.equal(mayWrite(['api', '--method', 'POST', 'x']), true);
  assert.deepEqual(leftovers(), []);
});

test('a failed board post surfaces as GhApiError and still leaves no nonce behind', async () => {
  reset();
  await assert.rejects(ghWrite(['api', '--method', 'POST', 'repos/ROWSHR/rows-backend/issues/12/comments', '--input', '-'], 'test', 'api write', '{"body":"FAIL"}'), (e: any) => e instanceof GhApiError && e.status === 502);
  assert.equal(calls().length, 1, 'passed the shim (it carried a nonce) and ran the real gh');
  assert.deepEqual(leftovers(), []);
});

test('the board github_post path (Eric taps Post) posts through the shim with its default gh', async () => {
  reset();
  const dir = mkdtempSync(join(tmpdir(), 'gh-guard-board-'));
  const dbPath = join(dir, 'board.db');
  const db = open(dbPath);
  const card = {
    id: 'qa-1917-status-comment', title: 'Status comment on #1917', raised_by: 'QA', group: 'pr:rows-backend/1917', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1917',
    question: 'Post this on #1917?', what_happens_after: 'The board posts it.', created_at: '2026-11-26T10:00:00.000Z',
    options: [{ id: 'post', label: 'Post as written', post_text: 'The status comment was written for the old flow.' }, { id: 'skip', label: "Don't post" }],
  };
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ updated_at: 'x', asks: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, decisions: [card] }));
  const clock = { now: () => new Date() };
  const app = createApp(db, clock, { ui: { dbPath, webhook: { url: 'https://hooks.example.test/qa', auth: 'Bearer test' }, fetchImpl: async () => ({ ok: true, status: 200 }), githubSend: { quickRetry: false } } });
  const text = 'Eric rewrote this: please keep the status comment.';
  const r = await app.request('/__ab/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'decision.answered', decision_id: card.id, answered_at: new Date().toISOString(), answer: 'send', answer_label: 'Post to GitHub', action: 'send', text }) });
  assert.equal(r.status, 200);
  const stored = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json).decisions[0];
  assert.equal(stored.posted?.via, 'board', JSON.stringify(stored.send_error ?? stored.post_hold ?? null));
  assert.equal(stored.posted.text, text);
  const posts = calls().filter((c) => c.args.includes('POST'));
  assert.equal(posts.length, 1);
  assert.ok(posts[0].args.includes('repos/ROWSHR/rows-backend/issues/1917/comments'));
  assert.equal(posts[0].nonce_leaked, null);
  assert.deepEqual(leftovers(), []);
});
