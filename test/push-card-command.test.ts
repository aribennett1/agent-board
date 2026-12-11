import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPushCard, type Exec } from '../src/push-card.ts';
import { abEnv } from './helpers.ts';

// ab push-card / ready-push: hooks/bin/ci, then ab stamp, then ab auth check, stopping at the first failure. No card is ever raised.
// A fake ci script and a throwaway git repo and board only.
const PROSE = JSON.stringify({ title: 'Push the widget sizing fix', context: 'The demo widget is too large on small screens because it never shrinks below its default width.' });
const SHA = 'a'.repeat(40);

function setup(ciExit = 0) {
  const d = mkdtempSync(join(tmpdir(), 'push-card-'));
  const wt = join(d, 'wt');
  execFileSync('git', ['init', '-q', '-b', 'ericb/widget', wt]);
  execFileSync('git', ['-C', wt, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'fix']);
  const ci = join(d, 'ci');
  writeFileSync(ci, `#!/usr/bin/env bash\necho "ci ran in $PWD args: $*" >> "${d}/ci.log"\nenv | grep -c '^PRE_PUSH_SKIP' >> "${d}/skips.log"\nexit ${ciExit}\n`);
  chmodSync(ci, 0o755);
  const db = join(d, 'board.db');
  open(db).close();
  const env = { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_NO_FORWARD: '1', AB_FILE: '', ERIC_CI: ci, PRE_PUSH_SKIP_RUNTIME: '1', PRE_PUSH_SKIP_TESTS: '1' };
  const ab = (input: string | undefined, ...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8', input });
  const board = () => { const r = open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined; return r ? JSON.parse(r.json) : { decisions: [], stamps: {} }; };
  const head = () => execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const pushCard = (input = PROSE, ...more: string[]) => ab(input, 'push-card', '--bot', 'Engineer', '--pr', '9001', '--worktree', wt, ...more);
  return { d, wt, ab, board, head, pushCard, ciLog: () => (existsSync(join(d, 'ci.log')) ? readFileSync(join(d, 'ci.log'), 'utf8') : '') };
}

const grant = (s: ReturnType<typeof setup>) => s.ab(undefined, 'auth', 'grant', '--bot', 'Grok Bot', '--source', 'eric-words-test', '--quote', 'Fix the widget and ship it', '--said-at', '2026-01-02T00:00:00.000Z', '--scope', 'Widget sizing fix on #9001', '--repo', 'ROWSHR/rows-backend', '--pr', '9001');

test('push-card: ci (no skip variables, run in the worktree), then stamp, then the authorization: no card, and the commands that finish the push', () => {
  const s = setup();
  assert.equal(grant(s).status, 0);
  const r = s.pushCard(PROSE, '--base', 'origin/main');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.ok, out.sha, out.group, out.steps], [true, s.head(), '#9001', ['ci', 'stamp', 'auth']]);
  assert.match(out.authorization.id, /^auth-[0-9a-f]{12}$/);
  assert.match(out.next[0], new RegExp(`write-approval .*--authorization ${out.authorization.id}`));
  assert.match(s.ciLog(), new RegExp(`ci ran in .*wt args: --base origin/main`));
  assert.equal(readFileSync(join(s.d, 'skips.log'), 'utf8').trim(), '0', 'PRE_PUSH_SKIP_* never reaches ci');
  const b = s.board();
  assert.equal(b.stamps['#9001'], s.head());
  assert.deepEqual(b.decisions ?? [], [], 'no push card');
});

test('push-card with no approved plan or decision stops at auth (exit 3, no_authorization) after the checks; still no card', () => {
  const s = setup();
  const r = s.pushCard();
  assert.equal(r.status, 3, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.ok, out.step, out.error.code], [false, 'auth', 'no_authorization']);
  assert.deepEqual(s.board().decisions ?? [], []);
});

test('push-card: a failing ci stops there: structured error, nothing stamped, nothing raised', () => {
  const s = setup(1);
  const r = s.pushCard();
  assert.equal(r.status, 2);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.ok, out.step, out.error.code, out.error.field], [false, 'ci', 'push_card_ci_failed', 'ci']);
  assert.match(out.error.hint, /never skipped/);
  assert.equal(s.board().stamps?.['#9001'], undefined);
  assert.deepEqual(s.board().decisions ?? [], []);
});

test('push-card: a dirty worktree and a missing PR are refused up front', () => {
  const s = setup();
  writeFileSync(join(s.wt, 'a.txt'), 'x');
  execFileSync('git', ['-C', s.wt, 'add', 'a.txt']);
  let r = s.pushCard();
  assert.equal(JSON.parse(r.stdout).error.code, 'push_card_dirty');
  assert.equal(JSON.parse(r.stdout).step, 'worktree');
  assert.equal(s.ciLog(), '');
  r = s.ab(PROSE, 'push-card', '--bot', 'Engineer', '--worktree', s.wt);
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stdout).step, 'usage');
});

test('a routine push card (build push, or raise by hand with only Push / Hold) is refused as push_card_retired', () => {
  const s = setup();
  const r = s.ab(PROSE, 'build', 'push', '--bot', 'Engineer', '--pr', '9001', '--sha', SHA, '--raise');
  assert.notEqual(r.status, 0);
  assert.equal(JSON.parse(r.stdout).error.code, 'push_card_retired');
  assert.match(JSON.parse(r.stdout).error.hint, /authoriz|decision card/i);
});

// ---- the order and the stop-at-first-failure, with a fake exec (no process, no git) ----
function fakeExec(fail: Record<string, number> = {}) {
  const calls: string[] = [];
  const exec: Exec = (cmd, args) => {
    const key = cmd === 'git' ? `git ${args[2]}` : cmd === 'ci' ? 'ci' : args[0];
    calls.push(key);
    const status = fail[key] ?? 0;
    if (key === 'git rev-parse') return { status, stdout: `${SHA}\n`, stderr: '' };
    if (status) return { status, stdout: JSON.stringify({ ok: false, hint: `${key} failed` }), stderr: `${key} failed` };
    return { status, stdout: key === 'auth' ? JSON.stringify({ ok: true, authorization: { id: 'auth-0123456789ab', scope: 's', source_kind: 'decision', source_id: 'd' } }) : '', stderr: '' };
  };
  return { exec, calls };
}
const opts = { bot: 'Engineer', pr: 9001, worktree: '/w' };
const cfg = { ab: ['ab'], ci: 'ci' };

test('runPushCard runs git, ci, stamp, auth in that order and stops at the first failure', () => {
  let f = fakeExec();
  const ok = runPushCard(opts, f.exec, cfg);
  assert.equal(ok.ok, true);
  assert.deepEqual(f.calls, ['git rev-parse', 'git status', 'ci', 'stamp', 'auth']);
  for (const [step, status, ran] of [['ci', 1, ['git rev-parse', 'git status', 'ci']], ['stamp', 5, ['git rev-parse', 'git status', 'ci', 'stamp']], ['auth', 3, ['git rev-parse', 'git status', 'ci', 'stamp', 'auth']]] as const) {
    f = fakeExec({ [step]: status });
    const r = runPushCard(opts, f.exec, cfg);
    assert.equal(r.ok, false, step);
    if (!r.ok) assert.equal(r.step, step);
    assert.deepEqual(f.calls, ran, step);
  }
});
