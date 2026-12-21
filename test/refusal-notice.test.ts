import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv, PRC_SHOWS } from './helpers.ts';
import { NOTICE_TAIL } from '../src/notices.ts';

// AB_LEGACY_STRIKES=1 (the rollback switch) restores the Dec 7-8 strike rules; the legacy tests below set it.
let legacy = false;
const ab = (dbPath: string, bot: string | undefined, ...args: string[]) => {
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '', ...(legacy ? { AB_LEGACY_STRIKES: '1' } : {}) } as NodeJS.ProcessEnv;
  delete env.AGENT_BOT;
  delete env.CURSOR_CONVERSATION_ID;
  if (bot?.startsWith('conv:')) env.CURSOR_CONVERSATION_ID = bot.slice(5);
  else if (bot) env.AGENT_BOT = bot;
  const r = spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8' });
  return { code: r.status ?? 1, stderr: r.stderr };
};

const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-refuse-')), 'board.db');
  open(dbPath).close();
  return dbPath;
};

// Missing question: refused by the linter.
const bad = (id: string) => JSON.stringify({ id, title: 'Checkout image compression', context: 'Short.', options: [], priority: 'medium' });
const notices = (dbPath: string) => open(dbPath).prepare("SELECT bot, text FROM activity_log WHERE text LIKE '%refused by the linter%' ORDER BY id").all() as { bot: string; text: string }[];

test('a first lint refusal is quiet: exits 2, tells the bot to fix and retry, no notice', () => {
  const db = fresh();
  const r = ab(db, 'Planner', 'raise', '--bot', 'Planner', bad('planner-bad-1'));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /NOT POSTED/);
  assert.match(r.stderr, /First refusal of this card: fix every error listed above in ONE retry now/);
  assert.equal(notices(db).length, 0);
});

test('a lint write that succeeds resets the strike, so the next refusal is quiet again', () => {
  const db = fresh();
  ab(db, 'Planner', 'raise', '--bot', 'Planner', bad('planner-bad-1'));
  const ok = ab(db, 'Planner', 'say', '--bot', 'Planner', '--text', 'Finished the plan for the vendor contract checkout screen and posted it on the ticket for review today.');
  assert.equal(ok.code, 0, ok.stderr);
  const r = ab(db, 'Planner', 'raise', '--bot', 'Planner', bad('planner-bad-2'));
  assert.match(r.stderr, /First refusal of this card/);
  assert.equal(notices(db).length, 0);
});

test('a second refusal in a row posts one notice naming the bot and rule', () => {
  const db = fresh();
  ab(db, 'Planner', 'raise', '--bot', 'Planner', bad('planner-bad-1'));
  const r = ab(db, 'Planner', 'raise', '--bot', 'Planner', bad('planner-bad-1'));
  assert.equal(r.code, 4, 'the same refused payload again is an identical resubmit: terminal');
  assert.match(r.stderr, /identical_resubmit/);
  assert.doesNotMatch(r.stderr, /First refusal of this card/);
  const n = notices(db);
  assert.equal(n.length, 1);
  assert.equal(n[0].bot, 'Grok Bot');
  assert.match(n[0].text, /^Planner's card or statement was refused by the linter \(rule \w+\): /);
  assert.ok(n[0].text.endsWith(NOTICE_TAIL));
  assert.ok(n[0].text.length <= 800);
  assert.doesNotMatch(n[0].text, /NOT POSTED/);
});

test('repeat loud refusals for the same bot within the hour add no notice; another bot gets its own', () => {
  const db = fresh();
  for (let i = 0; i < 4; i++) ab(db, 'Planner', 'raise', '--bot', 'Planner', bad('planner-bad-1'));
  assert.equal(notices(db).length, 1);
  ab(db, 'QA', 'raise', '--bot', 'QA', bad('qa-bad-1'));
  ab(db, 'QA', 'raise', '--bot', 'QA', bad('qa-bad-1'));
  const n = notices(db);
  assert.equal(n.length, 2);
  assert.match(n[1].text, /^QA's card/);
});

test('a batch of different cards with one shared mistake is quiet: each card gets its own first strike', () => {
  const db = fresh();
  for (const i of [1, 2, 3]) {
    const r = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', bad('engineer-batch-' + i));
    assert.equal(r.code, 2);
    assert.match(r.stderr, /First refusal of this card/);
  }
  assert.equal(notices(db).length, 0);
  const again = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', bad('engineer-batch-2'));
  assert.doesNotMatch(again.stderr, /First refusal of this card/);
  assert.equal(notices(db).length, 1);
});

test('a refused say also notifies on the second refusal in a row', () => {
  const db = fresh();
  ab(db, 'Engineer', 'say', '--bot', 'Engineer', '--text', '');
  const r = ab(db, 'Engineer', 'say', '--bot', 'Engineer', '--text', '');
  assert.notEqual(r.code, 0);
  const n = notices(db);
  assert.equal(n.length, 1);
  assert.match(n[0].text, /^Engineer's card or statement/);
});

test('a batch of says on different refs with one shared slip is quiet; the same ref twice wakes (Engineer bad_ref, Dec 8 2026)', () => {
  const db = fresh();
  const TEXT = 'Fixed the resolved review thread on the payroll deduction screen and pushed the change today.';
  for (const id of ['engineer-prc-2024-blk-x', 'engineer-prc-1838-blk-x', 'engineer-prc-2103-blk-x']) {
    const r = ab(db, 'Engineer', 'say', '--bot', 'Engineer', '--text', TEXT, '--ref', id);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /First refusal of this card/);
    assert.match(r.stderr, /--ref https:\/\/github\.com\/ROWSHR\/rows-backend\/pull\/\d+/);
  }
  assert.equal(notices(db).length, 0);
  ab(db, 'Engineer', 'say', '--bot', 'Engineer', '--text', TEXT, '--ref', 'engineer-prc-1838-blk-x');
  assert.equal(notices(db).length, 1);
});

test('a refusal with no known bot posts nothing', () => {
  const db = fresh();
  // No --bot and no AGENT_BOT: nobody to name (--bot is adopted as AGENT_BOT, so omit it).
  assert.notEqual(ab(db, undefined, 'raise', bad('planner-bad-1')).code, 0);
  assert.notEqual(ab(db, 'Nobody', 'raise', bad('planner-bad-2')).code, 0);
  assert.equal(notices(db).length, 0);
});

test('a say missing --bot from a caller with no AGENT_BOT is a quiet first strike per conversation; the same slip twice wakes (Grok Bot no_bot, Dec 8 2026)', () => {
  const db = fresh();
  const TEXT = 'Checked the board refusal and posted the fix for the missing bot name today.';
  const r1 = ab(db, 'conv:run-a', 'say', '--text', TEXT, '--ref', 'failure:refusal:unknown:say');
  assert.equal(r1.code, 2);
  assert.match(r1.stderr, /First refusal of this card/);
  const other = ab(db, 'conv:run-b', 'say', '--text', TEXT);
  assert.match(other.stderr, /First refusal of this card/);
  const ok = ab(db, 'conv:run-a', 'say', '--bot', 'Grok Bot', '--text', TEXT, '--ref', 'failure:refusal:unknown:say');
  assert.equal(ok.code, 0, ok.stderr);
  const r2 = ab(db, 'conv:run-a', 'say', '--text', TEXT, '--ref', 'failure:refusal:unknown:say');
  assert.match(r2.stderr, /First refusal of this card/);
  const r3 = ab(db, 'conv:run-a', 'say', '--text', TEXT, '--ref', 'failure:refusal:unknown:say');
  assert.doesNotMatch(r3.stderr, /First refusal of this card/);
});

test('re-raising an id the bot just cleared is a quiet first strike that names the fix; a second try wakes', () => {
  const db = fresh();
  const good = (id: string) => JSON.stringify({ id, title: 'Policy dates author reply', group: '#2279', link: 'https://github.com/ROWSHR/rows-backend/pull/2279', priority: 'medium',
    context: 'The policy assignment dates pull request still has one open comment from the review with no reply from the author yet.',
    question: 'Keep waiting for the author on the policy dates pull request?', what_happens_after: 'QA checks the thread again tomorrow.',
    options: [{ id: 'wait', label: 'Wait' }, { id: 'drop', label: 'Drop' }] });
  const raised = ab(db, 'QA', 'raise', '--bot', 'QA', good('qa-2279-waiting-on'));
  assert.equal(raised.code, 0, raised.stderr);
  assert.equal(ab(db, 'QA', 'clear', 'qa-2279-waiting-on', '--reason', 'reworded').code, 0);
  const r = ab(db, 'QA', 'raise', '--bot', 'QA', good('qa-2279-waiting-on'));
  assert.equal(r.code, 4);
  assert.match(r.stderr, /was cleared before\. Terminal \(exit 4\): do not retry, and do not raise the same ask under another id/);
  assert.doesNotMatch(r.stderr, /new id/);
  assert.match(r.stderr, /Nobody was woken or pinged/);
  const again = ab(db, 'QA', 'raise', '--bot', 'QA', good('qa-2279-waiting-on'));
  assert.equal(again.code, 4);
  assert.doesNotMatch(again.stderr, /Nobody was woken or pinged/);
});

test('re-raising an answered id is a quiet first strike that names ab reply; a second try wakes (Engineer, Dec 8 2026)', () => {
  const db = fresh();
  const good = (id: string) => JSON.stringify({ id, title: 'Policy dates author reply', group: '#2279', link: 'https://github.com/ROWSHR/rows-backend/pull/2279', priority: 'medium',
    context: 'The policy assignment dates pull request still has one open comment from the review with no reply from the author yet.' + PRC_SHOWS,
    question: 'Keep waiting for the author on the policy dates pull request?', what_happens_after: 'Engineer checks the thread again tomorrow.',
    options: [{ id: 'wait', label: 'Wait' }, { id: 'drop', label: 'Drop' }] });
  const first = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', good('engineer-prc-2279-1'));
  assert.equal(first.code, 0, first.stderr);
  assert.equal(ab(db, 'Engineer', 'answer', 'engineer-prc-2279-1', 'wait', '--by', 'app').code, 0);
  const r = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', good('engineer-prc-2279-1'));
  assert.equal(r.code, 4);
  assert.match(r.stderr, /already answered/);
  assert.match(r.stderr, /Terminal \(exit 4\).*use ab reply <id> "text" --status/);
  assert.doesNotMatch(r.stderr, /new id/);
  assert.match(r.stderr, /Nobody was woken or pinged/);
  assert.equal(notices(db).length, 0);
  const again = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', good('engineer-prc-2279-1'));
  assert.equal(again.code, 4);
  assert.doesNotMatch(again.stderr, /Nobody was woken or pinged/);
});

test('one correction only: a retry refused for a different rule wakes Grok Bot and posts one notice; a third failing try still prints its own errors, never card_blocked (Eric, Dec 21 2026)', () => {
  const db = fresh();
  const r1 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', bad('engineer-progress-1'));
  assert.match(r1.stderr, /First refusal of this card/);
  const bad2 = JSON.stringify({ id: 'engineer-progress-1', title: 'Checkout image compression', context: 'The checkout screen uploads full size product photos, which makes the page slow on phones.', question: 'Approve the Q3 vendor contract?', options: [], priority: 'medium' });
  const r2 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', bad2);
  assert.equal(r2.code, 2);
  assert.doesNotMatch(r2.stderr, /First refusal of this card/);
  assert.equal(notices(db).length, 1);
  const bad3 = JSON.stringify({ ...JSON.parse(bad2), what_happens_after: 'Engineer pushes the change.' });
  const r3 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', bad3);
  assert.equal(r3.code, 2, r3.stderr);
  assert.doesNotMatch(r3.stderr, /card_blocked/);
  assert.equal(notices(db).length, 1, 'a blocked card adds no second notice');
});

test('a retry that fixes every listed problem but trips a NEW rule only its new words caused stays quiet once more; a third failing try wakes (Eric "Both fixes", Dec 10 2026)', () => {
  const db = fresh();
  const base = { id: 'engineer-utc-1', title: 'UTC gap on time-off', context: 'The time-off page compares request dates in UTC, so a late-evening request can land on the wrong day for some people.', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], priority: 'medium', what_happens_after: 'Engineer files the ticket or drops it.' };
  const r1 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', JSON.stringify(base));
  assert.equal(r1.code, 2);
  assert.match(r1.stderr, /First refusal of this card/);
  // The fixed question names a flow word ("overlap"), which trips the diagram rule: a rule the first refusal never listed.
  const r2 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', JSON.stringify({ ...base, question: 'Which day should a late-evening request count on when it falls in the overlap?' }));
  assert.equal(r2.code, 2, r2.stderr);
  assert.match(r2.stderr, /missing_diagram|svg diagram/);
  assert.match(r2.stderr, /First refusal of this card|Nobody was woken/);
  assert.equal(notices(db).length, 0, 'the new-words grace posts no notice');
  const r3 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', JSON.stringify({ ...base, question: 'Which day should a late-evening request count on when it falls in the overlap window?' }));
  assert.equal(r3.code, 2);
  assert.equal(notices(db).length, 1, 'the grace is one try only');
});

test('legacy (AB_LEGACY_STRIKES=1): a retry refused for a different rule stays quiet; the same rule again wakes', () => {
  legacy = true;
  const db = fresh();
  // Retry fixes the context (rule 1, bad_context) and is refused for a different first rule: progress, so still quiet.
  const r1 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', bad('engineer-progress-1'));
  assert.match(r1.stderr, /First refusal of this card/);
  const bad2 = JSON.stringify({ id: 'engineer-progress-1', title: 'Checkout image compression', context: 'The checkout screen uploads full size product photos, which makes the page slow on phones.', question: 'Approve the Q3 vendor contract?', options: [], priority: 'medium' });
  const r2 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', bad2);
  assert.equal(r2.code, 2);
  assert.match(r2.stderr, /First refusal of this card/);
  assert.equal(notices(db).length, 0);
  const r3 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', bad2);
  assert.doesNotMatch(r3.stderr, /First refusal of this card/);
  assert.equal(notices(db).length, 1);
});

test('legacy (AB_LEGACY_STRIKES=1): a context refused for length again but shorter is progress and stays quiet; same length again wakes', () => {
  legacy = true;
  const db = fresh();
  const card = (n: number) => JSON.stringify({ id: 'engineer-len-1', title: 'Checkout image compression', group: '#2104', link: 'https://github.com/ROWSHR/rows-backend/pull/2104', priority: 'medium',
    context: ('The checkout screen uploads full size product photos which makes the page slow on phones. ').repeat(n),
    question: 'Ship the smaller checkout photos now?', what_happens_after: 'Engineer pushes the change.', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] });
  const r1 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', card(10));
  assert.equal(r1.code, 2);
  assert.match(r1.stderr, /cut at least \d+/);
  assert.match(r1.stderr, /First refusal of this card/);
  const r2 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', card(9));
  assert.equal(r2.code, 2);
  assert.match(r2.stderr, /First refusal of this card/);
  assert.equal(notices(db).length, 0);
  const r3 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', card(9));
  assert.doesNotMatch(r3.stderr, /First refusal of this card/);
  assert.equal(notices(db).length, 1);
});

test('legacy (AB_LEGACY_STRIKES=1): a long paragraph refused again but shorter is progress and stays quiet; same lengths again wakes', () => {
  legacy = true;
  const db = fresh();
  const card = (a: number, b: number) => JSON.stringify({ id: 'engineer-para-1', title: 'Checkout image compression', group: '#2104', link: 'https://github.com/ROWSHR/rows-backend/pull/2104', priority: 'medium',
    context: 'The checkout screen uploads full size product photos which makes the page slow on phones.',
    question: 'Ship the smaller checkout photos now?', what_happens_after: 'Engineer pushes the change.', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
    details: [{ label: 'Why', items: ['Photos are big and slow on phones and '.repeat(a) + 'done', 'smaller photos load faster for every shopper and '.repeat(b) + 'done'] }] });
  const r1 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', card(10, 9));
  assert.equal(r1.code, 2);
  assert.match(r1.stderr, /long_paragraph|paragraph of \d+ visible characters/);
  assert.match(r1.stderr, /First refusal of this card/);
  const r2 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', card(10, 2));
  assert.equal(r2.code, 2);
  assert.match(r2.stderr, /First refusal of this card/);
  assert.equal(notices(db).length, 0);
  const r3 = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', card(10, 2));
  assert.doesNotMatch(r3.stderr, /First refusal of this card/);
  assert.equal(notices(db).length, 1);
});

test('re-raising a cleared PR-comment placeholder names ab say --ref prc:..., not ab reply on a card that is gone (Engineer, Dec 10 2026)', () => {
  const db = fresh();
  const card = JSON.stringify({ id: 'engineer-prc-2365-4865303493', title: 'Bugbot note on interior time off', group: '#2365', link: 'https://github.com/ROWSHR/rows-backend/pull/2365', priority: 'medium',
    context: 'Bugbot says the late and early grace gates keep only the first piece of the shift once interior time off is removed from it.' + PRC_SHOWS,
    question: 'Should Engineer fix the grace gates for interior time off in the Baylor eligibility check?', what_happens_after: 'Engineer replaces this card with its fix.', options: [{ id: 'ok', label: 'OK' }, { id: 'hold', label: 'Hold' }] });
  const first = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', card);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(ab(db, 'Grok Bot', 'clear', 'engineer-prc-2365-4865303493', '--reason', 'revamp').code, 0);
  const r = ab(db, 'Engineer', 'raise', '--bot', 'Engineer', card);
  assert.equal(r.code, 4);
  assert.match(r.stderr, /ab say --ref prc:rows-backend\/2365:4865303493 "text"/);
  assert.doesNotMatch(r.stderr, /use ab reply <id>/);
});
