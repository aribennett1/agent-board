import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { withMyStatus } from '../src/my-pr-inputs.ts';

// What src/my-pr-inputs.ts reads from the board DB for My PRs. Synthetic data only (acme/app, ROWS-1).
const T = Date.now();
const at = (h: number) => new Date(T + h * 3_600_000).toISOString();
const row = (over: Record<string, unknown> = {}) => ({
  repo: 'app', repo_full: 'acme/app', number: 10, title: 'ROWS-1 Rounding', link: 'https://github.com/acme/app/pull/10', author: 'alice', who: 'Involves you', state: 'draft', ci: 'passing',
  checks: { passed: 1, failed: 0, pending: 0, failing: [] }, unresolved_count: 0, mergeable: 'MERGEABLE', branch: 'abc-1', base: 'main', head_sha: 'abc1234', updated_at: at(-1), ...over,
});
function seed(mine: unknown[], decisions: unknown[]) {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ tickets: [], mine, others: [], github: { ok: true } }), at(0));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ updated_at: at(0), decisions, glance: {} }), at(0));
  return db;
}
const status = (db: ReturnType<typeof open>) => (boardFeed(db).glance.mine as Record<string, any>[])[0].my_status;
const slack = (extra: Record<string, string> = {}): Record<string, string> => ({ channel_id: 'C0123456789', channel: '#product', text: "This is Eric's bot posting on his behalf. Hi" , ...extra });
const sent = { id: 'ask-1', title: 'Ask product: Round half up or even? (#10)', group: 'ROWS-1', kind: 'slack_draft', slack: slack(), created_at: at(-8), answer: { answer: 'send', action: 'send', answer_label: 'Send to Slack', answered_at: at(-6) } };
const nudge = { id: 'nudge-1', title: 'Nudge product', group: 'ROWS-1', kind: 'slack_draft', slack: slack({ thread_ts: '1764504000.000100', permalink: 'https://acme.slack.com/archives/C0123456789/p1764504000000100' }), created_at: at(-1) };

test('a Slack draft answered Send with no slack_posted record counts as posted at the answer; the nudge in its thread supplies the permalink', () => {
  const db = seed([row()], [sent, nudge]);
  const s = status(db);
  const product = s.blockers.find((b: any) => b.who === 'product');
  assert.deepEqual([product.label, product.link, product.since], ['Waiting on product: Round half up or even?', nudge.slack.permalink, at(-6)]);
  assert.ok(s.blockers.some((b: any) => b.who === 'eric' && /^Send or change: Nudge/.test(b.label)), 'the pending nudge is still Eric\'s card');
  // a reply after the thread's ts clears it
  db.prepare("INSERT INTO slack_reply_seen (card_id, last_ts, updated_at) VALUES ('ask-1', '1764507600.000200', 'x')").run();
  assert.equal(status(db).blockers.some((b: any) => b.who === 'product'), false);
});

test('with no nudge there is no link and no reply can be matched; a recorded permalink wins', () => {
  const s = status(seed([row()], [sent]));
  const p = s.blockers.find((b: any) => b.who === 'product');
  assert.deepEqual([p.link, p.since], [undefined, at(-6)]);
  const rec = { ...sent, slack_posted: { at: at(-7), ts: '1764504000.000100', permalink: 'https://acme.slack.com/p1' } };
  assert.equal(status(seed([row()], [rec, nudge])).blockers.find((b: any) => b.who === 'product').link, 'https://acme.slack.com/p1');
});

test('a card with a parked revise note is the bot\'s; a held choice does not wait on Eric', () => {
  const parked = { id: 'rev-1', title: 'Reword', group: 'ROWS-1', raised_by: 'Planner', created_at: at(-3), pending_bot: { at: at(-2), note: 'shorter' } };
  const held = { id: 'rdy', title: 'Switch #10 to ready?', question: 'Ready now?', group: 'ROWS-1', created_at: at(-9), options: [], answer: { answer: 'keep-draft', answer_label: 'Keep as draft', answered_at: at(-5) } };
  const s = status(seed([row()], [parked, held]));
  assert.deepEqual(s.blockers.map((b: any) => [b.who, b.label, !!b.held]), [['engineer', 'Planner owes a rework: Reword', false], ['eric', 'You chose: Keep as draft', true]]);
});

test('follow-up: a future notification naming the PR or its ticket, a recent PR wake or a pending re-wake schedules one; nothing means unattended', () => {
  const draftState = () => seed([row()], [sent, nudge]);
  const unattended = (db: ReturnType<typeof open>) => status(db).unattended;
  const bare = draftState();
  // the nudge draft is Eric's open card, so this PR is attended; answer it to leave only the product wait
  const answered = { ...nudge, answer: { answer: 'decline', action: 'decline', answered_at: at(-0.5) } };
  const mk = () => seed([row()], [sent, answered]);
  assert.ok(unattended(mk()), 'nothing scheduled');
  assert.equal(unattended(bare), null, 'an open card for Eric');
  const n = (text: string, link: string | null, next: string, cleared: string | null = null) => (db: ReturnType<typeof open>) => db.prepare('INSERT INTO ui_notifications (bot, text, next_update, link, created_at, cleared_at) VALUES (?, ?, ?, ?, ?, ?)').run('Grok Bot', text, next, link, at(-1), cleared);
  let db = mk(); n('Watching app#10', null, at(2))(db); assert.equal(unattended(db), null, 'future notification naming the PR');
  db = mk(); n('Checking ROWS-1 tomorrow', null, at(2))(db); assert.equal(unattended(db), null, 'naming the ticket');
  db = mk(); n('x', 'https://github.com/acme/app/pull/10', at(2))(db); assert.equal(unattended(db), null, 'naming the pull URL');
  db = mk(); n('Watching app#10', null, at(-2))(db); assert.ok(unattended(db), 'next update already passed');
  db = mk(); n('Watching app#10', null, at(2), at(-1))(db); assert.ok(unattended(db), 'cleared');
  db = mk(); n('Watching app#11', null, at(2))(db); assert.ok(unattended(db), 'another PR');
  db = mk(); db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, woken_at, state, updated_at) VALUES ('k', 'pr', 'Engineer', 'pr:app/10', 'app#10', 'l', ?, 'waiting', ?)").run(at(-2), at(-2));
  assert.equal(unattended(db), null, 'recent PR wake');
  db = mk(); db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, woken_at, state, updated_at) VALUES ('k', 'pr', 'Engineer', 'pr:app/10', 'app#10', 'l', ?, 'waiting', ?)").run(at(-30), at(-30));
  assert.ok(unattended(db), 'wake older than the stall window');
  db = mk(); db.prepare("INSERT INTO ask_rewakes (ask_id, bot, item_key, state, attempts, updated_at) VALUES ('a', 'Planner', 'decision:ask-1', 'woken', 1, ?)").run(at(-1));
  assert.equal(unattended(db), null, 're-wake pending on a tied card');
  db = mk(); db.prepare("INSERT INTO ask_rewakes (ask_id, bot, item_key, state, attempts, updated_at) VALUES ('a', 'Planner', 'ask-1', 'woken-answered', 1, ?)").run(at(-1));
  assert.ok(unattended(db), 're-wake finished');
});

test('a parked card whose re-wake is handled is deferred (not pending or woken); a pending one stays the bot\'s', () => {
  const parked = { id: 'rev-2', title: 'Nudge product', group: 'ROWS-1', raised_by: 'Grok Bot', created_at: at(-3), pending_bot: { at: at(-2), note: 'nudge later' } };
  const rewake = (db: ReturnType<typeof open>, state: string) => db.prepare("INSERT INTO ask_rewakes (ask_id, bot, item_key, state, attempts, updated_at) VALUES (?, 'Grok Bot', 'decision:rev-2', ?, 1, ?)").run(`a-${state}`, state, at(-1));
  const label = (db: ReturnType<typeof open>) => status(db).blockers.find((b: any) => b.who === 'engineer');
  let db = seed([row()], [parked]);
  assert.equal(label(db).label, 'Grok Bot owes a rework: Nudge product', 'no re-wake row: still owed');
  rewake(db, 'handled');
  assert.deepEqual([label(db).label, label(db).deferred], ['Grok Bot deferred: Nudge product', true]);
  assert.equal(status(db).unattended.reason, 'Only waiting on a bot that deferred it, and no bot is scheduled to follow up.');
  db = seed([row()], [parked]); rewake(db, 'handled'); rewake(db, 'pending');
  assert.equal(label(db).label, 'Grok Bot owes a rework: Nudge product');
});

test('a later answered Engineer card is no answer while Engineer\'s newer note waits on product; the Slack link survives', () => {
  const status_card = { id: 'engineer-status-1', title: 'Status', group: 'ROWS-1', raised_by: 'Engineer', created_at: at(-4), answer: { answer: 'ok', answer_label: 'OK', answered_at: at(-3.5) } };
  const db = seed([row()], [sent, nudge, status_card]);
  db.prepare("INSERT INTO pr_notes (pr, bot, waiting_on, note, card, set_at) VALUES ('acme/app#10', 'Engineer', '[\"product\"]', 'n', NULL, ?)").run(at(-2));
  const s = status(db);
  const p = s.blockers.filter((b: any) => b.who === 'product');
  assert.deepEqual(p.map((b: any) => [b.label, b.link, !!b.from_note]), [['Waiting on product: Round half up or even?', nudge.slack.permalink, false]]);
  db.prepare('DELETE FROM pr_notes').run();
  assert.equal(status(db).blockers.some((b: any) => b.who === 'product'), false, 'without the note the later card answers');
});

test('QA records and merged PRs reach My PRs: a pass shows "QA passed at <sha>", no record makes QA a blocker, a merged PR clears "Wait for #n", and a push card is no hold', () => {
  const db = seed([row()], []);
  const wait = { id: 'w', title: 'Hold the stack until #1976 merges', question: 'Should the ready step wait for #1976?', group: 'ROWS-1', created_at: at(-9), options: [], answer: { answer: 'wait', answer_label: 'Wait for #1976 to merge', answered_at: at(-5) } };
  const push = { id: 'push', title: 'Fix is ready to push', question: 'Push abc1234 and open the draft PR?', group: 'ROWS-1', created_at: at(-9), options: [], answer: { answer: 'push', answer_label: 'Push abc1234 and open the draft PR', answered_at: at(-5) } };
  const b = { decisions: [wait, push] };
  const mine = (qa: any) => (withMyStatus(db, b, [row()], [], [], new Date(T), () => qa)[0] as any).my_status;
  const held = (st: any) => st.blockers.filter((x: any) => x.held).map((x: any) => x.label);
  assert.deepEqual(held(mine(undefined)), ['You chose: Wait for #1976 to merge'], 'unmerged: the wait holds; the push card never does');
  assert.equal(mine(undefined).qa, undefined, 'unknown QA records: no QA line');
  const none = mine([]);
  assert.deepEqual([none.qa.state, none.blockers.find((x: any) => x.who === 'qa').label], ['none', 'QA has no review of abc1234 on record']);
  const pass = mine([{ sha: 'abc1234', verdict: 'approve', at: at(-1) }]);
  assert.deepEqual([pass.qa.state, pass.qa.label, pass.blockers.some((x: any) => x.who === 'qa' && /no review/.test(x.label))], ['passed', 'QA passed at abc1234', false]);
  db.prepare("INSERT INTO pr_merged_seen (repo, pr, branch, merged_at) VALUES ('acme/app', 1976, 'x/y', ?)").run(at(-6));
  assert.deepEqual(held(mine(undefined)), [], 'the merged PR clears the hold, the card staying open or not');
});
