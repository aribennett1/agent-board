import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { liveView, doneView, prDetail } from '../src/board-view.ts';
import { allFindingsAnswered, applyDelta, flattenBoard, isPerFindingReview, needsYou, staleContext, unflattenBoard } from '../src/ui-modules.ts';
import { env } from './helpers.ts';

// The live board sends only what Eric can see without opening Show done; done topics, PR descriptions and old
// versions come on demand. ?view=all stays the whole board for bin/ab.mjs.

const card = (id: string, extra: object = {}) => ({ id, title: id, context: 'ctx', question: `Q ${id}?`, what_happens_after: 'then', options: [{ id: 'a', label: 'A' }], created_at: '2026-11-26T09:00:00Z', ...extra });
const answered = (id: string, extra: object = {}) => card(id, { answer: { option_id: 'a', answer_label: 'A', answered_at: '2026-11-26T09:05:00Z' }, ...extra });
const pr = (n: number, extra: object = {}) => ({ repo: 'rows-backend', number: n, title: `PR ${n}`, link: `https://github.com/ROWSHR/rows-backend/pull/${n}`, author: 'sam', who: 'you', state: 'ready', ci: 'passing', body: `Long description ${n}`, unresolved: [{ author: 'sam', path: 'a.php', body: 'fix', url: 'u' }], unresolved_count: 1, ...extra });

const BOARD = {
  updated_at: '2026-11-26T10:00:00Z',
  decisions: [
    card('qa-open'),
    answered('qa-finished'),
    answered('planner-finished'),
    card('qa-gone', { superseded_by: 'qa-open' }),
  ],
  asks: [{ id: 'qa-finished:answer', at: '2026-11-26T09:05:00Z', item_key: 'decision:qa-finished', label: 'qa-finished', kind: 'answer', text: 'A' }],
  details: {
    'decision:qa-finished': { thread: [{ at: '2026-11-26T09:06:00Z', text: 'Done, thanks.' }] },
    'decision:qa-gone': { summary: 'old' },
    'ticket:ROWS-9': { plan: 'a plan nothing shows' },
  },
  reviews: [{ repo: 'rows-backend', pr: 7, comments: [] }, { repo: 'rows-backend', pr: 99, comments: [] }],
  glance: { waiting: [], tickets: [], others: [pr(7)], mine: [] },
};

function setup() {
  const e = env();
  const app = createApp(e.db, e.clock, { ui: { webhook: null, distDir: '/nonexistent', runAb: async () => ({ code: 0 }) } });
  const put = (doc: any) => {
    e.db.prepare('INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run('board', JSON.stringify(doc), 'now');
    // My PRs and Others' PRs come from the server's own feed, not the board document.
    e.db.prepare('INSERT OR REPLACE INTO ui_feed (key, json, updated_at) VALUES (?, ?, ?)').run('feed', JSON.stringify({ tickets: [], mine: doc.glance.mine, others: doc.glance.others, github: { ok: true }, linear: { ok: true, configured: false } }), 'now');
  };
  const get = async (path: string) => (await app.request(path)).json() as Promise<any>;
  return { ...e, app, put, get };
}

test('the live board leaves out done topics, cards nothing shows, orphan details and reviews for PRs that left the tabs', () => {
  const v = liveView(BOARD);
  assert.deepEqual(v.decisions.map((d: any) => d.id), ['qa-open']);
  assert.deepEqual(v.asks, []);
  assert.deepEqual(Object.keys(v.details), []);
  assert.deepEqual(v.reviews.map((r: any) => r.pr), [7]);
  assert.deepEqual(v.done_summary, { total: 2, by_bot: { QA: 1, Planner: 1 } });
});

test('an answered card still being handled stays on the live board (In progress)', () => {
  const b = { ...BOARD, details: {}, asks: [{ id: 'qa-finished:answer', at: '2026-11-26T09:05:00Z', item_key: 'decision:qa-finished', label: 'qa-finished', kind: 'answer', text: 'A' }] };
  const v = liveView(b);
  assert.ok(v.decisions.some((d: any) => d.id === 'qa-finished'), 'his answer has no bot reply yet');
  assert.equal(v.asks.length, 1);
});

test('a PR row on the tabs stays; its done conversation leaves the live board and comes back from pr-detail and Show done', () => {
  const b = { ...BOARD, asks: [{ id: 'n1', at: '2026-11-26T09:00:00Z', item_key: 'pr:rows-backend/7', label: 'PR 7', kind: 'note', text: 'ok' }], details: { 'pr:rows-backend/7': { thread: [{ at: '2026-11-26T09:01:00Z', text: 'Noted.' }] } } };
  const v = liveView(b);
  assert.equal(v.asks.length, 0);
  assert.equal(v.details['pr:rows-backend/7'], undefined);
  assert.equal(v.glance.others[0].link, 'https://github.com/ROWSHR/rows-backend/pull/7');
  assert.ok(v.done_summary.total >= 3);
  const done = doneView(b);
  assert.ok(done.asks.some((a: any) => a.id === 'n1'));
  assert.ok(done.details['pr:rows-backend/7']);
  const d = prDetail(b, 'https://github.com/ROWSHR/rows-backend/pull/7');
  assert.equal(d?.asks.length, 1);
  assert.ok(d?.details['pr:rows-backend/7']);
});

test('the live board keeps asks only for your-turn and in-progress cards, and drops asks for gone cards', () => {
  const b = {
    ...BOARD,
    asks: [
      { id: 'qa-open:note', at: '2026-11-26T09:04:00Z', item_key: 'decision:qa-open', label: 'qa-open', kind: 'custom', text: 'a note' },
      { id: 'qa-finished:answer', at: '2026-11-26T09:05:00Z', item_key: 'decision:qa-finished', label: 'qa-finished', kind: 'answer', text: 'A' },
      { id: 'gone:answer', at: '2026-11-26T09:06:00Z', item_key: 'decision:already-gone', label: 'already-gone', kind: 'answer', text: 'Yes' },
      { id: 'pr-done:note', at: '2026-11-26T09:00:00Z', item_key: 'pr:rows-backend/7', label: 'PR 7', kind: 'note', text: 'ok' },
    ],
    details: {
      ...BOARD.details,
      'pr:rows-backend/7': { thread: [{ at: '2026-11-26T09:01:00Z', text: 'Noted.' }] },
    },
  };
  const v = liveView(b);
  assert.deepEqual(v.asks.map((a: any) => a.id), ['qa-open:note']);
  assert.equal(v.details['pr:rows-backend/7'], undefined);
  const done = doneView(b);
  assert.ok(done.asks.some((a: any) => a.id === 'qa-finished:answer'));
  assert.ok(done.asks.some((a: any) => a.id === 'pr-done:note'));
  assert.ok(!done.asks.some((a: any) => a.id === 'gone:answer'), 'a card that left the board is not in Show done');
});

test('an open review card keeps its finding asks even after the bot replies', () => {
  const review = card('qa-review', {
    title: 'Review comments for #9',
    question: 'Which comments should ops post?',
    post_comments: [
      { n: 1, label: 'c1', path: 'a.php', line: 10, body: 'fix this', post_text: 'fix this' },
      { n: 2, label: 'c2', path: 'b.php', line: 4, body: 'and this', post_text: 'and this' },
    ],
  });
  const b = {
    ...BOARD,
    decisions: [review, ...BOARD.decisions],
    asks: [{ id: 'qa-review:1:post', at: '2026-11-26T09:04:00Z', item_key: 'decision:qa-review', label: 'Review comments for #9', kind: 'review', text: 'Finding #1 (a.php:10): Post' }],
    details: { ...BOARD.details, 'decision:qa-review': { thread: [{ at: '2026-11-26T09:06:00Z', text: 'Posted c1.' }] } },
  };
  const v = liveView(b);
  const shown = v.decisions.find((d: any) => d.id === 'qa-review');
  assert.ok(shown, 'finding #2 is still his to answer');
  assert.equal(shown.settled, undefined);
  assert.ok(v.asks.some((a: any) => a.id === 'qa-review:1:post'));
});

// The page's your-turn test (App.tsx openDecisions): needsYou, then a review card leaves the queue when every finding is settled.
function yourTurnIds(b: any): string[] {
  return (needsYou(b.decisions, {}, staleContext(b)) as any[])
    .filter((d) => !isPerFindingReview(d) || !allFindingsAnswered(d, b.asks))
    .map((d) => d.id).sort();
}

test('an answered review card stays answered on first load and after a ?since refresh, even when the payload lacks the asks and rows that settled it', async () => {
  const e = setup();
  // c1 posted, c2 answered on its row (Reviews tab), c3 settled only by his Don't post on the card. PR 9 is not on the
  // tabs, so its drafted review (the rows) is not in the live payload.
  const reviewCard = card('qa-settled', {
    title: 'Review comments for #9', question: 'Which comments should ops post?', group: 'pr:rows-backend/9',
    post_comments: [{ n: 1, label: 'c1', review: 'c1' }, { n: 2, label: 'c2', review: 'c2' }, { n: 3, label: 'c3', review: 'c3' }],
  });
  const openReview = card('qa-open-review', {
    title: 'Review comments for #10', question: 'Which comments should ops post?', group: 'pr:rows-backend/10',
    post_comments: [{ n: 1, label: 'c1', path: 'x.php', line: 2, body: 'still open', context: 'why', status: 'pending' }],
  });
  const row = (id: string, extra: object = {}) => ({ id, severity: 'low', path: `${id}.php`, line: 3, context: 'why', body: `fix ${id}`, status: 'pending', ...extra });
  const doc = {
    ...BOARD,
    decisions: [reviewCard, openReview, card('planner-open')],
    asks: [{ id: 'qa-settled:3:skip:2026-11-29T00:40:00.000Z', at: '2026-11-29T00:40:00.000Z', item_key: 'decision:qa-settled', label: 'Review comments for #9', kind: 'review', text: "Finding #3 (c3.php:3): Don't post", ref: 'qa-settled:3' }],
    details: {},
    reviews: [{ repo: 'rows-backend', pr: 9, comments: [row('c1', { status: 'posted', url: 'https://github.com/ROWSHR/rows-backend/pull/9#r1' }), row('c2', { answered: { at: '2026-11-29T00:38:00.000Z', action: 'post' } }), row('c3')] }],
  };
  e.put(doc);

  const first = await e.get('/__ab/board');
  assert.deepEqual(yourTurnIds(first), ['planner-open', 'qa-open-review'], 'first load: only the genuinely open asks are his turn');
  assert.ok(!first.reviews.some((r: any) => r.pr === 9), 'the rows for PR 9 stay out of the live payload');
  // His last word is newest, so the card is still shown (In progress), and the server says it is answered.
  const settled = first.decisions.find((d: any) => d.id === 'qa-settled');
  assert.equal(settled?.settled, true);
  // Whatever the payload carries, the card stays answered: no asks, and findings that are bare row references.
  const bare = { ...first, asks: [], decisions: first.decisions.map((d: any) => (d.id === 'qa-settled' ? { ...d, post_comments: d.post_comments.map(({ n, label, review }: any) => ({ n, label, review })) } : d)) };
  assert.deepEqual(yourTurnIds(bare), ['planner-open', 'qa-open-review']);

  // A bot raises a new card; the page refreshes with ?since and merges the change into what it has.
  e.put({ ...doc, decisions: [...doc.decisions, card('engineer-new')] });
  const { rev, ...firstBoard } = first;
  const delta = await e.get(`/__ab/board?since=${rev}`);
  assert.equal(delta.delta, true);
  const merged = applyDelta(flattenBoard(firstBoard, rev), delta);
  assert.ok(merged, 'the delta fits');
  assert.deepEqual(yourTurnIds(unflattenBoard(merged)), ['engineer-new', 'planner-open', 'qa-open-review'], 'after the refresh the answered card is still not his turn');

  // ?view=all is the stored board, unchanged: no settled stamp.
  const all = await e.get('/__ab/board?view=all');
  assert.equal(all.decisions.find((d: any) => d.id === 'qa-settled').settled, undefined);
});

test('a review card reopened by a rewrite after his note is his turn again (a genuinely new ask is never hidden)', () => {
  const review = card('qa-rewritten', {
    title: 'Review comments for #9', question: 'Which comments should ops post?', group: 'pr:rows-backend/9',
    // He left a note, QA rewrote the comment (revision_at after the note, pending_bot cleared): Post / Don't post again.
    post_comments: [{ n: 1, label: 'c1', path: 'a.php', line: 1, context: 'why', body: 'rewritten', status: 'pending', revision_at: '2026-11-29T00:50:00.000Z' }],
  });
  const b = { ...BOARD, decisions: [review], details: {}, asks: [{ id: 'qa-rewritten:1:note:x', at: '2026-11-29T00:45:00.000Z', item_key: 'decision:qa-rewritten', label: 'r', kind: 'review', text: 'Finding #1 (a.php:1): say it shorter', ref: 'qa-rewritten:1' }] };
  const v = liveView(b);
  assert.equal(v.decisions.find((d: any) => d.id === 'qa-rewritten')?.settled, undefined);
  assert.deepEqual(yourTurnIds(v), ['qa-rewritten']);
});

test('an open card keeps the answer of an earlier card with the same question when that card is left out', () => {
  const b = { ...BOARD, decisions: [answered('qa-first', { question: 'Ship it?' }), card('qa-again', { question: 'Ship it?' })], asks: [], details: {} };
  const v = liveView(b);
  assert.deepEqual(v.decisions.map((d: any) => d.id), ['qa-again']);
  assert.equal(v.decisions[0].already_decided.answer, 'A');
});

test('a stuck card about another item never shows that item\'s answer as already decided (#1758 card showed #1838, Dec 4 2026)', () => {
  const q = "How should Engineer's stuck item be handled?";
  const b = { ...BOARD, decisions: [
    answered('grok-stuck-engineer-950ce2e817', { question: q, title: 'Engineer has not acted: #1838 failed check test', card_ref: 'https://github.com/ROWSHR/rows-backend/actions/runs/1/job/1' }),
    card('grok-stuck-engineer-4f6305b0dc', { question: q, title: 'Engineer has not acted: #1758 failed check test', card_ref: 'https://github.com/ROWSHR/rows-backend/actions/runs/2/job/2' }),
  ], asks: [], details: {} };
  const v = liveView(b);
  assert.deepEqual(v.decisions.map((d: any) => d.id), ['grok-stuck-engineer-4f6305b0dc']);
  assert.equal(v.decisions[0].already_decided, undefined);
});

test('stuck cards about different reviews on one PR never share an answer (#2103 card showed the Dec 3 answer, Dec 10 2026)', () => {
  const q = "How should Engineer's stuck item be handled?";
  const pr = 'https://github.com/ROWSHR/rows-backend/pull/2103';
  const stuck = (review: string) => ({ question: q, group: 'rows-backend#2103', card_ref: pr, title: `Engineer has not acted: [#2103](${pr}) review ${review}`, context: `Engineer was woken once about it.\n\n[Open the item](${pr}#pullrequestreview-${review})\n\nThe last wake was 30 minutes ago.` });
  const v = liveView({ ...BOARD, decisions: [answered('grok-stuck-engineer-d85473a692', stuck('6161859054')), card('grok-stuck-engineer-eb529ba29b', stuck('6284459727'))], asks: [], details: {} });
  assert.deepEqual(v.decisions.map((d: any) => d.id), ['grok-stuck-engineer-eb529ba29b']);
  assert.equal(v.decisions[0].already_decided, undefined);
  const same = liveView({ ...BOARD, decisions: [answered('grok-stuck-engineer-d85473a692', stuck('6161859054')), card('grok-stuck-engineer-other', stuck('6161859054'))], asks: [], details: {} });
  assert.equal(same.decisions[0].already_decided.answer, 'A');
});

test('a Slack draft with a new message is a new ask, not the earlier Send (ROWS-6384 follow-up showed Planner\'s Dec 8 Send, Dec 9 2026)', () => {
  const q = 'Send this message to #rowsone-product?';
  const draft = (text: string) => ({ kind: 'slack_draft', question: q, group: 'ROWS-6384', card_ref: 'https://linear.app/x/ROWS-6384', slack: { channel_id: 'C1', channel: '#rowsone-product', text } });
  const sent = answered('planner-noah-pay-date', { ...draft('First question, A or B?'), slack_posted: { channel: 'C1', ts: '1.2', via: 'board' } });
  const followUp = liveView({ ...BOARD, decisions: [sent, card('engineer-midnight-paydate', draft('Follow-up: OK with Wednesday?'))], asks: [], details: {} });
  assert.deepEqual(followUp.decisions.map((d: any) => d.id), ['engineer-midnight-paydate']);
  assert.equal(followUp.decisions[0].already_decided, undefined);
  const repeat = liveView({ ...BOARD, decisions: [sent, card('engineer-same-ask', draft('First  question, A or B?'))], asks: [], details: {} });
  assert.equal(repeat.decisions[0].already_decided.answer, 'A');
});

test('done pages per bot carry everything their topics render, newest first', () => {
  const qa = doneView(BOARD, { bot: 'QA' });
  assert.deepEqual(qa.topics, ['decision:qa-finished']);
  assert.deepEqual(qa.decisions.map((d: any) => d.id), ['qa-finished']);
  assert.equal(qa.asks.length, 1);
  assert.ok(qa.details['decision:qa-finished']);
  const all = doneView(BOARD, { limit: 1 });
  assert.equal(all.total, 2);
  assert.equal(all.has_more, true);
  assert.equal(doneView(BOARD, { offset: 1, limit: 1 }).has_more, false);
});

test('GET /__ab/board is the live board; ?view=all is the whole one; /__ab/board/done pages the rest', async () => {
  const e = setup();
  e.put(BOARD);
  const live = await e.get('/__ab/board');
  assert.deepEqual(live.decisions.map((d: any) => d.id), ['qa-open']);
  assert.match(live.rev, /^[a-f0-9]{40}$/);
  const all = await e.get('/__ab/board?view=all');
  assert.equal(all.decisions.length, 4);
  assert.equal(all.glance.others[0].body, 'Long description 7');
  assert.equal(all.rev, undefined);
  const done = await e.get('/__ab/board/done?bot=Planner&offset=0&limit=5');
  assert.deepEqual(done.topics, ['decision:planner-finished']);
});

test('PR rows come without description and comments; /__ab/pr-detail sends them when a row opens', async () => {
  const e = setup();
  e.put({
    ...BOARD,
    asks: [{ id: 'n1', at: '2026-11-26T09:00:00Z', item_key: 'pr:rows-backend/7', label: 'PR 7', kind: 'note', text: 'ok' }],
    details: { 'pr:rows-backend/7': { thread: [{ at: '2026-11-26T09:01:00Z', text: 'Noted.' }] } },
  });
  const live = await e.get('/__ab/board');
  const row = live.glance.others[0];
  assert.equal(row.body, undefined);
  assert.equal(row.unresolved, undefined);
  assert.equal(row.unresolved_count, 1);
  assert.equal(row.detail_deferred, true);
  assert.ok(!live.asks.some((a: any) => a.item_key === 'pr:rows-backend/7'));
  const d = await e.get(`/__ab/pr-detail?link=${encodeURIComponent(row.link)}`);
  assert.equal(d.body, 'Long description 7');
  assert.equal(d.unresolved[0].body, 'fix');
  assert.equal(d.asks[0].id, 'n1');
  assert.equal(d.details['pr:rows-backend/7'].thread[0].text, 'Noted.');
  assert.equal((await e.app.request('/__ab/pr-detail?link=nope')).status, 404);
});

test('?since=<rev> sends only what changed, an empty change when nothing did, and the whole board for an unknown rev', async () => {
  const e = setup();
  e.put(BOARD);
  const first = await e.get('/__ab/board');
  const same = await e.get(`/__ab/board?since=${first.rev}`);
  assert.equal(same.delta, true);
  assert.deepEqual(same.set, {});
  assert.deepEqual(same.drop, []);
  e.put({ ...BOARD, decisions: [card('qa-open', { title: 'renamed' }), ...BOARD.decisions.slice(1), card('qa-new')] });
  const d = await e.get(`/__ab/board?since=${first.rev}`);
  assert.equal(d.delta, true);
  assert.equal(d.since, first.rev);
  assert.notEqual(d.version, first.rev);
  assert.deepEqual(Object.keys(d.set).sort(), ['bot_status', 'decisions\u0001qa-new', 'decisions\u0001qa-open', 'task_table']);
  assert.deepEqual(d.order.decisions, ['qa-open', 'qa-new']);
  const unknown = await e.get('/__ab/board?since=deadbeef');
  assert.equal(unknown.delta, undefined);
  assert.equal(unknown.decisions.length, 2);
});

test('a delta when nothing changed is small, and Server-Timing is present', async () => {
  const e = setup();
  e.put(BOARD);
  const firstRes = await e.app.request('/__ab/board');
  assert.match(firstRes.headers.get('server-timing') ?? '', /feed;dur=\d/);
  assert.match(firstRes.headers.get('server-timing') ?? '', /total;dur=\d/);
  const first = await firstRes.json() as any;
  const sameRes = await e.app.request(`/__ab/board?since=${first.rev}`);
  const same = await sameRes.json() as any;
  assert.equal(same.delta, true);
  assert.deepEqual(same.set, {});
  assert.deepEqual(same.drop, []);
  assert.ok(JSON.stringify(same).length < 500, `delta should be small, got ${JSON.stringify(same).length} bytes`);
  assert.match(sameRes.headers.get('server-timing') ?? '', /slim;dur=\d/);
});

test('gzip is offered for the board JSON when the browser asks', async () => {
  const e = setup();
  e.put(BOARD);
  const raw = await e.app.request('/__ab/board');
  const gz = await e.app.request('/__ab/board', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(raw.headers.get('content-encoding'), null);
  assert.equal(gz.headers.get('content-encoding'), 'gzip');
  const rawBytes = Buffer.from(await raw.arrayBuffer());
  const gzBytes = Buffer.from(await gz.arrayBuffer());
  assert.ok(gzBytes.length < rawBytes.length, `gzip ${gzBytes.length} should be smaller than raw ${rawBytes.length}`);
  const { gunzipSync } = await import('node:zlib');
  assert.equal(gunzipSync(gzBytes).length, rawBytes.length);
});

test('a bot-setup card with no group and no link is served on Home under the raising bot', async () => {
  const e = setup();
  const setupCard = card('qa-setup-token', { title: 'Token for the QA bot', raised_by: 'QA', card_ref: null });
  assert.equal('group' in setupCard, false);
  e.put({ ...BOARD, decisions: [...BOARD.decisions, setupCard] });
  const live = await (await e.app.request('/__ab/board')).json();
  const served = live.decisions.find((d: any) => d.id === 'qa-setup-token');
  assert.ok(served, 'the open setup card is on the live board');
  assert.equal(served.raised_by, 'QA');
  assert.equal(served.card_ref, null);
  assert.equal('group' in served, false);
  assert.ok(!JSON.stringify(served).includes('undefined'));
  assert.ok(needsYou(live.decisions, {}, staleContext(live)).some((d: any) => d.id === 'qa-setup-token'));
});

test('repeat_of is capture-only: the live and done views never send it, view=all keeps it', async () => {
  const e = setup();
  e.put({ ...BOARD, decisions: [...BOARD.decisions, card('qa-repeat', { repeat_of: 'qa-finished' }), answered('qa-repeat-done', { repeat_of: 'qa-finished' })] });
  const live = await (await e.app.request('/__ab/board')).json();
  assert.ok(live.decisions.some((d: any) => d.id === 'qa-repeat'));
  assert.ok(live.decisions.every((d: any) => !('repeat_of' in d)));
  const all = await (await e.app.request('/__ab/board?view=all')).json();
  assert.equal(all.decisions.find((d: any) => d.id === 'qa-repeat').repeat_of, 'qa-finished');
  assert.ok(doneView(JSON.parse(JSON.stringify({ ...BOARD, decisions: [answered('qa-repeat-done', { repeat_of: 'x' })] })), {}).decisions.every((d: any) => !('repeat_of' in d)));
});

test('the live board keeps the compact review fields of My PRs rows and still defers body and unresolved', () => {
  const mine = pr(3, { approved_by: ['cy'], change_requests: [{ by: 'ann', gist: 'rename' }], threads: [{ id: 'T', author: 'bo', path: 'a', url: 'u', at: 'x', gist: 'why', resolved: false, reply: null }] });
  const row = liveView({ ...BOARD, glance: { ...BOARD.glance, mine: [mine] } }).glance.mine[0];
  assert.deepEqual(row.approved_by, ['cy']);
  assert.equal(row.change_requests[0].by, 'ann');
  assert.equal(row.threads[0].gist, 'why');
  assert.equal(row.body, undefined);
  assert.equal(row.unresolved, undefined);
  assert.equal(row.detail_deferred, true);
});

test('an answered card in a topic still being handled is a stub: title, question, answer and a lead of its context; /__ab/decision sends it whole', async () => {
  const long = 'Lead sentence. '.repeat(60);
  const full = answered('qa-finished', { context: long, svg: '<svg/>', details: [{ label: 'x', items: ['y'] }], options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommendation: { option_id: 'a', reason: 'r' }, post_text: 'text' });
  const b = { ...BOARD, decisions: [card('qa-open'), full], details: {}, asks: [{ id: 'qa-finished:answer', at: '2026-11-26T09:05:00Z', item_key: 'decision:qa-finished', label: 'qa-finished', kind: 'answer', text: 'A' }] };
  const stub = liveView(b).decisions.find((d: any) => d.id === 'qa-finished');
  assert.equal(stub.detail_deferred, true);
  assert.equal(stub.answer.answer_label, 'A');
  assert.equal(stub.question, full.question);
  assert.equal(stub.context, long.slice(0, 400));
  assert.deepEqual([stub.svg, stub.details, stub.recommendation, stub.post_text], [undefined, undefined, undefined, undefined]);
  assert.deepEqual(stub.options, []);
  const open = liveView(b).decisions.find((d: any) => d.id === 'qa-open');
  assert.equal(open.detail_deferred, undefined);
  assert.equal(open.options.length, 1);
  const e = setup();
  e.put(b);
  const whole = await e.get('/__ab/decision?id=qa-finished');
  assert.equal(whole.context, long);
  assert.equal(whole.options.length, 2);
  assert.equal(whole.detail_deferred, undefined);
  assert.equal((await e.app.request('/__ab/decision?id=nope')).status, 404);
});

test('a per-finding review and an open card are never stubbed, and an open card keeps the answer of a stub that cannot tell its item', () => {
  const review = answered('qa-review', { title: 'Review: which comments to post', post_comments: [{ n: 1, label: 'a', severity: 'low', path: 'p', line: 1, body: 'b', status: 'pending' }] });
  const prior = answered('qa-prior', { group: 'pr:rows-backend/7', question: 'Same question?' });
  const again = card('qa-again', { group: 'pr:rows-backend/7', question: 'Same question?' });
  const b = { ...BOARD, decisions: [review, prior, again], details: {}, asks: [] };
  const v = liveView({ ...b, asks: [{ id: 'x', at: '2026-11-26T09:05:00Z', item_key: 'decision:qa-prior', label: 'qa-prior', kind: 'answer', text: 'A' }, { id: 'y', at: '2026-11-26T09:05:00Z', item_key: 'decision:qa-review', label: 'qa-review', kind: 'answer', text: 'A' }] });
  const byId = (id: string) => v.decisions.find((d: any) => d.id === id);
  assert.equal(byId('qa-review').detail_deferred, undefined);
  assert.equal(byId('qa-review').post_comments.length, 1);
  assert.equal(byId('qa-prior').detail_deferred, true);
  assert.equal(byId('qa-again').already_decided.answer, 'A');
});

test('the live board leaves out what ticks every second and what no row shows: step timers, threads of other people\'s PRs, the text of answered threads', async () => {
  const step = { key: 'received', label: 'Planner received', state: 'current', at: '2026-11-26T09:00:00Z', elapsed_ms: 1234, marks: [] };
  const answeredThread = { id: 'T1', author: 'bo', path: 'a.php', url: 'https://x/1', at: 'x', gist: 'why', resolved: false, reply: { gist: 'because', at: 'y', url: 'https://x/2' } };
  const openThread = { id: 'T2', author: 'bo', path: 'b.php', url: 'https://x/3', at: 'x', gist: 'and this', resolved: false, reply: null };
  const b = { ...BOARD, glance: { ...BOARD.glance, tickets: [{ id: 'ROWS-1', title: 't', status: 's', progress: { steps: [step] } }], mine: [pr(3, { threads: [answeredThread, openThread] })], others: [pr(7, { threads: [openThread] })] } };
  const v = liveView(b);
  assert.equal('elapsed_ms' in v.glance.tickets[0].progress.steps[0], false);
  assert.equal(v.glance.tickets[0].progress.steps[0].label, 'Planner received');
  assert.equal(v.glance.others[0].threads, undefined);
  const [t1, t2] = v.glance.mine[0].threads;
  assert.deepEqual([t1.author, t1.gist, !!t1.reply, t1.resolved], ['bo', '', true, false]);
  assert.equal(t2.gist, 'and this');
  assert.equal(v.glance.mine[0].detail_deferred, true);
  assert.equal(prDetail(b, pr(3).link)!.threads[0].gist, 'why');
});
