import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as lw from '../src/live-work.ts';

// The held-pushes loop asks for every branch's unpushed count every 15s. The answer is reused while git's refs are unchanged
// (no git process on a hit), and a commit, a push or a new worktree is seen on the very next ask.
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

test('unpushed and worktrees: cached while refs are unchanged, fresh after a commit, a push or a new worktree', () => {
  const root = mkdtempSync(join(tmpdir(), 'lw-git-'));
  const repo = join(root, 'repo'), wt = join(root, 'wt-feat');
  g(root, 'init', '-q', repo);
  for (const [k, v] of [['user.email', 't@e.st'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) g(repo, 'config', k, v);
  writeFileSync(join(repo, 'a.txt'), '1'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'one');
  g(repo, 'update-ref', 'refs/remotes/origin/feat', 'HEAD'); // what a push leaves behind locally (no network, no push in tests)
  g(repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'origin/feat');
  const prev = process.env.ROWS_BACKEND_DIR;
  process.env.ROWS_BACKEND_DIR = repo;
  try {
    lw.clearLiveWorkCache();
    let now = Date.now();
    const env = () => lw.defaultEnv(new Date(now));
    assert.equal(env().worktrees().get('feat'), wt);
    assert.equal(env().unpushed(wt, 'feat'), 0);
    const calls = lw.gitCalls;
    now += 60_000; // four 15s passes later, nothing changed: no git at all
    assert.equal(env().worktrees().get('feat'), wt);
    assert.equal(env().unpushed(wt, 'feat'), 0);
    assert.equal(lw.gitCalls, calls);

    writeFileSync(join(wt, 'b.txt'), '2'); g(wt, 'add', '.'); g(wt, 'commit', '-qm', 'two');
    assert.equal(env().unpushed(wt, 'feat'), 1, 'a commit is seen at once');
    g(wt, 'update-ref', 'refs/remotes/origin/feat', 'HEAD'); // pushed: origin/feat moved to HEAD
    assert.equal(env().unpushed(wt, 'feat'), 0, 'a push is seen at once');

    const wt2 = join(root, 'wt-other');
    g(repo, 'worktree', 'add', '-q', '-b', 'other', wt2, 'origin/feat');
    assert.equal(env().worktrees().get('other'), wt2, 'a new worktree is seen at once');

    const settled = lw.gitCalls;
    now += lw.GIT_STABLE_MS + 1; // the cap: asked again after ten minutes even when nothing moved
    env().unpushed(wt, 'feat');
    assert.ok(lw.gitCalls > settled);
  } finally {
    if (prev === undefined) delete process.env.ROWS_BACKEND_DIR; else process.env.ROWS_BACKEND_DIR = prev;
  }
});
