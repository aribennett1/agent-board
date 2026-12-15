import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { pickReason, readReasonFacts, type ReasonFacts } from '../src/handed-reason.ts';
import { handedItems, type LiveWorkEnv } from '../src/live-work.ts';
import { ensureWorkLedger } from '../src/work-ledger.ts';
import { waitingPhrase } from '../ui/src/liveWork.ts';

// "What is this handed-off PR waiting on?" (Eric, Dec 13 2026, Engineer chat): one plain-words reason per PR, most specific source first, and
// a clock that counts from when the PR started waiting on that reason, never from the newest wake. Synthetic data only (acme/app).

const NOW = new Date('2026-12-13T20:30:00.000Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const base: ReasonFacts = { bot: 'Engineer', woken_at: ago(5), blockers: [], wakes: [], ledger: [], unpushed: null, gate: null };
const facts = (o: Partial<ReasonFacts>): ReasonFacts => ({ ...base, ...o });
const wake = (item_kind: string, o: Record<string, unknown> = {}) => ({ item_kind, item_ref: null, first_seen: null, woken_at: ago(5), bot: 'Engineer', ...o });

test('pickReason: the most specific source wins, in order', () => {
  const all = facts({
    blockers: [{ who: 'eric', label: 'Answer: Bugbot: EIN filing rejected', since: ago(50) }, { who: 'product', label: 'x' }, { who: 'qa', label: 'x' }, { who: 'ci', label: 'x' }],
    ledger: [{ kind: 'conflict', owner: 'Engineer', state: 'working', waiting_on: null, first_seen_at: ago(300), base: 'dev', check: null }],
    unpushed: 2, wakes: [wake('comment'), wake('missing_approvals')], gate: { snippet: 'review gate (Tier 1): 0/1 human approvals', first_seen: ago(90) },
  });
  const order: [Partial<ReasonFacts>, string, string][] = [
    [{}, 'card', 'your answer: Bugbot: EIN filing rejected'],
    [{ blockers: all.blockers.slice(1) }, 'product', 'product answer'],
    [{ blockers: all.blockers.slice(2) }, 'conflict', 'base conflict for Engineer to resolve'],
    [{ blockers: all.blockers.slice(2), ledger: [] }, 'unpushed', 'fix built, waiting to push (2 commits)'],
    [{ blockers: all.blockers.slice(2), ledger: [], unpushed: 0 }, 'comments', 'Engineer picked it up, card incoming (a review comment)'],
    [{ blockers: all.blockers.slice(2), ledger: [], unpushed: 0, wakes: [wake('missing_approvals')] }, 'qa', "QA's review of the newest commit"],
    [{ blockers: all.blockers.slice(3), ledger: [], unpushed: 0, wakes: [wake('missing_approvals')] }, 'approvals', 'needs 1 human approval'],
    [{ blockers: all.blockers.slice(3), ledger: [], unpushed: 0, wakes: [], gate: null }, 'ci', 'CI to finish'],
  ];
  for (const [o, source, text] of order) assert.deepEqual(pickReason({ ...all, ...o }), { ...pickReason({ ...all, ...o }), source, text });
});

test('pickReason: names only where the data has them, held and contradicted chips never count', () => {
  assert.equal(pickReason(facts({ wakes: [wake('comment', { item_ref: 'app#1 comment 5 by zedatrix -> card x' }), wake('comment', { item_ref: 'app#1 comment 6 by cursor -> card y' }), wake('review', { item_ref: 'app#1 review 7' })] })).text, 'Engineer picked them up, cards incoming (3 review comments from zedatrix and Bugbot)');
  assert.equal(pickReason(facts({ wakes: [wake('comment', { item_ref: 'app#1 comment 5 -> card x' })] })).text, 'Engineer picked it up, card incoming (a review comment)', 'no author in the wake: no name');
  assert.equal(pickReason(facts({ wakes: [wake('missing_approvals')], gate: { snippet: 'review gate (Tier 3): 0/3 human approvals on the current commit; Approval from zedatrix', first_seen: ago(9) } })).text, 'needs 3 human approvals, including zedatrix');
  assert.equal(pickReason(facts({ wakes: [wake('missing_approvals')], gate: { snippet: 'review gate (Tier 1): 0/1 human approvals', first_seen: ago(9) } })).text, 'needs 1 human approval');
  assert.equal(pickReason(facts({ wakes: [wake('missing_approvals')] })).text, 'human approvals', 'a gate row we cannot read: no number made up');
  assert.equal(pickReason(facts({ blockers: [{ who: 'reviewers', label: 'Ready, reviewers asked: joelsaxton1, zedatrix' }] })).text, 'review from joelsaxton1 and zedatrix');
  const quiet = pickReason(facts({ blockers: [{ who: 'eric', label: 'You chose: keep draft', held: true }, { who: 'reviewers', label: 'Note says waiting on reviewers', contradicted: true }] }));
  assert.deepEqual(quiet, { text: 'handed to Engineer, no specific reason recorded', source: 'handoff', since: ago(5) }, 'honest default');
  assert.equal(pickReason(facts({ ledger: [{ kind: 'conflict', owner: 'script', state: 'waiting', waiting_on: 'merge_queued', first_seen_at: ago(1), base: 'dev', check: null }] })).text, "the board's merge of dev");
  assert.equal(pickReason(facts({ ledger: [{ kind: 'failed_check', owner: 'Engineer', state: 'waiting', waiting_on: 'ci_running', first_seen_at: ago(1), base: null, check: 'test' }] })).text, 'CI to finish rerunning test');
  assert.equal(pickReason(facts({ wakes: [wake('claude_code')] })).text, "a finished Claude Code run's result");
});

test('the clock is when the PR started waiting on the reason, not the newest wake', () => {
  const p = pickReason(facts({ woken_at: ago(1), wakes: [wake('comment', { first_seen: ago(284), woken_at: ago(1) }), wake('comment', { first_seen: ago(40), woken_at: ago(1) })] }));
  assert.equal(p.since, ago(284), 'the oldest open comment');
  assert.equal(waitingPhrase(p, NOW.getTime()), 'Engineer picked them up, cards incoming (2 review comments), waiting 4h 44m');
  assert.equal(waitingPhrase({ text: 'fix built, waiting to push (1 commit)', source: 'unpushed', since: null }, NOW.getTime()), 'fix built, waiting to push (1 commit)', 'no start time: no made-up clock');
});

// ---- the same, read from the board's tables through handedItems ----

const EMPTY = mkdtempSync(join(tmpdir(), 'waiting-on-'));
const env = (o: Partial<LiveWorkEnv> = {}): LiveWorkEnv => ({ runsDir: EMPTY, now: NOW, runsCacheMs: 0, alive: () => false, groupAlive: () => false, unpushed: () => null, worktrees: () => new Map(), ...o });
const prRow = (n: number) => ({ repo: 'app', repo_full: 'acme/app', number: n, title: 'Change ' + n, link: 'https://github.com/acme/app/pull/' + n, branch: 'b-' + n });
function seed() {
  const db = open(':memory:');
  ensureWorkLedger(db);
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ tickets: [], mine: [prRow(10), prRow(11), prRow(12), prRow(13)], others: [], github: { ok: true } }), ago(0));
  return db;
}
let k = 0;
const wakeRow = (db: ReturnType<typeof open>, pr: string, key: string, o: { kind: string; ref?: string; link?: string; at?: string; comment?: string }) =>
  db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, link, woken_at, state, updated_at, wake_kind, item_kind, item_ref, comment_id) VALUES (?, 'pr', 'Engineer', ?, ?, 'x', ?, ?, 'waiting', ?, 'act', ?, ?, ?)")
    .run('k' + ++k, key, pr, o.link ?? null, o.at ?? ago(2), ago(2), o.kind, o.ref ?? null, o.comment ?? null);
const seen = (db: ReturnType<typeof open>, pr: string, kind: string, ext: string, url: string | null, snippet: string, at: string) =>
  db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery) VALUES (?, ?, ?, 'board', ?, ?, ?, ?, 'sent')").run(pr, kind, ext, url, snippet, at, at);

test('handedItems: each PR says what it waits on, with the time it began, read from wakes, the gate row and the ledger', () => {
  const db = seed();
  // #10: gate approvals, woken again 2 minutes ago, first seen 4h 44m ago
  wakeRow(db, 'app#10', 'blk:app/10:missing_approvals:abc1234:missing_approvals', { kind: 'missing_approvals' });
  seen(db, 'app#10', 'missing_approvals', 'abc1234:missing_approvals', null, 'review gate (Tier 2): 0/2 human approvals on the current commit; Approval from zedatrix', ago(284));
  // #11: two comments, one older
  const u = (id: number) => 'https://github.com/acme/app/pull/11#discussion_r' + id;
  wakeRow(db, 'app#11', 'prc:app/11:1', { kind: 'comment', ref: 'app#11 comment 1 by zedatrix -> card c1', link: u(1), comment: '1' });
  wakeRow(db, 'app#11', 'prc:app/11:2', { kind: 'comment', ref: 'app#11 comment 2 by cursor -> card c2', link: u(2), comment: '2' });
  seen(db, 'app#11', 'review_comment', u(1), u(1), 'x', ago(120));
  seen(db, 'app#11', 'review_comment', u(2), u(2), 'y', ago(30));
  // #12: a conflict in the ledger for Engineer, plus unpushed commits in its worktree
  wakeRow(db, 'app#12', 'blk:app/12:conflict:def5678:conflict', { kind: 'conflict' });
  db.prepare("INSERT INTO work_items (id, kind, pr, owner, state, attempts, first_seen_at, updated_at, detail) VALUES ('conflict:app/12', 'conflict', 'app#12', 'Engineer', 'working', 0, ?, ?, ?)").run(ago(95), ago(1), JSON.stringify({ base: 'dev' }));
  // #13: only a wake of a kind we have no words for
  wakeRow(db, 'app#13', 'weird:1', { kind: 'zzz' });
  const blockers = (_r: string | undefined, n: number) => (n === 13 ? [{ who: 'qa', label: 'QA has not reviewed the push to abc' }] : []);
  const h = Object.fromEntries(handedItems(db, 'Engineer', [], (JSON.parse((db.prepare("SELECT json FROM ui_feed WHERE key = 'feed'").get() as any).json).mine), env(), blockers).map((x) => [x.pr, x]));
  assert.deepEqual(h[10].waiting_on, { text: 'needs 2 human approvals, including zedatrix', source: 'approvals', since: ago(284) });
  assert.deepEqual(h[11].waiting_on, { text: 'wake queued for Engineer, not picked up yet (2 review comments from zedatrix and Bugbot)', source: 'comments', since: ago(120) }, 'nothing said on #11 since the wake: not picked up');
  assert.deepEqual(h[12].waiting_on, { text: 'base conflict for Engineer to resolve', source: 'conflict', since: ago(95) });
  assert.deepEqual(h[13].waiting_on, { text: "QA's review of the newest commit", source: 'qa', since: null });
  for (const x of Object.values(h)) assert.equal(x.woken_at, ago(2), 'the newest wake stays on the item, but it is not the clock');
});

test('handedItems: unpushed commits read as a built fix; with nothing known the default is honest', () => {
  const db = seed();
  wakeRow(db, 'app#10', 'x:1', { kind: 'zzz' });
  wakeRow(db, 'app#11', 'x:2', { kind: 'zzz' });
  const e = env({ worktrees: () => new Map([['b-10', '/wt/10']]), unpushed: (wt) => (wt === '/wt/10' ? 3 : 0) });
  const h = Object.fromEntries(handedItems(db, 'Engineer', [], [prRow(10), prRow(11)], e).map((x) => [x.pr, x.waiting_on.text]));
  assert.deepEqual(h, { 10: 'fix built, waiting to push (3 commits)', 11: 'handed to Engineer, no specific reason recorded' });
});

test('handedItems: a question card the bot raised on a PR (nothing woken) is listed as your answer, never stalled; another bot\'s card and a held choice are not', () => {
  const db = seed();
  const chip = (by: string, o: Record<string, unknown> = {}) => ({ who: 'eric', label: 'Answer: Pay codes lose five earning groups', since: ago(300), by, ...o });
  const blockers = (_r: string | undefined, n: number) => (n === 10 ? [chip('Engineer')] : n === 11 ? [chip('QA')] : n === 12 ? [chip('Engineer', { held: true })] : []);
  const h = handedItems(db, 'Engineer', [], [prRow(10), prRow(11), prRow(12), prRow(13)], env(), blockers);
  assert.deepEqual(h.map((x) => x.pr), [10]);
  assert.deepEqual(h[0].waiting_on, { text: 'your answer: Pay codes lose five earning groups', source: 'card', since: ago(300) });
  assert.equal(h[0].stalled, false, 'it waits on Eric, not on a bot that has not picked it up');
  assert.deepEqual(handedItems(db, 'QA', [], [prRow(10), prRow(11)], env(), blockers).map((x) => x.pr), [11]);
  assert.deepEqual(handedItems(db, 'Engineer', [], null, env(), blockers), [], 'no PR list: nothing to look up');
});

// Dec 14 2026: #2328 read "your answer: Waiting on you, waiting 39m" with no card of his open (Engineer's pr-status note named him), and a fresh Bugbot item on #2027
// read "3 unanswered review comments from Bugbot", which looked like it waited on him. Only an open card of his says "your answer".
test('"your answer" needs an open card of his: a pr-status note that merely names him, or fresh comments the bot is turning into cards, never says it', () => {
  const note = { who: 'eric', label: 'Waiting on you', since: ago(39), by: 'Engineer', from_note: true };
  const withNote = pickReason(facts({ blockers: [note], wakes: [wake('answer')] }));
  assert.deepEqual([withNote.source, withNote.text], ['wake', 'Engineer acting on your answer']);
  assert.equal(pickReason(facts({ blockers: [note] })).source, 'handoff', 'a note alone is no card');
  const fresh = pickReason(facts({ wakes: [wake('comment', { item_ref: 'app#1 comment 5 by cursor -> card x' }), wake('comment', { item_ref: 'app#1 comment 6 by cursor -> card y' }), wake('comment', { item_ref: 'app#1 comment 7 by cursor -> card z' })] }));
  assert.equal(fresh.text, 'Engineer picked them up, cards incoming (3 review comments from Bugbot)');
  assert.doesNotMatch(fresh.text, /you/i);
  const card = pickReason(facts({ blockers: [note, { who: 'eric', label: 'Answer: Bugbot: EIN filing rejected', since: ago(50), by: 'Engineer' }], wakes: [wake('comment')] }));
  assert.deepEqual([card.source, card.text], ['card', 'your answer: Bugbot: EIN filing rejected']);
});

test('handedItems: a note chip that names Eric is not a card of his, so the PR is not listed as "your answer"', () => {
  const db = seed();
  const blockers = (_r: string | undefined, n: number) => (n === 10 ? [{ who: 'eric', label: 'Waiting on you', since: ago(39), by: 'Engineer', from_note: true }] : []);
  assert.deepEqual(handedItems(db, 'Engineer', [], [prRow(10)], env(), blockers), []);
});

// Dec 14 2026 3:14-4:21 PM ET: Engineer's wakes were delivered to its Board answers routine runs, which read context and stopped; nothing reached Engineer
// for an hour, yet Handed off read "Engineer picked them up, cards incoming". "Picked up" needs the bot to have taken the PR since it was handed over.
test('handedItems: comments read "picked up" only once the bot said or recorded something on the PR since the wake', () => {
  const db = seed();
  const u = (id: number) => 'https://github.com/acme/app/pull/11#discussion_r' + id;
  wakeRow(db, 'app#11', 'prc:app/11:1', { kind: 'comment', ref: 'app#11 comment 1 by cursor -> card c1', link: u(1), comment: '1', at: ago(60) });
  const say = (at: string, bot = 'Engineer') =>
    db.prepare("INSERT INTO activity_log (at, bot, kind, category, item_key, pr, text, template, source) VALUES (?, ?, 'bot.statement', 'engineer_work', 'prc:app/11:1', 'app#11', 'x', 'x', 'bot')").run(at, bot);
  const text = () => handedItems(db, 'Engineer', [], [prRow(11)], env())[0].waiting_on.text;
  say(ago(90)); // before the wake: not this hand-off
  say(ago(10), 'QA'); // another bot's line is not Engineer taking it
  assert.equal(text(), 'wake queued for Engineer, not picked up yet (a review comment from Bugbot)');
  say(ago(5));
  assert.equal(text(), 'Engineer picked it up, card incoming (a review comment from Bugbot)');
  assert.equal(pickReason(facts({ wakes: [wake('comment')], taken: false })).text, 'wake queued for Engineer, not picked up yet (a review comment)');
  assert.equal(pickReason(facts({ wakes: [wake('comment')], taken: true })).text, 'Engineer picked it up, card incoming (a review comment)');
});

test('a failing check counts from its current failure: the latest detected, reopened or new_head transition', () => {
  const db = seed();
  const item = (id: string, pr: string, first: string) =>
    db.prepare("INSERT INTO work_items (id, kind, pr, owner, state, attempts, first_seen_at, updated_at, detail) VALUES (?, 'failed_check', ?, 'Engineer', 'waiting', 0, ?, ?, ?)").run(id, pr, first, ago(1), JSON.stringify({ check: 'test' }));
  const tr = (id: string, at: string, reason: string) =>
    db.prepare("INSERT INTO work_transitions (item_id, at, from_state, to_state, owner, reason) VALUES (?, ?, 'waiting', 'unassigned', 'Engineer', ?)").run(id, at, reason);
  // #2024 shape: first failed days ago, passed, failed again yesterday, then a new head failed 38 minutes ago.
  item('ci:app/20:test', 'app#20', ago(3 * 24 * 60 + 16 * 60));
  tr('ci:app/20:test', ago(3 * 24 * 60 + 16 * 60), 'detected');
  tr('ci:app/20:test', ago(30 * 60), 'reopened');
  tr('ci:app/20:test', ago(38), 'new_head');
  tr('ci:app/20:test', ago(5), 'check_running');
  // No such transition recorded: the item's first sighting stays.
  item('ci:app/21:test', 'app#21', ago(50));
  const f = (n: number) => readReasonFacts(db, ['app#' + n, 'acme/app#' + n], { bot: 'Engineer', woken_at: ago(5), blockers: [], unpushed: null });
  assert.deepEqual(pickReason(f(20)), { text: 'failing check test', source: 'check', since: ago(38) });
  assert.deepEqual(pickReason(f(21)), { text: 'failing check test', source: 'check', since: ago(50) });
});
