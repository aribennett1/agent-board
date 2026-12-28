import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { ABSORB_MS, runPrWatch, eventsOf, type PrWatchPayload } from '../src/pr-watch.ts';
import { isRepeatWaitingSnippet, isValidUntil, isWaitingCloseText, parseUntil, reviewerStateOf } from '../src/thread-wait.ts';
import { abEnv } from './helpers.ts';

// Cally's repeat "waiting on Ethan's ruling" notes on #2361 woke Engineer once per comment after Engineer had closed the thread as waiting.
// `ab done --outcome waiting [--until ...]` now records the thread, author and file, and pr-watch keeps new comments there quiet until it holds.

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-28T15:00:00.000Z');
const MIN = 60_000;
const STEP = ABSORB_MS + MIN;
const URL = 'https://github.com/ROWSHR/rows-backend/pull/2361';
const FILE = 'app/Services/Payroll.php';
const SHA1 = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
const SHA2 = 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2';

const c = (n: number, login: string, body: string) => ({ author: { login }, body, url: `${URL}#discussion_r${n}`, createdAt: new Date(T0 + n * MIN).toISOString() });
const thread = (comments: Json[], path = FILE) => ({ path, line: 40, isResolved: false, comments: { nodes: comments } });
const review = (n: number, login: string, state: string) => ({ author: { login }, state, body: '', url: `${URL}#pullrequestreview-${n}`, submittedAt: new Date(T0 + n * MIN).toISOString() });
const pr = (threads: Json[], o: { sha?: string; reviews?: Json[] } = {}): Json => ({
  url: URL, headRefOid: o.sha ?? SHA1, baseRefName: 'dev', headRefName: 'ericb/ROWS-1-x',
  reviewThreads: { nodes: threads }, reviews: { nodes: o.reviews ?? [] }, comments: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
});

const FIRST = c(100, 'cally', 'This drops the overtime rounding; needs a ruling on half-up vs banker\'s.');
const REPEAT = c(101, 'cally', "Status note: still waiting on Ethan's ruling, nothing else changed.");

function setup() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-thread-wait-')), 'board.db');
  const db = open(dbPath);
  let data: Json = pr([]);
  const sent: PrWatchPayload[] = [];
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 2361 }], prData: () => data, work: false as const };
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' };
  const cli = (...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8' });
  let t = T0;
  const pass = async (d: Json, ms = STEP) => { data = d; t += ms; const before = sent.length; await runPrWatch(db, new Date(t), async (p) => (sent.push(p), true), deps); return sent.slice(before).filter((p) => p.event === 'pr.watch'); };
  const urls = (ps: PrWatchPayload[]) => ps.flatMap((p) => p.prs.flatMap((g) => g.events.map((e) => e.url)));
  const delivery = (n: number) => (db.prepare("SELECT delivery FROM pr_watch_seen WHERE ext_id = ?").get(`${URL}#discussion_r${n}`) as { delivery: string | null } | undefined)?.delivery;
  const evidence = () => JSON.parse((db.prepare("SELECT evidence FROM completion_records ORDER BY id DESC LIMIT 1").get() as { evidence: string }).evidence);
  const waitOn = (until?: string) => {
    const r = cli('done', 'prc:rows-backend/2361:100', '--bot', 'Engineer', '--outcome', 'waiting', ...(until ? ['--until', until] : []), '--note', "Waiting on Ethan's ruling");
    assert.equal(r.status, 0, r.stderr);
  };
  /** Seeds an empty PR, then Cally's first comment (with her CHANGES_REQUESTED review) wakes Engineer, who closes it as waiting. */
  const start = async (until?: string, first: Json = FIRST, close: (() => void) | null = () => waitOn(until)) => {
    await pass(pr([]), 0);
    const woke = await pass(pr([thread([first])], { reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }));
    assert.ok(urls(woke).includes(first.url), 'the first comment wakes Engineer');
    close?.();
  };
  /** Engineer's usual close: `ab say --ref <prc key>` (a done/say completion carrying only the activity id). */
  const say = (text: string, key = 'prc:rows-backend/2361:100') => {
    // ab say keeps one line per item and head within a few minutes; age the earlier lines so each close here is its own row.
    db.prepare("UPDATE activity_log SET at = '2026-01-01T00:00:00.000Z'").run();
    const r = cli('say', '--bot', 'Engineer', '--ref', key, '--text', text);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  };
  const reviewDelivery = (n: number) => (db.prepare("SELECT delivery FROM pr_watch_seen WHERE ext_id = ?").get(`${URL}#pullrequestreview-${n}`) as { delivery: string | null } | undefined)?.delivery;
  return { db, cli, pass, urls, delivery, reviewDelivery, evidence, start, waitOn, say };
}

test('parseUntil / isValidUntil: tokens, the default, and refusals', () => {
  assert.deepEqual(parseUntil(undefined), ['change']);
  assert.deepEqual(parseUntil(' CHANGE , head_change,change'), ['change', 'head_change']);
  for (const ok of ['change', 'head_change', 'reviewer_state', 'non_repeat', 'reply_from:ethan', 'Reply_From:Ethan-B', 'head_change,reviewer_state']) assert.equal(isValidUntil(ok), true, ok);
  for (const bad of ['', ' ', 'later', 'reply_from:', 'reply_from:a b', 'change,soon']) assert.equal(isValidUntil(bad), false, bad);
});

test('isRepeatWaitingSnippet and reviewerStateOf', () => {
  for (const s of ["waiting on Ethan's ruling", 'Still holds.', 'still drops the scope', 'This still blocks merge', 'Confirmed at 1a2b3c4', 'looks good at `abcdef1234`', 'Status note: nothing new']) assert.equal(isRepeatWaitingSnippet(s), true, s);
  for (const s of ['Please rename this variable.', 'This drops the tenant scope.', 'Confirmed the fix.']) assert.equal(isRepeatWaitingSnippet(s), false, s);
  const rs = [{ author: 'cally', state: 'CHANGES_REQUESTED', at: '1' }, { author: 'cally', state: 'COMMENTED', at: '2' }];
  assert.equal(reviewerStateOf(rs, 'cally'), 'CHANGES_REQUESTED');
  assert.equal(reviewerStateOf([...rs, { author: 'Cally', state: 'APPROVED', at: '3' }], 'cally'), 'APPROVED');
  assert.equal(reviewerStateOf([{ author: 'cally', state: 'COMMENTED', at: '1' }], 'cally'), 'COMMENTED');
});

test('eventsOf gives each review comment the comment ids of its whole thread', () => {
  const evs = eventsOf(pr([thread([FIRST, REPEAT]), thread([c(200, 'ethan', 'Other file')], 'app/B.php')]));
  assert.deepEqual(evs.filter((e) => e.kind === 'review_comment').map((e) => e.thread_comment_ids), [['100', '101'], ['100', '101'], ['200']]);
});

test('ab done --until: valid tokens pass, unknown tokens and --until on another outcome exit 2', () => {
  const e = setup();
  const done = (...more: string[]) => e.cli('done', 'prc:rows-backend/2361:100', '--bot', 'Engineer', ...more);
  for (const until of ['change', 'head_change', 'reviewer_state', 'non_repeat', 'reply_from:ethan', 'Head_Change, reply_from:Ethan']) assert.equal(done('--outcome', 'waiting', '--until', until).status, 0, until);
  assert.equal(e.evidence().until, 'head_change,reply_from:ethan', 'stored normalized');
  const bad = done('--outcome', 'waiting', '--until', 'tomorrow');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr + bad.stdout, /bad_until|--until must be/);
  const wrong = done('--outcome', 'replied', '--until', 'change');
  assert.equal(wrong.status, 2);
  assert.match(wrong.stderr + wrong.stdout, /until_needs_waiting|only goes with --outcome waiting/);
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM completion_records').get() as Json).n, 6, 'refused calls record nothing');
  assert.equal(done('--outcome', 'replied').status, 0);
  assert.equal(e.evidence().until, undefined, 'non-waiting outcomes carry no until');
});

test('ab done --outcome waiting enriches evidence from pr_watch_seen and the wake target (default until=change)', async () => {
  const e = setup();
  await e.start();
  const ev = e.evidence();
  assert.deepEqual({ ...ev, sha: undefined }, { until: 'change', pr: 'rows-backend#2361', comment_id: '100', author: 'cally', path: FILE, line: 40, snippet: FIRST.body.slice(0, ev.snippet.length), reviewer_state: 'CHANGES_REQUESTED', note: "Waiting on Ethan's ruling", sha: undefined });
  assert.equal(ev.sha, SHA1, "the wake target's branch_sha_at_wake when --sha is omitted");
  assert.equal(e.cli('done', 'prc:rows-backend/2361:100', '--bot', 'Engineer', '--outcome', 'waiting', '--sha', 'c0ffee1').status, 0);
  assert.equal(e.evidence().sha, 'c0ffee1', '--sha wins');
});

test('repeat same-thread notes by the same author are suppressed (wait_suppressed, no wake), and never re-woken later', async () => {
  const e = setup();
  await e.start();
  const woke = await e.pass(pr([thread([FIRST, REPEAT])], { reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }));
  assert.deepEqual(e.urls(woke), []);
  assert.equal(e.delivery(101), 'wait_suppressed');
  // The uncovered-comment rewake path (an hour and more later) leaves wait_suppressed rows alone.
  const later = await e.pass(pr([thread([FIRST, REPEAT])], { reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }), 3 * 60 * MIN);
  const muchLater = await e.pass(pr([thread([FIRST, REPEAT])], { reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }), 2 * 24 * 60 * MIN);
  assert.ok(!e.urls([...later, ...muchLater]).includes(REPEAT.url));
  assert.equal(e.delivery(101), 'wait_suppressed');
});

test('a repeat waiting note in a new thread on the same file, at a new head, is suppressed; one on another file is not', async () => {
  const e = setup();
  await e.start();
  const again = c(300, 'cally', "Still waiting on Ethan's ruling at the new head.");
  const other = c(301, 'cally', 'Still waiting on Ethan here too.');
  const woke = await e.pass(pr([thread([FIRST]), thread([again]), thread([other], 'app/Other.php')], { sha: SHA2, reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }));
  assert.equal(e.delivery(300), 'wait_suppressed');
  assert.deepEqual(e.urls(woke), [other.url]);
});

test('a different author (Ethan) in the thread wakes', async () => {
  const e = setup();
  await e.start();
  const ethan = c(102, 'ethan', 'Ruling: round half-up.');
  const woke = await e.pass(pr([thread([FIRST, ethan])], { reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }));
  assert.deepEqual(e.urls(woke), [ethan.url]);
  assert.notEqual(e.delivery(102), 'wait_suppressed');
});

test('with until=change: a non-repeat comment at a new head wakes; the same comment at the same head does not', async () => {
  const e = setup();
  await e.start();
  const same = c(103, 'cally', 'Also rename $x to $rounded.');
  assert.deepEqual(e.urls(await e.pass(pr([thread([FIRST, same])], { reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }))), []);
  assert.equal(e.delivery(103), 'wait_suppressed');
  const fresh = c(104, 'cally', 'The new commit breaks the rounding test.');
  assert.deepEqual(e.urls(await e.pass(pr([thread([FIRST, same, fresh])], { sha: SHA2, reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }))), [fresh.url]);
});

test("the reviewer's state changing wakes the thread's next comment", async () => {
  const e = setup();
  await e.start('reviewer_state');
  const note = c(105, 'cally', "Status note: still waiting on Ethan's ruling.");
  await e.pass(pr([thread([FIRST, note])], { reviews: [review(1, 'cally', 'CHANGES_REQUESTED'), review(106, 'cally', 'APPROVED')] }));
  assert.notEqual(e.delivery(105), 'wait_suppressed');
  assert.equal(e.delivery(105), 'sent');
});

test('until=reply_from:ethan stays suppressed across head pushes until ethan comments', async () => {
  const e = setup();
  await e.start('reply_from:ethan');
  const real = c(107, 'cally', 'The new commit breaks the rounding test.');
  assert.deepEqual(e.urls(await e.pass(pr([thread([FIRST, real])], { sha: SHA2, reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }))), []);
  assert.equal(e.delivery(107), 'wait_suppressed', 'same author, even a real comment at a new head');
  const botNote = c(108, 'linear-code[bot]', 'Linked ROWS-1.');
  await e.pass(pr([thread([FIRST, real, botNote])], { sha: SHA2, reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }));
  assert.equal(e.delivery(108), 'wait_suppressed', 'a bot is not the person waited on');
  const ethan = c(109, 'Ethan', 'Ruling: round half-up.');
  assert.deepEqual(e.urls(await e.pass(pr([thread([FIRST, real, botNote, ethan])], { sha: SHA2, reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }))), [ethan.url]);
});

test('a later non-waiting completion on the item ends the wait', async () => {
  const e = setup();
  await e.start();
  assert.equal(e.cli('done', 'prc:rows-backend/2361:100', '--bot', 'Engineer', '--outcome', 'replied').status, 0);
  const woke = await e.pass(pr([thread([FIRST, REPEAT])], { reviews: [review(1, 'cally', 'CHANGES_REQUESTED')] }));
  assert.deepEqual(e.urls(woke), [REPEAT.url]);
});

// Engineer closes these comments with `ab say`, not `ab done --outcome waiting` (#2361: activities 4263-4268, 4342/4343, 4402/4403).
const CALLY_NOTE = c(100, 'cally', "waiting on ethan's ruling.. this still drops the old hours column");
const SAY_4263 = "Cally repeats her point and says she is waiting on Ethan's ruling. Eric already answered it, and the ROWS-6543 ticket now records his call. No new card until Ethan responds.";
const CR = (n: number) => review(n, 'cally', 'CHANGES_REQUESTED');
const reviewUrl = (n: number) => `${URL}#pullrequestreview-${n}`;

test('isWaitingCloseText: repeat, status-note, waiting and no-card closes count; fixes and CI notes do not', () => {
  for (const s of [SAY_4263, "Repeat Cally note on line 40, still waiting on Ethan's ruling, no action yet.", "Cally's comment on app/A.php is a status note only.",
    'This only repeats the Dec 25 status note on the hours column. No new finding, so no card.', "This is the same audit-log point. It's already on Eric's open audit-log card, waiting on his yes or no."])
    assert.equal(isWaitingCloseText(s), true, s);
  for (const s of ['Fixed in abc1234 and pushed.', 'Every check on #2361 is green and the branch is up to date.']) assert.equal(isWaitingCloseText(s), false, s);
});

test('an ab say waiting close (activity 4263 text) suppresses a later identical note by the same author on the same file in a new thread', async () => {
  const e = setup();
  await e.start(undefined, CALLY_NOTE, () => e.say(SAY_4263));
  const again = c(400, 'cally', CALLY_NOTE.body);
  const woke = await e.pass(pr([thread([CALLY_NOTE]), thread([again])], { sha: SHA2, reviews: [CR(1)] }));
  assert.deepEqual(e.urls(woke), []);
  assert.equal(e.delivery(400), 'wait_suppressed');
  // Another waiting say on the item keeps the wait; a later non-waiting say ends it.
  e.say("Repeat Cally note, still waiting on Ethan's ruling, no action yet.");
  const again2 = c(401, 'cally', CALLY_NOTE.body);
  assert.deepEqual(e.urls(await e.pass(pr([thread([CALLY_NOTE]), thread([again]), thread([again2])], { sha: SHA2, reviews: [CR(1)] }))), []);
  assert.equal(e.delivery(401), 'wait_suppressed');
  e.say('Fixed in abc1234 and pushed.');
  const again3 = c(402, 'cally', CALLY_NOTE.body);
  assert.deepEqual(e.urls(await e.pass(pr([thread([CALLY_NOTE]), thread([again]), thread([again2]), thread([again3])], { sha: SHA2, reviews: [CR(1)] }))), [again3.url]);
});

test('a normal ab say close does not suppress, nor does a waiting say whose activity row is gone', async () => {
  const again = c(400, 'cally', CALLY_NOTE.body);
  const e = setup();
  await e.start(undefined, CALLY_NOTE, () => e.say('Fixed in abc1234 and pushed.'));
  assert.deepEqual(e.urls(await e.pass(pr([thread([CALLY_NOTE]), thread([again])], { reviews: [CR(1)] }))), [again.url]);

  const f = setup();
  await f.start(undefined, CALLY_NOTE, () => { const out = f.say(SAY_4263); f.db.prepare('DELETE FROM activity_log WHERE id = ?').run(out.activity_id); });
  assert.deepEqual(f.urls(await f.pass(pr([thread([CALLY_NOTE]), thread([again])], { reviews: [CR(1)] }))), [again.url]);
});

test('a CHANGES_REQUESTED review whose only new inline comments were wait_suppressed is wait_suppressed too, and stays quiet later', async () => {
  const e = setup();
  await e.start(undefined, CALLY_NOTE, () => e.say(SAY_4263));
  const again = c(400, 'cally', CALLY_NOTE.body);
  const data = pr([thread([CALLY_NOTE]), thread([again])], { reviews: [CR(1), CR(450)] });
  assert.deepEqual(e.urls(await e.pass(data)), []);
  assert.equal(e.delivery(400), 'wait_suppressed');
  assert.equal(e.reviewDelivery(450), 'wait_suppressed');
  // The uncovered-comment path leaves both alone later.
  const later = e.urls([...await e.pass(data, 3 * 60 * MIN), ...await e.pass(data, 2 * 24 * 60 * MIN)]);
  assert.ok(!later.includes(reviewUrl(450)) && !later.includes(again.url), later.join(' '));
  assert.equal(e.reviewDelivery(450), 'wait_suppressed');
});

test('a CHANGES_REQUESTED review that also brings a new non-suppressed inline comment still wakes', async () => {
  const e = setup();
  await e.start(undefined, CALLY_NOTE, () => e.say(SAY_4263));
  const again = c(400, 'cally', CALLY_NOTE.body);
  const real = c(410, 'cally', 'The new migration drops the tenant index.');
  const woke = await e.pass(pr([thread([CALLY_NOTE]), thread([again]), thread([real], 'database/migrations/x.php')], { reviews: [CR(1), CR(450)] }));
  assert.equal(e.delivery(400), 'wait_suppressed');
  assert.notEqual(e.reviewDelivery(450), 'wait_suppressed');
  assert.deepEqual(e.urls(woke).sort(), [real.url, reviewUrl(450)].sort());
});

test('a new review with no inline comment this pass is left alone', async () => {
  const e = setup();
  await e.start(undefined, CALLY_NOTE, () => e.say(SAY_4263));
  assert.deepEqual(e.urls(await e.pass(pr([thread([CALLY_NOTE])], { reviews: [CR(1), CR(450)] }))), [reviewUrl(450)]);
});

// Engineer often closes with the decision card id (`decision:engineer-prc-2361-<id>`) while the wake is stored as `prc:rows-backend/2361:<id>`;
// the close still needs the head at the wake, or a non-repeat comment after a new push stays quiet forever under until=change.
test('a say close under decision:engineer-prc-2361-<id> takes the sha from the prc wake target; a later non-repeat comment at a new head wakes', async () => {
  const e = setup();
  await e.start(undefined, CALLY_NOTE, () => e.say(SAY_4263, 'decision:engineer-prc-2361-100'));
  const rec = e.db.prepare('SELECT item_key, outcome FROM completion_records ORDER BY id DESC LIMIT 1').get() as Json;
  assert.deepEqual({ ...rec }, { item_key: 'decision:engineer-prc-2361-100', outcome: 'done' });
  const same = c(110, 'cally', 'Also rename $x to $rounded.');
  assert.deepEqual(e.urls(await e.pass(pr([thread([CALLY_NOTE, same])], { reviews: [CR(1)] }))), [], 'same head: the wait holds');
  assert.equal(e.delivery(110), 'wait_suppressed');
  const fresh = c(111, 'cally', 'The new commit breaks the rounding test.');
  assert.deepEqual(e.urls(await e.pass(pr([thread([CALLY_NOTE, same, fresh])], { sha: SHA2, reviews: [CR(1)] }))), [fresh.url], 'new head + non-repeat wakes');
});

test('a say close falls back to the head on its activity line when no wake target has a sha', async () => {
  const e = setup();
  await e.start(undefined, CALLY_NOTE, () => {
    e.db.prepare('UPDATE wake_targets SET branch_sha_at_wake = NULL').run();
    const out = e.say(SAY_4263, 'decision:engineer-prc-2361-100');
    e.db.prepare("UPDATE activity_log SET data = json_set(coalesce(data, '{}'), '$.head', ?) WHERE id = ?").run(SHA1, out.activity_id);
  });
  const same = c(112, 'cally', 'Also rename $x to $rounded.');
  assert.deepEqual(e.urls(await e.pass(pr([thread([CALLY_NOTE, same])], { reviews: [CR(1)] }))), [], 'same head: the wait holds');
  const fresh = c(113, 'cally', 'The new commit breaks the rounding test.');
  assert.deepEqual(e.urls(await e.pass(pr([thread([CALLY_NOTE, same, fresh])], { sha: SHA2, reviews: [CR(1)] }))), [fresh.url]);
});

test('a prc:rows-backend#2361:<id> waiting close is recognized', async () => {
  const e = setup();
  await e.start(undefined, CALLY_NOTE, () => e.say(SAY_4263, 'prc:rows-backend#2361:100'));
  const again = c(114, 'cally', CALLY_NOTE.body);
  assert.deepEqual(e.urls(await e.pass(pr([thread([CALLY_NOTE, again])], { reviews: [CR(1)] }))), []);
  assert.equal(e.delivery(114), 'wait_suppressed');
  const fresh = c(115, 'cally', 'The new commit breaks the rounding test.');
  assert.deepEqual(e.urls(await e.pass(pr([thread([CALLY_NOTE, again, fresh])], { sha: SHA2, reviews: [CR(1)] }))), [fresh.url], 'the sha came from the slash-form wake target');
});
