import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { buildCard, cardSchema, undoHunksOf } from '../src/card-builders.ts';
import { cardKindOf } from '../src/card-lifecycle.ts';
import { ericsTurn } from '../src/board-view.ts';
import { abEnv } from './helpers.ts';

// An undo-pass card (grok-bots-undo-pass-card-type, Eric "Build it", Dec 10 2026 1:25 PM ET): Engineer's #2378 lunch fix rewrote 3 hunks
// the undo check flags on purpose, and the board refused its card twice because a push card must name a stamped commit. The commit
// cannot be stamped until Eric passes it, so the undo-pass card is its own kind: raised while unstamped, on his turn, and his
// "Pass once and push" is what revert-check reads back (ab undo-pass <sha>). Synthetic ids and shas only.
const SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const OLD = '1111111aaaaaaa';
const env = (db: string) => ({ ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_NO_FORWARD: '1', AB_FILE: '' });
const run = (db: string, args: string[], input?: string) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: env(db), encoding: 'utf8', ...(input !== undefined ? { input } : {}) });
const fresh = () => { const dir = mkdtempSync(join(tmpdir(), 'ab-undo-pass-')); const db = join(dir, 'board.db'); open(db).close(); return { dir, db }; };
const boardOf = (db: string) => JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
const report = (head = SHA) => ({
  ok: false, head: 'HEAD', head_oid: head,
  files: [
    { path: 'app/Services/LunchService.php', status: 'M', reasons: ['undoes hunks from base'], hunks: [
      { header: '@@ -40,3 +40,5 @@', old_start: 40, old_count: 3, new_start: 40, new_count: 5, reason: 'undoes hunks from base', sample_lines: ['-        $skip = false;'] },
      { header: '@@ -88,2 +90,1 @@', old_start: 88, old_count: 2, new_start: 90, new_count: 1, reason: 'undoes hunks from base', sample_lines: ['-        return $lunch;'] },
    ] },
    { path: 'tests/Feature/LunchTest.php', status: 'M', reasons: ['undoes hunks from base'], hunks: [
      { header: '@@ -12,1 +12,2 @@', old_start: 12, old_count: 1, new_start: 12, new_count: 2, reason: 'undoes hunks from base', sample_lines: ['-    $this->skip();'] },
    ] },
  ],
});
const PROSE = {
  title: 'Lunch skip fix needs a one-time undo pass',
  context: 'The undo check flagged 3 hunks where the lunch skip fix rewrites code from dev on purpose, as the plan says. Nothing else on the branch is flagged.',
};
const hunks = () => (undoHunksOf(report(), SHA) as { hunks: any[] }).hunks;
const build = (db: string, dir: string, extra: string[] = [], prose: object = PROSE, rep: object = report()) => {
  const f = join(dir, 'revert-check.json'); writeFileSync(f, JSON.stringify(rep));
  return run(db, ['build', 'undo-pass', '--bot', 'Engineer', '--pr', '9378', '--sha', SHA, '--flagged', f, ...extra], JSON.stringify(prose));
};

test('builder: fixed question and options, the exact sha and PR, and the flagged hunks listed on the card and kept for revert-check', () => {
  const b = buildCard('undo-pass', PROSE, { bot: 'Engineer', pr: 9378, sha: SHA, hunks: hunks() });
  assert.equal(b.ok, true, JSON.stringify(!b.ok && b.errors));
  const c = b.card;
  assert.equal(c.kind, 'undo_pass');
  assert.equal(cardKindOf(c), 'undo_pass');
  assert.equal(c.id, 'engineer-pr-9378-undo-pass');
  assert.equal(c.sha, SHA);
  assert.equal(c.group, '#9378');
  assert.deepEqual(c.options.map((o: any) => [o.id, o.label]), [['pass-once-and-push', 'Pass once and push'], ['hold', 'Hold']]);
  assert.equal(c.recommendation, undefined, 'no preselected answer');
  assert.match(c.question, /^Let the undo check pass these 3 hunks once and push abcdef123 to \[#9378\]\(https:\/\/github\.com\/ROWSHR\/rows-backend\/pull\/9378\)\?$/);
  assert.deepEqual(c.details.at(-1), { label: 'Flagged hunks', items: [
    'app/Services/LunchService.php (lines -40,3 +40,5)', 'app/Services/LunchService.php (lines -88,2 +90,1)', 'tests/Feature/LunchTest.php (lines -12,1 +12,2)'] });
  assert.deepEqual(c.undo_pass, { pr: 9378, hunks: hunks() });
  assert.match(c.what_happens_after, /these 3 hunks through on abcdef123 only/);
  assert.ok(cardSchema('undo-pass').kinds['undo-pass'].example.card.kind === 'undo_pass');
});

test('builder: refuses written options or question, a missing sha / PR / hunks, and a revert-check report for another commit', () => {
  const opt = buildCard('undo-pass', { ...PROSE, options: [{ label: 'Yes', happens: 'x' }, { label: 'No', happens: 'y' }] }, { bot: 'Engineer', pr: 9378, sha: SHA, hunks: hunks() });
  assert.equal(opt.ok, false);
  assert.ok(!opt.ok && opt.errors.some((e) => /fixed question and options/.test(e.message)));
  const bare = buildCard('undo-pass', PROSE, { bot: 'Engineer' });
  assert.equal(bare.ok, false);
  const codes = !bare.ok ? bare.errors.map((e) => e.message).join(' | ') : '';
  assert.match(codes, /need the commit/); assert.match(codes, /need --pr N/); assert.match(codes, /need the flagged hunks/);
  assert.match((undoHunksOf(report('9999999aaaaaaa'), SHA) as any).error, /report is for 9999999aa, not abcdef123/);
  assert.match((undoHunksOf({ head_oid: SHA, files: [] }, SHA) as any).error, /flagged nothing/);
});

test('raise: an undo-pass card for an unstamped sha posts and is on Eric\'s turn (an older stamp does not hide it); a push card for that sha is still refused', () => {
  const { dir, db } = fresh();
  assert.equal(run(db, ['stamp', '#9378', OLD]).status, 0);
  const r = build(db, dir, ['--raise']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stderr, /^POSTED card engineer-pr-9378-undo-pass/m);
  const b = boardOf(db);
  const c = b.decisions.find((d: any) => d.id === 'engineer-pr-9378-undo-pass');
  assert.deepEqual(ericsTurn(c, b), { open: true });
  assert.equal(JSON.parse(run(db, ['show', c.id, '--json']).stdout).status, 'open');
  // The same commit as a push card: still refused, nothing written.
  const push = run(db, ['build', 'push', '--bot', 'Engineer', '--pr', '9378', '--sha', SHA, '--raise'], JSON.stringify({ title: 'Lunch skip fix ready to push', context: PROSE.context }));
  assert.equal(push.status, 2, push.stderr);
  assert.match(push.stderr + push.stdout, /unstamped_commit|isn't stamped|push_card_retired/);
  assert.equal(boardOf(db).decisions.filter((d: any) => d.sha === SHA).length, 1);
  // A hand-written kind:undo_pass card must carry the hunks and the two fixed options.
  const hand = { ...c, id: 'engineer-pr-9378-undo-pass-2', options: [{ id: 'push', label: 'Push' }, { id: 'hold', label: 'Hold' }] };
  delete hand.created_at; delete hand.updated_at; delete hand.glance;
  const bad = run(fresh().db, ['raise', '--bot', 'Engineer', JSON.stringify(hand)]);
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /exactly the options pass-once-and-push and hold/);
});

test('stale: stamping the same sha keeps it; stamping a different sha (or a new PR head) hides it', () => {
  const { dir, db } = fresh();
  assert.equal(build(db, dir, ['--raise']).status, 0);
  const id = 'engineer-pr-9378-undo-pass';
  assert.equal(run(db, ['stamp', '#9378', SHA.slice(0, 9)]).status, 0);
  assert.equal(JSON.parse(run(db, ['show', id, '--json']).stdout).status, 'open');
  const moved = JSON.parse(run(db, ['heads', '#9378', '2222222bbbbbbb']).stdout);
  assert.deepEqual(moved.superseded, [id]);
  const shown = JSON.parse(run(db, ['show', id, '--json']).stdout);
  assert.equal(shown.status, 'closed');
  assert.match(shown.why, /^stale: PR head is now 2222222bb/);
});

test('ab undo-pass <sha>: only Eric\'s "Pass once and push" on a card for that exact sha passes its hunks; Hold and other shas pass nothing', () => {
  const { dir, db } = fresh();
  assert.equal(build(db, dir, ['--raise']).status, 0);
  const passes = (sha: string) => JSON.parse(run(db, ['undo-pass', sha]).stdout).passes;
  assert.deepEqual(passes(SHA), [], 'unanswered: no pass');
  assert.equal(run(db, ['answer', 'engineer-pr-9378-undo-pass', 'pass-once-and-push', '--by', 'app']).status, 0);
  const got = passes(SHA.slice(0, 12));
  assert.equal(got.length, 1);
  assert.equal(got[0].id, 'engineer-pr-9378-undo-pass');
  assert.equal(got[0].pr, 9378);
  assert.equal(got[0].answered_by, 'app');
  assert.deepEqual(got[0].hunks, hunks());
  assert.deepEqual(passes('2222222bbbbbbb'), [], 'another commit: no pass');
  assert.equal(run(db, ['undo-pass', 'not-a-sha']).status, 2);

  const two = fresh();
  assert.equal(build(two.db, two.dir, ['--raise']).status, 0);
  assert.equal(run(two.db, ['answer', 'engineer-pr-9378-undo-pass', 'hold', '--by', 'app']).status, 0);
  assert.deepEqual(JSON.parse(run(two.db, ['undo-pass', SHA]).stdout).passes, [], 'Hold: no pass');
});
