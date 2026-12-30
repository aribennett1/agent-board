// QA is not fully re-reviewing a push that only merges the base (card eggbot-bots-wasted-wakes-summaries-devmerge, Eric, Dec 30 2026 10:21 AM ET).
// Replays the real #1942 / #2846 history in test/fixtures/merge-fixtures.json (parents, conflicted files, files differing from the clean merge,
// pulled read-only from the rows-backend clone), then checks the git side on deterministic temp repos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { checkBaseMergePush, classifyBaseMergePush, LIGHT_EXTRA_MAX, type BaseMergeInput, type MergeFacts } from '../src/merge-pass.ts';
import { runReviewPushWatch, type PushPayload } from '../src/review-push-watch.ts';

type Json = Record<string, any>;
type Fx = { sha: string; parents: string[]; message: string; clean_merge_tree?: string; conflicted?: string[]; differs_from_clean_merge?: string[] };
const FX = JSON.parse(readFileSync(new URL('./fixtures/merge-fixtures.json', import.meta.url), 'utf8')) as Fx[];
const full = (short: string) => { const f = FX.find((x) => x.sha.startsWith(short)); assert.ok(f, short); return f.sha; };
/** The fixture as commit facts. Every merge in it merges the PR's base (dev for #1942, the stack parent for #2846): on_base. A parent with no row is unknown. */
const facts = (sha: string): MergeFacts | null => {
  const f = FX.find((x) => x.sha === sha || x.sha.startsWith(sha));
  if (!f) return null;
  return { sha: f.sha, parents: f.parents, on_base: f.parents.length === 2, conflicted: f.conflicted ?? [], differs: f.differs_from_clean_merge ?? [], hunks: f.differs_from_clean_merge?.map((p) => `diff --git a/${p} b/${p}\n`).join('') ?? '' };
};
const parent = (short: string, i = 0) => FX.find((x) => x.sha.startsWith(short))!.parents[i];

test('the real merges: conflict-only and small merge adaptations are light, #2846 ecdd113 hand edits and any commit of the PR\'s own are full', () => {
  // 6d68934: conflict only, the conflicted file is the only one differing from the clean merge.
  const d = classifyBaseMergePush(parent('6d68934'), full('6d68934'), facts);
  assert.equal(d.status, 'light');
  assert.ok(d.status === 'light');
  assert.deepEqual(d.files, ['tests/Unit/Services/PolicyEligibility/PolicyAssignmentEligibilityEngineTest.php']);
  assert.deepEqual(d.extra, []);
  assert.equal(d.from, '46e3542cd7473ceb2570e33a74ef9f25f2f1d1f8');
  // 4670e1d: one conflicted test plus 2 adaptations (dev's site time zones) -> light, scoped to all 3.
  const a = classifyBaseMergePush('e1d3c5337dff48675da6d3a13aac6e99f0a8e0b0', full('4670e1d'), facts);
  assert.ok(a.status === 'light');
  assert.deepEqual(a.files.sort(), ['app/Services/Timecard/Regular/RegularHoursLabelingService.php', 'app/Services/Timecard/SalariedStandardHours.php', 'tests/Unit/Controllers/Api/TimecardEntries/PayBreakdownControllerTest.php']);
  assert.deepEqual(a.extra.sort(), ['app/Services/Timecard/Regular/RegularHoursLabelingService.php', 'app/Services/Timecard/SalariedStandardHours.php']);
  // 8690be0 (1 extra), 02b332d (1), 46e3542 (1), 76bb29b (conflict only), 9d5259f (no conflict, 3 test files): light.
  for (const s of ['8690be0', '02b332d', '46e3542', '76bb29b', '9d5259f']) assert.equal(classifyBaseMergePush(parent(s), full(s), facts).status, 'light', s);
  assert.equal(LIGHT_EXTRA_MAX, 5);
  // A burst of merges is one decision over the whole range: e1d3c53..02b332d is three dev merges.
  const burst = classifyBaseMergePush('e1d3c5337dff48675da6d3a13aac6e99f0a8e0b0', full('02b332d'), facts);
  assert.ok(burst.status === 'light' && burst.merges === 3);
  // #2846 ecdd113: merge of the stack parent, 18 conflicted, 41 differing: 23 hand-edited files outside the conflicts -> full (QA found a new c2 there).
  const e = classifyBaseMergePush(parent('ecdd113'), full('ecdd113'), facts);
  assert.ok(e.status === 'full' && e.step === 'hand_edits', JSON.stringify(e));
  assert.match(e.reason, /23 files outside its 18 conflicted/);
  // A commit of the PR's own: 6862cda (a new finding there), 3e3f96f; and a range with one inside (02b332d..9d5259f holds 3e3f96f).
  assert.equal(classifyBaseMergePush(parent('6862cda'), full('6862cda'), facts).status, 'full');
  assert.equal(classifyBaseMergePush(parent('3e3f96f'), full('3e3f96f'), facts).status, 'full');
  assert.equal(classifyBaseMergePush(full('02b332d'), full('9d5259f'), facts).status, 'full');
  // Doubt: an unknown commit, or prev not on the first-parent line.
  assert.equal(classifyBaseMergePush(parent('6d68934'), 'abcdef1234567', facts).status, 'full');
  assert.equal(classifyBaseMergePush('1111111', full('6d68934'), facts).status, 'full');
});

// ---------- the watcher ----------

const cfg = loadReviewPushConfig({});
const NOW = new Date('2026-12-30T16:00:00.000Z');
const BASE: Record<number, string> = { 1942: 'dev', 2846: 'alexg/rows-6917-unpaid-time-off-employee-schedule' };

/** One review-push pass for PR `n` moving from `prev` (the head QA was last handed) to `head`, with QA's verdict FAIL at prev (no merge pass). */
async function pass(n: number, prev: string, head: string) {
  const db = open(':memory:');
  db.prepare('INSERT INTO review_push_seen (repo, pr, last_sha, skipped, updated_at) VALUES (?, ?, ?, 0, ?)').run(cfg.repo, n, prev, NOW.toISOString());
  const sent: PushPayload[] = [];
  const gh = async (args: string[]) => {
    if (args[0] === 'pr') return JSON.stringify([{ number: n, url: `https://github.com/ROWSHR/rows-backend/pull/${n}`, title: `PR ${n}`, headRefOid: head, baseRefName: BASE[n], author: { login: 'teammate' } }]);
    if (/compare\//.test(args[1])) { const f = FX.find((x) => x.sha === head); return JSON.stringify({ total_commits: 1, commits: [{ sha: head, parents: (f?.parents ?? []).map((sha) => ({ sha })), commit: { message: f?.message ?? '' } }] }); }
    if (/pulls\/\d+\/commits$/.test(args[1])) return head;
    return '';
  };
  const seen: BaseMergeInput[] = [];
  const r = await runReviewPushWatch(db, {
    gh, send: async (p) => (sent.push(p), true), now: () => NOW, config: cfg,
    mergePass: () => ({ status: 'none', step: 'records', reason: 'QA did not pass the earlier head' }), // QA's verdict was FAIL
    noop: () => null, unchangedEdits: () => false, lastQaCall: null,
    baseMerge: (p) => (seen.push(p), checkBaseMergePush(p, { facts })),
  });
  const activity = db.prepare("SELECT kind, text FROM activity_log WHERE kind = 'review_push_skip'").all() as Json[];
  return { r, sent, seen, activity, ledger: db.prepare('SELECT last_sha, skipped FROM review_push_seen WHERE pr = ?').get(n) as Json };
}

test('#1942 dev merges after a FAIL get a light merge_delta wake, never a full re-review: 4670e1d, 8690be0, 6d68934', async () => {
  for (const [prev, head] of [['e1d3c5337dff48675da6d3a13aac6e99f0a8e0b0', full('4670e1d')], [full('4670e1d'), full('8690be0')], [full('46e3542'), full('6d68934')]]) {
    const { r, sent, seen } = await pass(1942, prev, head);
    assert.deepEqual(seen.map((s) => [s.prev, s.head, s.base]), [[prev, head, 'dev']]);
    assert.equal(r.woke.length, 1, head);
    const p = sent[0].prs[0];
    assert.ok(p.merge_delta, `${head.slice(0, 7)} is scoped by merge_delta`);
    assert.equal(p.merge_delta!.from, prev);
    assert.deepEqual(p.merge_delta!.files.sort(), [...FX.find((x) => x.sha === head)!.differs_from_clean_merge!].sort());
    assert.match(sent[0].text, /base merge only: review just merge_delta/);
    assert.match(sent[0].instruction, /only merges of its base came since merge_delta\.from \(whatever your verdict there\)/);
  }
});

test('#2846 ecdd113 (stack-parent merge with 23 hand-edited files) and the #1942 pushes of the PR\'s own (6862cda, 3e3f96f) get the full re-review', async () => {
  for (const [n, head] of [[2846, full('ecdd113')], [1942, full('6862cda')], [1942, full('3e3f96f')]] as [number, string][]) {
    const { r, sent } = await pass(n, parent(head.slice(0, 7)), head);
    assert.equal(r.woke.length, 1, head);
    assert.equal(sent[0].prs[0].merge_delta, undefined, `${head.slice(0, 7)}: full re-review, no merge_delta`);
    assert.equal(sent[0].prs[0].prev_sha, parent(head.slice(0, 7)));
  }
});

test('a base-merge-only push equal to its clean merges is skipped like the other no-op pushes: ledger skipped, one activity line', async () => {
  const clean = (sha: string): MergeFacts | null => (sha === 'c0ffee1' ? { sha, parents: ['beef001', 'dddd001'], on_base: true, conflicted: [], differs: [] } : null);
  const db = open(':memory:');
  db.prepare('INSERT INTO review_push_seen (repo, pr, last_sha, skipped, updated_at) VALUES (?, 1942, ?, 0, ?)').run(cfg.repo, 'beef001', NOW.toISOString());
  const sent: PushPayload[] = [];
  const gh = async (args: string[]) => (args[0] === 'pr' ? JSON.stringify([{ number: 1942, url: 'https://github.com/ROWSHR/rows-backend/pull/1942', title: 'PR', headRefOid: 'c0ffee1', baseRefName: 'dev', author: { login: 'teammate' } }]) : '');
  const r = await runReviewPushWatch(db, { gh, send: async (p) => (sent.push(p), true), now: () => NOW, config: cfg, mergePass: () => ({ status: 'none', step: 'records', reason: 'fail' }), noop: () => null, lastQaCall: null, baseMerge: (p) => checkBaseMergePush(p, { facts: clean }) });
  assert.equal(sent.length, 0);
  assert.deepEqual(r.noop.map((p) => [p.reason, p.from]), [['clean_base_merge', 'beef001']]);
  assert.deepEqual({ ...(db.prepare('SELECT last_sha, skipped FROM review_push_seen WHERE pr = 1942').get() as Json) }, { last_sha: 'c0ffee1', skipped: 1 });
  const lines = db.prepare("SELECT text FROM activity_log WHERE kind = 'review_push_skip'").all() as Json[];
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /only merges of the base since then, each the same tree as its clean merge/);
});

// ---------- git: temp repos ----------

function repo(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-merge-rereview-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env }).trim();
  const write = (file: string, text: string) => writeFileSync(join(dir, file), text);
  const commit = (file: string, text: string, msg = file) => { write(file, text); git('add', '-A'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
  const onDev = (f: () => void) => { git('checkout', '-q', 'dev'); f(); git('update-ref', 'refs/remotes/origin/dev', 'HEAD'); git('checkout', '-q', 'feature'); };
  git('init', '-q', '-b', 'dev');
  for (let i = 0; i < 8; i++) write(`f${i}.php`, `<?php // ${i}\n`);
  commit('base.php', 'a\nb\nc\n');
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  git('checkout', '-qb', 'feature');
  const handed = commit('base.php', 'a\nFEATURE\nc\n', 'feature work'); // the head QA was handed (and failed)
  return { dir, git, write, commit, onDev, handed };
}
const input = (prev: string, head: string): BaseMergeInput => ({ repo: 'ROWSHR/rows-backend', pr: 7, base: 'dev', prev, head });
const noFetch = { fetch: () => {} };

test('git: a clean dev merge is clean; a resolved conflict is light on the conflicted file; extra adaptations up to the cap are light, past it full', (t) => {
  const r = repo(t);
  r.onDev(() => r.commit('dev.php', 'dev\n'));
  r.git('merge', '--no-ff', '-qm', 'Merge dev', 'dev');
  const m1 = r.git('rev-parse', 'HEAD');
  assert.deepEqual(checkBaseMergePush(input(r.handed, m1), { repoDir: r.dir, ...noFetch }), { status: 'clean', from: r.handed, merges: 1 });

  // dev changes the same line: a conflict, resolved by hand.
  r.onDev(() => r.commit('base.php', 'a\nDEV\nc\n'));
  const conflictMerge = (extra: number) => {
    try { r.git('merge', '--no-ff', '-q', 'dev'); } catch { /* conflict */ }
    r.write('base.php', 'a\nFEATURE+DEV\nc\n');
    for (let i = 0; i < extra; i++) r.write(`f${i}.php`, `<?php // ${i} adapted\n`);
    r.git('add', '-A');
    r.git('commit', '-qm', 'Merge dev');
    return r.git('rev-parse', 'HEAD');
  };
  const m2 = conflictMerge(0);
  const light = checkBaseMergePush(input(m1, m2), { repoDir: r.dir, ...noFetch });
  assert.ok(light.status === 'light', JSON.stringify(light));
  assert.deepEqual([light.files, light.conflicted, light.extra], [['base.php'], ['base.php'], []]);
  assert.match(light.hunks, /\+FEATURE\+DEV/);
  // The whole range from the head QA was handed: two merges, one decision.
  const both = checkBaseMergePush(input(r.handed, m2), { repoDir: r.dir, ...noFetch });
  assert.ok(both.status === 'light' && both.merges === 2);

  // A conflict plus LIGHT_EXTRA_MAX adaptations in files that did not conflict: still light, scoped to all of them.
  r.onDev(() => r.commit('base.php', 'a\nDEV2\nc\n'));
  const m3 = conflictMerge(LIGHT_EXTRA_MAX);
  const l3 = checkBaseMergePush(input(m2, m3), { repoDir: r.dir, ...noFetch });
  assert.ok(l3.status === 'light' && l3.extra.length === LIGHT_EXTRA_MAX && l3.files.length === LIGHT_EXTRA_MAX + 1, JSON.stringify(l3));

  // One more than the cap: real work, full re-review.
  r.onDev(() => r.commit('base.php', 'a\nDEV3\nc\n'));
  r.git('reset', '-q', '--hard', m3);
  try { r.git('merge', '--no-ff', '-q', 'dev'); } catch { /* conflict */ }
  r.write('base.php', 'a\nFEATURE+DEV3\nc\n');
  for (let i = 0; i < LIGHT_EXTRA_MAX + 1; i++) r.write(`f${i}.php`, `<?php // ${i} rewritten\n`);
  r.git('add', '-A');
  r.git('commit', '-qm', 'Merge dev');
  const m4 = r.git('rev-parse', 'HEAD');
  const f4 = checkBaseMergePush(input(m3, m4), { repoDir: r.dir, ...noFetch });
  assert.ok(f4.status === 'full' && f4.step === 'hand_edits', JSON.stringify(f4));
});

test('git: a commit of the PR\'s own, a merge of another branch, or an unknown commit is a full re-review', (t) => {
  const r = repo(t);
  const own = r.commit('feature.php', 'more\n', 'more feature work');
  assert.equal(checkBaseMergePush(input(r.handed, own), { repoDir: r.dir, ...noFetch }).status, 'full');
  // A dev merge on top of an own commit: the own commit is still in the range.
  r.onDev(() => r.commit('dev.php', 'dev\n'));
  r.git('merge', '--no-ff', '-qm', 'Merge dev', 'dev');
  assert.equal(checkBaseMergePush(input(r.handed, r.git('rev-parse', 'HEAD')), { repoDir: r.dir, ...noFetch }).status, 'full');
  // Another branch merged in.
  const before = r.git('rev-parse', 'HEAD');
  r.git('checkout', '-qb', 'other', 'dev~1');
  r.commit('other.php', 'x\n');
  r.git('checkout', '-q', 'feature');
  r.git('merge', '--no-ff', '-qm', 'Merge branch other', 'other');
  assert.equal(checkBaseMergePush(input(before, r.git('rev-parse', 'HEAD')), { repoDir: r.dir, ...noFetch }).status, 'full');
  assert.equal(checkBaseMergePush(input(before, 'abcdef1234567890'), { repoDir: r.dir, ...noFetch }).status, 'full');
  assert.equal(checkBaseMergePush(input(before, r.git('rev-parse', 'HEAD')), { repoDir: '/nonexistent/clone', ...noFetch }).status, 'full');
});
