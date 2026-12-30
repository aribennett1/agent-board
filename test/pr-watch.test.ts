import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { loadAttentionConfig } from '../src/config.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migratePrWatch, open } from '../src/db.ts';
import { BUGBOT_LOGINS } from '../src/pr-watch.ts';
import { ABSORB_MS, FULL_READ_EVERY_MS, makePrGate, nextPrWatchDelay, PR_WATCH_ACTIVE_MS, PR_WATCH_IDLE_MS, PR_WATCH_SLOW_MS, eventsOf, INSTRUCTION, makePrWatchSend, NOTICE_TAIL, runPrWatch, startPrWatchTimer, type PrWatchPayload } from '../src/pr-watch.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z'); // Thursday 5 AM ET
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const URL = 'https://github.com/ROWSHR/rows-backend/pull/2014';

const comment = (n: number, login: string | null = 'cursor', body = 'Bug: this can crash') => ({ author: login ? { login } : null, body, url: `${URL}#discussion_r${n}`, createdAt: 'x' });
const check = (name: string, conclusion: string | null) => ({ __typename: 'CheckRun', name, conclusion, status: 'COMPLETED', detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${name}` });
function pr(o: { comments?: Json[]; reviews?: Json[]; checks?: Json[]; sha?: string } = {}): Json {
  return {
    url: URL, headRefOid: o.sha ?? 'aaa',
    reviewThreads: { nodes: [{ comments: { nodes: o.comments ?? [] } }] },
    reviews: { nodes: o.reviews ?? [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [] } } } }] },
  };
}

function setup(initial: Json = pr(), sendOk = true) {
  const db = open(':memory:');
  let data: Json | null = initial;
  let ok = sendOk;
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), ok);
  let reads = 0;
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 2014 }], prData: () => (reads++, data) };
  return { db, sent, send, deps, reads: () => reads, set: (d: Json | null) => void (data = d), setOk: (v: boolean) => void (ok = v), run: (ms: number) => runPrWatch(db, at(ms), send, deps) };
}

test('the first pass marks the backlog as seen and wakes nobody; later passes reopen uncovered human comments, and a new event is sent once', async () => {
  const e = setup(pr({ comments: [comment(1), comment(2, 'abucurows')], reviews: [{ author: { login: 'abucurows' }, state: 'CHANGES_REQUESTED', body: 'Please fix', url: `${URL}#pullrequestreview-9` }], checks: [check('Tests', 'FAILURE')] }));
  const first = await e.run(0);
  assert.deepEqual([first.found, first.pending, first.woke], [0, 0, false]);
  assert.equal(e.sent.length, 0);
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM pr_watch_seen').get() as Json).n, 4);
  const second = await e.run(10 * MIN);
  assert.equal(second.woke, true, 'uncovered seeded human comments are reopened on a later pass');
  // The seeded failed check has no owner either: the work ledger (src/work-ledger.ts) hands it to Engineer once, in its own dispatch.
  const dispatches = e.sent.filter((p) => (p.event as string) === 'work.dispatch');
  assert.equal(dispatches.length, 1);
  e.sent.splice(0, e.sent.length, ...e.sent.filter((p) => p.event === 'pr.watch'));
  assert.deepEqual((e.sent[0].prs[0].events.map((x) => x.url)).sort(), [`${URL}#discussion_r2`], 'a review summary is not reopened: its inline comments are');

  e.set(pr({ comments: [comment(1), comment(2, 'abucurows'), comment(3, 'cursor', 'Unhandled null')], reviews: [{ author: { login: 'abucurows' }, state: 'CHANGES_REQUESTED', body: 'Please fix', url: `${URL}#pullrequestreview-9` }], checks: [check('Tests', 'FAILURE')] }));
  const r = await e.run(10 * MIN + ABSORB_MS + MIN);
  assert.equal(r.woke, true);
  e.sent.splice(0, e.sent.length, ...e.sent.filter((p) => p.event === 'pr.watch'));
  assert.equal(e.sent.length, 2);
  const p = e.sent[1];
  assert.equal(p.event, 'pr.watch');
  assert.equal(p.to_bot, 'Engineer');
  assert.deepEqual(p.prs, [{ pr: 'rows-backend#2014', number: 2014, draft: false, link: URL, more: 0, events: [{ author: 'cursor', kind: 'review_comment', url: `${URL}#discussion_r3`, snippet: 'Unhandled null', path: null, line: null, outdated: false }] }]);
  assert.ok(p.instruction.endsWith(NOTICE_TAIL));
  assert.ok(INSTRUCTION.endsWith('(This action was performed via scheduled script, not a bot.)'));
  await e.run(10 * MIN + 2 * ABSORB_MS + 2 * MIN);
  assert.equal(e.sent.filter((p) => p.event === 'pr.watch').length, 2, 'an event is sent once, ever, once it has a card');
});

test('a PR the first pass could not read is still backlog on the next pass, then only new events count', async () => {
  const e = setup(pr({ comments: [comment(1, 'abucurows')] }));
  e.set(null);
  assert.equal((await e.run(0)).failed, 1);
  assert.equal(await e.db.prepare("SELECT value FROM pr_watch_meta WHERE key = 'seeded'").get(), undefined);
  e.set(pr({ comments: [comment(1, 'abucurows')] }));
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 0);
  assert.ok(e.db.prepare("SELECT value FROM pr_watch_meta WHERE key = 'seeded'").get());
  e.set(pr({ comments: [comment(1, 'abucurows'), comment(2)] }));
  await e.run(10 * MIN);
  assert.equal(e.sent.length, 1);
  assert.deepEqual(e.sent[0].prs[0].events.map((x) => x.url).sort(), [`${URL}#discussion_r1`, `${URL}#discussion_r2`]);
});

test('review comments, reviews and failed or errored checks count; passing checks, empty comment reviews and ignored authors do not', async () => {
  const e = setup();
  await e.run(0);
  e.set(pr({
    comments: [comment(1, 'abucurows', 'Why?'), comment(2, 'aribennett1', 'mine'), comment(3, null, 'deleted user')],
    reviews: [
      { author: { login: 'abucurows' }, state: 'COMMENTED', body: '', url: `${URL}#pullrequestreview-1` },
      { author: { login: 'abucurows' }, state: 'APPROVED', body: '', url: `${URL}#pullrequestreview-2` },
      { author: { login: 'ARIBENNETT1' }, state: 'COMMENTED', body: 'my note', url: `${URL}#pullrequestreview-3` },
      { author: { login: 'cursor' }, state: 'COMMENTED', body: 'Cursor Bugbot found 2 issues', url: `${URL}#pullrequestreview-4` },
    ],
    checks: [check('ok', 'SUCCESS'), check('slow', null), check('cancelled', 'CANCELLED'), check('unit', 'FAILURE'), check('boot', 'TIMED_OUT'), { __typename: 'StatusContext', context: 'legacy', state: 'ERROR', targetUrl: 'https://ci.example/legacy' }, { __typename: 'StatusContext', context: 'fine', state: 'SUCCESS' }],
  }));
  await e.run(5 * MIN);
  const act = e.sent.find((p) => (p as any).wake === 'act') ?? e.sent[0];
  const evs = act.prs[0].events;
  assert.deepEqual(evs.map((x) => `${x.kind}:${x.author}`).sort(), [
    'failed_check:ci', 'failed_check:ci', 'failed_check:ci', 'review:cursor', 'review_comment:abucurows', 'review_comment:unknown',
  ]);
  assert.deepEqual(evs.filter((x) => x.kind === 'failed_check').map((x) => x.snippet).sort(), ['boot: timed_out', 'legacy: error', 'unit: failure']);
  assert.equal(e.sent.length, 1, 'an approval never gets its own wake');
  // An approval is closed by the board itself (summaryNotNeeded, Dec 30 2026): no FYI row either.
  assert.equal(act.fyi, undefined);
  assert.equal((e.db.prepare('SELECT delivery FROM pr_watch_seen WHERE ext_id = ?').get(`${URL}#pullrequestreview-2`) as Json).delivery, 'summary_not_needed');
});

test('AB_PRWATCH_IGNORE and the ignore dep add logins that never wake Engineer', async () => {
  const e = setup();
  e.deps.listPrs = async () => [{ repo: 'rows-backend', number: 2014 }];
  const run = (ms: number) => runPrWatch(e.db, at(ms), e.send, { ...e.deps, ignore: ['QA-Bot'] });
  await run(0);
  e.set(pr({ comments: [comment(1, 'qa-bot', 'review draft')] }));
  assert.equal((await run(5 * MIN)).woke, false);
  assert.equal(e.sent.length, 0);
});

test('a new commit with the same check failing again is a new event; the same commit is not', async () => {
  const e = setup();
  await e.run(0);
  e.set(pr({ checks: [check('Tests', 'FAILURE')], sha: 'bbb' }));
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1);
  await e.run(30 * MIN);
  assert.equal(e.sent.length, 1);
  e.set(pr({ checks: [check('Tests', 'FAILURE')], sha: 'ccc' }));
  await e.run(35 * MIN);
  assert.equal(e.sent.length, 2);
});

test('a wake sent in the last 15 minutes absorbs new events: they stay pending and go out in the next wake', async () => {
  const e = setup();
  await e.run(0);
  e.set(pr({ comments: [comment(1)] }));
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1);
  e.set(pr({ comments: [comment(1), comment(2)] }));
  const r = await e.run(10 * MIN);
  assert.deepEqual([r.pending, r.woke, e.sent.length], [1, false, 1]);
  await e.run(5 * MIN + ABSORB_MS - 1000);
  assert.equal(e.sent.length, 1, 'still inside the window');
  await e.run(5 * MIN + ABSORB_MS + MIN);
  assert.equal(e.sent.length, 2);
  assert.deepEqual(e.sent[1].prs[0].events.map((x) => x.url), [`${URL}#discussion_r2`]);
  const w = e.db.prepare('SELECT task_id, bot, reason, send_ok, done_at, outcome FROM wakes ORDER BY id').all() as Json[];
  assert.equal(w.length, 2);
  assert.deepEqual([w[0].task_id, w[0].bot, w[0].reason, w[0].send_ok, w[0].outcome], ['pr-watch', 'engineer', 'pr_watch', 1, 'pass_through']);
  assert.equal(w[1].done_at, null);
});

test('closing an expired wake uses the PR\'s wake_targets, even if a re-wake rewrote woken_at', async () => {
  const e = setup();
  await e.run(0);
  e.set(pr({ comments: [comment(1, 'abucurows')] }));
  await e.run(5 * MIN);
  e.db.prepare("UPDATE wake_targets SET woken_at = ? WHERE state = 'waiting'").run(at(5 * MIN + 10 * MIN).toISOString());
  e.set(pr({ comments: [comment(1, 'abucurows'), comment(2, 'vladutdb')] }));
  await e.run(5 * MIN + ABSORB_MS + MIN);
  const closed = e.db.prepare("SELECT outcome FROM wakes WHERE done_at IS NOT NULL ORDER BY id").get() as Json;
  assert.equal(closed.outcome, 'pass_through');
});

test('events from several PRs go out in one wake, grouped per PR, with a cap per PR', async () => {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const data: Record<number, Json> = { 1: pr(), 2: pr() };
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 1 }, { repo: 'rows-backend', number: 2 }], prData: (_: string, n: number) => data[n] };
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  await runPrWatch(db, at(0), send, deps);
  data[1] = pr({ comments: Array.from({ length: 17 }, (_, i) => comment(i, 'abucurows')) });
  data[2] = pr({ checks: [check('Tests', 'FAILURE')] });
  await runPrWatch(db, at(5 * MIN), send, deps);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].prs.map((g) => [g.pr, g.events.length, g.more]), [['rows-backend#1', 15, 2], ['rows-backend#2', 1, 0]]);
});

test('a refused send keeps the events pending and the next pass retries them; no wake row is written for it', async () => {
  const e = setup(pr(), false);
  await e.run(0);
  e.set(pr({ comments: [comment(1)] }));
  assert.equal((await e.run(5 * MIN)).woke, false);
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM wakes').get() as Json).n, 0);
  e.setOk(true);
  assert.equal((await e.run(10 * MIN)).woke, true);
  assert.equal(e.sent.length, 2);
});

// No Shabbos lock (Eric, Dec 12 2026 8:59 PM ET: "Lift the whole thing").
test('Friday afternoon and Saturday are read and sent like any day', async () => {
  const e = setup();
  const fri = Date.parse('2026-11-27T17:30:00.000Z') - T0; // Friday 12:30 PM ET
  await e.run(fri);
  e.set(pr({ comments: [comment(1)] }));
  await e.run(Date.parse('2026-11-28T15:00:00.000Z') - T0); // Saturday 10 AM ET
  assert.equal(e.reads(), 2);
  assert.equal(e.sent.length, 1);
});

test('a failed GitHub read of one PR does not stop the others or throw', async () => {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const data: Record<number, Json | Error> = { 1: pr(), 2: pr() };
  const deps = { listPrs: async () => [{ repo: 'r', number: 1 }, { repo: 'r', number: 2 }], prData: (_: string, n: number) => { const d = data[n]; if (d instanceof Error) throw d; return d; } };
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  await runPrWatch(db, at(0), send, deps);
  data[1] = new Error('HTTP 502\nbody with Authorization: Bearer secret');
  data[2] = pr({ comments: [comment(1)] });
  const r = await runPrWatch(db, at(5 * MIN), send, deps);
  assert.deepEqual([r.failed, r.woke], [1, true]);
});

test('the wake goes to Engineer\'s own webhook only, with no secret in the log or the payload; with no Engineer webhook nothing is sent', async () => {
  const URL_E = 'https://engineer.example.test/e-secret-path';
  const AUTH_E = 'Bearer engineer-secret';
  const envFile = (vars: Record<string, string>) => {
    const path = join(mkdtempSync(join(tmpdir(), 'ab-env-')), '.env');
    writeFileSync(path, Object.entries(vars).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
    return path;
  };
  const db = open(':memory:');
  const up: { url: string; auth?: string; body: Json }[] = [];
  const fetchImpl = async (url: string, init: Json) => (up.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) }), { ok: true, status: 200 });
  const sendWith = (path: string) => makePrWatchSend(db, { envFile: path, fetchImpl: fetchImpl as any });
  const payload: PrWatchPayload = { event: 'pr.watch', to_bot: 'Engineer', agent_id: 'e', text: '', prs: [{ pr: 'rows-backend#2014', number: 2014, link: URL, events: [], more: 0 }], instruction: INSTRUCTION, read_more: 'ab context --bot Engineer' };

  const noHook = sendWith(envFile({ AGENT_BOARD_WEBHOOK_URL: 'https://grok.example.test/g', AGENT_BOARD_WEBHOOK_AUTH: 'Bearer grok' }));
  assert.equal(await noHook(payload), false, 'no Engineer hook: never falls back to Grok Bot');
  assert.equal(up.length, 0);

  const withHook = sendWith(envFile({ AB_WEBHOOK_URL_ENGINEER: URL_E, AB_WEBHOOK_SECRET_ENGINEER: AUTH_E, AGENT_BOARD_WEBHOOK_URL: 'https://grok.example.test/g' }));
  assert.equal(await withHook(payload), true);
  assert.deepEqual([up[0].url, up[0].auth, up[0].body.event, up[0].body.to_bot], [URL_E, AUTH_E, 'pr.watch', 'Engineer']);
  const log = (db.prepare('SELECT json FROM ui_delivery_log ORDER BY id').all() as { json: string }[]).map((r) => r.json).join('\n');
  assert.match(log, /"event":"pr.watch"/);
  for (const s of [URL_E, AUTH_E, 'engineer-secret', 'Please', 'Bug']) assert.ok(!log.includes(s));
});

test('the timer runs a pass at once, logs that it is on, and stops', async () => {
  const e = setup();
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  let stop = () => {};
  try {
    stop = startPrWatchTimer(e.db, e.send, e.deps, () => at(0), 60_000);
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    console.log = orig;
    stop();
  }
  assert.ok(lines.some((l) => /^pr-watch timer on: every 1 min, reads GitHub only/.test(l)));
  assert.equal(e.reads(), 1);
});

test('eventsOf tolerates a PR with nothing on it', () => {
  assert.deepEqual(eventsOf({}), []);
  assert.deepEqual(eventsOf(null as any), []);
});

// ---------- Bugbot threads, drafts, delivery log, migration ----------

const thread = (o: { comments: Json[]; resolved?: boolean; outdated?: boolean; path?: string; line?: number | null; originalLine?: number }) =>
  ({ isResolved: !!o.resolved, isOutdated: !!o.outdated, path: o.path ?? 'app/Services/X.php', line: o.line === undefined ? 176 : o.line, originalLine: o.originalLine ?? 170, comments: { nodes: o.comments } });
const withThreads = (threads: Json[], extra: Json = {}): Json => ({ ...pr(), reviewThreads: { nodes: threads }, number: 2014, title: 'Fix totals', isDraft: false, ...extra });
const seededAt = (db: ReturnType<typeof open>) => (db.prepare('SELECT delivery, sent_at FROM pr_watch_seen ORDER BY rowid').all() as Json[]).map((r) => `${r.delivery}/${r.sent_at ? 'y' : 'n'}`);

test('an unresolved, unanswered Bugbot thread present on the first pass is sent once; a later pass reopens the seeded human comment', async () => {
  const e = setup(withThreads([thread({ comments: [comment(1)] }), thread({ comments: [comment(2, 'abucurows', 'human note')] })]));
  const first = await e.run(0);
  assert.deepEqual([first.found, first.woke], [1, true]);
  assert.equal(e.sent.length, 1);
  assert.deepEqual(e.sent[0].prs[0].events.map((x) => x.url), [`${URL}#discussion_r1`], 'the human comment is seeded on the first pass');
  assert.deepEqual(seededAt(e.db), ['sent/y', 'seeded/y']);
  await e.run(ABSORB_MS + MIN);
  assert.equal(e.sent.length, 2);
  assert.deepEqual(e.sent[1].prs[0].events.map((x) => x.url), [`${URL}#discussion_r2`]);
  await e.run(2 * ABSORB_MS + 2 * MIN);
  assert.equal(e.sent.length, 2);
});

test('a seeded Bugbot row whose thread is still unresolved and unanswered goes back to pending once; answered or resolved ones stay seeded', async () => {
  const e = setup(withThreads([thread({ comments: [comment(1)] }), thread({ comments: [comment(2), comment(3, 'abucurows', 'fixed')] }), thread({ comments: [comment(4)], resolved: true })]));
  // Old behaviour: everything marked sent on the first pass.
  e.db.exec("INSERT INTO pr_watch_meta (key, value) VALUES ('seeded', '2026-11-26T09:00:00.000Z')");
  e.db.prepare('INSERT INTO pr_watch_prs (pr, seeded_at) VALUES (?, ?)').run('rows-backend#2014', '2026-11-26T09:00:00.000Z');
  for (const n of [1, 2, 3, 4]) e.db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery) VALUES ('rows-backend#2014', 'review_comment', ?, 'x', ?, 's', '2026-11-26T09:00:00.000Z', '2026-11-26T09:00:00.000Z', 'seeded')").run(`${URL}#discussion_r${n}`, `${URL}#discussion_r${n}`);
  const r = await e.run(0);
  assert.ok(r.woke);
  // r4's thread is resolved with no reply and its lines unchanged: that is the resolved_unfixed merge blocker (GB-175).
  assert.deepEqual(e.sent[0].prs[0].events.map((x) => x.url).sort(), [`${URL}#discussion_r1`, `${URL}#discussion_r3`, `${URL}#discussion_r4`]);
  assert.deepEqual(e.sent[0].prs[0].events.filter((x) => x.kind === 'resolved_unfixed').map((x) => x.url), [`${URL}#discussion_r4`]);
  assert.deepEqual(seededAt(e.db), ['sent/y', 'seeded/y', 'sent/y', 'seeded/y', 'sent/y']); // + the resolved_unfixed blocker for r4
  await e.run(ABSORB_MS + MIN);
  assert.equal(e.sent.length, 1, 'once');
});

test('a new Bugbot comment wakes Engineer with agent id, file:line, link and readable text; outdated threads count and are flagged', async () => {
  const e = setup(withThreads([], { isDraft: true }));
  await e.run(0);
  e.set(withThreads([thread({ comments: [comment(123, 'cursor[bot]', 'Unhandled   null\nhere')] }), thread({ comments: [comment(124)], outdated: true, line: null, originalLine: 90, path: 'app/Y.php' })], { isDraft: true }));
  await e.run(5 * MIN);
  const p = e.sent[0];
  assert.equal(p.agent_id, loadAttentionConfig().engineerAgentId);
  assert.deepEqual(p.prs[0].events.map((x) => [x.path, x.line, x.outdated]), [['app/Services/X.php', 176, false], ['app/Y.php', 90, true]]);
  assert.deepEqual([p.prs[0].number, p.prs[0].title, p.prs[0].draft], [2014, 'Fix totals', true]);
  const lines = p.text.split('\n\n')[1].split('\n');
  assert.equal(lines[0], `#2014 (draft) Bugbot app/Services/X.php:176 ${URL}#discussion_r123 – Unhandled null here`);
  assert.match(lines[1], /^#2014 \(draft\) Bugbot app\/Y\.php:90 \(outdated\) /);
  assert.ok(p.instruction.includes('keep pushing each one toward ready for review'));
  assert.ok(p.instruction.endsWith(NOTICE_TAIL));
  assert.deepEqual(BUGBOT_LOGINS, ['cursor', 'cursor[bot]']);
});

test('draft PRs are watched: Bugbot and failed-check events wake Engineer and the group says draft', async () => {
  const e = setup(withThreads([], { isDraft: true }));
  await e.run(0);
  e.set(withThreads([thread({ comments: [comment(7)] })], { isDraft: true, checks: undefined, commits: pr({ checks: [check('test', 'FAILURE')], sha: 'c49c172aaaa' }).commits, headRefOid: 'c49c172aaaa' }));
  assert.equal((await e.run(5 * MIN)).woke, true);
  const g = e.sent[0].prs[0];
  assert.equal(g.draft, true);
  assert.deepEqual(g.events.map((x) => x.kind), ['review_comment', 'failed_check']);
  assert.match(e.sent[0].text, /#2014 \(draft\) failed check "test" at c49c172 https:\/\/github\.com\/ROWSHR\/rows-backend\/actions\/runs\/test$/m);
  assert.deepEqual([g.events[1].check, g.events[1].sha, g.events[1].run], ['test', 'c49c172aaaa', 'https://github.com/ROWSHR/rows-backend/actions/runs/test']);
});

test('a failed check is sent once per head SHA and check name', async () => {
  const e = setup();
  await e.run(0);
  const failing = (sha: string, ...names: string[]) => pr({ checks: names.map((n) => check(n, 'FAILURE')), sha });
  e.set(failing('aaa', 'test', 'lint'));
  await e.run(5 * MIN);
  assert.equal(e.sent[0].prs[0].events.length, 2);
  e.set(failing('aaa', 'test', 'lint'));
  await e.run(40 * MIN);
  e.set(failing('bbb', 'test'));
  await e.run(80 * MIN);
  assert.equal(e.sent.length, 2);
  assert.deepEqual(e.sent[1].prs[0].events.map((x) => [x.check, x.sha]), [['test', 'bbb']]);
});

test('a refused send is logged with ok=0 and the events it carried, stays pending, and the retry is logged ok=1', async () => {
  const e = setup(pr(), false);
  await e.run(0);
  e.set(withThreads([thread({ comments: [comment(5)] })]));
  await e.run(5 * MIN);
  e.setOk(true);
  await e.run(10 * MIN);
  const log = e.db.prepare('SELECT task, bot, ok, refs FROM bot_wake_log ORDER BY id').all() as Json[];
  assert.deepEqual(log.map((r) => [r.task, r.bot, r.ok]), [['pr-watch', 'engineer', 0], ['pr-watch', 'engineer', 1]]);
  assert.deepEqual(JSON.parse(log[0].refs), ['rows-backend#2014:review_comment:discussion_r5']);
  assert.ok(!log.some((r) => r.refs.includes('http')));
});

test('the migration labels old rows seeded or sent, leaves pending ones, and is idempotent', () => {
  const db = open(':memory:');
  const S = '2026-11-26T09:00:00.000Z';
  db.prepare("INSERT INTO pr_watch_meta (key, value) VALUES ('seeded', ?)").run(S);
  const row = (id: string, sent: string | null) => db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at) VALUES ('r#1', 'review', ?, 'x', 'u', 's', ?, ?)").run(id, S, sent);
  row('a', S); row('b', '2026-11-26T10:05:00.000Z'); row('c', null);
  migratePrWatch(db);
  const state = () => (db.prepare('SELECT ext_id, delivery FROM pr_watch_seen ORDER BY ext_id').all() as Json[]).map((r) => `${r.ext_id}:${r.delivery}`);
  assert.deepEqual(state(), ['a:seeded', 'b:sent', 'c:null']);
  migratePrWatch(db);
  assert.deepEqual(state(), ['a:seeded', 'b:sent', 'c:null']);
  // an old DB without the columns gets them
  const old = new DatabaseSync(':memory:');
  old.exec("CREATE TABLE pr_watch_seen (pr TEXT, kind TEXT, ext_id TEXT, author TEXT, url TEXT, snippet TEXT, first_seen TEXT, sent_at TEXT); CREATE TABLE pr_watch_meta (key TEXT, value TEXT); CREATE TABLE pr_watch_prs (pr TEXT, seeded_at TEXT);");
  old.prepare("INSERT INTO pr_watch_meta VALUES ('seeded', ?)").run(S);
  old.prepare("INSERT INTO pr_watch_seen VALUES ('r#1', 'review', 'a', 'x', 'u', 's', ?, ?)").run(S, S);
  migratePrWatch(old);
  migratePrWatch(old);
  assert.equal((old.prepare('SELECT delivery FROM pr_watch_seen').get() as Json).delivery, 'seeded');
});

test('dry run reports new, re-sent and already-sent items without sending', async () => {
  const e = setup(withThreads([thread({ comments: [comment(1)] })]));
  const d = await runPrWatch(e.db, at(0), e.send, { ...e.deps, dryRun: true });
  assert.equal(e.sent.length, 0);
  assert.deepEqual(d.items.map((i) => [i.state, i.where]), [['new', 'app/Services/X.php:176']]);
  assert.ok(d.payload?.text.includes('Bugbot'));
});

test('a human issue comment wakes Engineer and gets a placeholder; bot issue comments do not', async () => {
  const e = setup();
  await e.run(0);
  e.set({
    ...pr(),
    comments: { nodes: [
      { author: { login: 'abucurows' }, body: 'Can you rebase this?', url: `${URL}#issuecomment-11`, createdAt: 'x' },
      { author: { login: 'cursor[bot]', __typename: 'Bot' }, body: 'PR Summary', url: `${URL}#issuecomment-12`, createdAt: 'x' },
      { author: { login: 'linear-code' }, body: 'Linked', url: `${URL}#issuecomment-13`, createdAt: 'x' },
      { author: { login: 'aribennett1' }, body: 'my note', url: `${URL}#issuecomment-14`, createdAt: 'x' },
    ] },
  });
  const r = await e.run(5 * MIN);
  assert.equal(r.woke, true);
  assert.equal(e.sent.length, 1);
  assert.deepEqual(e.sent[0].prs[0].events.map((x) => `${x.kind}:${x.author}`), ['issue_comment:abucurows']);
  const cards = JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json)?.json ?? '{"decisions":[]}').decisions ?? [];
  assert.deepEqual(cards.map((d: Json) => d.id), ['engineer-prc-2014-11']);
});

test('a sent or seeded human comment with no covering card is reopened once; a covering card or an approval is not', async () => {
  const e = setup();
  await e.run(0);
  e.db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run('rows-backend#2014', 'review_comment', `${URL}#discussion_r21`, 'vladutdb', `${URL}#discussion_r21`, 'Please fix the null case', '2026-11-29T03:17:15.953Z', '2026-11-29T03:17:15.953Z', 'seeded', '{"body":true}');
  e.db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run('rows-backend#2014', 'review_comment', `${URL}#discussion_r22`, 'abucurows', `${URL}#discussion_r22`, 'Also here', '2026-11-29T03:17:15.953Z', '2026-11-20T16:53:13.589Z', 'sent', '{"body":true}');
  e.db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run('rows-backend#2014', 'review_comment', `${URL}#discussion_r23`, 'zedatrix', `${URL}#discussion_r23`, 'Already carded', '2026-11-29T03:17:15.953Z', '2026-11-20T16:53:13.589Z', 'sent', '{"body":true}');
  e.db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run('rows-backend#2014', 'review', `${URL}#pullrequestreview-24`, 'zedatrix', `${URL}#pullrequestreview-24`, 'APPROVED: Looks good', '2026-11-30T16:53:13.589Z', '2026-11-20T16:53:13.589Z', 'sent', '{"body":true,"state":"APPROVED"}');
  e.db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now') ON CONFLICT(key) DO UPDATE SET json = excluded.json")
    .run(JSON.stringify({ decisions: [{ id: 'engineer-prc-2014-23', title: 'Already on it', question: 'Nothing needed.', context: 'Engineer is handling this comment.', raised_by: 'Engineer', priority: 'medium', options: [] }] }));
  e.set(pr({
    comments: [comment(21, 'vladutdb', 'Please fix the null case'), comment(22, 'abucurows', 'Also here'), comment(23, 'zedatrix', 'Already carded')],
    reviews: [{ author: { login: 'zedatrix' }, state: 'APPROVED', body: 'Looks good', url: `${URL}#pullrequestreview-24` }],
  }));
  const r = await e.run(5 * MIN);
  assert.equal(r.woke, true);
  const act = e.sent.find((p) => (p as any).wake === 'act')!;
  assert.deepEqual(act.prs[0].events.map((x) => x.url).sort(), [`${URL}#discussion_r21`, `${URL}#discussion_r22`]);
  const fyi = e.sent.find((p) => (p as any).wake === 'fyi');
  assert.equal(fyi, undefined, 'a previously sent approval is not reopened');
  const cards = JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json)?.json ?? '{"decisions":[]}').decisions ?? [];
  assert.ok(cards.some((d: Json) => d.id === 'engineer-prc-2014-21'));
  assert.ok(cards.some((d: Json) => d.id === 'engineer-prc-2014-22'));
  assert.equal(cards.filter((d: Json) => d.id === 'engineer-prc-2014-23').length, 1);
  assert.equal(cards.some((d: Json) => d.id === 'engineer-prc-2014-r24'), false);
  await e.run(5 * MIN + ABSORB_MS + MIN);
  assert.equal(e.sent.filter((p) => (p as any).wake === 'act').length, 1, 'an uncovered comment is woken once after the card exists');
});

test('reconcile: a comment only the paginated list sees is ingested, carded and woken, and not woken again', async () => {
  const e = setup();
  const extra = async () => [{
    kind: 'review_comment' as const, ext_id: `${URL}#discussion_r41`, author: 'vladutdb', url: `${URL}#discussion_r41`,
    snippet: 'This early return is too broad', path: 'app/X.php', line: 10, outdated: false, body: true, bugbot: false, open: false,
  }];
  const run = (ms: number) => runPrWatch(e.db, at(ms), e.send, { ...e.deps, listAllComments: extra });
  await run(0);
  assert.equal(e.sent.length, 0, 'first pass still seeds the backlog');
  const r = await run(5 * MIN);
  assert.equal(r.woke, true);
  assert.deepEqual(e.sent[0].prs[0].events.map((x) => x.url), [`${URL}#discussion_r41`]);
  const cards = JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json)?.json ?? '{"decisions":[]}').decisions ?? [];
  assert.equal(cards[0].id, 'engineer-prc-2014-41');
  await run(5 * MIN + ABSORB_MS + MIN);
  assert.equal(e.sent.length, 1);
});

test('a failed check and a body-less approval are not reopened as must-act after they were sent', async () => {
  const e = setup();
  await e.run(0);
  e.set(pr({ checks: [check('Tests', 'FAILURE')], reviews: [{ author: { login: 'teammate' }, state: 'APPROVED', body: '', url: `${URL}#pullrequestreview-8` }] }));
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1, 'one act wake for the check; the approval is closed by the board (summaryNotNeeded)');
  assert.equal((e.sent[0] as any).wake, 'act');
  assert.equal(e.sent[0].fyi, undefined);
  const cards = JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json)?.json ?? '{"decisions":[]}').decisions ?? [];
  assert.equal(cards.some((d: Json) => String(d.id).includes('r8')), false);
  await e.run(5 * MIN + ABSORB_MS + MIN);
  assert.equal(e.sent.length, 1);
});

// ---------- per-PR absorb, FYI, last sync, gate, delay ----------

const two = (initial: Json = pr()) => {
  const db = open(':memory:');
  const data: Record<number, Json> = { 1: initial, 2: initial };
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 1 }, { repo: 'rows-backend', number: 2 }], prData: (_r: string, n: number) => ({ ...data[n], url: `https://github.com/ROWSHR/rows-backend/pull/${n}` }) };
  const prc = (n: number, id: number, login = 'abucurows') => ({ author: { login }, body: 'Please look', url: `https://github.com/ROWSHR/rows-backend/pull/${n}#discussion_r${id}`, createdAt: 'x' });
  return { db, sent, data, prc, run: (ms: number) => runPrWatch(db, at(ms), send, deps) };
};

test('per-PR absorb: a woken PR holds its new events, another PR goes out at once', async () => {
  const e = two();
  await e.run(0);
  e.data[1] = pr({ comments: [e.prc(1, 1)] });
  await e.run(MIN);
  assert.equal(e.sent.length, 1);
  e.data[2] = pr({ comments: [e.prc(2, 2)] });
  e.data[1] = pr({ comments: [e.prc(1, 1), e.prc(1, 3)] });
  const r = await e.run(2 * MIN);
  assert.equal(e.sent.length, 2, 'PR 2 is not absorbed');
  assert.deepEqual(e.sent[1].prs.map((g) => g.pr), ['rows-backend#2']);
  assert.equal(r.pending, 2, 'pending is the total, PR 1 included');
  await e.run(MIN + ABSORB_MS + MIN);
  assert.equal(e.sent.length, 3);
  assert.deepEqual(e.sent[2].prs.map((g) => g.pr), ['rows-backend#1']);
});

const approval = { author: { login: 'teammate' }, state: 'APPROVED', body: '', url: `${URL}#pullrequestreview-8` };

test('an approval alone sends nothing and is closed by the board (not_needed, never pending); a later act event wakes without it', async () => {
  const e = setup();
  await e.run(0);
  e.set(pr({ reviews: [approval] }));
  const r = await e.run(MIN);
  assert.deepEqual([e.sent.length, r.woke, r.pending], [0, false, 0]);
  assert.equal((e.db.prepare("SELECT outcome FROM completion_records WHERE item_key = 'prc:rows-backend/2014:r8'").get() as Json).outcome, 'not_needed');
  e.set(pr({ reviews: [approval], checks: [check('Tests', 'FAILURE')] }));
  await e.run(2 * MIN);
  assert.equal(e.sent.length, 1);
  const p = e.sent[0];
  assert.equal(p.fyi, undefined);
  assert.equal(p.prs[0].events.length, 1);
  assert.doesNotMatch(p.text, /FYI \(no action required\)/);
  assert.deepEqual((p as any).items.map((i: Json) => i.kind), ['check']);
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM pr_watch_seen WHERE sent_at IS NULL').get() as Json).n, 0);
  assert.equal((e.db.prepare("SELECT count(*) AS n FROM wake_targets WHERE wake_kind = 'fyi'").get() as Json).n, 0);
});

test('the last sync is stored on every pass, even with nothing pending, and not in a dry run', async () => {
  const e = setup();
  await e.run(0);
  assert.equal((e.db.prepare("SELECT value FROM pr_watch_meta WHERE key = 'last_sync'").get() as Json).value, at(0).toISOString());
  await e.run(MIN);
  assert.equal((e.db.prepare("SELECT value FROM pr_watch_meta WHERE key = 'last_sync'").get() as Json).value, at(MIN).toISOString());
  await runPrWatch(e.db, at(2 * MIN), e.send, { ...e.deps, dryRun: true });
  assert.equal((e.db.prepare("SELECT value FROM pr_watch_meta WHERE key = 'last_sync'").get() as Json).value, at(MIN).toISOString());
});

test('the gate: 304s mean no read, a 200, a stale read or a probe failure mean read', async () => {
  const ref = { repo: 'r', number: 5 };
  let now = 1_000_000;
  let mode: 'ok' | 'same' | 'fail' | 'zero' = 'ok';
  let n = 0;
  const probed: string[] = [];
  const probe = async (path: string, etag?: string | null) => {
    probed.push(path);
    if (mode === 'fail') return { status: 500, etag: null, remaining: 4000 };
    if (mode === 'zero') return { status: 0, etag: null, remaining: null };
    if (mode === 'same' && etag) return { status: 304, etag, remaining: 4000 };
    return { status: 200, etag: `"e${++n}"`, remaining: 4000 };
  };
  const g = makePrGate(probe, () => now);
  assert.equal(await g(ref), true, 'no full read yet');
  g.note('r#5', 'sha1');
  assert.equal(await g(ref), true, 'the new sha endpoints have no etag yet: 200');
  g.note('r#5', 'sha1');
  mode = 'same';
  probed.length = 0;
  assert.equal(await g(ref), false);
  assert.deepEqual(probed, ['repos/ROWSHR/r/pulls/5', 'repos/ROWSHR/r/commits/sha1/check-runs', 'repos/ROWSHR/r/commits/sha1/status']);
  mode = 'ok';
  assert.equal(await g(ref), true, 'a 200 for an endpoint that had an etag');
  g.note('r#5', 'sha1');
  mode = 'same';
  now += FULL_READ_EVERY_MS;
  assert.equal(await g(ref), true, 'stale: reconcile');
  g.note('r#5', 'sha1');
  assert.equal(await g(ref), false);
  for (const m of ['fail', 'zero'] as const) { mode = m; assert.equal(await g(ref), true, `${m} fails open`); g.note('r#5', 'sha1'); }
  g.keep([]);
  mode = 'same';
  assert.equal(await g(ref), true, 'pruned: forgotten');
});

test('runPrWatch with a gate that says unchanged does not read or fail the PR, and still has its info', async () => {
  const e = setup(pr({ comments: [comment(1, 'abucurows')] }));
  let changed = true;
  const deps = { ...e.deps, changed: async () => changed };
  await runPrWatch(e.db, at(0), e.send, deps);
  e.set(pr({ comments: [comment(1, 'abucurows'), comment(2, 'abucurows')] }));
  e.setOk(false);
  await runPrWatch(e.db, at(MIN), e.send, deps);
  assert.equal(e.reads(), 2);
  changed = false;
  e.setOk(true);
  const r = await runPrWatch(e.db, at(2 * MIN), e.send, deps);
  assert.deepEqual([e.reads(), r.failed], [2, 0]);
  assert.equal(r.woke, true, 'the pending comment goes out from the cached PR info without a read');
  assert.equal(e.sent.at(-1)!.prs[0].link, URL);
});

test('nextPrWatchDelay: active work is fast, idle is slow, a low rate limit is slowest', () => {
  const db = open(':memory:');
  const now = at(0);
  assert.equal(nextPrWatchDelay(db, now, 4000), PR_WATCH_IDLE_MS);
  const seen = (first: string, sent: string | null) => db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at) VALUES ('r#1', 'issue_comment', ?, 'x', 'u', 's', ?, ?)").run(first + String(sent), first, sent);
  seen(new Date(now.getTime() - 3 * 3_600_000).toISOString(), new Date(now.getTime() - 3 * 3_600_000).toISOString());
  assert.equal(nextPrWatchDelay(db, now, null), PR_WATCH_IDLE_MS, 'old and sent');
  seen(new Date(now.getTime() - 3_600_000).toISOString(), new Date(now.getTime() - 3_600_000).toISOString());
  assert.equal(nextPrWatchDelay(db, now, null), PR_WATCH_ACTIVE_MS, 'first seen within 2 hours');
  assert.equal(nextPrWatchDelay(db, now, 499), PR_WATCH_SLOW_MS);
  assert.equal(nextPrWatchDelay(db, now, 500), PR_WATCH_ACTIVE_MS);
  const db2 = open(':memory:');
  db2.prepare("INSERT INTO wake_targets (kind, bot, item_key, pr, label, state, wake_kind, woken_at, updated_at) VALUES ('pr', 'Engineer', 'k', 'r#1', 'l', 'waiting', 'act', 'x', 'x')").run();
  assert.equal(nextPrWatchDelay(db2, now, 4000), PR_WATCH_ACTIVE_MS, 'a waiting pr target');
});

// Revalidate before dispatch: the open list is the truth about which PRs may still be woken about.
const GONE = 'rows-backend#9999';
const seenRow = (db: DatabaseSync, prKey: string, id: string) =>
  db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen) VALUES (?, 'review_comment', ?, 'abucurows', ?, 'Please fix', ?)").run(prKey, id, `https://github.com/ROWSHR/rows-backend/pull/9999#discussion_r${id}`, at(0).toISOString());
const targetRow = (db: DatabaseSync, key: string, prKey: string) =>
  db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, woken_at, state, updated_at, wake_kind) VALUES (?, 'pr', 'Engineer', ?, ?, 'x', ?, 'waiting', ?, 'act')").run(key, key, prKey, at(0).toISOString(), at(0).toISOString());

test('a pending event on a PR that is no longer open is cancelled, not sent; an open PR in the same pass still goes out', async () => {
  const e = setup();
  await e.run(0);
  seenRow(e.db, GONE, '501');
  e.set(pr({ comments: [comment(1, 'abucurows')] }));
  const r = await e.run(5 * MIN);
  assert.equal(r.cancelled, 1);
  assert.equal(r.woke, true);
  assert.deepEqual(e.sent[0].prs.map((p) => p.pr), ['rows-backend#2014']);
  const gone = e.db.prepare('SELECT sent_at, delivery FROM pr_watch_seen WHERE pr = ?').get(GONE) as Json;
  assert.equal(gone.delivery, 'cancelled');
  assert.ok(gone.sent_at);
});

test('a waiting Engineer PR wake target is ended as closed when its PR is no longer open; one for an open PR, or a QA one, stays waiting', async () => {
  const e = setup();
  await e.run(0);
  targetRow(e.db, 'k-gone', GONE);
  targetRow(e.db, 'k-open', 'rows-backend#2014');
  targetRow(e.db, 'k-qa', GONE);
  e.db.prepare("UPDATE wake_targets SET bot = 'QA' WHERE key = 'k-qa'").run();
  await e.run(5 * MIN);
  const state = (k: string) => (e.db.prepare('SELECT state FROM wake_targets WHERE key = ?').get(k) as Json).state;
  assert.equal(state('k-gone'), 'closed');
  assert.equal(state('k-open'), 'waiting');
  assert.equal(state('k-qa'), 'waiting', "QA follows other authors' PRs: never closed by Eric's open list");
});

test('an empty open list sends nothing and cancels nothing, so a gh glitch loses no events', async () => {
  const e = setup();
  await e.run(0);
  seenRow(e.db, GONE, '502');
  targetRow(e.db, 'k-gone', GONE);
  const r = await runPrWatch(e.db, at(5 * MIN), e.send, { ...e.deps, listPrs: async () => [] });
  assert.equal(r.cancelled, 1);
  assert.equal(r.woke, false);
  assert.equal(e.sent.length, 0);
  assert.equal((e.db.prepare('SELECT delivery FROM pr_watch_seen WHERE pr = ?').get(GONE) as Json).delivery, null);
  assert.equal((e.db.prepare("SELECT state FROM wake_targets WHERE key = 'k-gone'").get() as Json).state, 'waiting');
});

// Uncovered human comment re-wake: only an open Home card or narrow proof (resolved thread, ignored-account reply, an `ab say`) stops it, at most hourly.
test('an unanswered human comment with only a handling placeholder is re-woken hourly; proof or an open card stops it; a dead placeholder is re-minted as -2', async () => {
  const ID = 'engineer-prc-2014-61';
  const C = `${URL}#discussion_r61`;
  const thread = (o: { resolved?: boolean; reply?: string } = {}) => ({
    ...pr(),
    reviewThreads: { nodes: [{ isResolved: !!o.resolved, comments: { nodes: [
      { author: { login: 'vladutdb' }, body: 'Please fix the null case', url: C, createdAt: '2026-11-20T00:00:00Z' },
      ...(o.reply ? [{ author: { login: o.reply }, body: 'done', url: `${URL}#discussion_r62`, createdAt: '2026-11-21T00:00:00Z' }] : []),
    ] } }] },
  });
  const placeholder = (o: Json = {}) => ({ id: ID, kind: 'statement', title: 'Handling', question: 'Nothing needed yet.', context: `Engineer is on it. ${C}`, raised_by: 'Engineer', ...o });
  const wokenAfter = async (o: { data?: Json; board?: Json[]; sentAt?: string; say?: Json; notice?: { link: string; text?: string } } = {}) => {
    const e = setup();
    await e.run(0);
    e.db.prepare('INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('rows-backend#2014', 'review_comment', C, 'vladutdb', C, 'Please fix the null case', '2026-11-20T00:00:00.000Z', o.sentAt ?? '2026-11-20T01:00:00.000Z', 'sent', '{"body":true}');
    e.db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now') ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify({ decisions: o.board ?? [placeholder()] }));
    if (o.say) e.db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ op: 'say', at: '2026-11-25T00:00:00.000Z', ...o.say }));
    if (o.notice) {
      // What `ab say` really writes: the log row holds only the notice id; the ref lives on the ui_notifications row.
      const id = Number(e.db.prepare("INSERT INTO ui_notifications (bot, text, link, created_at) VALUES ('Engineer', ?, ?, '2026-11-25T00:00:00.000Z')").run(o.notice.text ?? 'Fixed in the next push.', o.notice.link).lastInsertRowid);
      e.db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ at: '2026-11-25T00:00:00.000Z', bot: 'Engineer', op: 'say', as: 'say', id, kind: 'notice' }));
    }
    e.set(o.data ?? thread());
    const r = await e.run(5 * MIN);
    return { e, woke: r.woke };
  };
  assert.equal((await wokenAfter()).woke, true, 'unresolved, no reply, placeholder only');
  const resolved = await wokenAfter({ data: thread({ resolved: true }) });
  assert.deepEqual(resolved.e.sent.flatMap((p) => p.prs.flatMap((g) => g.events.map((x) => x.kind))), ['resolved_unfixed'], 'a resolved thread with no reply is the resolved_unfixed blocker, not a reopened comment');
  assert.equal((await wokenAfter({ data: thread({ reply: 'aribennett1' }) })).woke, false, 'a later reply by the ignored account');
  assert.equal((await wokenAfter({ say: { bot: 'Engineer', ref: C, text: 'fixed' } })).woke, false, 'an ab say naming it');
  assert.equal((await wokenAfter({ notice: { link: 'prc:rows-backend/2014:61' } })).woke, false, 'an ab say --ref prc:<repo>/<pr>:<comment>: the log row has only the notice id');
  assert.equal((await wokenAfter({ notice: { link: 'prc:rows-backend/2014:62' } })).woke, true, 'a say about another comment does not count');
  assert.equal((await wokenAfter({ notice: { link: 'prc:rows-backend/2014:61', text: `Handled.\n\n${NOTICE_TAIL}` } })).woke, true, 'a script notice does not count');
  assert.equal((await wokenAfter({ board: [placeholder({ kind: undefined, question: 'Post the reply?', superseded_by: undefined })] })).woke, false, 'an open Home question');
  assert.equal((await wokenAfter({ sentAt: '2026-11-26T09:30:00.000Z' })).woke, false, 'sent within the hour');
  const re = await wokenAfter({ board: [placeholder({ superseded_by: 'x' })] });
  assert.equal(re.woke, true);
  assert.ok(re.e.sent[0].text.includes(`card ${ID}-2 (re-raise this id)`), re.e.sent[0].text);
  const cards = JSON.parse((re.e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions;
  assert.ok(cards.some((d: Json) => d.id === `${ID}-2`));
});

test('a Bugbot finding repeated on the same file and unchanged line links to the first card instead of opening a new one; a changed (outdated) line gets its own card (card eggbot-bots-bugbot-repeat)', async () => {
  const P = 'app/Http/Resources/PositionsAndPay/PayOptionsResource.php';
  const bug = (n: number, createdAt: string) => ({ ...comment(n, 'cursor', 'Security Review Finding: hourly payer shown in pay options'), createdAt });
  const e = setup(withThreads([]));
  await e.run(0);
  const cards = () => (JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json)?.json ?? '{"decisions":[]}').decisions ?? []).map((d: Json) => d.id).sort();
  const first = thread({ comments: [bug(101, '2026-11-26T10:04:00Z')], path: P, line: 109 });
  e.set(withThreads([first]));
  await e.run(5 * MIN);
  assert.deepEqual(cards(), ['engineer-prc-2014-101'], 'the first report gets its card');
  e.set(withThreads([first, thread({ comments: [bug(102, '2026-11-26T10:30:00Z')], path: P, line: 109 })]));
  await e.run(40 * MIN);
  assert.deepEqual(cards(), ['engineer-prc-2014-101'], 'the repeat opens no new card');
  const items = e.sent.flatMap((p) => ((p as Json).items ?? []) as Json[]);
  const ref = String(items.find((i) => i.key === 'prc:rows-backend/2014:102')?.ref);
  assert.match(ref, /repeats the finding on card engineer-prc-2014-101 \(same file and line, unchanged\): do not open a new card/, JSON.stringify(items));
  assert.equal(JSON.parse((e.db.prepare("SELECT detail FROM pr_watch_seen WHERE ext_id LIKE '%r102'").get() as Json).detail).repeat_of, 'engineer-prc-2014-101');
  // Its lines changed since: GitHub marks the first thread outdated, so a new report there is a new finding.
  e.set(withThreads([{ ...first, isOutdated: true }, thread({ comments: [bug(103, '2026-11-26T11:30:00Z')], path: P, line: 109 })]));
  await e.run(120 * MIN);
  assert.ok(cards().includes('engineer-prc-2014-103'), 'unchanged lines only: ' + JSON.stringify(cards()));
});
