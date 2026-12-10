import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPushCard, type Exec } from '../src/push-card.ts';
import { abEnv } from './helpers.ts';

// ab push-card: hooks/bin/ci, then ab stamp, then ab build push --raise, stopping at the first failure. A fake ci script and a throwaway git repo and board only.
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

test('push-card: build, then ci (no skip variables, run in the worktree), then stamp, then the raise: one card for exactly that commit', () => {
  const s = setup();
  const r = s.pushCard(PROSE, '--base', 'origin/main');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.ok, out.sha, out.group, out.steps], [true, s.head(), '#9001', ['build', 'ci', 'stamp', 'raise']]);
  assert.match(r.stderr, /POSTED/);
  assert.match(s.ciLog(), new RegExp(`ci ran in .*wt args: --base origin/main`));
  assert.equal(readFileSync(join(s.d, 'skips.log'), 'utf8').trim(), '0', 'PRE_PUSH_SKIP_* never reaches ci');
  const b = s.board();
  assert.equal(b.stamps['#9001'], s.head());
  const [card] = b.decisions;
  assert.equal(card.sha, s.head());
  assert.equal(card.group, '#9001');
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

test('push-card: bad prose is found before the checks run, a dirty worktree and a missing PR are refused up front', () => {
  let s = setup();
  let r = s.pushCard(JSON.stringify({ title: 'Push the widget sizing fix' }));
  assert.equal(r.status, 2, r.stderr);
  assert.equal(JSON.parse(r.stdout).step, 'build');
  assert.equal(s.ciLog(), '', 'ci never ran');
  s = setup();
  writeFileSync(join(s.wt, 'a.txt'), 'x');
  execFileSync('git', ['-C', s.wt, 'add', 'a.txt']);
  r = s.pushCard();
  assert.equal(JSON.parse(r.stdout).error.code, 'push_card_dirty');
  assert.equal(JSON.parse(r.stdout).step, 'worktree');
  assert.equal(s.ciLog(), '');
  r = s.ab(PROSE, 'push-card', '--bot', 'Engineer', '--worktree', s.wt);
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stdout).step, 'usage');
});

test('an unstamped push card (build push --raise, or raise by hand) is refused and both the message and the hint point at ab push-card', () => {
  const s = setup();
  const r = s.ab(PROSE, 'build', 'push', '--bot', 'Engineer', '--pr', '9001', '--sha', SHA, '--raise');
  assert.equal(r.status, 2, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.error.code, 'unstamped_commit');
  assert.match(out.error.message, /Use ab push-card --bot <name> --pr N --worktree <path> < prose\.json/);
  assert.match(out.error.hint, /^Run ab push-card .*do not stamp by hand/);
});

// ---- the order and the stop-at-first-failure, with a fake exec (no process, no git) ----
function fakeExec(fail: Record<string, number> = {}) {
  const calls: string[] = [];
  const exec: Exec = (cmd, args) => {
    const key = cmd === 'git' ? `git ${args[2]}` : cmd === 'ci' ? 'ci' : args[0] === 'build' ? (args.includes('--raise') ? 'raise' : 'build') : args[0];
    calls.push(key);
    const status = fail[key] ?? 0;
    if (key === 'git rev-parse') return { status, stdout: `${SHA}\n`, stderr: '' };
    if (status) return { status, stdout: JSON.stringify({ ok: false, errors: [{ code: 'x', message: `${key} failed` }] }), stderr: `${key} failed` };
    return { status, stdout: key === 'raise' ? '{"ok":true}' : '', stderr: key === 'raise' ? 'POSTED card x\n' : '' };
  };
  return { exec, calls };
}
const opts = { bot: 'Engineer', pr: 9001, worktree: '/w', prose: PROSE };
const cfg = { ab: ['ab'], ci: 'ci' };

test('runPushCard runs git, build, ci, stamp, raise in that order and stops at the first failure', () => {
  let f = fakeExec();
  const ok = runPushCard(opts, f.exec, cfg);
  assert.equal(ok.ok, true);
  assert.deepEqual(f.calls, ['git rev-parse', 'git status', 'build', 'ci', 'stamp', 'raise']);
  for (const [step, status, ran] of [['build', 2, ['git rev-parse', 'git status', 'build']], ['ci', 1, ['git rev-parse', 'git status', 'build', 'ci']], ['stamp', 5, ['git rev-parse', 'git status', 'build', 'ci', 'stamp']], ['raise', 4, ['git rev-parse', 'git status', 'build', 'ci', 'stamp', 'raise']]] as const) {
    f = fakeExec({ [step]: status });
    const r = runPushCard(opts, f.exec, cfg);
    assert.equal(r.ok, false, step);
    if (!r.ok) assert.equal(r.step, step);
    assert.deepEqual(f.calls, ran, step);
  }
  f = fakeExec({ raise: 4 });
  const r = runPushCard(opts, f.exec, cfg);
  assert.equal(!r.ok && r.exit, 4, "the raise's own exit code is passed through");
  assert.equal(!r.ok && r.errors[0].message, 'raise failed', "the raise's own structured error is passed through");
});
