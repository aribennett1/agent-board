import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addTask } from '../src/board.ts';
import { DEFAULT_CHECKS, devMerge, stackOrder, type Check } from '../src/dev-merge.ts';
import { env } from './helpers.ts';

// Fixture commits/merges need an identity; never touch the user's git config.
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
function commit(cwd: string, file: string, body: string) {
  writeFileSync(join(cwd, file), body);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', `${file}`);
}

/**
 * Local-only fixture: a work repo with dev + feature branches, cloned --bare as "origin"
 * (the git guard refuses raw push), then cloned again as the checkout under test.
 */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dev-merge-test-'));
  dirs.push(dir);
  const work = join(dir, 'work');
  git(dir, 'init', '-q', '-b', 'dev', work);
  commit(work, 'shared.txt', 'base\n');
  const branch = (name: string, file: string, body: string, from = 'dev') => {
    git(work, 'checkout', '-q', '-b', name, from);
    commit(work, file, body);
    git(work, 'checkout', '-q', 'dev');
  };
  branch('clean', 'feature.txt', 'feature\n');
  branch('conflict', 'shared.txt', 'branch side\n');
  branch('lint-bad', 'lint-bad', 'x\n');
  branch('test-bad', 'test-bad', 'x\n');
  // Stacks: dev <- stack-a <- stack-b <- stack-c, and dev <- cstack-a (conflicts with dev) <- cstack-b
  branch('stack-a', 'a.txt', 'a\n');
  branch('stack-b', 'b.txt', 'b\n', 'stack-a');
  branch('stack-c', 'c.txt', 'c\n', 'stack-b');
  branch('cstack-a', 'shared.txt', 'cstack side\n');
  branch('cstack-b', 'cb.txt', 'cb\n', 'cstack-a');
  commit(work, 'shared.txt', 'dev side\n'); // dev moves on
  branch('current', 'current.txt', 'already has dev\n');
  git(dir, 'clone', '-q', '--bare', work, join(dir, 'origin.git'));
  const repo = join(dir, 'repo');
  git(dir, 'clone', '-q', join(dir, 'origin.git'), repo);

  // Fake agent-board-hooks bin dir: ci and push only log "<name> <cwd> <args>", pushing nowhere.
  const log = join(dir, 'hooks.log');
  const hooksDir = join(dir, 'hooks');
  const script = (file: string, body: string) => (writeFileSync(file, `#!/bin/sh\n${body}\n`), chmodSync(file, 0o755));
  const makeHooks = () => {
    mkdirSync(hooksDir, { recursive: true });
    for (const name of ['ci', 'push']) script(join(hooksDir, name), `echo "${name} $(pwd -P) $*" >> '${log}'`);
  };
  makeHooks();
  const installCmd = join(dir, 'fake-install');
  script(installCmd, `echo "install $(pwd -P)" >> '${log}'\nmkdir -p '${hooksDir}'\nfor n in ci push; do printf '#!/bin/sh\\necho "%s $(pwd -P) $*" >> "${log}"\\n' $n > '${hooksDir}'/$n; chmod +x '${hooksDir}'/$n; done`);

  const ran = join(dir, 'ran.txt');
  const checks: Check[] = [
    { name: 'pint', cmd: `echo pint >> '${ran}'; test ! -f lint-bad || { echo 'pint: style errors'; exit 1; }` },
    { name: 'tests', cmd: `echo tests >> '${ran}'; test ! -f test-bad || sh -c 'echo boom; exit 1'` },
  ];
  const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n') : []);
  const e = env();
  return {
    ...e, repo,
    dir, hooksDir, makeHooks,
    log: () => read(log),
    /** branches the fake push was called for (cwd basename = worktree name) */
    pushed: () => read(log).filter((l) => l.startsWith('push ')).map((l) => l.split(' ')[1].split('/').at(-1)!),
    ran: () => read(ran),
    merge: (branches: string[], extra: { bases?: Record<string, string>; pushCmd?: string; stampCmd?: string; hookVersion?: (root: string) => string | null; skillsHookRoot?: string; sdmLog?: string; installCmd?: string } = {}) =>
      devMerge(e.db, { ...e.run, branches, repo, worktreeRoot: join(dir, 'wt'), checks, hooksDir, installCmd, base: 'dev', ...extra }),
    notes: () => e.db.prepare(`SELECT author, kind, body FROM notes WHERE task_id = 'dev-merge' AND kind = 'info' ORDER BY id`).all() as { author: string; body: string }[],
  };
}

test('clean merge → checks run → fake push called with the branch → pushed', () => {
  const f = fixture();
  const { results, wake } = f.merge(['clean']);
  assert.equal(results[0].status, 'pushed');
  assert.deepEqual(f.ran(), ['pint', 'tests']);
  assert.deepEqual(f.pushed(), ['clean']);
  assert.equal(git(f.repo, 'rev-parse', 'clean'), results[0].sha);
  assert.equal(git(f.repo, 'merge-base', '--is-ancestor', 'origin/dev', 'clean'), '');
  assert.equal(results[0].worktree, undefined); // temp worktree removed
  assert.equal(wake, null);
  assert.equal(f.sent.length, 0);
});

test('conflict → merge aborted, branch tip unchanged, no push, recorded with files', () => {
  const f = fixture();
  const tip = git(f.repo, 'rev-parse', 'origin/conflict');
  const { results } = f.merge(['conflict']);
  assert.equal(results[0].status, 'conflict');
  assert.deepEqual(results[0].files, ['shared.txt']);
  assert.equal(git(f.repo, 'rev-parse', 'conflict'), tip);
  // plain `worktree remove` refuses a mid-merge tree, so a removed worktree proves the abort
  assert.equal(results[0].worktree, undefined);
  assert.ok(!existsSync(join(f.repo, '.git', 'worktrees', 'conflict')));
  assert.deepEqual(f.pushed(), []);
  assert.deepEqual(f.ran(), []);
  assert.match(f.notes()[0].body, /^conflict: conflict merging origin\/dev.*\nfiles: shared\.txt/s);
});

test('failing lint and failing tests → no push, recorded with the check name, merge undone locally', () => {
  const f = fixture();
  const tips = ['lint-bad', 'test-bad'].map((b) => git(f.repo, 'rev-parse', `origin/${b}`));
  const { results } = f.merge(['lint-bad', 'test-bad']);
  assert.deepEqual(results.map((r) => [r.status, r.check]), [['check_failed', 'pint'], ['check_failed', 'tests']]);
  assert.match(results[0].output!, /pint: style errors/);
  assert.match(results[1].output!, /boom/);
  assert.deepEqual(f.ran(), ['pint', 'pint', 'tests']); // first failure stops the checks
  assert.deepEqual(f.pushed(), []);
  assert.deepEqual(['lint-bad', 'test-bad'].map((b) => git(f.repo, 'rev-parse', b)), tips);
  const notes = f.notes();
  assert.equal(notes.length, 2);
  assert.match(notes[0].body, /^lint-bad: check pint failed/);
  assert.match(notes[1].body, /^test-bad: check tests failed/);
});

test('dev already merged → up_to_date, no checks, no push, no wake', () => {
  const f = fixture();
  const { results, wake } = f.merge(['current']);
  assert.equal(results[0].status, 'up_to_date');
  assert.deepEqual(f.ran(), []);
  assert.deepEqual(f.pushed(), []);
  assert.equal(wake, null);
});

test('mixed run → one note per problem, exactly one engineer wake; a rerun is absorbed', () => {
  const f = fixture();
  git(f.repo, 'branch', 'clean', 'origin/clean'); // existing local branch path: ff-only, no -b
  const { results, wake } = f.merge(['clean', 'conflict', 'lint-bad', 'test-bad', 'current', 'bad;name']);
  assert.deepEqual(results.map((r) => r.status), ['pushed', 'conflict', 'check_failed', 'check_failed', 'up_to_date', 'error']);
  assert.deepEqual(f.pushed(), ['clean']);
  assert.equal(f.notes().length, 4);
  assert.ok(f.notes().every((n) => n.author === 'script'));
  assert.equal(f.sent.length, 1);
  assert.deepEqual([wake?.bot, wake?.reason, wake?.task_id], ['engineer', 'dev_merge', 'dev-merge']);
  assert.equal(f.task('dev-merge').state, 'building');
  assert.deepEqual(f.settle(), []); // the notes' events never cause a second wake

  // engineer hasn't finished yet → the next run's problems join the open wake
  const again = f.merge(['conflict']);
  assert.equal(again.wake, null);
  assert.equal(f.sent.length, 1);
  assert.equal(f.notes().length, 5);
});

test('push failure → push_failed, recorded and woken', () => {
  const f = fixture();
  const { results, wake } = f.merge(['clean'], { pushCmd: 'false' });
  assert.equal(results[0].status, 'push_failed');
  assert.equal(git(f.repo, 'rev-parse', 'clean'), git(f.repo, 'rev-parse', 'origin/clean'));
  assert.equal(wake?.bot, 'engineer');
});

test('all-clean run → zero wakes, no notes', () => {
  const f = fixture();
  addTask(f.db, { id: 'dev-merge', title: 't', state: 'done' }, f.clock);
  const { results } = f.merge(['clean', 'current']);
  assert.deepEqual(results.map((r) => r.status), ['pushed', 'up_to_date']);
  assert.equal(f.sent.length, 0);
  assert.equal(f.wakes().length, 0);
  assert.equal(f.notes().length, 0);
});

test('default push flow: install skipped when push exists, ci stamp then push --scheduled-dev-merge -u origin HEAD in the worktree', () => {
  const f = fixture();
  const { results } = f.merge(['clean']);
  assert.equal(results[0].status, 'pushed');
  const wt = join(realpathSync(f.dir), 'wt', 'clean');
  assert.deepEqual(f.log(), [`ci ${wt} `, `push ${wt} --scheduled-dev-merge -u origin HEAD`]);
});

test('default push flow: missing hooks → install runs first, then ci, then push', () => {
  const f = fixture();
  rmSync(f.hooksDir, { recursive: true });
  const { results } = f.merge(['clean']);
  assert.equal(results[0].status, 'pushed');
  const wt = join(realpathSync(f.dir), 'wt', 'clean');
  assert.deepEqual(f.log(), [`install ${wt}`, `ci ${wt} `, `push ${wt} --scheduled-dev-merge -u origin HEAD`]);
});

test('hooks install failure → push_failed, no ci, no push', () => {
  const f = fixture();
  rmSync(f.hooksDir, { recursive: true });
  const { results } = devMerge(f.db, { ...f.run, branches: ['clean'], repo: f.repo, base: 'dev', worktreeRoot: join(f.dir, 'wt'), checks: [], hooksDir: f.hooksDir, installCmd: 'echo nope; false' });
  assert.equal(results[0].status, 'push_failed');
  assert.match(results[0].output!, /hooks install failed\nnope/);
  assert.deepEqual(f.log(), []);
});

test('ci stamp fails → check_failed ci-stamp, no push, merge undone', () => {
  const f = fixture();
  const { results } = f.merge(['clean'], { stampCmd: 'echo dirty tree; false' });
  assert.deepEqual([results[0].status, results[0].check], ['check_failed', 'ci-stamp']);
  assert.match(results[0].output!, /dirty tree/);
  assert.deepEqual(f.pushed(), []);
  assert.equal(git(f.repo, 'rev-parse', 'clean'), git(f.repo, 'rev-parse', 'origin/clean'));
});

test('default checks are generic: install, lint, tests', () => {
  assert.deepEqual(DEFAULT_CHECKS[0], { name: 'install', cmd: 'npm ci' });
  assert.deepEqual(DEFAULT_CHECKS.map((c) => c.name), ['install', 'lint', 'tests']);
});

test('missing hooks and no install command → push_failed with a clear message, nothing pushed', () => {
  const f = fixture();
  const { results } = devMerge(f.db, { ...f.run, branches: ['clean'], repo: f.repo, base: 'dev', worktreeRoot: join(f.dir, 'wt'), checks: [], hooksDir: join(f.dir, 'no-hooks') });
  assert.equal(results[0].status, 'push_failed');
  assert.match(results[0].output!, /no install command/);
});

test('an unsafe base branch name is rejected before anything runs', () => {
  const f = fixture();
  assert.throws(() => devMerge(f.db, { ...f.run, branches: ['clean'], repo: f.repo, base: '--evil', checks: [] }), /invalid base branch/);
});

test('local branch with a commit not on origin → local_commits, nothing run, tip unchanged, one wake', () => {
  const f = fixture();
  git(f.repo, 'branch', 'clean', 'origin/clean');
  git(f.repo, 'checkout', '-q', 'clean');
  commit(f.repo, 'local.txt', 'mine\n');
  git(f.repo, 'checkout', '-q', 'dev');
  const tip = git(f.repo, 'rev-parse', 'clean');
  const { results, wake } = f.merge(['clean', 'conflict']);
  assert.deepEqual(results.map((r) => r.status), ['local_commits', 'conflict']);
  assert.equal(results[0].output, 'local commits not on remote (1)');
  assert.equal(git(f.repo, 'rev-parse', 'clean'), tip);
  assert.deepEqual(f.ran(), []);
  assert.deepEqual(f.log(), []);
  assert.equal(f.notes().length, 2);
  assert.match(f.notes()[0].body, /^clean: local commits not on remote \(1\)/);
  assert.equal(wake?.bot, 'engineer');
  assert.equal(f.sent.length, 1);
});

test('local branch behind origin with no extra commits → fast-forwarded, merged, pushed', () => {
  const f = fixture();
  git(f.repo, 'branch', 'clean', 'origin/clean~1'); // behind by the feature commit
  const { results } = f.merge(['clean']);
  assert.equal(results[0].status, 'pushed');
  assert.equal(git(f.repo, 'merge-base', '--is-ancestor', 'origin/clean', 'clean'), '');
  assert.equal(git(f.repo, 'merge-base', '--is-ancestor', 'origin/dev', 'clean'), '');
  assert.deepEqual(f.pushed(), ['clean']);
});

test('leftover worktree dir is removed before the run; an unremovable one is an error', () => {
  const f = fixture();
  const wt = join(f.dir, 'wt', 'clean');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'clean', wt, 'origin/clean');
  assert.equal(f.merge(['clean']).results[0].status, 'pushed');

  const g = fixture();
  const stray = join(g.dir, 'wt', 'clean');
  mkdirSync(stray, { recursive: true }); // not a worktree: plain remove refuses
  const { results } = g.merge(['clean']);
  assert.equal(results[0].status, 'error');
  assert.match(results[0].output!, /leftover worktree/);
  assert.ok(existsSync(stray));
  assert.deepEqual(g.log(), []);
});

test('default hooks dir is <git-common-dir>/eric-hooks/bin, shared by the linked worktree', () => {
  const f = fixture();
  const common = join(f.repo, '.git', 'eric-hooks', 'bin');
  mkdirSync(common, { recursive: true });
  const log = join(f.dir, 'common.log');
  for (const n of ['ci', 'push']) writeFileSync(join(common, n), `#!/bin/sh\necho "${n} $*" >> '${log}'\n`, { mode: 0o755 });
  const { results } = devMerge(f.db, { ...f.run, branches: ['clean'], repo: f.repo, base: 'dev', worktreeRoot: join(f.dir, 'wt'), checks: [], installCmd: 'false' });
  assert.equal(results[0].status, 'pushed');
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['ci ', 'push --scheduled-dev-merge -u origin HEAD']);
});

test('hook_version mismatch → reinstall before stamp, then scheduled-dev-merge push', () => {
  const f = fixture();
  const skills = join(f.dir, 'skills-hooks');
  const { results } = f.merge(['clean'], {
    skillsHookRoot: skills,
    hookVersion: (root) => (root === skills ? 'new' : 'old'),
  });
  assert.equal(results[0].status, 'pushed');
  const wt = join(realpathSync(f.dir), 'wt', 'clean');
  assert.deepEqual(f.log(), [`install ${wt}`, `ci ${wt} `, `push ${wt} --scheduled-dev-merge -u origin HEAD`]);
});

test('matching hook_version → install skipped', () => {
  const f = fixture();
  const skills = join(f.dir, 'skills-hooks');
  const { results } = f.merge(['clean'], { skillsHookRoot: skills, hookVersion: () => 'same' });
  assert.equal(results[0].status, 'pushed');
  const wt = join(realpathSync(f.dir), 'wt', 'clean');
  assert.deepEqual(f.log(), [`ci ${wt} `, `push ${wt} --scheduled-dev-merge -u origin HEAD`]);
});

test('hook_version mismatch and no install command → push_failed, no stamp, no push', () => {
  const f = fixture();
  const skills = join(f.dir, 'skills-hooks');
  const { results } = devMerge(f.db, {
    ...f.run, branches: ['clean'], repo: f.repo, base: 'dev', worktreeRoot: join(f.dir, 'wt'),
    checks: [], hooksDir: f.hooksDir, skillsHookRoot: skills,
    hookVersion: (root) => (root === skills ? 'new' : 'old'),
  });
  assert.equal(results[0].status, 'push_failed');
  assert.match(results[0].output!, /hook_version differs/);
  assert.deepEqual(f.log(), []);
});

function sdmPush(dir: string, log: string, result: string, reason: string) {
  // Decoy lines (wrong sha / other branch) first; last matching line wins.
  const script = join(dir, 'sdm-push.py');
  writeFileSync(script, String.raw`import json, subprocess, pathlib, sys
b = subprocess.check_output(["git", "symbolic-ref", "--short", "HEAD"], text=True).strip()
s = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
rows = [
  {"branch": "other", "head_sha": s, "result": "refused", "reason": "other branch"},
  {"branch": b, "head_sha": "deadbeef", "result": "refused", "reason": "old sha"},
  {"branch": b, "head_sha": s, "result": sys.argv[2], "reason": sys.argv[3]},
]
pathlib.Path(sys.argv[1]).write_text("".join(json.dumps(r) + "\n" for r in rows))
sys.exit(0 if sys.argv[2] == "pushed" else 1)
`);
  return `python3 '${script}' '${log}' '${result}' '${reason}'`;
}

test('after a push, the last matching scheduled-dev-merge log line is recorded', () => {
  const f = fixture();
  const log = join(f.dir, 'sdm.jsonl');
  const { results } = f.merge(['clean'], { sdmLog: log, pushCmd: sdmPush(f.dir, log, 'pushed', 'clean dev merge, stamp valid, open PR') });
  assert.equal(results[0].status, 'pushed');
  assert.deepEqual(results[0].sdm, { result: 'pushed', reason: 'clean dev merge, stamp valid, open PR' });
  assert.equal(f.notes().length, 0);
});

test('scheduled-dev-merge refused → push_failed, reason in the board note, merge undone, no retry', () => {
  const f = fixture();
  const log = join(f.dir, 'sdm.jsonl');
  const tip = git(f.repo, 'rev-parse', 'origin/clean');
  const { results, wake } = f.merge(['clean'], { sdmLog: log, pushCmd: sdmPush(f.dir, log, 'refused', 'HEAD is not a 2-parent merge') });
  assert.equal(results[0].status, 'push_failed');
  assert.deepEqual(results[0].sdm, { result: 'refused', reason: 'HEAD is not a 2-parent merge' });
  assert.match(results[0].output!, /result: refused\nreason: HEAD is not a 2-parent merge/);
  assert.equal(git(f.repo, 'rev-parse', 'clean'), tip);
  assert.equal(wake?.bot, 'engineer');
  assert.match(f.notes()[0].body, /result: refused\nreason: HEAD is not a 2-parent merge/);
  assert.equal(f.log().filter((l) => l.startsWith('push ')).length, 0); // custom pushCmd; default hook push not retried
});

test('scheduled-dev-merge push_failed → push_failed, reason in the note, merge undone', () => {
  const f = fixture();
  const log = join(f.dir, 'sdm.jsonl');
  const tip = git(f.repo, 'rev-parse', 'origin/clean');
  const { results } = f.merge(['clean'], { sdmLog: log, pushCmd: sdmPush(f.dir, log, 'push_failed', 'git push exit 1') });
  assert.equal(results[0].status, 'push_failed');
  assert.deepEqual(results[0].sdm, { result: 'push_failed', reason: 'git push exit 1' });
  assert.equal(git(f.repo, 'rev-parse', 'clean'), tip);
  assert.match(f.notes()[0].body, /result: push_failed\nreason: git push exit 1/);
});

test('stack order is root to leaf whatever order gh lists the PRs in', () => {
  const bases: Record<string, string> = { c: 'b', solo: 'dev', b: 'a', a: 'dev', x: 'someone-elses-branch' };
  assert.deepEqual(stackOrder(['c', 'solo', 'b', 'a', 'x'], (b) => bases[b]).map((r) => [r.branch, r.base, r.parent ?? null, r.depth]), [
    ['solo', 'dev', null, 0], ['a', 'dev', null, 0], ['b', 'a', 'a', 1], ['c', 'b', 'b', 2], ['x', 'someone-elses-branch', null, 0],
  ]);
});

test('stacked PRs: dev into A, then A into B, then B into C; each merges its own base, never dev', () => {
  const f = fixture();
  const bases = { 'stack-c': 'stack-b', 'stack-b': 'stack-a', 'stack-a': 'dev' };
  // Model a real push: the bare origin takes the worktree branch, so the child's fresh fetch sees the new parent tip.
  const pushCmd = `b=$(git symbolic-ref --short HEAD) && git --git-dir='${join(f.dir, 'origin.git')}' fetch -q '${f.repo}' "+refs/heads/$b:refs/heads/$b" && echo "$b" >> '${join(f.dir, 'real-push.txt')}'`;
  const { results } = f.merge(['stack-c', 'stack-b', 'stack-a'], { bases, pushCmd });
  assert.deepEqual(results.map((r) => [r.branch, r.base, r.status]), [
    ['stack-a', 'dev', 'pushed'], ['stack-b', 'stack-a', 'pushed'], ['stack-c', 'stack-b', 'pushed'],
  ]);
  // Each merge commit's second parent is the branch's own base, not dev.
  assert.equal(git(f.repo, 'rev-parse', 'stack-a^2'), git(f.repo, 'rev-parse', 'origin/dev'));
  assert.equal(git(f.repo, 'rev-parse', 'stack-b^2'), git(f.repo, 'rev-parse', 'origin/stack-a'));
  assert.equal(git(f.repo, 'rev-parse', 'stack-c^2'), git(f.repo, 'rev-parse', 'origin/stack-b'));
  assert.deepEqual(readFileSync(join(f.dir, 'real-push.txt'), 'utf8').trim().split('\n'), ['stack-a', 'stack-b', 'stack-c']);
  // C carries A's dev merge through B.
  assert.equal(git(f.repo, 'merge-base', '--is-ancestor', 'origin/dev', 'stack-c'), '');
});

test('stacked PRs: a conflict at the root stops the chain, every branch below is left untouched', () => {
  const f = fixture();
  const tip = git(f.repo, 'rev-parse', 'origin/cstack-b');
  const { results } = f.merge(['cstack-b', 'cstack-a'], { bases: { 'cstack-b': 'cstack-a', 'cstack-a': 'dev' } });
  assert.deepEqual(results.map((r) => [r.branch, r.status]), [['cstack-a', 'conflict'], ['cstack-b', 'skipped']]);
  assert.match(results[1].output!, /parent cstack-a was not updated \(conflict\)/);
  assert.ok(!existsSync(join(f.dir, 'wt', 'cstack-b')));
  assert.equal(git(f.repo, 'branch', '--list', 'cstack-b'), ''); // never checked out
  assert.equal(git(f.repo, 'rev-parse', 'origin/cstack-b'), tip);
  assert.deepEqual(f.pushed(), []);
  assert.match(f.notes().map((n) => n.body).join('\n'), /cstack-b: parent cstack-a was not updated \(conflict\), skipped/);
});

test('{base} in a check or push command is the branch\'s own PR base', () => {
  const f = fixture();
  const out = join(f.dir, 'bases.txt');
  f.merge(['stack-a', 'stack-b'], { bases: { 'stack-b': 'stack-a', 'stack-a': 'dev' }, pushCmd: `b=$(git symbolic-ref --short HEAD) && git --git-dir='${join(f.dir, 'origin.git')}' fetch -q '${f.repo}' "+refs/heads/$b:refs/heads/$b" && echo "origin/{base}" >> '${out}'` });
  assert.deepEqual(readFileSync(out, 'utf8').trim().split('\n'), ['origin/dev', 'origin/stack-a']);
});

/** A bot's worktree with `branch` checked out at origin/<branch>. */
function inUseWorktree(f: ReturnType<typeof fixture>, branch = 'clean') {
  const wt = join(f.dir, 'bot-wt');
  git(f.repo, 'worktree', 'add', '-q', '-b', branch, wt, `origin/${branch}`);
  return realpathSync(wt);
}

test('branch checked out in another worktree, clean and at origin → merged in place, worktree kept', () => {
  const f = fixture();
  const wt = inUseWorktree(f);
  const { results } = f.merge(['clean']);
  assert.equal(results[0].status, 'pushed');
  assert.equal(results[0].worktree, undefined);
  assert.deepEqual(f.ran(), ['pint', 'tests']);
  assert.ok(f.log().filter((l) => l.startsWith('push ')).every((l) => l.split(' ')[1] === wt));
  assert.equal(f.pushed().length, 1);
  assert.ok(existsSync(wt));
  assert.equal(git(wt, 'rev-parse', 'HEAD'), results[0].sha);
  assert.equal(git(wt, 'status', '--porcelain'), '');
});

test('in-use worktree with an untracked file → skipped, nothing touched', () => {
  const f = fixture();
  const wt = inUseWorktree(f);
  const tip = git(wt, 'rev-parse', 'HEAD');
  writeFileSync(join(wt, 'scratch.txt'), 'mine\n');
  const { results } = f.merge(['clean']);
  assert.equal(results[0].status, 'skipped');
  assert.match(results[0].output!, /has uncommitted changes, left untouched/);
  assert.match(f.notes()[0].body, /^clean: worktree .* left untouched, skipped, nothing pushed\./);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), tip);
  assert.deepEqual(f.ran(), []);
  assert.deepEqual(f.log(), []);
  assert.ok(existsSync(join(wt, 'scratch.txt')));
});

test('in-use worktree with a local commit → skipped with ahead/behind, untouched', () => {
  const f = fixture();
  const wt = inUseWorktree(f);
  commit(wt, 'local.txt', 'mine\n');
  const tip = git(wt, 'rev-parse', 'HEAD');
  const { results } = f.merge(['clean']);
  assert.equal(results[0].status, 'skipped');
  assert.match(results[0].output!, /is not at origin\/clean \(ahead 1 \/ behind 0\), left untouched/);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), tip);
  assert.deepEqual(f.ran(), []);
  assert.deepEqual(f.log(), []);
});

test('failing check in an in-use worktree → check_failed, worktree back at origin tip and clean', () => {
  const f = fixture();
  const wt = inUseWorktree(f, 'test-bad');
  const tip = git(wt, 'rev-parse', 'HEAD');
  const { results } = f.merge(['test-bad']);
  assert.equal(results[0].status, 'check_failed');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), tip);
  assert.equal(git(wt, 'status', '--porcelain'), '');
  assert.deepEqual(f.pushed(), []);
  assert.ok(existsSync(wt));
});
