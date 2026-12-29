import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { clearMergeOnlyCache, markMergeOnly, mergeOnlyMove, ownEditsSame } from '../src/merge-only-cards.ts';
import { carryMergeOnlyCards } from '../src/merge-only-carry.ts';
import { refreshFeed } from '../src/feed.ts';
import { runPushCard, type Exec } from '../src/push-card.ts';
import { cardStale } from '../src/ui-modules.ts';

// GB-336: open cards passed only by merge-only commits keep showing, stored as carried_sha (src/merge-only-cards.ts, src/merge-only-carry.ts).
// Synthetic repos, PRs, cards and comment ids only.

type Json = Record<string, any>;

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'gb336-'));
  const g = (...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@example.com', '-c', 'user.name=T', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const put = (files: Record<string, string>, msg: string) => { for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t); g('add', '-A'); g('commit', '-q', '-m', msg); return g('rev-parse', 'HEAD'); };
  const merge = (branch: string) => { g('merge', '-q', '--no-edit', branch); return g('rev-parse', 'HEAD'); };
  const publish = (branch: string) => g('update-ref', 'refs/remotes/origin/' + branch, g('rev-parse', branch));
  g('init', '-q', '-b', 'dev');
  return { dir, g, put, merge, publish };
}

const lines = (n: number, edits: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => edits[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';
const link = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;
const reply = (id: string, pr: number, sha: string, comment: string, extra: Json = {}): Json => ({
  id, raised_by: 'Engineer', title: 'Bugbot reply', context: 'c', question: 'Post the reply?', options: [], card_ref: link(pr), group: `#${pr}`, sha,
  created_at: '2026-12-28T10:00:00.000Z', post_comments: [{ n: 1, label: '#1', body: `Reply to ${comment} on ${id}.`, in_reply_to: Number(comment) }], ...extra,
});

function boardDb(b: Json, feed: Json[] = []): string {
  const path = join(mkdtempSync(join(tmpdir(), 'gb336-db-')), 'board.db');
  const db = open(path);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ asks: [], details: {}, reviews: [], heads: {}, updated_at: 'now', ...b }));
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'now')").run(JSON.stringify({ mine: feed, others: [] }));
  db.close();
  return path;
}
const readBoard = (path: string): Json => { const db = new DatabaseSync(path); const j = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json); db.close(); return j; };
const carryLogs = (path: string): Json[] => { const db = new DatabaseSync(path); const r = (db.prepare('SELECT json FROM ui_log').all() as Json[]).map((x) => JSON.parse(x.json)).filter((x) => x.op === 'merge-only-carry'); db.close(); return r; };
const card = (b: Json, id: string) => b.decisions.find((d: Json) => d.id === id);
const ab = (dbPath: string, repoDir: string, ...args: string[]) => {
  try { return { code: 0, out: execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '', ROWS_BACKEND_DIR: repoDir }, encoding: 'utf8' }) }; }
  catch (err: any) { return { code: typeof err.status === 'number' ? err.status : 1, out: String(err.stdout ?? '') + String(err.stderr ?? '') }; }
};

// The #2797 shape: the card is stamped at X; dev then changes the PR's test file far from the PR's edit, the PR merges dev cleanly (Y), and later
// dev changes the very lines the PR edited, so the old head X (and Y) now conflict with the dev tip.
function shape2797() {
  const r = repo();
  r.put({ 'Import.php': lines(5), 'MergeTest.php': lines(12) }, 'base');
  r.g('checkout', '-q', '-b', 'pr');
  const X = r.put({ 'Import.php': lines(5, { 2: 'pr import' }), 'MergeTest.php': lines(12, { 3: 'pr test' }) }, 'pr own edit');
  r.g('checkout', '-q', 'dev'); r.put({ 'MergeTest.php': lines(12, { 10: 'dev far' }) }, 'dev far change');
  r.g('checkout', '-q', 'pr'); const Y = r.merge('dev');
  r.g('checkout', '-q', 'dev'); r.put({ 'MergeTest.php': lines(12, { 3: 'dev same spot', 10: 'dev far' }) }, 'dev conflicts with the PR'); r.publish('dev');
  r.g('checkout', '-q', 'pr');
  return { ...r, X, Y };
}

test('#2797: a reply card stamped at X stays visible after push-card at a dev merge Y, even though X now conflicts with the dev tip', () => {
  const r = shape2797();
  clearMergeOnlyCache();
  assert.equal(ownEditsSame('dev', r.X, r.Y, r.dir), false, 'merging onto the dev tip cannot tell: X conflicts with it');
  assert.equal(mergeOnlyMove('dev', r.X.slice(0, 9), r.Y, r.dir), true, 'the merge actually made kept the PR own diff');
  const id = 'engineer-prc-2797-5079997249-reply';
  const db = boardDb({ decisions: [reply(id, 2797, r.X.slice(0, 9), '5079997249'), reply('engineer-pr-2797-push', 2797, r.X, '1', { title: 'Push #2797', question: 'Push #2797?', post_comments: [] })], stamps: { '#2797': r.X } },
    [{ repo: 'rows-backend', number: 2797, head_sha: r.X, base: 'dev' }]);
  // The real push-card path: git and the isolated ab stamp run for real; only ci and the authorization check are stubbed.
  const env = { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '', ROWS_BACKEND_DIR: r.dir };
  const calls: string[][] = [];
  let stampOut = '';
  const exec: Exec = (cmd, args, o) => {
    calls.push([cmd, ...args]);
    if (cmd === 'fake-ci') return { status: 0, stdout: '', stderr: '' };
    if (args[1] === 'auth') return { status: 0, stdout: JSON.stringify({ authorization: { id: 'auth-test', scope: 's', source_kind: 'plan', source_id: 'p' } }) + '\n', stderr: '' };
    const p = spawnSync(cmd, args, { cwd: o?.cwd, env: o?.env, encoding: 'utf8' });
    if (args[1] === 'stamp') stampOut = p.stdout;
    return { status: p.status, stdout: p.stdout, stderr: p.stderr };
  };
  const pushed = runPushCard({ bot: 'Engineer', pr: 2797, worktree: r.dir }, exec, { ab: [process.execPath, 'bin/ab.mjs'], ci: 'fake-ci', env });
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  assert.deepEqual(calls.find((c) => c[2] === 'stamp'), [process.execPath, 'bin/ab.mjs', 'stamp', '#2797', r.Y], 'push-card stamped the merge Y');
  assert.deepEqual(JSON.parse(stampOut.trim().split('\n').pop()!).merge_only_carried, [id]);
  const b = readBoard(db);
  const c = card(b, id);
  assert.equal(c.sha, r.X.slice(0, 9), 'the commit the card was about stays on record');
  assert.equal(c.carried_sha, r.Y);
  assert.equal(c.carried_from, r.X.slice(0, 9));
  assert.deepEqual(cardStale(c, { stamps: b.stamps }), { stale: false });
  assert.equal(card(b, 'engineer-pr-2797-push').superseded_by, 'sha-changed', 'push cards still go stale');
  assert.deepEqual(carryLogs(db).map((l) => [l.source, l.carried]), [['stamp', [id]]]);
  assert.ok(JSON.parse(ab(db, r.dir, 'open').out).open_on_board.includes(id));

  // A real content push after Y, then another dev merge: the card must not ride the last merge across the content commit.
  r.put({ 'Import.php': lines(5, { 2: 'pr import', 4: 'pr more' }) }, 'own content change');
  r.g('checkout', '-q', 'dev'); r.put({ 'Other.php': 'x\n' }, 'dev moves on'); r.publish('dev');
  r.g('checkout', '-q', 'pr');
  try { r.g('merge', '-q', '--no-edit', 'dev'); } catch { /* the test file conflicts with dev */ }
  writeFileSync(join(r.dir, 'MergeTest.php'), lines(12, { 3: 'pr test', 10: 'dev far' }) );
  r.g('add', '-A'); r.g('commit', '-q', '--no-edit');
  const M = r.g('rev-parse', 'HEAD');
  const later = 'engineer-prc-2797-5080137109-reply';
  const db2 = path2(db, (b2) => { b2.decisions.push(reply(later, 2797, r.Y, '5080137109')); });
  const res2 = ab(db2, r.dir, 'stamp', '#2797', M);
  assert.equal(res2.code, 0, res2.out);
  const b2 = readBoard(db2);
  for (const x of [id, later]) assert.equal(cardStale(card(b2, x), { stamps: b2.stamps }).stale, true, x + ' passed a content commit');
  assert.equal(card(b2, id).carried_sha, r.Y, 'not carried across the content push');
});

/** Rewrites the board in a DB file in place. */
function path2(path: string, f: (b: Json) => void): string {
  const db = new DatabaseSync(path);
  const b = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json);
  f(b);
  db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(b));
  db.close();
  return path;
}

test('stacked parent merges and repeated merges carry; a merge of another branch or one that drops a dev change does not', () => {
  const r = repo();
  r.put({ 'a.txt': lines(6) }, 'base'); r.publish('dev');
  r.g('checkout', '-q', '-b', 'feat/parent'); r.put({ 'p.txt': 'parent\n' }, 'parent'); r.publish('feat/parent');
  r.g('checkout', '-q', '-b', 'pr'); const X = r.put({ 'own.txt': 'own\n' }, 'own');
  r.g('checkout', '-q', 'feat/parent'); r.put({ 'p2.txt': 'parent 2\n' }, 'parent moves'); r.publish('feat/parent');
  r.g('checkout', '-q', 'pr'); const Y1 = r.merge('feat/parent');
  r.g('checkout', '-q', 'dev'); r.put({ 'd.txt': 'dev\n' }, 'dev moves'); r.publish('dev');
  r.g('checkout', '-q', 'pr'); const Y2 = r.merge('dev');
  const id = 'engineer-prc-40-700-reply';
  const path = boardDb({ decisions: [reply(id, 40, X, '700')], stamps: { '#40': Y1 } }, [{ repo: 'rows-backend', number: 40, head_sha: X, base: 'feat/parent' }]);
  const db = open(path);
  clearMergeOnlyCache();
  assert.deepEqual(carryMergeOnlyCards(db, { repo: r.dir }).carried.map((c) => c.id), [id]);
  assert.equal(card(readBoard(path), id).carried_sha, Y1);
  // Repeated merge: carried again from Y1; the original sha stays.
  path2(path, (b) => { b.stamps['#40'] = Y2; });
  assert.deepEqual(carryMergeOnlyCards(db, { repo: r.dir }).carried, [{ id, from: Y1, to: Y2 }]);
  assert.equal(card(readBoard(path), id).sha, X);

  // A merge of a branch that is neither dev nor the parent.
  r.g('checkout', '-q', '-b', 'other', 'dev'); r.put({ 'o.txt': 'other\n' }, 'other branch');
  r.g('checkout', '-q', 'pr'); const Z = r.merge('other');
  path2(path, (b) => { b.stamps['#40'] = Z; });
  assert.deepEqual(carryMergeOnlyCards(db, { repo: r.dir }).carried, []);
  assert.equal(mergeOnlyMove('feat/parent', Y2, Z, r.dir), false);

  // A dev merge that drops dev's own change is not merge-only.
  r.g('checkout', '-q', 'dev'); r.put({ 'd2.txt': 'dev 2\n' }, 'dev adds a test'); r.publish('dev');
  r.g('checkout', '-q', 'pr'); r.g('reset', '-q', '--hard', Y2); r.merge('dev'); r.g('rm', '-q', 'd2.txt'); r.g('commit', '-q', '--amend', '--no-edit');
  assert.equal(mergeOnlyMove('feat/parent', Y2, r.g('rev-parse', 'HEAD'), r.dir), false);
  db.close();
});

test('the feed refresh brings back an already-hidden card, idempotently; unknown, answered and newer-than-stamp cases', async () => {
  const r = shape2797();
  const hidden = 'engineer-prc-2797-5080137125-reply';
  const answered = 'engineer-prc-2797-555-reply';
  const unknown = 'engineer-prc-2797-556-reply';
  const newer = 'engineer-prc-2798-557-reply';
  const path = boardDb({
    decisions: [
      reply(hidden, 2797, r.X, '5080137125'),
      reply(answered, 2797, r.X, '555', { answer: { answer: 'ok', answered_at: '2026-12-28T11:00:00.000Z' } }),
      reply(unknown, 2797, 'f'.repeat(40), '556'),
      // Raised on the merge Y while the stamp still lags at X (both commits live in the same repo; the group is another PR).
      reply(newer, 2798, r.Y, '557'),
    ],
    stamps: { '#2797': r.Y, '#2798': r.X },
  });
  const db = open(path);
  const prev = process.env.ROWS_BACKEND_DIR;
  process.env.ROWS_BACKEND_DIR = r.dir;
  try {
    clearMergeOnlyCache();
    const before = readBoard(path);
    assert.equal(cardStale(card(before, hidden), { stamps: before.stamps }).stale, true);
    const offline = async () => { throw new Error('offline'); };
    await refreshFeed(db, { gh: offline, now: () => new Date('2026-12-29T10:00:00.000Z') });
    const b = readBoard(path);
    assert.equal(card(b, hidden).carried_sha, r.Y);
    assert.equal(card(b, newer).carried_sha, r.X, 'a card on a newer merge-only commit than the lagging stamp shows');
    assert.equal(card(b, answered).carried_sha, undefined);
    assert.equal(card(b, unknown).carried_sha, undefined, 'unknown git state: not carried');
    assert.deepEqual(carryLogs(path).map((l) => [l.source, [...l.carried].sort()]), [['feed', [hidden, newer].sort()]]);
    const at = (db.prepare("SELECT updated_at FROM ui_doc WHERE key = 'board'").get() as Json).updated_at;
    await refreshFeed(db, { gh: offline, now: () => new Date('2026-12-29T10:02:00.000Z') });
    assert.equal((db.prepare("SELECT updated_at FROM ui_doc WHERE key = 'board'").get() as Json).updated_at, at, 'nothing changed: nothing written');
    assert.equal(carryLogs(path).length, 1);
  } finally {
    if (prev === undefined) delete process.env.ROWS_BACKEND_DIR; else process.env.ROWS_BACKEND_DIR = prev;
    db.close();
  }
});

test('one card per comment: a visible re-raise covers it, two hidden cards restore one, a superseded placeholder blocks nothing; read-time marks agree', () => {
  const r = shape2797();
  const at = (h: number) => `2026-12-28T${String(h).padStart(2, '0')}:00:00.000Z`;
  const decisions = [
    reply('engineer-prc-2797-900-reply', 2797, r.X, '900', { created_at: at(10) }),
    reply('engineer-prc-2797-900-2', 2797, r.X, '900', { created_at: at(11) }),
    reply('engineer-prc-2797-901-reply', 2797, r.X, '901'),
    { ...reply('engineer-2797-rereply', 2797, r.Y, '0', { post_comments: [] }), answers_comment: { url: link(2797) + '#discussion_r901' } },
    reply('engineer-prc-2797-902-reply', 2797, r.X, '902'),
    { ...reply('engineer-prc-2797-902', 2797, r.Y, '902'), superseded_by: 'engineer-prc-2797-902-reply' },
  ];
  const path = boardDb({ decisions, stamps: { '#2797': r.Y } });
  const db = open(path);
  clearMergeOnlyCache();
  const marked = markMergeOnly(readBoard(path), db, r.dir);
  const res = carryMergeOnlyCards(db, { repo: r.dir });
  assert.deepEqual(res.carried.map((c) => c.id).sort(), ['engineer-prc-2797-900-2', 'engineer-prc-2797-902-reply']);
  assert.deepEqual(res.duplicates, [{ id: 'engineer-prc-2797-900-reply', by: 'engineer-prc-2797-900-2' }, { id: 'engineer-prc-2797-901-reply', by: 'engineer-2797-rereply' }]);
  assert.deepEqual([...marked.merge_only].sort(), res.carried.map((c) => c.id).sort(), 'read-time marking uses the same rules');
  assert.deepEqual(carryLogs(path)[0].duplicates, res.duplicates);
  // After the carry the read-time pass has nothing left to mark, and the duplicates stay hidden.
  const after = markMergeOnly(readBoard(path), db, r.dir);
  assert.equal(after.merge_only, undefined);
  assert.equal(cardStale(card(after, 'engineer-prc-2797-900-reply'), { stamps: after.stamps }).stale, true);
  db.close();
});
