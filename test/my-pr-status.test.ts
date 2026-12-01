import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAllMine, classifyMine, waitRank, PR_STALLED_AFTER_MS, type MyPrCtx, type MyPrRow } from '../src/my-pr-status.ts';

// Synthetic PRs only (acme/widgets). NOW is fixed; the model never reads a clock.
const NOW = new Date('2026-11-30T15:00:00Z');
const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const pr = (over: Partial<MyPrRow> = {}): MyPrRow => ({
  repo_full: 'acme/widgets', number: 12, link: 'https://github.com/acme/widgets/pull/12', state: 'ready', ci: 'passing', branch: 'feat', base: 'dev',
  updated_at: ago(1), checks: { pending: 0, failed: 0, failing: [] }, unresolved_count: 0, mergeable: 'MERGEABLE', ...over,
});
const ctx = (over: Partial<MyPrCtx> = {}): MyPrCtx => ({ cards: [], productStage: null, qaOwed: false, touch: null, ...over });
const card = (id: string, over: Record<string, unknown> = {}) => ({ id, title: `Card ${id}`, open: true, at: ago(2), ...over });
const run = (p: MyPrRow, c: MyPrCtx) => classifyMine(p, c, NOW);

test('reviewers only: ready, green, nothing open is calm and waits on reviewers', () => {
  const s = run(pr({ other_requested: ['sam'] }), ctx());
  assert.equal(s.waiting_on, 'reviewers');
  assert.deepEqual(s.blockers.map((b) => b.who), ['reviewers']);
  assert.match(s.blockers[0].label, /sam/);
  assert.equal(waitRank(s), 2);
  assert.equal(s.stalled, null);
});

test('stage: draft, ready, approved; a draft with nothing in the way waits on Eric, an approved one is ready to merge', () => {
  assert.equal(run(pr({ state: 'draft' }), ctx()).stage, 'draft');
  assert.equal(run(pr({ state: 'draft' }), ctx()).waiting_on, 'eric');
  const a = run(pr({ state: 'approved' }), ctx());
  assert.deepEqual([a.stage, a.waiting_on, a.blockers[0].label], ['approved', 'eric', 'Approved: ready to merge']);
  assert.equal(run(pr({ state: 'changes requested', changes_requested_by: ['sam'] }), ctx()).stage, 'ready');
});

test('failing CI names each check; the fixer is not CI but the chip is', () => {
  const s = run(pr({ ci: 'failing', checks: { pending: 0, failed: 3, failing: ['contract-tests', 'lint'] } }), ctx());
  assert.deepEqual(s.blockers.map((b) => [b.who, b.label]), [['ci', 'contract-tests failing'], ['ci', 'lint failing'], ['ci', '1 more check failing']]);
  assert.equal(s.waiting_on, 'ci');
});

test('pending checks are named by count and rank below everything but reviewers', () => {
  const s = run(pr({ ci: 'pending', checks: { pending: 2, failed: 0, failing: [] } }), ctx());
  assert.deepEqual(s.blockers.map((b) => b.label), ['2 checks still running']);
  assert.equal(s.waiting_on, 'ci');
});

test('merge conflicts and review comments are Engineer\'s to fix', () => {
  const s = run(pr({ mergeable: 'CONFLICTING', unresolved_count: 3, state: 'changes requested', changes_requested_by: ['sam'] }), ctx());
  assert.deepEqual(s.blockers.map((b) => [b.who, b.label]), [['engineer', 'Merge conflicts'], ['engineer', 'Changes requested by sam'], ['engineer', '3 review comments to deal with']]);
  assert.equal(run(pr({ unresolved_count: 1 }), ctx()).blockers[0].label, '1 review comment to deal with');
});

test('an open card for Eric comes first, links to the card, and covers the review comments', () => {
  const s = run(pr({ unresolved_count: 2, ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } }), ctx({ cards: [card('push-ok')] }));
  assert.deepEqual(s.blockers.map((b) => [b.who, b.label]), [['eric', 'Card push-ok'], ['ci', 'lint failing']]);
  assert.equal(s.blockers[0].link, '#decision/push-ok');
  assert.equal(s.waiting_on, 'eric');
  assert.equal(waitRank(s), 0);
});

test('an answered card is not a blocker', () => {
  assert.equal(run(pr(), ctx({ cards: [card('old', { open: false })] })).waiting_on, 'reviewers');
});

test('product: the Planner stage, or a Slack post on a tied card with nothing newer', () => {
  const stage = run(pr(), ctx({ productStage: { link: 'https://slack.example/p1' } }));
  assert.deepEqual([stage.waiting_on, stage.blockers[0].link], ['product', 'https://slack.example/p1']);
  const posted = card('ask', { open: false, posted: { at: ago(5), link: 'https://slack.example/p2' } });
  assert.equal(run(pr(), ctx({ cards: [posted] })).waiting_on, 'product');
  const followed = [posted, card('next', { open: false, at: ago(1) })];
  assert.equal(run(pr(), ctx({ cards: followed })).waiting_on, 'reviewers');
});

test('QA owes a look at the current head', () => {
  assert.deepEqual(run(pr(), ctx({ qaOwed: true })).blockers.map((b) => b.who), ['qa']);
});

test('priority: eric > ci failing > conflicts > comments > product > qa > base > note > engineer touch > pending > reviewers', () => {
  const p = pr({ ci: 'failing', checks: { pending: 1, failed: 1, failing: ['lint'] }, mergeable: 'CONFLICTING', unresolved_count: 1, base: 'feat-a', branch: 'feat-b' });
  const base = pr({ number: 11, branch: 'feat-a', link: 'https://github.com/acme/widgets/pull/11' });
  const c = ctx({ productStage: {}, qaOwed: true, touch: ago(1), note: { bot: 'Engineer', waiting_on: 'engineer', note: 'on it', card: null, set_at: ago(1) } });
  const [s] = [...classifyAllMine([p], [base], (x) => (x === p ? c : ctx()), NOW).values()];
  assert.deepEqual(s.blockers.map((b) => b.who), ['ci', 'engineer', 'engineer', 'product', 'qa', 'base', 'engineer']);
  const withCard = classifyMine(p, { ...c, cards: [card('q')] }, NOW);
  assert.equal(withCard.blockers[0].who, 'eric');
  // the touch is not listed once a note stands in for it, and pending checks come after both
  const quiet = run(pr({ ci: 'pending', checks: { pending: 1, failed: 0, failing: [] } }), ctx({ touch: ago(1) }));
  assert.deepEqual(quiet.blockers.map((b) => b.label), ['Engineer working on it', '1 check still running']);
});

test('Engineer touch older than a day is not "working on it"; it makes the PR stalled instead', () => {
  const s = run(pr({ updated_at: ago(60) }), ctx({ touch: ago(50), cards: [card('c', { open: false, at: ago(55) })] }));
  assert.equal(s.waiting_on, 'reviewers');
  assert.equal(s.stalled, null, 'reviewers-only is never stalled');
  const t = run(pr({ updated_at: ago(60), ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } }), ctx({ touch: ago(50) }));
  assert.deepEqual(t.stalled, { since: ago(50) });
});

test('stalled: nothing for a day and not just reviewers; any recent signal clears it', () => {
  const old = pr({ updated_at: ago(49), state: 'draft' });
  assert.deepEqual(run(old, ctx()).stalled, { since: ago(49) });
  assert.equal(run(old, ctx({ touch: ago(2) })).stalled, null);
  assert.equal(run(old, ctx({ cards: [card('c', { at: ago(3) })] })).stalled, null);
  assert.equal(run(pr({ updated_at: new Date(NOW.getTime() - PR_STALLED_AFTER_MS + 60_000).toISOString(), state: 'draft' }), ctx()).stalled, null);
});

test('a note decides only when nothing derived does, and links its card', () => {
  const note = { bot: 'Engineer', waiting_on: 'product' as const, note: 'asked about the rounding rule', card: 'ask-1', set_at: ago(1) };
  const s = run(pr(), ctx({ note }));
  assert.equal(s.waiting_on, 'product');
  assert.equal(s.blockers[0].link, '#decision/ask-1');
  assert.deepEqual(s.note, { bot: 'Engineer', text: note.note, set_at: note.set_at, card: 'ask-1', waiting_on: 'product', stale: false, disagrees: false });
});

test('derived signals beat a note that disagrees, and the note is flagged', () => {
  const note = { bot: 'Engineer', waiting_on: 'reviewers' as const, note: 'waiting on review', card: null, set_at: ago(1) };
  const failing = run(pr({ ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } }), ctx({ note }));
  assert.equal(failing.waiting_on, 'ci');
  assert.equal(failing.note?.disagrees, true);
  const agrees = run(pr({ ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } }), ctx({ note: { ...note, waiting_on: 'ci' } }));
  assert.equal(agrees.note?.disagrees, false);
  assert.equal(run(pr(), ctx({ cards: [card('c')], note })).waiting_on, 'eric');
  assert.equal(run(pr({ mergeable: 'CONFLICTING' }), ctx({ note })).waiting_on, 'engineer');
});

test('a note is out of date after a day, or when the PR changed after it', () => {
  const mk = (set_at: string) => ({ bot: 'Engineer', waiting_on: 'qa' as const, note: 'n', card: null, set_at });
  assert.equal(run(pr({ updated_at: ago(30) }), ctx({ note: mk(ago(25)) })).note?.stale, true);
  assert.equal(run(pr({ updated_at: ago(1) }), ctx({ note: mk(ago(3)) })).note?.stale, true);
  assert.equal(run(pr({ updated_at: ago(5) }), ctx({ note: mk(ago(3)) })).note?.stale, false);
});

test('stacked PR: a base blocker links the base PR and says what the base waits on', () => {
  const top = pr({ number: 13, branch: 'feat-b', base: 'feat-a', link: 'https://github.com/acme/widgets/pull/13' });
  const bottom = pr({ number: 12, branch: 'feat-a', ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] }, link: 'https://github.com/acme/widgets/pull/12' });
  const all = classifyAllMine([top, bottom], [], () => ctx(), NOW);
  const b = all.get(top)!;
  assert.equal(b.waiting_on, 'base');
  assert.deepEqual(b.blockers[0], { who: 'base', label: 'Stacked on #12 (not merged), which is waiting on CI', link: bottom.link });
  assert.equal(all.get(bottom)!.waiting_on, 'ci');
});

test('base owned by someone else, a merged base and a default base', () => {
  const top = pr({ number: 13, branch: 'feat-b', base: 'feat-a' });
  const theirs = { ...pr({ number: 9, branch: 'feat-a', link: 'https://github.com/acme/widgets/pull/9' }) };
  const s = classifyAllMine([top], [theirs], () => ctx(), NOW).get(top)!;
  assert.equal(s.blockers[0].label, 'Stacked on #9 (not merged)');
  assert.equal(classifyAllMine([top], [], () => ctx(), NOW).get(top)!.waiting_on, 'reviewers', 'no open PR for the base branch: not stacked');
  assert.equal(classifyAllMine([pr({ base: 'main' })], [pr({ branch: 'main', number: 99 })], () => ctx(), NOW).values().next().value!.waiting_on, 'reviewers');
  const other = pr({ number: 9, branch: 'feat-a', repo_full: 'acme/gadgets' });
  assert.equal(classifyAllMine([top], [other], () => ctx(), NOW).get(top)!.waiting_on, 'reviewers', 'a branch of the same name in another repo is not the base');
});

test('two PRs that name each other as base do not loop', () => {
  const a = pr({ number: 1, branch: 'a', base: 'b' }), b = pr({ number: 2, branch: 'b', base: 'a' });
  const all = classifyAllMine([a, b], [], () => ctx(), NOW);
  assert.equal(all.size, 2);
});

test('waitRank: you first, anyone else next, reviewers last', () => {
  assert.deepEqual((['eric', 'ci', 'engineer', 'product', 'qa', 'base', 'reviewers'] as const).map((w) => waitRank({ waiting_on: w })), [0, 1, 1, 1, 1, 1, 2]);
});
