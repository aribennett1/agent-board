import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAllMine, classifyMine, hasEric, reviewersOnly, waitRank, PR_STALLED_AFTER_MS, type MyPrCtx, type MyPrRow } from '../src/my-pr-status.ts';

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
const whos = (s: { blockers: { who: string }[] }) => s.blockers.map((b) => b.who);
const note = (waiting_on: ('eric' | 'product' | 'qa' | 'ci' | 'base' | 'engineer' | 'reviewers')[], over: Record<string, unknown> = {}) => ({ bot: 'Engineer', waiting_on, note: 'n', card: null, set_at: ago(1), ...over });

test('reviewers only: ready, green, nothing open is calm and waits on reviewers', () => {
  const s = run(pr({ other_requested: ['sam'] }), ctx());
  assert.deepEqual(whos(s), ['reviewers']);
  assert.equal(reviewersOnly(s.blockers), true);
  assert.match(s.blockers[0].label, /sam/);
  assert.equal(waitRank(s), 2);
  assert.equal(s.stalled, null);
});

test('stage: draft, ready, approved; a draft with nothing in the way waits on Eric, an approved one is ready to merge', () => {
  assert.equal(run(pr({ state: 'draft' }), ctx()).stage, 'draft');
  assert.equal(hasEric(run(pr({ state: 'draft' }), ctx()).blockers), true);
  assert.equal(run(pr({ state: 'draft' }), ctx()).blockers[0].label, "Draft: nothing blocking, mark ready when you're happy");
  const a = run(pr({ state: 'approved' }), ctx());
  assert.deepEqual([a.stage, whos(a), a.blockers[0].label], ['approved', ['eric'], 'Approved: ready to merge']);
  assert.equal(run(pr({ state: 'changes requested', changes_requested_by: ['sam'] }), ctx()).stage, 'ready');
});

test('failing CI names each check; the fixer is not CI but the chip is', () => {
  const s = run(pr({ ci: 'failing', checks: { pending: 0, failed: 3, failing: ['contract-tests', 'lint'] } }), ctx());
  assert.deepEqual(s.blockers.map((b) => [b.who, b.label]), [['ci', 'contract-tests failing'], ['ci', 'lint failing'], ['ci', '1 more check failing']]);
  assert.deepEqual(whos(s), ['ci', 'ci', 'ci']);
});

test('pending checks are named by count and rank below everything but reviewers', () => {
  const s = run(pr({ ci: 'pending', checks: { pending: 2, failed: 0, failing: [] } }), ctx());
  assert.deepEqual(s.blockers.map((b) => b.label), ['2 checks still running']);
  assert.deepEqual(whos(s), ['ci']);
});

test('merge conflicts and review comments are Engineer\'s to fix', () => {
  const s = run(pr({ mergeable: 'CONFLICTING', unresolved_count: 3, state: 'changes requested', changes_requested_by: ['sam'] }), ctx());
  assert.deepEqual(s.blockers.map((b) => [b.who, b.label]), [['engineer', 'Merge conflicts with the base branch'], ['engineer', 'Changes requested by sam'], ['engineer', '3 review comments to deal with']]);
  assert.equal(run(pr({ unresolved_count: 1 }), ctx()).blockers[0].label, '1 review comment to deal with');
});

test('an open card for Eric comes first, links to the card, and covers the review comments', () => {
  const s = run(pr({ unresolved_count: 2, ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } }), ctx({ cards: [card('push-ok')] }));
  assert.deepEqual(s.blockers.map((b) => [b.who, b.label]), [['eric', 'Answer: Card push-ok'], ['ci', 'lint failing']]);
  assert.equal(s.blockers[0].link, '#decision/push-ok');
  assert.equal(waitRank(s), 0);
});

test('an answered card is not a blocker', () => {
  assert.deepEqual(whos(run(pr(), ctx({ cards: [card('old', { open: false })] }))), ['reviewers']);
});

test('product: the Planner stage waits on product, linked to its Slack thread', () => {
  const s = run(pr(), ctx({ productStage: { link: 'https://slack.example/p1' } }));
  assert.deepEqual([whos(s), s.blockers[0].label, s.blockers[0].link], [['product'], 'Waiting on product', 'https://slack.example/p1']);
});

test('Slack reply: set by a posted message, cleared by a reply recorded after it or by a newer card', () => {
  const posted = (over: Record<string, unknown> = {}) => card('ask', { open: false, posted: { at: ago(5), link: 'https://slack.example/p2', ...over } });
  const waiting = run(pr(), ctx({ cards: [posted()], productStage: {} }));
  assert.deepEqual(waiting.blockers.map((b) => [b.who, b.label, b.link]), [['product', 'Waiting on a Slack reply', 'https://slack.example/p2']], 'one chip, not one for the Slack post and one for the ticket stage');
  assert.deepEqual(whos(run(pr(), ctx({ cards: [posted({ replied: true })] }))), ['reviewers'], 'a reply is recorded');
  assert.deepEqual(whos(run(pr(), ctx({ cards: [posted(), card('next', { open: false, at: ago(1) })] }))), ['reviewers'], 'a newer card followed');
});

test('an unsent Slack draft is one of Eric\'s cards', () => {
  const s = run(pr(), ctx({ cards: [card('d', { title: 'Ask product about rounding', draft: true })] }));
  assert.deepEqual([s.blockers[0].who, s.blockers[0].label], ['eric', 'Send or change: Ask product about rounding']);
});

test('QA owes a look at the current head', () => {
  assert.deepEqual(whos(run(pr(), ctx({ qaOwed: true }))), ['qa']);
});

test('blockers are a list: one PR can wait on Eric, CI, Engineer, Slack, QA and a base at once, Eric first', () => {
  const p = pr({ ci: 'failing', checks: { pending: 1, failed: 2, failing: ['lint', 'unit'] }, mergeable: 'CONFLICTING', unresolved_count: 2, base: 'feat-a', branch: 'feat-b' });
  const base = pr({ number: 11, branch: 'feat-a', link: 'https://github.com/acme/widgets/pull/11' });
  const posted = card('ask', { open: false, posted: { at: ago(5) } });
  const c = ctx({ cards: [posted], qaOwed: true, touch: ago(1) });
  const [s] = [...classifyAllMine([p], [base], (x) => (x === p ? c : ctx()), NOW).values()];
  assert.deepEqual(s.blockers.map((b) => b.label), ['lint failing', 'unit failing', 'Merge conflicts with the base branch', '2 review comments to deal with', 'Waiting on a Slack reply', 'QA checking the latest push', 'Stacked on #11 (not merged)']);
  assert.equal(hasEric(s.blockers), false);
  const withCard = classifyMine(p, { ...c, cards: [posted, card('q', { title: 'Push?', at: ago(8) })] }, NOW, { number: 11, link: base.link });
  assert.equal(withCard.blockers[0].label, 'Answer: Push?');
  assert.equal(withCard.blockers.length, 7, 'every other blocker stays except the review comments the card covers');
  assert.equal(waitRank(withCard), 0);
  assert.equal(waitRank(s), 1);
});

test('Engineer working on it shows only on a draft when nothing else is Engineer\'s, and pending checks come after', () => {
  const quiet = run(pr({ state: 'draft', ci: 'pending', checks: { pending: 1, failed: 0, failing: [] } }), ctx({ touch: ago(1) }));
  assert.deepEqual(quiet.blockers.map((b) => b.label), ['1 check still running', 'Engineer working on it']);
  assert.deepEqual(whos(run(pr({}), ctx({ touch: ago(1) }))), ['reviewers'], 'a ready PR with nothing open waits on reviewers even right after an Engineer wake');
  assert.deepEqual(whos(run(pr({ mergeable: 'CONFLICTING' }), ctx({ touch: ago(1) }))), ['engineer']);
});

test('Engineer touch older than a day is not "working on it"; it makes a non-reviewer PR stalled instead', () => {
  const s = run(pr({ updated_at: ago(60) }), ctx({ touch: ago(50), cards: [card('c', { open: false, at: ago(55) })] }));
  assert.deepEqual([whos(s), s.stalled], [['reviewers'], null]);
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

test('note kinds nothing derived backs show as their own chips marked from the note, and link their card', () => {
  const s = run(pr(), ctx({ note: note(['product', 'qa'], { note: 'asked about rounding, QA next', card: 'ask-1' }) }));
  assert.deepEqual(s.blockers.map((b) => [b.who, b.label, b.from_note]), [['product', 'Waiting on product', true], ['qa', 'Waiting on QA', true]]);
  assert.deepEqual(s.note, { bot: 'Engineer', text: 'asked about rounding, QA next', set_at: ago(1), card: 'ask-1', kinds: ['product', 'qa'], stale: false });
  const e = run(pr(), ctx({ note: note(['eric'], { card: 'ask-1' }) }));
  assert.equal(e.blockers[0].link, '#decision/ask-1');
  assert.equal(hasEric(e.blockers), true);
});

test('a note kind the derived state already shows is not repeated', () => {
  const failing = pr({ ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } });
  const s = run(failing, ctx({ note: note(['ci', 'qa']) }));
  assert.deepEqual(s.blockers.map((b) => [b.who, !!b.from_note]), [['ci', false], ['qa', true]]);
});

test('a note kind the board contradicts is shown small, last, and does not count', () => {
  const failing = pr({ ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } });
  const s = run(failing, ctx({ note: note(['reviewers']) }));
  assert.deepEqual(s.blockers.map((b) => [b.who, !!b.contradicted]), [['ci', false], ['reviewers', true]]);
  assert.equal(waitRank(s), 1);
  const green = run(pr({ mergeable: 'CONFLICTING' }), ctx({ note: note(['ci', 'base']) }));
  assert.deepEqual(green.blockers.map((b) => [b.who, !!b.contradicted]), [['engineer', false], ['ci', true], ['base', true]]);
  // a note that only says "reviewers" on a quiet PR is the calm reviewers chip, not contradicted
  const calm = run(pr(), ctx({ note: note(['reviewers']) }));
  assert.deepEqual(calm.blockers.map((b) => [b.who, !!b.contradicted]), [['reviewers', false]]);
  // only contradicted kinds: the fallback still fills the list
  assert.deepEqual(whos(run(pr(), ctx({ note: note(['ci']) }))).slice(0, 2), ['reviewers', 'ci']);
});

test('a note is out of date after a day, or when the PR changed after it', () => {
  assert.equal(run(pr({ updated_at: ago(30) }), ctx({ note: note(['qa'], { set_at: ago(25) }) })).note?.stale, true);
  assert.equal(run(pr({ updated_at: ago(1) }), ctx({ note: note(['qa'], { set_at: ago(3) }) })).note?.stale, true);
  assert.equal(run(pr({ updated_at: ago(5) }), ctx({ note: note(['qa'], { set_at: ago(3) }) })).note?.stale, false);
});

test('stacked PR: a base blocker links the base PR and says what the base waits on', () => {
  const top = pr({ number: 13, branch: 'feat-b', base: 'feat-a', link: 'https://github.com/acme/widgets/pull/13' });
  const bottom = pr({ number: 12, branch: 'feat-a', ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] }, link: 'https://github.com/acme/widgets/pull/12' });
  const all = classifyAllMine([top, bottom], [], () => ctx(), NOW);
  assert.deepEqual(all.get(top)!.blockers, [{ who: 'base', label: 'Stacked on #12 (not merged), which is waiting on CI', link: bottom.link }]);
  assert.deepEqual(whos(all.get(bottom)!), ['ci']);
});

test('base owned by someone else, a merged base and a default base', () => {
  const top = pr({ number: 13, branch: 'feat-b', base: 'feat-a' });
  const theirs = pr({ number: 9, branch: 'feat-a', link: 'https://github.com/acme/widgets/pull/9' });
  assert.equal(classifyAllMine([top], [theirs], () => ctx(), NOW).get(top)!.blockers[0].label, 'Stacked on #9 (not merged)');
  assert.deepEqual(whos(classifyAllMine([top], [], () => ctx(), NOW).get(top)!), ['reviewers']);
  assert.deepEqual(whos(classifyAllMine([pr({ base: 'main' })], [pr({ branch: 'main', number: 99 })], () => ctx(), NOW).values().next().value!), ['reviewers']);
  const other = pr({ number: 9, branch: 'feat-a', repo_full: 'acme/gadgets' });
  assert.deepEqual(whos(classifyAllMine([top], [other], () => ctx(), NOW).get(top)!), ['reviewers']);
});

test('two PRs that name each other as base do not loop', () => {
  const a = pr({ number: 1, branch: 'a', base: 'b' }), b = pr({ number: 2, branch: 'b', base: 'a' });
  assert.equal(classifyAllMine([a, b], [], () => ctx(), NOW).size, 2);
});

test('hasEric and waitRank read the same list: any Eric blocker first, reviewers-only last', () => {
  const rank = (who: string[]) => waitRank({ blockers: who.map((w) => ({ who: w as 'eric', label: w })) });
  assert.deepEqual([rank(['ci', 'eric']), rank(['ci', 'engineer']), rank(['reviewers'])], [0, 1, 2]);
  assert.equal(waitRank({ blockers: [{ who: 'eric', label: 'x', contradicted: true }, { who: 'reviewers', label: 'y' }] }), 2);
});
