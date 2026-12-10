import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agoWords, classifyAllMine, classifyMine, hasEric, qaViewOf, readyChoice, reviewersOnly, waitRank, PR_STALLED_AFTER_MS, type MyPrCtx, type MyPrRow } from '../src/my-pr-status.ts';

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

test('an open card for Eric comes first, links to the card, and review blockers still show next to it, linked to the PR', () => {
  const s = run(pr({ unresolved_count: 2, state: 'changes requested', changes_requested_by: ['sam'], ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } }), ctx({ cards: [card('push-ok')] }));
  assert.deepEqual(s.blockers.map((b) => [b.who, b.label]), [['eric', 'Answer: Card push-ok'], ['ci', 'lint failing'], ['engineer', 'Changes requested by sam'], ['engineer', '2 review comments to deal with']]);
  assert.equal(s.blockers[0].link, '#decision/push-ok');
  assert.deepEqual(s.blockers.slice(2).map((b) => b.link), ['https://github.com/acme/widgets/pull/12', 'https://github.com/acme/widgets/pull/12']);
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
  assert.deepEqual(waiting.blockers.map((b) => [b.who, b.label, b.link]), [['product', 'Waiting on product: Card ask', 'https://slack.example/p2']], 'one chip, not one for the Slack post and one for the ticket stage');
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
  assert.deepEqual(s.blockers.map((b) => b.label), ['lint failing', 'unit failing', 'Conflicts with #11', '2 review comments to deal with', 'Waiting on product: Card ask', 'QA checking the latest push', 'Behind #11 (not merged)']);
  assert.equal(hasEric(s.blockers), false);
  const withCard = classifyMine(p, { ...c, cards: [posted, card('q', { title: 'Push?', at: ago(8) })] }, NOW, { number: 11, link: base.link });
  assert.equal(withCard.blockers[0].label, 'Answer: Push?');
  assert.equal(withCard.blockers.length, 8, 'every other blocker stays, review comments included');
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
  assert.deepEqual(all.get(top)!.blockers, [{ who: 'base', label: 'Behind #12 (not merged), which is waiting on CI: lint failing', link: bottom.link }]);
  assert.deepEqual(whos(all.get(bottom)!), ['ci']);
});

test('base owned by someone else, a merged base and a default base', () => {
  const top = pr({ number: 13, branch: 'feat-b', base: 'feat-a' });
  const theirs = pr({ number: 9, branch: 'feat-a', link: 'https://github.com/acme/widgets/pull/9' });
  assert.equal(classifyAllMine([top], [theirs], () => ctx(), NOW).get(top)!.blockers[0].label, 'Behind #9 (not merged)');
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

// ---- real blockers on drafts: product question, held, behind base, conflicts, owed rework, reviewers, nothing-will-move ----
const slackCard = (over: Record<string, unknown> = {}) => card('ask', { open: false, title: 'Ask product: Round half up or even? (#10)', posted: { at: ago(5), link: 'https://slack.example/p1' }, ...over });

test('product chip names the question (no "Ask product:" prefix, no "(#n)"), links the permalink and carries the post time', () => {
  const s = run(pr({ state: 'draft' }), ctx({ cards: [slackCard()] }));
  assert.deepEqual(s.blockers.map((b) => [b.who, b.label, b.link, b.since]), [['product', 'Waiting on product: Round half up or even?', 'https://slack.example/p1', ago(5)]]);
});

test('a newer Slack draft or nudge is not an answer; a newer ordinary card is', () => {
  const nudge = card('nudge', { open: true, draft: true, at: ago(1), title: 'Nudge product' });
  assert.deepEqual(whos(run(pr(), ctx({ cards: [slackCard(), nudge] }))), ['eric', 'product']);
  assert.deepEqual(whos(run(pr(), ctx({ cards: [slackCard(), card('n', { open: false, at: ago(1) })] }))), ['reviewers']);
});

const stack = () => {
  const mk = (n: number, base: string, over: Partial<MyPrRow> = {}) => pr({ number: n, branch: `b${n}`, base, state: 'draft', link: `https://github.com/acme/app/pull/${n}`, repo_full: 'acme/app', ...over });
  const [p10, p11, p12] = [mk(10, 'main'), mk(11, 'b10'), mk(12, 'b11', { mergeable: 'CONFLICTING' })];
  const ctxs = new Map([[p10, ctx({ cards: [slackCard()] })], [p11, ctx()], [p12, ctx()]]);
  return { p10, p11, p12, run: (over: (p: MyPrRow) => Partial<MyPrCtx> = () => ({})) => classifyAllMine([p10, p11, p12], [], (p) => ({ ...ctxs.get(p)!, ...over(p) }), NOW) };
};

test('stacked PRs inherit the product wait (transitively); the base chip names what the base waits on; conflicts name the base', () => {
  const { p10, p11, p12, run: all } = stack();
  const r = all();
  assert.deepEqual(r.get(p11)!.blockers.map((b) => [b.who, b.label, b.link, b.since]), [
    ['product', 'Waiting on product (via #10): Round half up or even?', 'https://slack.example/p1', ago(5)],
    ['base', 'Behind #10 (not merged), which is waiting on product: Round half up or even?', p10.link, undefined],
  ]);
  assert.deepEqual(r.get(p12)!.blockers.map((b) => [b.who, b.label]), [
    ['engineer', 'Conflicts with #11'],
    ['product', 'Waiting on product (via #10): Round half up or even?'],
    ['base', 'Behind #11 (not merged), which is waiting on product: Round half up or even?'],
  ]);
  assert.equal(classifyMine(pr({ mergeable: 'CONFLICTING' }), ctx(), NOW).blockers[0].label, 'Merge conflicts with the base branch');
  assert.ok(p11);
});

test('unattended: a stack of drafts waiting only on one Slack question, nothing scheduled, all get the warning; a follow-up clears it', () => {
  const { p10, p11, p12, run: all } = stack();
  const r = all();
  for (const p of [p10, p11, p12]) assert.deepEqual(r.get(p)!.unattended, { reason: "Only waiting on product's Slack reply" + (p === p10 ? '' : ' (via #10)') + ', and no bot is scheduled to follow up.' }, `#${p.number}`);
  const scheduled = all((p) => (p === p11 ? { followUp: { at: ago(-2), by: 'Grok Bot' } } : {}));
  assert.equal(scheduled.get(p11)!.unattended, null);
  assert.ok(scheduled.get(p10)!.unattended, 'the base has no follow-up of its own');
});

test('unattended needs a draft with only passive blockers: CI, Engineer, an open card, a ready PR or a real conflict each own it', () => {
  const d = pr({ state: 'draft' });
  const asked = ctx({ cards: [slackCard()] });
  assert.ok(run(d, asked).unattended);
  assert.equal(run(pr(), asked).unattended, null, 'ready');
  assert.equal(run(pr({ state: 'draft', ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } }), asked).unattended, null, 'CI failing');
  assert.equal(run(pr({ state: 'draft', mergeable: 'CONFLICTING' }), asked).unattended, null, 'conflicts on a default branch are Engineer\'s');
  assert.equal(run(d, { ...asked, touch: ago(1) }).unattended, null, 'Engineer working');
  assert.equal(run(d, { ...asked, cards: [...asked.cards, card('q')] }).unattended, null, 'a card waits on Eric');
  assert.equal(run(d, ctx()).unattended, null, 'the draft fallback is Eric\'s');
});

const hold = (over: Record<string, unknown> = {}) => card('ready-q', { open: false, title: 'Switch #10 to ready?', question: 'Mark ready for review now?', answer: { id: 'keep-draft', label: 'Keep as draft until both land', at: ago(3) }, ...over });

test('held: "You chose" links the card, shows when, is not waiting on Eric and replaces the draft fallback', () => {
  const s = run(pr({ state: 'draft' }), ctx({ cards: [hold()] }));
  assert.deepEqual(s.blockers, [{ who: 'eric', label: 'You chose: Keep as draft until both land', link: '#decision/ready-q', since: ago(3), held: true }]);
  assert.equal(hasEric(s.blockers), false);
  assert.equal(waitRank(s), 1);
  assert.deepEqual(s.unattended, { reason: 'Only waiting on your choice to keep it a draft, and no bot is scheduled to follow up.' });
  // ready PR, "ready now" choice, an unrelated answer or a newer "now" choice do not hold
  assert.deepEqual(whos(run(pr(), ctx({ cards: [hold()] }))), ['reviewers']);
  assert.equal(run(pr({ state: 'draft' }), ctx({ cards: [hold({ answer: { id: 'now', label: 'Switch now', at: ago(3) } })] })).blockers[0].label, "Draft: nothing blocking, mark ready when you're happy");
  assert.equal(run(pr({ state: 'draft' }), ctx({ cards: [hold(), hold({ id: 'later', answer: { id: 'x', label: 'Ready now', at: ago(1) } })] })).blockers[0].held, undefined);
  assert.equal(run(pr({ state: 'draft' }), ctx({ cards: [card('o', { open: false, title: 'Push?', answer: { id: 'yes', label: 'Yes', at: ago(1) } })] })).blockers[0].label, "Draft: nothing blocking, mark ready when you're happy");
  // an option id alone is enough when the question is about something else
  assert.equal(run(pr({ state: 'draft' }), ctx({ cards: [card('o', { open: false, answer: { id: 'after-both', label: 'Wait', at: ago(1) } })] })).blockers[0].held, true);
});

test('a card with a parked revise note is the bot\'s: engineer chip, linked, since the note, not counted for Eric', () => {
  const s = run(pr({ state: 'draft' }), ctx({ cards: [card('d', { title: 'Reword the ask', draft: true, raised_by: 'Planner', parked: { at: ago(1) } })] }));
  assert.deepEqual(s.blockers, [{ who: 'engineer', label: 'Planner owes a rework: Reword the ask', link: '#decision/d', since: ago(1) }]);
  assert.equal(hasEric(s.blockers), false);
  assert.equal(s.unattended, null, 'a bot owns it');
});

test('ready with reviewers asked: a calm chip next to anything else; none on a draft or an approved PR', () => {
  assert.deepEqual(run(pr({ other_requested: ['alice', 'bob'] }), ctx()).blockers.map((b) => [b.who, b.label]), [['reviewers', 'Ready, reviewers asked: alice, bob']]);
  const busy = run(pr({ other_requested: ['alice'], ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } }), ctx());
  assert.deepEqual(whos(busy), ['ci', 'reviewers']);
  assert.deepEqual(whos(run(pr({ state: 'draft', other_requested: ['alice'] }), ctx())), ['eric']);
  assert.deepEqual(whos(run(pr({ state: 'approved', other_requested: ['alice'] }), ctx())), ['eric']);
});

// ---- live scenario: Z <- A <- B <- C (all synthetic) ----
const live = (over: { note?: MyPrCtx['note']; aCards?: MyPrCtx['cards']; bCards?: MyPrCtx['cards'] } = {}) => {
  const mk = (n: number, base: string, o: Partial<MyPrRow> = {}) => pr({ number: n, branch: `s${n}`, base, state: 'draft', link: `https://github.com/acme/app/pull/${n}`, repo_full: 'acme/app', ...o });
  const z = mk(1, 'main', { state: 'changes requested', changes_requested_by: ['rev'] });
  const [a, b, c] = [mk(2, 's1'), mk(3, 's2'), mk(4, 's3', { mergeable: 'CONFLICTING' })];
  const link = 'https://slack.example/live';
  const aCards = over.aCards ?? [
    slackCard({ id: 'q', at: ago(9), posted: { at: ago(8), link } }),
    card('nudge', { open: true, draft: true, parked: { at: ago(6) }, deferred: true, raised_by: 'Grok Bot', title: 'Nudge product', at: ago(7) }),
    card('engineer-status', { open: false, raised_by: 'Engineer', title: 'Status', at: ago(4) }),
  ];
  const keep = hold({ id: 'keep', at: ago(5) });
  const ctxs = new Map<MyPrRow, MyPrCtx>([
    [a, ctx({ cards: aCards, note: over.note ?? note(['product'], { set_at: ago(3) }), touch: ago(1) })],
    [b, ctx({ cards: over.bCards ?? [keep], touch: ago(1) })],
    [c, ctx({ cards: [{ ...keep, id: 'keep-c' }], touch: ago(1) })],
  ]);
  const r = classifyAllMine([a, b, c], [z], (p) => ctxs.get(p) ?? ctx(), NOW);
  return { a: r.get(a)!, b: r.get(b)!, c: r.get(c)!, link };
};

test('live stack: a newer non-Slack card does not answer while Engineer\'s newer note still waits on product; all three are unattended', () => {
  const { a, b, c, link } = live();
  const prod = (s: { blockers: { who: string; label: string; link?: string }[] }) => s.blockers.filter((x) => x.who === 'product').map((x) => [x.label, x.link]);
  assert.deepEqual(prod(a), [['Waiting on product: Round half up or even?', link]], 'one Slack chip, no note-derived twin');
  assert.deepEqual(prod(b), [['Waiting on product (via #2): Round half up or even?', link]]);
  assert.deepEqual(prod(c), [['Waiting on product (via #2): Round half up or even?', link]], 'the root, not the middle PR');
  assert.equal(c.unattended?.reason, "Only waiting on product's Slack reply (via #2) and your choice to keep it a draft, and no bot is scheduled to follow up.");
  assert.equal(a.unattended?.reason, "Only waiting on product's Slack reply and a bot that deferred it, and no bot is scheduled to follow up.");
  assert.equal(b.unattended?.reason, "Only waiting on product's Slack reply (via #2) and your choice to keep it a draft, and no bot is scheduled to follow up.");
});

test('a newer card still answers when the note is older than it, or does not mention product; a reply always answers', () => {
  const older = live({ note: note(['product'], { set_at: ago(6) }) });
  assert.equal(older.a.blockers.some((x) => x.who === 'product' && !x.from_note), false);
  const other = live({ note: note(['qa'], { set_at: ago(3) }) });
  assert.equal(other.a.blockers.some((x) => x.who === 'product'), false);
  const replied = live({ aCards: [slackCard({ id: 'q', posted: { at: ago(8), replied: true } })] });
  assert.equal(replied.a.blockers.some((x) => x.who === 'product' && !x.from_note), false, 'a reply after the post counts even with the note');
});

test('deferred nudge: kept, labelled by the bot, passive; a still-pending revise stays the bot\'s', () => {
  const { a } = live();
  const d = a.blockers.find((x) => x.deferred)!;
  assert.deepEqual([d.who, d.label, d.link], ['engineer', 'Grok Bot deferred: Nudge product', '#decision/nudge']);
  const pending = run(pr({ state: 'draft' }), ctx({ cards: [card('n', { title: 'Nudge product', raised_by: 'Grok Bot', parked: { at: ago(1) } })] }));
  assert.equal(pending.blockers[0].label, 'Grok Bot owes a rework: Nudge product');
  assert.equal(pending.unattended, null);
});

test('held draft is waiting, not "Engineer working on it"; the base chip is worded as held, never "waiting on you"', () => {
  const { b } = live();
  assert.equal(b.blockers.some((x) => x.label === 'Engineer working on it'), false);
  assert.equal(run(pr({ state: 'draft' }), ctx({ cards: [hold()], touch: ago(1) })).blockers.some((x) => x.label === 'Engineer working on it'), false);
  const mk = (n: number, base: string) => pr({ number: n, branch: `h${n}`, base, state: 'draft', link: `https://github.com/acme/app/pull/${n}`, repo_full: 'acme/app' });
  const [x, y] = [mk(5, 'main'), mk(6, 'h5')];
  const r = classifyAllMine([x, y], [], (p) => (p === x ? ctx({ cards: [hold()] }) : ctx()), NOW);
  assert.equal(r.get(y)!.blockers.find((q) => q.who === 'base')!.label, "Behind #5 (not merged), which you're keeping as a draft");
});

test('base chip names the root cause: product first, else the first live blocker that is not held / base / deferred', () => {
  const mk = (n: number, base: string, o: Partial<MyPrRow> = {}) => pr({ number: n, branch: `r${n}`, base, state: 'draft', link: `https://github.com/acme/app/pull/${n}`, repo_full: 'acme/app', ...o });
  const [x, y] = [mk(7, 'main', { ci: 'failing', checks: { pending: 0, failed: 1, failing: ['lint'] } }), mk(8, 'r7')];
  const r = classifyAllMine([x, y], [], (p) => (p === x ? ctx({ cards: [hold()] }) : ctx()), NOW);
  assert.equal(r.get(y)!.blockers.find((q) => q.who === 'base')!.label, 'Behind #7 (not merged), which is waiting on CI: lint failing');
});

test('a conflict with a base that is only passive (transitively) is passive; with an owned base it is Engineer\'s', () => {
  const { c } = live();
  assert.equal(c.blockers.find((x) => x.label === 'Conflicts with #3')!.idle, true);
  const mk = (n: number, base: string, o: Partial<MyPrRow> = {}) => pr({ number: n, branch: `t${n}`, base, state: 'draft', link: `https://github.com/acme/app/pull/${n}`, repo_full: 'acme/app', ...o });
  const [x, y, z] = [mk(9, 'main', { mergeable: 'CONFLICTING' }), mk(10, 't9', { mergeable: 'CONFLICTING' }), mk(11, 't10', { mergeable: 'CONFLICTING' })];
  const r = classifyAllMine([x, y, z], [], (p) => (p === x ? ctx({ cards: [slackCard()] }) : ctx()), NOW);
  assert.equal(r.get(x)!.unattended, null, 'a conflict with the default branch is Engineer\'s');
  assert.equal(r.get(y)!.unattended, null, 'its base has a real conflict, so it is not idle');
  assert.equal(r.get(z)!.unattended, null, 'and neither is the next one up');
});

// ---- ready choice, stale holds, CI queued age, QA line (draft-ready) ----
const answered = (id: string, title: string, label: string, over: Record<string, unknown> = {}) => card(id, { open: false, title, question: title, answer: { id: 'x', label, at: ago(3) }, ...over }) as any;

test('readyChoice: a push card with "ready" in its title is not a hold; a ready? card answered without "now" is', () => {
  const push = answered('p', 'Duplicate check limit at 10 a minute is ready to push', 'Push bd729b806 and open the draft PR', { question: 'Push bd729b806 and open the draft PR for the 10-a-minute duplicate check?' });
  assert.equal(readyChoice(push), null);
  const ready = answered('r', 'Mark #2076 ready for review?', 'Not yet');
  assert.equal(readyChoice(ready), 'hold');
  assert.equal(readyChoice(answered('n', 'Mark #2076 ready for review?', 'Ready now')), 'now');
  assert.equal(readyChoice(answered('k', 'Where does it go?', 'Keep as draft until the match PR is settled')), 'hold', 'an explicit keep-as-draft answer still holds, even on a push-worded card');
  assert.equal(readyChoice(answered('q', 'Push the fix and keep draft?', 'Keep draft, push the fix')), 'hold');
  assert.equal(readyChoice(answered('pl', 'Seconds plan reworked after QA\'s second review', 'OK, but skip the old-key fallback', { question: 'Is the reworked seconds plan ready to go to Engineer?' })), null, 'a plan that is ready for Engineer is not a PR left in draft');
  assert.equal(readyChoice(answered('rr', 'Recurring earning edit rules: ready for reviewers?', 'Switch to ready once the test fix passes')), 'hold');
});

test('a push card answered "push" adds no "You chose" hold chip on a draft', () => {
  const push = answered('p', 'Fix is ready to push', 'Push abc and open the draft PR');
  const s = run(pr({ state: 'draft' }), ctx({ cards: [push] }));
  assert.equal(s.blockers.some((b) => b.held), false);
});

test('a hold on "Wait for #n to merge" clears once #n merged, even with the card still open; before that it holds', () => {
  const wait = answered('w', 'Hold the stack until salary settings merges', 'Wait for [#1976](https://github.com/acme/widgets/pull/1976) to merge', { open: true, question: 'Should the ready step wait until #1976 merges?' });
  const before = run(pr({ state: 'draft' }), ctx({ cards: [wait], merged: () => false }));
  assert.equal(before.blockers.filter((b) => b.held).length, 1);
  const after = run(pr({ state: 'draft' }), ctx({ cards: [wait], merged: (n) => n === 1976 }));
  assert.equal(after.blockers.some((b) => b.held), false);
  assert.equal(readyChoice(wait), 'hold', 'with no merged lookup the hold stays');
  assert.equal(readyChoice(wait, (n) => n === 1), 'hold', 'another PR merging does not clear it');
});

test('CI shows how long a check has been queued; running checks keep the old wording', () => {
  assert.equal(agoWords(35 * 60_000), '35m');
  assert.equal(agoWords(160 * 60_000), '2h 40m');
  assert.equal(agoWords(120 * 60_000), '2h');
  assert.equal(agoWords(28 * 3_600_000), '1d 4h');
  assert.equal(agoWords(10_000), 'under a minute');
  const queued = run(pr({ ci: 'pending', checks: { pending: 1, failed: 0, failing: [], queued: 1, queued_since: new Date(NOW.getTime() - 160 * 60_000).toISOString() } }), ctx());
  assert.equal(queued.blockers[0].label, 'CI queued 2h 40m');
  assert.equal(queued.blockers[0].who, 'ci');
  const mixed = run(pr({ ci: 'pending', checks: { pending: 3, failed: 0, failing: [], queued: 1, queued_since: new Date(NOW.getTime() - 5 * 60_000).toISOString() } }), ctx());
  assert.equal(mixed.blockers[0].label, 'CI: 2 running, 1 queued 5m');
  const two = run(pr({ ci: 'pending', checks: { pending: 2, failed: 0, failing: [], queued: 2, queued_since: new Date(NOW.getTime() - 61 * 60_000).toISOString() } }), ctx());
  assert.equal(two.blockers[0].label, 'CI: 2 checks queued 1h 1m');
  assert.equal(run(pr({ ci: 'pending', checks: { pending: 2, failed: 0, failing: [] } }), ctx()).blockers[0].label, '2 checks still running');
});

test('QA line: passed at the head, findings at the head, a stale older review, or none', () => {
  const head = 'abcdef1234567890';
  assert.deepEqual(qaViewOf([{ sha: 'abcdef1', verdict: 'approve', at: ago(1) }], head), { state: 'passed', sha: 'abcdef1', label: 'QA passed at abcdef1', at: ago(1) });
  assert.equal(qaViewOf([{ sha: 'abcdef1', verdict: 'request_changes', at: ago(1) }], head).state, 'findings');
  assert.equal(qaViewOf([{ sha: 'abcdef1', verdict: 'comment', at: ago(1) }], head).label, 'QA found issues at abcdef1');
  const stale = qaViewOf([{ sha: '1111111', verdict: 'approve', at: ago(5) }], head);
  assert.deepEqual([stale.state, stale.label], ['stale', 'QA passed 1111111, not the latest push']);
  assert.equal(qaViewOf([], head).state, 'none');
  assert.equal(qaViewOf([{ sha: 'abcdef1', verdict: 'approve', at: ago(9) }, { sha: 'abcdef1', verdict: 'request_changes', at: ago(1) }], head).state, 'findings', 'the newest record for the head wins');
});

test('a draft QA passed shows the pass and waits on QA to mark it ready; no pass makes QA a blocker; findings go to Engineer; passing is never a blocker', () => {
  const head = 'abcdef1234567890';
  const d = (qa: { sha: string; verdict: string; at: string }[], o: Partial<MyPrRow> = {}) => run(pr({ state: 'draft', head_sha: head, ...o }), ctx({ qa }));
  const passed = d([{ sha: 'abcdef1', verdict: 'approve', at: ago(1) }]);
  assert.equal(passed.qa!.state, 'passed');
  assert.deepEqual(passed.blockers.map((b) => [b.who, b.label]), [['qa', 'QA passed at abcdef1: QA marks it ready']]);
  assert.equal(hasEric(passed.blockers), false, 'a passed draft is not waiting on Eric');
  const none = d([]);
  assert.deepEqual(none.blockers.map((b) => [b.who, b.label]), [['qa', 'QA has no review of abcdef1 on record']]);
  const stale = d([{ sha: '1111111', verdict: 'approve', at: ago(5) }]);
  assert.deepEqual(stale.blockers.map((b) => [b.who, b.label]), [['qa', 'QA has not reviewed the push to abcdef1']]);
  const found = d([{ sha: 'abcdef1', verdict: 'request_changes', at: ago(1) }]);
  assert.deepEqual(found.blockers.map((b) => [b.who, b.label]), [['engineer', 'Fix what QA found at abcdef1']]);
  const withCi = d([{ sha: 'abcdef1', verdict: 'approve', at: ago(1) }], { ci: 'pending', checks: { pending: 1, failed: 0, failing: [] } });
  assert.deepEqual(withCi.blockers.map((b) => b.who), ['ci'], 'the pass is not a blocker, so CI is all that is left');
  const ready = run(pr({ state: 'ready', head_sha: head }), ctx({ qa: [] }));
  assert.equal(ready.blockers.some((b) => b.who === 'qa'), false, 'only drafts wait on a QA review');
  assert.equal(run(pr({ state: 'draft', head_sha: head }), ctx()).qa, undefined, 'no QA records given: no QA line');
});
