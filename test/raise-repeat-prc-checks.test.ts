import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { ericsTurn } from '../src/board-view.ts';
import { lintRaise, prcContextError } from '../src/raise-core.ts';
import { raiseError, refusalCatalog } from '../src/card-errors.ts';
import { isOkAnswer, repeatOk, repeatOkMessage, targetKeys, OK_WINDOW_MS } from '../src/repeat-ok.ts';
import { onlySlackLeft, slackOnlyReplyError } from '../src/slack-only-wait.ts';
import { abEnv } from './helpers.ts';

// Three raise checks Eric approved on Dec 14 2026 (cards eggbot-bots-repeat-ok-check 10:11 AM ET, eggbot-bots-prc-context-check 10:12 AM ET,
// eggbot-bots-planner-slack-turn 10:12 AM ET). Fixtures are the shapes of the real cards the checks should have caught, with synthetic text.

type Json = Record<string, any>;
const NOW = new Date('2026-12-14T16:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const ok = (label: string, days = 1, extra: Json = {}): Json => ({ answer: label.toLowerCase(), answer_label: label, answered_by: 'app', answered_at: ago(days), ...extra });
const REVIEW = 'https://github.com/ROWSHR/rows-backend/pull/1838#pullrequestreview-6285521606';

// ---- check 1: repeat_ok -----------------------------------------------------------------------------------------------------------------

const joelNew = { id: 'engineer-pr-1838-joel-summary-reply-post', raised_by: 'Engineer', group: '#1838', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1838', answers_comment: { author: 'joelsaxton1', pr: 1838, url: REVIEW, body: 'Nice work.' }, post_text: 'Thanks for the review.' };
const joelEarlier = { id: 'engineer-prc-1838-r6285521606', raised_by: 'Engineer', group: '#1838', answers_comment: { author: 'joelsaxton1', pr: 1838, url: REVIEW, body: 'Nice work.' }, answer: ok('Post', 2, { action: 'send' }) };
const escNew = { id: 'grok-work-escalation-qa-cdb7faa29e', raised_by: 'Grok Bot', group: 'bots', question: 'How should these blocker be handled?', options: [{ id: 'retry', label: 'Hand them to QA again' }, { id: 'handle', label: "I'll handle it" }] };
const escEarlier = { id: 'grok-stuck-qa-cdb7faa29e', raised_by: 'Grok Bot', group: 'bots', answer: ok('Hand them to QA again', 3, { answer: 'retry' }) };
const qaNew = { id: 'qa-1808-waiting-on-post-a83d963', raised_by: 'QA', group: '#1808', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1808', sha: 'a83d963', options: [{ id: 'post', label: 'Post', post_text: 'Still waiting on the following:' }] };
const qaEarlier = { id: 'qa-1808-waiting-on-a83d963-inline', raised_by: 'QA', group: '#1808', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1808', sha: 'a83d963', options: [{ id: 'post', label: 'Post', post_text: 'Inline findings.' }], answer: ok('Post', 1) };

test('the three recent misses are refused: a comment already answered Post, a blocker already answered, a PR comment at the same commit', () => {
  for (const [d, earlier] of [[joelNew, joelEarlier], [escNew, escEarlier], [qaNew, qaEarlier]] as [Json, Json][]) {
    const hit = repeatOk([earlier], d, NOW);
    assert.equal(hit?.id, earlier.id, d.id);
    const msg = repeatOkMessage('raise', d, hit!);
    assert.ok(msg.includes(earlier.id) && msg.includes('already gave'), msg);
  }
});

test('only his own Post / Yes style answer in the last 7 days counts', () => {
  assert.equal(isOkAnswer(ok('Yes')), true);
  assert.equal(isOkAnswer({ answer: 'post', answered_by: 'app', answered_at: ago(1) }), true);
  assert.equal(isOkAnswer({ answer: 'x', action: 'send', answered_by: 'chat' }), true);
  assert.equal(isOkAnswer({ ...ok('Yes'), answer: 'custom' }), false, 'a typed note is not an OK');
  assert.equal(isOkAnswer(ok("Don't post")), false);
  assert.equal(isOkAnswer(ok('Hold')), false);
  assert.equal(isOkAnswer({ ...ok('Post'), answered_by: 'script' }), false, 'a script clearing a card is not his answer');
  assert.equal(isOkAnswer(undefined), false);
  const old = { ...joelEarlier, answer: ok('Post', OK_WINDOW_MS / 86_400_000 + 1) };
  assert.equal(repeatOk([old], joelNew, NOW), null, 'older than 7 days');
  assert.equal(repeatOk([{ ...joelEarlier, answer: ok("Don't post") }], joelNew, NOW), null);
});

test('a different comment, commit or blocker is its own question; repeat_of, a re-raise of the same id, statements and superseded cards never match', () => {
  assert.equal(repeatOk([joelEarlier], { ...joelNew, answers_comment: { ...joelNew.answers_comment, url: REVIEW.replace('6285521606', '6285521607') } }, NOW), null);
  assert.equal(repeatOk([qaEarlier], { ...qaNew, sha: 'bbbbbbb' }, NOW), null, 'a waiting-on comment at a new commit');
  assert.equal(repeatOk([escEarlier], { ...escNew, id: 'grok-work-escalation-qa-0123456789' }, NOW), null);
  assert.equal(repeatOk([joelEarlier], { ...joelNew, repeat_of: joelEarlier.id }, NOW), null, 'repeat_of is the escape hatch');
  assert.equal(repeatOk([{ ...joelEarlier, id: joelNew.id }], joelNew, NOW), null, 'same id');
  assert.equal(repeatOk([{ ...joelEarlier, kind: 'statement' }], joelNew, NOW), null);
  assert.equal(repeatOk([{ ...joelEarlier, superseded_by: 'x' }], joelNew, NOW), null);
  assert.equal(repeatOk([joelEarlier], { id: 'engineer-pr-1838-other', group: '#1838', question: 'A question with no target.' }, NOW), null);
  assert.deepEqual(targetKeys({ id: 'engineer-prc-2024-blk-conflict-f6e38f5', group: 'rows-backend#2024' }), ['blk:2024:conflict:f6e38f5']);
  assert.deepEqual(targetKeys({ id: 'x', group: '#7', post_comments: [{ url: 'https://github.com/o/r/pull/7#discussion_r55' }, { in_reply_to: 56 }, { in_reply_to: 57, status: 'posted' }] }), ['pr7#discussion_r55', 'pr7#discussion_r56']);
});

const base = (p: Json) => ({ title: 'Reply to the widget reviewer', feature_summary: 'The nightly vendor sync retries a failed page before it gives up.', context: 'The reviewer asked for a test of the narrow screen case. The test is added and passes.', what_happens_after: 'The board posts the reply in their thread once the commit is on the PR branch.',
  options: [{ label: 'Post', happens: 'The board posts the reply' }, { label: "Don't post", happens: 'Nothing is posted' }],
  answers_comment: { author: 'zed', pr: 9001, url: 'https://github.com/ROWSHR/rows-backend/pull/9001#discussion_r5551', body: 'Please add a test.' }, post_text: 'The guard already covers that case, so no change.', ...p });

function setup() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-rp-')), 'board.db');
  const db = open(dbPath);
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '', AGENT_BOT: 'Engineer' };
  const cli = (input: string | null, ...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8', input: input ?? undefined });
  const board = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json) as Json;
  const put = (b: Json) => db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify(b), new Date().toISOString());
  const answer = (id: string, a: Json) => { const b = board(); b.decisions.find((d: Json) => d.id === id).answer = a; put(b); };
  const last = (r: { stdout: string }) => JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
  return { cli, board, put, answer, last };
}

test('ab build --raise and ab raise refuse a repeat of an OK with exit 4 (repeat_of passes), and name the card to act on', () => {
  const e = setup();
  const first = e.cli(JSON.stringify(base({ question: 'Post this reply to zed on the widget pull request?' })), 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--topic', 'widget-reply', '--raise');
  assert.equal(first.status, 0, first.stderr);
  const id = 'engineer-pr-9001-widget-reply';
  e.answer(id, { answer: 'post', answer_label: 'Post', answered_by: 'app', answered_at: new Date(Date.now() - 3_600_000).toISOString() });
  const again = (extra: Json, ...flags: string[]) => e.cli(JSON.stringify(base({ question: 'Should the board put the test reply into the reviewer thread now?', ...extra })), 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--topic', 'widget-reply-again', ...flags);
  for (const flags of [[], ['--raise']]) {
    const r = again({}, ...flags);
    assert.equal(r.status, 4, flags.join(' ') + r.stderr);
    assert.match(r.stderr, /repeat_ok: .*engineer-pr-9001-widget-reply.*already gave.*Terminal \(exit 4\)/s);
    assert.equal(e.last(r).error.code, 'repeat_ok');
    assert.equal(e.last(r).error.class, 'terminal');
  }
  assert.equal(e.board().decisions.some((d: Json) => d.id === 'engineer-pr-9001-widget-reply-again'), false, 'nothing written');
  const built = e.cli(JSON.stringify(base({ question: 'Should the board put the test reply into the reviewer thread now?' })), 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--topic', 'other-words', '--check');
  assert.equal(built.status, 1, 'a build --check that is not raised reports it too (a failed --check exits 1)');
  assert.match(built.stderr, /repeat_ok/);
  // the escape hatch: a raise that names the card it follows up (a built card has the same fields; repeat_of is raise JSON, not build prose)
  const other = { ...base({ question: 'Should the board put the test reply into the reviewer thread now?' }) };
  const card = JSON.parse(e.cli(JSON.stringify({ ...other, answers_comment: { ...other.answers_comment, url: other.answers_comment.url + '9' } }), 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--topic', 'hatch').stdout).card;
  card.answers_comment.url = other.answers_comment.url;
  const refused = e.cli(JSON.stringify(card), 'raise', '--bot', 'Engineer');
  assert.equal(refused.status, 4, refused.stderr);
  const hatch = e.cli(JSON.stringify({ ...card, repeat_of: id }), 'raise', '--bot', 'Engineer');
  assert.equal(hatch.status, 0, hatch.stderr);
});

test('repeat_of may name a card that was cleared (kept only in ui_tombstones), and still refuses an id the board never had', () => {
  const e = setup();
  const first = e.cli(JSON.stringify(base({ question: 'Post this reply to zed on the widget pull request?' })), 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--topic', 'widget-reply', '--raise');
  assert.equal(first.status, 0, first.stderr);
  const id = 'engineer-pr-9001-widget-reply';
  e.answer(id, { answer: 'post', answer_label: 'Post', answered_by: 'app', answered_at: new Date(Date.now() - 3_600_000).toISOString() });
  const cleared = e.cli(null, 'clear', id, '--reason', 'test: cleared after his answer');
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(e.board().decisions.some((d: Json) => d.id === id), false, 'cleared off the board');
  const other = { ...base({ question: 'Should the board put the test reply into the reviewer thread now?' }) };
  const card = JSON.parse(e.cli(JSON.stringify({ ...other, answers_comment: { ...other.answers_comment, url: other.answers_comment.url + '9' } }), 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--topic', 'hatch-cleared').stdout).card;
  card.answers_comment.url = other.answers_comment.url;
  const unknown = e.cli(JSON.stringify({ ...card, repeat_of: 'engineer-pr-9001-never-existed' }), 'raise', '--check', '--bot', 'Engineer');
  assert.notEqual(unknown.status, 0, unknown.stdout);
  assert.match(unknown.stdout + unknown.stderr, /unknown_repeat_of/);
  const hatch = e.cli(JSON.stringify({ ...card, repeat_of: id }), 'raise', '--bot', 'Engineer');
  assert.equal(hatch.status, 0, hatch.stdout + hatch.stderr);
  assert.equal(e.board().decisions.find((d: Json) => d.repeat_of === id)?.repeat_of, id);
});

test('repeat_ok is terminal and is listed in the refusal catalog (ab schema)', () => {
  const e = raiseError('repeat_ok', 'raise x asks for an OK Eric already gave on y');
  assert.equal(e.class, 'terminal');
  assert.equal(e.retry, 'none');
  assert.match(e.hint, /act on that answer/);
  assert.match(e.hint, /repeat_of/);
  assert.ok(refusalCatalog().repeat_ok && refusalCatalog().prc_no_context && refusalCatalog().slack_only_wait);
});

// ---- check 2: prc_no_context ------------------------------------------------------------------------------------------------------------

const prc = (o: Json = {}): Json => ({ id: 'engineer-prc-2328-4901660849', raised_by: 'Engineer', priority: 'medium', title: 'Reply to Cally on the morning-start migration', group: 'rows-backend#2328', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2328',
  context: '**Cally said:** still blocking. Decision 2 is the morning start rule, not an override of AC3. It clears if morning companies are held out with a test.', question: 'How should I clear the block on morning-start companies moving a day at migrate?',
  what_happens_after: 'The board posts the reply in the thread.', options: [{ id: 'post', label: 'Post' }, { id: 'hold', label: 'Hold' }],
  answers_comment: { author: 'cally', pr: 2328, url: 'https://github.com/ROWSHR/rows-backend/pull/2328#discussion_r4901660849', body: 'still blocking.' }, post_text: 'We keep the morning boundaries as they are.', ...o });
const QUOTE = "> still blocking. Decision 2 is the morning start rule, not an override of AC3.";
const FENCE = '```php\n$start = $period->start_time;\n```';

test('engineer-prc-2328-4901660849 and engineer-prc-2027-4846073505 (comment paraphrased, no quote, no code) are refused with prc_no_context', () => {
  for (const id of ['engineer-prc-2328-4901660849', 'engineer-prc-2027-4846073505']) {
    const d = prc({ id });
    assert.match(String(prcContextError(d)), /blockquote/);
    assert.match(String(prcContextError(d)), /Today:/);
    const r = lintRaise(structuredClone(d), 'raise');
    assert.equal(r?.rule, 'prc_no_context', id);
  }
  const e = raiseError('prc_no_context', 'x');
  assert.equal(e.class, 'format');
  assert.match(e.hint, /eric-context-story/);
});

test('a prc card passes with the quoted comment plus a code block, or a Today: / Proposed: pair; one without the other is still refused', () => {
  const quoted = (more: string) => prc({ context: 'Cally blocked the migration.\n\n' + QUOTE + '\n\n' + more });
  assert.equal(prcContextError(quoted(FENCE)), null);
  assert.equal(prcContextError(quoted('Today: the migration shifts every boundary.\nProposed: hold morning companies out.')), null);
  assert.equal(prcContextError(prc({ context: 'Cally blocked it.', details: [QUOTE, FENCE] })), null, 'details count too');
  assert.match(String(prcContextError(quoted('Today: the migration shifts every boundary.'))), /Today:/);
  assert.match(String(prcContextError(prc({ context: 'Cally blocked it.\n\n' + FENCE }))), /blockquote/);
  assert.notEqual(lintRaise(quoted(FENCE), 'raise')?.rule, 'prc_no_context');
});

test('only engineer-prc-* decision cards are held to it: statements, -blk- placeholders and other cards pass', () => {
  assert.equal(prcContextError(prc({ kind: 'statement' })), null);
  assert.equal(prcContextError(prc({ id: 'engineer-prc-2328-blk-conflict-4c9ab12' })), null);
  assert.equal(prcContextError(prc({ id: 'engineer-pr-2328-morning-start' })), null);
  assert.equal(prcContextError(prc({ id: 'qa-prc-2328-4901660849' })), null);
});

test('ab build --check lists prc_no_context with the other problems; a quoted card with code builds', () => {
  const e = setup();
  const prose = (o: Json) => JSON.stringify(base({ question: 'Post this reply to Cally on the morning-start migration?', ...o }));
  const bad = e.cli(prose({}), 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--id', 'engineer-prc-9001-4901660849');
  assert.equal(bad.status, 2, bad.stderr);
  assert.ok(e.last(bad).errors.some((x: Json) => x.code === 'prc_no_context'), bad.stdout);
  const good = e.cli(prose({ context: 'Cally blocked the migration.\n\n' + QUOTE + '\n\n' + FENCE }), 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--id', 'engineer-prc-9001-4901660849');
  assert.equal(good.status, 0, good.stderr + good.stdout);
});

// ---- check 3: slack_only_wait ----------------------------------------------------------------------------------------------------------

const slackSent = (ticket: string, o: Json = {}): Json => ({ id: 'planner-' + ticket + '-slack', raised_by: 'Planner', group: 'ROWS-' + ticket.split('-')[1], kind: 'slack_draft', slack: { channel: '#policies-accruals-pod', text: 'Quick question.' }, slack_posted: { channel: 'C1', ts: '1796836619.661219' }, answer: ok('Send', 1, { action: 'send' }), ...o });
const plan = (id: string, group: string, o: Json = {}): Json => ({ id, raised_by: 'Planner', group, question: 'Is the plan OK to send to Engineer?', priority: 'medium', answer: ok('Custom', 1, { answer: 'custom' }), ...o });
const cases: [string, Json, Json][] = [
  ['planner-rows-6274-reuse', plan('planner-rows-6274-reuse', 'ROWS-6274'), slackSent('rows-6274', { id: 'planner-rows-6274-slack-lunch-min' })],
  ['planner-rows-6258-plan', plan('planner-rows-6258-plan', 'ROWS-6258'), slackSent('rows-6258', { id: 'planner-rows-6258-slack-hold' })],
  ['ROWS-6296', plan('planner-rows-6296-plan', 'ROWS-6296'), slackSent('rows-6296', { id: 'planner-rows-6296-slack-alex-dev-merge' })],
];

test('waiting:eric on an answered Planner card whose ticket only has a sent Slack draft left is refused (slack_only_wait), for Planner and Engineer alike', () => {
  for (const [name, card, sent] of cases) {
    const board = { decisions: [card, sent] };
    const none = new Set<string>();
    assert.equal(onlySlackLeft(board, card, none)?.id, sent.id, name);
    assert.match(String(slackOnlyReplyError(board, card, 'waiting:eric', undefined, none)), /waits on product, not on Eric.*waiting:product/s, name);
    const eng = { ...card, id: card.id.replace('planner-', 'engineer-'), raised_by: 'Engineer' };
    assert.ok(slackOnlyReplyError({ decisions: [eng, sent] }, eng, 'waiting:eric', undefined, none), 'the rule is not Planner-only');
  }
});

test('slack_only_wait lets through a real turn: a question, another status, a product reply, an open card, or an unsent draft', () => {
  const [, card, sent] = cases[0];
  const none = new Set<string>();
  const err = (board: Json, status: unknown = 'waiting:eric', question: unknown = undefined, replied = none, c = card) => slackOnlyReplyError(board, c, status, question, replied);
  assert.ok(err({ decisions: [card, sent] }));
  assert.equal(err({ decisions: [card, sent] }, 'waiting:eric', 'A new question?'), null);
  assert.equal(err({ decisions: [card, sent] }, 'waiting:product'), null);
  assert.equal(err({ decisions: [card, sent] }, 'done'), null);
  assert.equal(err({ decisions: [card, sent] }, 'waiting:eric', undefined, new Set([sent.id])), null, 'product replied in the thread');
  assert.equal(err({ decisions: [card, sent, plan('planner-rows-6274-other', 'ROWS-6274', { answer: undefined })] }), null, 'another card is on his turn');
  assert.equal(err({ decisions: [card, { ...sent, slack_posted: undefined, answer: undefined }] }), null, 'the draft is not sent yet');
  assert.equal(err({ decisions: [card, { ...sent, group: 'ROWS-9999' }] }), null, 'another ticket');
  assert.equal(err({ decisions: [{ ...card, answer: undefined }, sent] }, 'waiting:eric', undefined, none, { ...card, answer: undefined }), null, 'a card still open needs no reopen');
});

test('a sent Slack draft is never his turn, so a ticket whose only open item is one drops off it', () => {
  for (const [, card, sent] of cases) {
    const board = { decisions: [card, sent], asks: [] };
    assert.equal(ericsTurn(sent, board).open, false, sent.id);
    assert.equal(ericsTurn({ ...sent, answer: undefined }, board).open, false, 'sent with no answer on file');
    assert.equal(ericsTurn(sent, board).open || ericsTurn(card, board).open, false);
  }
});

test('ab reply --status waiting:eric on the answered plan card is refused, exit 2 slack_only_wait; --check says so too; waiting:product goes through', () => {
  const e = setup();
  const [, card, sent] = cases[0];
  e.put({ updated_at: new Date().toISOString(), decisions: [card, sent], glance: { waiting: [], tickets: [], others: [], mine: [] }, asks: [] });
  const target = 'decision:' + card.id;
  const check = e.cli(null, 'reply', '--check', target, 'Waiting on the Slack thread.', '--status', 'waiting:eric', '--bot', 'Planner');
  assert.equal(check.status, 1, 'a --check refusal is exit 1');
  assert.equal(e.last(check).rule, 'slack_only_wait');
  const real = e.cli(null, 'reply', target, 'Waiting on the Slack thread.', '--status', 'waiting:eric', '--bot', 'Planner');
  assert.equal(real.status, 2, real.stderr);
  assert.match(real.stderr, /waits on product, not on Eric/);
  assert.equal(e.board().decisions.find((d: Json) => d.id === card.id).answer.answer, 'custom', 'the card stays answered');
  const fine = e.cli(null, 'reply', target, 'Waiting on product in Slack.', '--status', 'waiting:product', '--bot', 'Planner');
  assert.equal(fine.status, 0, fine.stderr);
});
