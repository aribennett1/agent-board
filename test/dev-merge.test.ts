import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { devMerge, devMergeExit, openPrs, repoSlug, stackOrder, type GhRead } from '../src/dev-merge.ts';
import { open } from '../src/db.ts';
import { wakePushRelease } from '../src/github-held.ts';
import { AUTHOR, TAKEN_OVER_AUTHORS, TAKEN_OVER_REPO, prAuthors } from '../src/pr-authors.ts';
import * as prWatch from '../src/pr-watch.ts';
import { abEnv, env } from './helpers.ts';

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

  // Fake hooks bin dir: push only logs "push <cwd> <args>", pushing nowhere.
  const log = join(dir, 'hooks.log');
  const hooksDir = join(dir, 'hooks');
  const script = (file: string, body: string) => (writeFileSync(file, `#!/bin/sh\n${body}\n`), chmodSync(file, 0o755));
  const makeHooks = () => {
    mkdirSync(hooksDir, { recursive: true });
    script(join(hooksDir, 'push'), `echo "push $(pwd -P) $*" >> '${log}'`);
  };
  makeHooks();

  const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n') : []);
  const e = env();
  return {
    ...e, repo,
    dir, hooksDir, makeHooks,
    log: () => read(log),
    /** branches the fake push was called for (cwd basename = worktree name) */
    pushed: () => read(log).filter((l) => l.startsWith('push ')).map((l) => l.split(' ')[1].split('/').at(-1)!),
    merge: (branches: string[], extra: { bases?: Record<string, string>; pushCmd?: string; sdmLog?: string } = {}) =>
      devMerge(e.db, { ...e.run, branches, repo, worktreeRoot: join(dir, 'wt'), hooksDir, base: 'dev', ...extra }),
    notes: () => e.db.prepare(`SELECT author, kind, body FROM notes WHERE task_id = 'dev-merge' AND kind = 'info' ORDER BY id`).all() as { author: string; body: string }[],
  };
}

test('clean merge → fake push called with the branch → pushed', () => {
  const f = fixture();
  const { results, wake } = f.merge(['clean']);
  assert.equal(results[0].status, 'pushed');
  assert.equal(results[0].base, 'dev');
  assert.ok(results[0].sha);
  assert.deepEqual(f.pushed(), ['clean']);
  assert.equal(wake, null);
  // The merge commit is on the local branch and has origin/dev as parent 2.
  assert.equal(git(f.repo, 'rev-parse', 'clean'), results[0].sha);
  assert.equal(git(f.repo, 'rev-parse', 'clean^2'), git(f.repo, 'rev-parse', 'origin/dev'));
});

test('conflict → merge aborted, branch tip unchanged, no push, recorded with files', () => {
  const f = fixture();
  const tip = git(f.repo, 'rev-parse', 'origin/conflict');
  const { results, wake } = f.merge(['conflict']);
  assert.equal(results[0].status, 'conflict');
  assert.deepEqual(results[0].files, ['shared.txt']);
  assert.equal(git(f.repo, 'rev-parse', 'conflict'), tip);
  assert.deepEqual(f.log(), []);
  assert.equal(wake?.bot, 'engineer');
  assert.match(f.notes()[0].body, /^conflict: conflict merging origin\/dev/);
  assert.match(f.notes()[0].body, /files: shared.txt/);
  assert.equal(f.sent.length, 1);
});

test('dev already merged → up_to_date, no push, no wake', () => {
  const f = fixture();
  const { results, wake } = f.merge(['current']);
  assert.equal(results[0].status, 'up_to_date');
  assert.deepEqual(f.log(), []);
  assert.equal(wake, null);
  assert.equal(f.notes().length, 0);
});

test('mixed run → one note per problem, exactly one engineer wake; a rerun is absorbed', () => {
  const f = fixture();
  const first = f.merge(['clean', 'conflict']);
  assert.deepEqual(first.results.map((r) => r.status), ['pushed', 'conflict']);
  assert.equal(first.wake?.bot, 'engineer');
  assert.equal(f.notes().length, 1);
  assert.equal(f.sent.length, 1);
  const second = f.merge(['conflict']);
  assert.equal(second.results[0].status, 'conflict');
  assert.equal(second.wake, null); // absorbed: open engineer wake already sent
  assert.equal(f.notes().length, 2);
  assert.equal(f.sent.length, 1);
});

test('push failure → push_failed, recorded and woken', () => {
  const f = fixture();
  const { results, wake } = f.merge(['clean'], { pushCmd: 'echo nope; exit 1' });
  assert.equal(results[0].status, 'push_failed');
  assert.match(results[0].output!, /nope/);
  assert.equal(wake?.bot, 'engineer');
  assert.deepEqual(f.pushed(), []);
});

test('all-clean run → zero wakes, no notes', () => {
  const f = fixture();
  const { wake } = f.merge(['clean', 'current']);
  assert.equal(wake, null);
  assert.equal(f.notes().length, 0);
});

test('default push flow: push --scheduled-dev-merge -u origin HEAD in the worktree, no ci', () => {
  const f = fixture();
  const { results } = f.merge(['clean']);
  assert.equal(results[0].status, 'pushed');
  const wt = join(realpathSync(f.dir), 'wt', 'clean');
  assert.deepEqual(f.log(), [`push ${wt} --scheduled-dev-merge -u origin HEAD`]);
});

test('missing hooks and no --push-cmd → push_failed with a clear message, nothing pushed', () => {
  const f = fixture();
  const { results } = devMerge(f.db, { ...f.run, branches: ['clean'], repo: f.repo, base: 'dev', worktreeRoot: join(f.dir, 'wt'), hooksDir: join(f.dir, 'no-hooks') });
  assert.equal(results[0].status, 'push_failed');
  assert.match(results[0].output!, /no push hook/);
  assert.match(results[0].output!, /--push-cmd/);
  assert.deepEqual(f.log(), []);
});

test('an unsafe base branch name is rejected before anything runs', () => {
  const f = fixture();
  assert.throws(() => devMerge(f.db, { ...f.run, branches: ['clean'], repo: f.repo, base: '--evil' }), /invalid base branch/);
});

/** The fake push line for a merge made at origin/<branch> in the detached temp worktree. */
const detachedPush = (f: ReturnType<typeof fixture>, branch: string) =>
  `push ${join(realpathSync(f.dir), 'wt', branch)} --scheduled-dev-merge origin HEAD:refs/heads/${branch}`;

test('local branch with a commit not on origin → merged at origin in a detached worktree and pushed; local tip untouched', () => {
  const f = fixture();
  git(f.repo, 'branch', 'clean', 'origin/clean');
  git(f.repo, 'checkout', '-q', 'clean');
  commit(f.repo, 'local.txt', 'mine\n');
  git(f.repo, 'checkout', '-q', 'dev');
  const tip = git(f.repo, 'rev-parse', 'clean');
  const { results, wake } = f.merge(['clean', 'conflict']);
  assert.deepEqual(results.map((r) => r.status), ['pushed', 'conflict']);
  assert.match(results[0].output!, /local clean has 1 commit\(s\) not on origin, left untouched; merged at origin\/clean instead/);
  assert.equal(git(f.repo, 'rev-parse', 'clean'), tip);
  // The pushed merge is origin/clean + origin/dev only: the local commit is not in it.
  assert.equal(git(f.repo, 'rev-parse', `${results[0].sha}^1`), git(f.repo, 'rev-parse', 'origin/clean'));
  assert.equal(git(f.repo, 'rev-parse', `${results[0].sha}^2`), git(f.repo, 'rev-parse', 'origin/dev'));
  assert.deepEqual(f.log(), [detachedPush(f, 'clean')]);
  assert.ok(!existsSync(join(f.dir, 'wt', 'clean')));
  assert.equal(f.notes().length, 1);
  assert.equal(wake?.bot, 'engineer');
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
  writeFileSync(join(common, 'push'), `#!/bin/sh\necho "push $*" >> '${log}'\n`, { mode: 0o755 });
  const { results } = devMerge(f.db, { ...f.run, branches: ['clean'], repo: f.repo, base: 'dev', worktreeRoot: join(f.dir, 'wt') });
  assert.equal(results[0].status, 'pushed');
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['push --scheduled-dev-merge -u origin HEAD']);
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
  const { results } = f.merge(['clean'], { sdmLog: log, pushCmd: sdmPush(f.dir, log, 'pushed', 'clean merge of origin/dev, open PR') });
  assert.equal(results[0].status, 'pushed');
  assert.deepEqual(results[0].sdm, { result: 'pushed', reason: 'clean merge of origin/dev, open PR' });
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

test('{base} in a push command is the branch\'s own PR base', () => {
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
  assert.ok(f.log().filter((l) => l.startsWith('push ')).every((l) => l.split(' ')[1] === wt));
  assert.equal(f.pushed().length, 1);
  assert.ok(existsSync(wt));
  assert.equal(git(wt, 'rev-parse', 'HEAD'), results[0].sha);
  assert.equal(git(wt, 'status', '--porcelain'), '');
});

test('in-use worktree with an untracked file → merged at origin instead, bot worktree untouched', () => {
  const f = fixture();
  const wt = inUseWorktree(f);
  const tip = git(wt, 'rev-parse', 'HEAD');
  writeFileSync(join(wt, 'scratch.txt'), 'mine\n');
  const { results, wake } = f.merge(['clean']);
  assert.equal(results[0].status, 'pushed');
  assert.match(results[0].output!, /has uncommitted changes, left untouched; merged at origin\/clean instead \(pull before the next push\)/);
  assert.equal(git(f.repo, 'rev-parse', `${results[0].sha}^1`), tip);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), tip);
  assert.deepEqual(f.log(), [detachedPush(f, 'clean')]);
  assert.ok(existsSync(join(wt, 'scratch.txt')));
  assert.equal(f.notes().length, 0);
  assert.equal(wake, null);
});

test('in-use worktree with a local commit → merged at origin instead, local commit not pushed', () => {
  const f = fixture();
  const wt = inUseWorktree(f);
  commit(wt, 'local.txt', 'mine\n');
  const tip = git(wt, 'rev-parse', 'HEAD');
  const { results } = f.merge(['clean']);
  assert.equal(results[0].status, 'pushed');
  assert.match(results[0].output!, /is not at origin\/clean \(ahead 1 \/ behind 0\), left untouched; merged at origin\/clean instead/);
  assert.equal(git(f.repo, 'rev-parse', `${results[0].sha}^1`), git(f.repo, 'rev-parse', 'origin/clean'));
  assert.equal(git(wt, 'rev-parse', 'HEAD'), tip);
  assert.deepEqual(f.log(), [detachedPush(f, 'clean')]);
});

test('stack whose root has local work → root merged at origin, children still run (not skipped)', () => {
  const f = fixture();
  const wt = inUseWorktree(f, 'stack-a');
  commit(wt, 'local.txt', 'mine\n');
  const { results } = f.merge(['stack-a', 'stack-b'], { bases: { 'stack-b': 'stack-a', 'stack-a': 'dev' } });
  assert.deepEqual(results.map((r) => [r.branch, r.status]), [['stack-a', 'pushed'], ['stack-b', 'up_to_date']]); // fake push: origin/stack-a did not move
});

test('a dev_merge wake older than 2 h no longer absorbs a new report: it is closed and a new wake goes out', () => {
  const f = fixture();
  const first = f.merge(['conflict']);
  assert.ok(first.wake);
  f.advance(3 * 3_600_000);
  const second = f.merge(['conflict']);
  assert.ok(second.wake && second.wake.id !== first.wake!.id);
  assert.ok((f.db.prepare('SELECT done_at FROM wakes WHERE id = ?').get(first.wake!.id) as { done_at: string | null }).done_at);
  // Under 2 h the open wake still absorbs.
  f.advance(3_600_000);
  assert.equal(f.merge(['conflict']).wake, null);
});

test('push failure in an in-use worktree → push_failed, worktree back at origin tip and clean', () => {
  const f = fixture();
  const wt = inUseWorktree(f);
  const tip = git(wt, 'rev-parse', 'HEAD');
  const { results } = f.merge(['clean'], { pushCmd: 'echo nope; exit 1' });
  assert.equal(results[0].status, 'push_failed');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), tip);
  assert.equal(git(wt, 'status', '--porcelain'), '');
  assert.deepEqual(f.pushed(), []);
  assert.ok(existsSync(wt));
});

// --- whose PRs: Eric plus the PRs he took over (src/pr-authors.json) ---------------------------------

test('dev-merge and the PR watch share one author list: Eric plus Zach in rows-backend only', () => {
  assert.equal(AUTHOR, 'aribennett1');
  assert.deepEqual([...TAKEN_OVER_AUTHORS], ['zachflower']);
  assert.equal(TAKEN_OVER_REPO, 'rows-backend');
  assert.equal(prWatch.AUTHOR, AUTHOR);
  assert.equal(prWatch.TAKEN_OVER_AUTHORS, TAKEN_OVER_AUTHORS);
  assert.deepEqual(prAuthors('rows-backend'), ['aribennett1', 'zachflower']);
  assert.deepEqual(prAuthors('agent-board'), ['aribennett1']);
});

test('openPrs lists every author, keeps a branch once, and a stack across authors runs root to leaf', async () => {
  const calls: string[][] = [];
  const byAuthor: Record<string, { headRefName: string; baseRefName: string }[]> = {
    aribennett1: [{ headRefName: 'eric-on-zach', baseRefName: 'zach-b' }, { headRefName: 'eric-root', baseRefName: 'dev' }],
    zachflower: [{ headRefName: 'zach-b', baseRefName: 'zach-a' }, { headRefName: 'zach-a', baseRefName: 'dev' }, { headRefName: 'eric-root', baseRefName: 'dev' }, { headRefName: '', baseRefName: 'dev' }],
  };
  const gh: GhRead = async (args) => (calls.push(args), JSON.stringify(byAuthor[args[args.indexOf('--author') + 1]] ?? []));
  const prs = await openPrs('ROWSHR/rows-backend', ['aribennett1', 'zachflower'], gh);
  assert.deepEqual(calls.map((a) => [a[a.indexOf('--repo') + 1], a[a.indexOf('--author') + 1]]), [['ROWSHR/rows-backend', 'aribennett1'], ['ROWSHR/rows-backend', 'zachflower']]);
  assert.deepEqual(prs.map((p) => p.headRefName), ['eric-on-zach', 'eric-root', 'zach-b', 'zach-a']);
  const bases = Object.fromEntries(prs.map((p) => [p.headRefName, p.baseRefName]));
  const plan = stackOrder(prs.map((p) => p.headRefName), (b) => bases[b]);
  assert.deepEqual(plan.map((r) => [r.branch, r.base, r.depth]), [
    ['eric-root', 'dev', 0], ['zach-a', 'dev', 0], ['zach-b', 'zach-a', 1], ['eric-on-zach', 'zach-b', 2],
  ]);
});

test('openPrs: a failed gh list for any author rejects (no partial run); repoSlug reads origin', async () => {
  const gh: GhRead = async (args) => { if (args.includes('zachflower')) throw new Error('HTTP 502'); return '[]'; };
  await assert.rejects(openPrs('ROWSHR/rows-backend', ['aribennett1', 'zachflower'], gh), /zachflower: HTTP 502/);
  await assert.rejects(openPrs('ROWSHR/rows-backend', [], gh), /no PR authors/);
  for (const url of ['git@github.com:ROWSHR/rows-backend.git', 'https://github.com/ROWSHR/rows-backend', 'https://github.com/ROWSHR/rows-backend.git']) {
    assert.equal(repoSlug('/r', () => ({ code: 0, out: `${url}\n` })), 'ROWSHR/rows-backend');
  }
  assert.throws(() => repoSlug('/r', () => ({ code: 0, out: '/tmp/origin.git\n' })), /not a GitHub repo/);
});

test('board.ts dev-merge --dry-run with no --gh-author lists Eric and Zach (fake gh)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-merge-authors-'));
  dirs.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'remote', 'add', 'origin', 'git@github.com:ROWSHR/rows-backend.git');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
case "$*" in
  *"--repo ROWSHR/rows-backend --author aribennett1 "*) echo '[{"headRefName":"eric-root","baseRefName":"dev"}]' ;;
  *"--repo ROWSHR/rows-backend --author zachflower "*) echo '[{"headRefName":"zach-a","baseRefName":"dev"},{"headRefName":"zach-b","baseRefName":"zach-a"}]' ;;
  *) echo '[]' ;;
esac
`);
  chmodSync(join(bin, 'gh'), 0o755);
  const board = (...extra: string[]) => execFileSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'board.ts'), 'dev-merge', '--repo', dir, '--dry-run', ...extra], {
    encoding: 'utf8', env: abEnv({ PATH: `${bin}:${process.env.PATH}`, AGENT_BOARD_DB: join(dir, 'b.db'), AGENT_BOARD_GH_AUTHOR: '' }),
  });
  // zach-b is stacked on zach-a (its base is not dev): hands-off since Dec 17 2026 2:57 PM ET, so it is skipped, not merged.
  assert.match(board(), /zach-b: skipped, hands-off[^\n]*\n[^]*1\teric-root\tdev\torigin\/dev\n2\tzach-a\tdev\torigin\/dev\n/);
  assert.doesNotMatch(board(), /\tzach-b\t/);
  const one = board('--gh-author', 'zachflower');
  assert.doesNotMatch(one, /eric-root/);
  assert.match(one, /zach-b: skipped, hands-off/);
});

test('openPrs marks a PR labeled Not Ready For Tests, in any case and with the emoji', async () => {
  const gh: GhRead = async () => JSON.stringify([
    { headRefName: 'a', baseRefName: 'dev', labels: [{ name: 'Ready For Review! 🥳' }] },
    { headRefName: 'b', baseRefName: 'a', labels: [{ name: 'Not Ready For Tests 🚧' }] },
    { headRefName: 'c', baseRefName: 'dev' },
  ]);
  const prs = await openPrs('ROWSHR/rows-backend', ['aribennett1'], gh);
  assert.deepEqual(prs.map((p) => [p.headRefName, p.notReady]), [['a', false], ['b', true], ['c', false]]);
});

// --- Eric's standing rules, Dec 29 2026 5:11 PM ET: dev goes into a branch only for a real conflict or within a push made for
// another reason, and nothing merges dev into several PRs at once. dev-merge needs --only and never pushes a clean merge.

const probe = (f: ReturnType<typeof fixture>, branches: string[], extra: { bases?: Record<string, string> } = {}) =>
  devMerge(f.db, { ...f.run, branches, repo: f.repo, worktreeRoot: join(f.dir, 'wt'), hooksDir: f.hooksDir, base: 'dev', wake: false, probe: true, ...extra });

test('probe on a clean branch that is behind: merge undone, nothing pushed, branch left where it was, exit 11, no note or wake', () => {
  const f = fixture();
  const tip = git(f.repo, 'rev-parse', 'origin/clean');
  const { results, wake } = probe(f, ['clean']);
  assert.equal(results[0].status, 'clean');
  assert.equal(devMergeExit(results[0].status), 11);
  assert.deepEqual(f.log(), [], 'no push');
  assert.equal(git(f.repo, 'rev-parse', 'clean'), tip, 'local branch at the old tip, no merge commit');
  assert.equal(git(f.repo, 'rev-parse', 'origin/clean'), tip);
  assert.equal(git(join(f.dir, 'origin.git'), 'rev-parse', 'clean'), tip, 'origin untouched');
  assert.equal(existsSync(join(f.dir, 'wt', 'clean')), false, 'temp worktree removed');
  assert.equal(wake, null);
  assert.equal(f.notes().length, 0);
});

test('probe in a bot worktree that is clean at origin: worktree back at its tip and clean, nothing pushed', () => {
  const f = fixture();
  const wt = inUseWorktree(f);
  const tip = git(wt, 'rev-parse', 'HEAD');
  const { results } = probe(f, ['clean']);
  assert.equal(results[0].status, 'clean');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), tip);
  assert.equal(git(wt, 'status', '--porcelain'), '');
  assert.deepEqual(f.log(), []);
});

test('probe on a conflict: conflict, exit 10, tip unchanged; already up to date: exit 0; neither pushes', () => {
  const f = fixture();
  const tip = git(f.repo, 'rev-parse', 'origin/conflict');
  const c = probe(f, ['conflict']).results[0];
  assert.equal(c.status, 'conflict');
  assert.deepEqual(c.files, ['shared.txt']);
  assert.equal(devMergeExit(c.status), 10);
  assert.equal(git(f.repo, 'rev-parse', 'conflict'), tip);
  const u = probe(f, ['current']).results[0];
  assert.equal(u.status, 'up_to_date');
  assert.equal(devMergeExit(u.status), 0);
  assert.deepEqual(f.log(), []);
});

/** bin/board.ts against the local fixture: fake gh lists `prs`; a git wrapper reports a GitHub origin and runs real git otherwise. */
function boardCli(f: ReturnType<typeof fixture>, prs: { headRefName: string; baseRefName: string }[]) {
  const bin = join(f.dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const ghLog = join(f.dir, 'gh.log');
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$*" >> '${ghLog}'\necho '${JSON.stringify(prs)}'\n`);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nif [ "$1" = remote ] && [ "$2" = get-url ]; then echo git@github.com:ROWSHR/rows-backend.git; exit 0; fi\nPATH='${process.env.PATH}' exec git "$@"\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'git'), 0o755);
  const pushLog = join(f.dir, 'push.log');
  const board = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'board.ts'), 'dev-merge', '--repo', f.repo, ...args], {
    encoding: 'utf8', env: abEnv({ PATH: `${bin}:${process.env.PATH}`, AGENT_BOARD_DB: join(f.dir, 'b.db'), AGENT_BOARD_GH_AUTHOR: 'aribennett1', AGENT_BOARD_BASE: 'dev' }),
  });
  return {
    board, ghCalls: () => (existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n') : []),
    pushes: () => (existsSync(pushLog) ? readFileSync(pushLog, 'utf8').trim().split('\n') : []),
    opts: ['--worktree-root', join(f.dir, 'wt'), '--push-cmd', `echo push >> '${pushLog}'`],
  };
}

test('board.ts dev-merge without --only refuses (exit 2), lists no PRs and merges nothing; --probe needs --only', () => {
  const f = fixture();
  const c = boardCli(f, [{ headRefName: 'clean', baseRefName: 'dev' }, { headRefName: 'stack-a', baseRefName: 'dev' }]);
  const tips = ['clean', 'stack-a'].map((b) => git(join(f.dir, 'origin.git'), 'rev-parse', b));
  const r = c.board(...c.opts);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /refuses to run without --only <branch>: there is no bulk merge into several PRs; nothing merged or pushed/);
  assert.equal(c.board('--probe', ...c.opts).status, 2);
  assert.match(c.board('--probe', ...c.opts).stderr, /--probe needs --only <branch>/);
  assert.deepEqual(c.ghCalls(), [], 'refused before listing PRs');
  assert.deepEqual(c.pushes(), []);
  assert.equal(existsSync(join(f.dir, 'wt')), false);
  assert.deepEqual(['clean', 'stack-a'].map((b) => git(join(f.dir, 'origin.git'), 'rev-parse', b)), tips);
  // --dry-run stays read-only without --only
  const dry = c.board('--dry-run');
  assert.equal(dry.status, 0);
  assert.match(dry.stdout, /1\tclean\tdev\torigin\/dev\n2\tstack-a\tdev\torigin\/dev/);
});

test('board.ts dev-merge --only on a clean behind branch is a probe: exit 11, prints clean, pushes nothing; conflict exits 10', () => {
  const f = fixture();
  const c = boardCli(f, [{ headRefName: 'clean', baseRefName: 'dev' }, { headRefName: 'conflict', baseRefName: 'dev' }, { headRefName: 'current', baseRefName: 'dev' }]);
  const tip = git(join(f.dir, 'origin.git'), 'rev-parse', 'clean');
  for (const extra of [[], ['--probe']]) {
    const r = c.board('--only', 'clean', ...extra, ...c.opts);
    assert.equal(r.status, 11, r.stderr);
    assert.match(r.stdout, /^clean: clean \(no conflict\), nothing merged or pushed$/m);
    assert.equal(git(f.repo, 'rev-parse', 'clean'), tip);
  }
  assert.equal(git(join(f.dir, 'origin.git'), 'rev-parse', 'clean'), tip);
  const k = c.board('--only', 'conflict', ...c.opts);
  assert.equal(k.status, 10, k.stderr);
  assert.match(k.stdout, /conflict: conflict shared\.txt/);
  assert.equal(c.board('--only', 'current', ...c.opts).status, 0);
  assert.deepEqual(c.pushes(), []);
  assert.equal(f.notes().length, 0);
});

test('the push-release wake says push with hooks/bin/push (which merges the base in) and --resolve on a conflict, never --merge-one', async () => {
  const db = open(':memory:');
  const sent: any[] = [];
  await wakePushRelease(db, async (p) => (sent.push(p), true), { branch: 'ericb/ROWS-1-x', pr: 'rows-backend#2519', base: 'dev', notReady: false }, 2, 'r1');
  const text = JSON.stringify(sent);
  assert.match(text, /with hooks\/bin\/push, which merges origin\/dev in within the same push/);
  assert.match(text, /dev-merge-loop\.sh --resolve ericb\/ROWS-1-x/);
  assert.doesNotMatch(text, /--merge-one/);
});
