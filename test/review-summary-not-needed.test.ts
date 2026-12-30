// Review summaries that need nothing never wake Engineer (card eggbot-bots-wasted-wakes-summaries-devmerge, Eric, Dec 30 2026 10:21 AM ET).
// Replays the real reviews in test/fixtures/summary-fixtures.json (pulled read-only from GitHub) through runPrWatch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.ts';
import { headerOnlyReviewBody, runPrWatch, summaryNotNeeded, type Found, type PrWatchPayload } from '../src/pr-watch.ts';
import { completionsFor } from '../src/completion.ts';
import { ensurePlaceholder, liveDecisions } from '../src/pr-comment-card.ts';

type Json = Record<string, any>;
type Inline = { id: number; author: string; created_at: string; in_reply_to_id: number | null; path: string; body: string };
type Review = { pr: number; id: number; author: string; state: string; submitted_at: string; commit_id: string; body: string; inline: Inline[] };
const REVIEWS = JSON.parse(readFileSync(new URL('./fixtures/summary-fixtures.json', import.meta.url), 'utf8')) as Review[];
const T0 = Date.parse('2026-12-30T15:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const prUrl = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;
const reviewUrl = (r: Review) => `${prUrl(r.pr)}#pullrequestreview-${r.id}`;
const inlineUrl = (n: number, c: Inline) => `${prUrl(n)}#discussion_r${c.id}`;
const itemKey = (r: Review) => `prc:rows-backend/${r.pr}:r${r.id}`;
const byId = (id: number) => REVIEWS.find((r) => r.id === id)!;
/** GitHub's GraphQL login for Bugbot is `cursor`; REST says `cursor[bot]`. */
const gqlLogin = (l: string) => (l === 'cursor[bot]' ? 'cursor' : l);

const NOT_NEEDED = [6554366657, 6554553926, 6554688032, 6554193066, 6561714794, 6558259615, 6551732762, 6551730815, 6551230612, 6555027098];
const MUST_WAKE = [6500477546, 6560175128];
// The Bugbot wrapper: its inline comments fell off GraphQL's page and came in through the REST backstop, so dropBugbotWrappers (which only
// sees one source at a time) kept the GraphQL copy of the wrapper. That is how r6561714794 woke Engineer.
const REST_ONLY_INLINE = new Set([6561714794]);

/** GraphQL prData for one PR with the given reviews: each inline comment is its own thread (except REST_ONLY_INLINE ones). */
function prData(n: number, reviews: Review[]): Json {
  const threads = reviews.filter((r) => !REST_ONLY_INLINE.has(r.id)).flatMap((r) => r.inline.map((c) => ({
    isResolved: false, isOutdated: false, path: c.path, line: 10,
    comments: { nodes: [{ author: { login: gqlLogin(c.author) }, body: c.body, url: inlineUrl(n, c), createdAt: c.created_at }] },
  })));
  return {
    url: prUrl(n), headRefOid: 'f'.repeat(40), baseRefName: 'dev',
    reviewThreads: { nodes: threads },
    reviews: { nodes: reviews.map((r) => ({ author: { login: gqlLogin(r.author) }, state: r.state, body: r.body, url: reviewUrl(r), submittedAt: r.submitted_at })) },
    comments: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
  };
}

/** The REST backstop: only the inline comments GraphQL dropped (the reviews are already in GraphQL's copy, which wins). */
function restComments(n: number, reviews: Review[]): Found[] {
  return reviews.filter((r) => REST_ONLY_INLINE.has(r.id)).flatMap((r) => r.inline.map((c): Found => ({
    kind: 'review_comment', ext_id: inlineUrl(n, c), author: c.author, url: inlineUrl(n, c), snippet: c.body.slice(0, 200), path: c.path, line: 10,
    outdated: false, bugbot: false, open: false, body: true, created_at: c.created_at,
  })));
}

const PRS = [...new Set(REVIEWS.map((r) => r.pr))];

function setup() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: PrWatchPayload[] = [];
  let shown: Review[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  const deps = {
    listPrs: async () => PRS.map((number) => ({ repo: 'rows-backend', number })),
    prData: (_repo: string, n: number) => prData(n, shown.filter((r) => r.pr === n)),
    listAllComments: async (_repo: string, n: number) => restComments(n, shown.filter((r) => r.pr === n)),
    work: false as const,
  };
  const woken = () => sent.filter((p) => p.event === 'pr.watch').flatMap((p) => p.prs.flatMap((g) => g.events.map((e) => e.url)));
  const fyi = () => sent.filter((p) => p.event === 'pr.watch').flatMap((p) => (p.fyi ?? []).flatMap((g) => g.events.map((e) => e.url)));
  const seen = (url: string) => db.prepare('SELECT sent_at, delivery FROM pr_watch_seen WHERE ext_id = ?').get(url) as { sent_at: string | null; delivery: string | null } | undefined;
  return { db, sent, woken, fyi, seen, show: (rs: Review[]) => void (shown = rs), run: (ms: number) => runPrWatch(db, at(ms), send, deps) };
}

test('the rule on the real bodies: header-only, empty and approved close; a real point, or any text of its own, wakes', () => {
  for (const id of NOT_NEEDED) {
    const r = byId(id);
    assert.notEqual(summaryNotNeeded({ kind: 'review', state: r.state, full_body: r.body }), null, `r${id} (${r.author} ${r.state}) needs nothing`);
  }
  for (const id of MUST_WAKE) {
    const r = byId(id);
    assert.equal(summaryNotNeeded({ kind: 'review', state: r.state, full_body: r.body }), null, `r${id} (${r.author}) has a point of its own`);
  }
  assert.equal(summaryNotNeeded({ kind: 'review', state: 'APPROVED', full_body: byId(6555027098).body }), 'approved');
  assert.equal(summaryNotNeeded({ kind: 'review', state: 'CHANGES_REQUESTED', full_body: '' }), 'empty_body');
  assert.equal(headerOnlyReviewBody(byId(6561714794).body), true, "Bugbot's wrapper, fix-all button and footnotes");
  assert.equal(headerOnlyReviewBody('Stale Bugbot comment from a previous run.'), true);
  // A whitespace-collapsed copy (a stored snippet) decides the same way.
  assert.equal(headerOnlyReviewBody(byId(6554193066).body.replace(/\s+/g, ' ')), true);
  assert.equal(headerOnlyReviewBody(byId(6500477546).body.replace(/\s+/g, ' ')), false);
  // Rule (c) never closes a summary with real text, even when its inline comments are items of their own (r6500477546 has one).
  assert.equal(summaryNotNeeded({ kind: 'review', state: 'CHANGES_REQUESTED', full_body: byId(6500477546).body }), null);
  // Not a review, or a body we do not have: unsure, so it wakes as before.
  assert.equal(summaryNotNeeded({ kind: 'issue_comment', state: undefined, full_body: '' }), null);
  assert.equal(summaryNotNeeded({ kind: 'review', state: 'CHANGES_REQUESTED' }), null);
});

test('runPrWatch: the 9 no-op summaries and the approval are closed not_needed and never wake Engineer; r6500477546 and r6560175128 still wake', async () => {
  const e = setup();
  e.show([]);
  await e.run(0); // seeding pass: nothing there yet
  e.show(REVIEWS);
  const res = await e.run(5 * MIN);
  assert.equal(res.woke, true);
  const woken = new Set(e.woken());
  for (const id of NOT_NEEDED) {
    const r = byId(id);
    const url = reviewUrl(r);
    assert.equal(woken.has(url), false, `r${id} did not wake Engineer`);
    assert.equal(e.fyi().includes(url), false, `r${id} is not even an FYI row`);
    const row = e.seen(url);
    assert.ok(row?.sent_at, `r${id} has its pr_watch_seen row marked`);
    assert.equal(row?.delivery, 'summary_not_needed');
    const c = completionsFor(e.db, itemKey(r));
    assert.equal(c.length, 1, `r${id} has one completion record`);
    assert.deepEqual([c[0].bot, c[0].outcome, c[0].source], ['Engineer', 'not_needed', 'script']);
    assert.match(String(c[0].evidence.reason), /^summary_not_needed: (approved|empty_body|header_only)$/);
    assert.equal(liveDecisions(e.db).some((d) => String(d.id).startsWith(`engineer-prc-${r.pr}-r${id}`)), false, `r${id} got no placeholder card`);
    assert.equal((e.db.prepare('SELECT count(*) AS n FROM wake_targets WHERE item_key = ?').get(itemKey(r)) as Json).n, 0, `r${id} is no wake target`);
  }
  for (const id of MUST_WAKE) {
    const r = byId(id);
    assert.equal(woken.has(reviewUrl(r)), true, `r${id} woke Engineer`);
    assert.equal(e.seen(reviewUrl(r))?.delivery, 'sent');
    assert.equal(completionsFor(e.db, itemKey(r), { outcomes: ['not_needed'] }).length, 0, `r${id} has no not_needed completion`);
    assert.ok(liveDecisions(e.db).some((d) => d.id === `engineer-prc-${r.pr}-r${id}`), `r${id} got its placeholder`);
  }
  // The inline comments of the closed summaries are items of their own and still wake, Bugbot's REST-only ones included.
  for (const id of [6554366657, 6561714794, 6558259615]) for (const c of byId(id).inline) assert.equal(woken.has(inlineUrl(byId(id).pr, c)), true, `inline ${c.id} of r${id}`);

  // Later passes: nothing is resent or retried.
  const before = e.sent.length;
  await e.run(5 * MIN + 2 * 60 * MIN);
  const again = e.sent.slice(before).filter((p) => p.event === 'pr.watch').flatMap((p) => p.prs.flatMap((g) => g.events.map((x) => x.url)));
  for (const id of NOT_NEEDED) assert.equal(again.includes(reviewUrl(byId(id))), false, `r${id} not resent`);
  for (const id of NOT_NEEDED) assert.equal(completionsFor(e.db, itemKey(byId(id))).length, 1, `r${id} still one completion`);
});

test('a summary already pending from before this rule (header-only, with its old placeholder) is closed before dispatch, not sent', async () => {
  const e = setup();
  e.show([]);
  await e.run(0);
  const r = byId(6554366657); // #2754 Cally header-only, 4 inline comments
  const url = reviewUrl(r);
  const snippet = `${r.state}: ${r.body.replace(/\s+/g, ' ').trim()}`;
  e.db.prepare('INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)')
    .run('rows-backend#2754', 'review', url, r.author, url, snippet, at(MIN).toISOString(), JSON.stringify({ path: null, line: null, outdated: false, body: true, state: r.state, created_at: r.submitted_at }));
  ensurePlaceholder(e.db, { repo: 'rows-backend', number: 2754, prLink: prUrl(2754), author: r.author, url, snippet, path: null, line: null, review: true }, at(MIN));
  assert.ok(liveDecisions(e.db).some((d) => d.id === `engineer-prc-2754-r${r.id}` && !d.answer));
  // GitHub still shows it (read in full this pass), plus one real summary elsewhere so a wake does go out.
  e.show([r, byId(6560175128)]);
  await e.run(3 * MIN);
  assert.equal(e.woken().includes(url), false, 'the old pending row is not sent');
  assert.equal(e.woken().includes(reviewUrl(byId(6560175128))), true);
  assert.equal(e.seen(url)?.delivery, 'summary_not_needed');
  assert.equal(completionsFor(e.db, itemKey(r), { outcomes: ['not_needed'] }).length, 1);
  const card = liveDecisions(e.db).find((d) => d.id === `engineer-prc-2754-r${r.id}`)!;
  assert.equal(card.answer?.answered_by, 'script', 'its untouched placeholder is closed');
});

test('a pending summary on a PR this pass did not read is closed from its stored snippet; a clipped snippet stays pending', async () => {
  const e = setup();
  e.show([]);
  await e.run(0);
  const r = byId(6551230612); // #2104 Cally header-only
  const url = reviewUrl(r);
  const ins = (u: string, snippet: string, state: string) => e.db.prepare('INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)')
    .run('rows-backend#2104', 'review', u, 'zedatrix', u, snippet, at(MIN).toISOString(), JSON.stringify({ body: true, state }));
  ins(url, `${r.state}: ${r.body.replace(/\s+/g, ' ').trim()}`, r.state);
  const clipped = `${prUrl(2104)}#pullrequestreview-1`;
  ins(clipped, `CHANGES_REQUESTED: **Cally QA:** Changes requested at \`5589ace\` ${'x'.repeat(170)}…`, 'CHANGES_REQUESTED');
  // The PR read fails this pass (as if skipped), so only the stored row can decide.
  const sent: PrWatchPayload[] = [];
  await runPrWatch(e.db, at(3 * MIN), async (p) => (sent.push(p), true), { listPrs: async () => [{ repo: 'rows-backend', number: 2104 }], prData: () => null, work: false });
  assert.equal(e.seen(url)?.delivery, 'summary_not_needed');
  assert.equal(completionsFor(e.db, itemKey(r), { outcomes: ['not_needed'] }).length, 1);
  assert.deepEqual(sent.flatMap((p) => p.prs.flatMap((g) => g.events.map((x) => x.url))), [clipped], 'the clipped one is unsure: it is sent as before');
});
