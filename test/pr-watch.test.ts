import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { loadAttentionConfig } from '../src/config.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migratePrWatch, open } from '../src/db.ts';
import { BUGBOT_LOGINS } from '../src/pr-watch.ts';
import { ABSORB_MS, eventsOf, INSTRUCTION, makePrWatchSend, NOTICE_TAIL, runPrWatch, startPrWatchTimer, type PrWatchPayload } from '../src/pr-watch.ts';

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

test('the first pass marks the backlog as seen and wakes nobody; only later events wake Engineer', async () => {
  const e = setup(pr({ comments: [comment(1), comment(2, 'abucurows')], reviews: [{ author: { login: 'abucurows' }, state: 'CHANGES_REQUESTED', body: 'Please fix', url: `${URL}#pullrequestreview-9` }], checks: [check('Tests', 'FAILURE')] }));
  const first = await e.run(0);
  assert.deepEqual([first.found, first.pending, first.woke], [0, 0, false]);
  assert.equal(e.sent.length, 0);
  assert.equal((e.db.prepare('SELECT count(*) AS n FROM pr_watch_seen').get() as Json).n, 4);
  await e.run(10 * MIN);
  assert.equal(e.sent.length, 0, 'same backlog, still quiet');

  e.set(pr({ comments: [comment(1), comment(2, 'abucurows'), comment(3, 'cursor', 'Unhandled null')], reviews: [{ author: { login: 'abucurows' }, state: 'CHANGES_REQUESTED', body: 'Please fix', url: `${URL}#pullrequestreview-9` }], checks: [check('Tests', 'FAILURE')] }));
  const r = await e.run(20 * MIN);
  assert.equal(r.woke, true);
  assert.equal(e.sent.length, 1);
  const p = e.sent[0];
  assert.equal(p.event, 'pr.watch');
  assert.equal(p.to_bot, 'Engineer');
  assert.deepEqual(p.prs, [{ pr: 'rows-backend#2014', number: 2014, draft: false, link: URL, more: 0, events: [{ author: 'cursor', kind: 'review_comment', url: `${URL}#discussion_r3`, snippet: 'Unhandled null', path: null, line: null, outdated: false }] }]);
  assert.ok(p.instruction.endsWith(NOTICE_TAIL));
  assert.ok(INSTRUCTION.endsWith('(This action was performed via scheduled script, not a bot.)'));
  await e.run(40 * MIN);
  assert.equal(e.sent.length, 1, 'an event is sent once, ever');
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
  const evs = e.sent[0].prs[0].events;
  assert.deepEqual(evs.map((x) => `${x.kind}:${x.author}`).sort(), [
    'failed_check:ci', 'failed_check:ci', 'failed_check:ci', 'review:abucurows', 'review:cursor', 'review_comment:abucurows', 'review_comment:unknown',
  ]);
  assert.deepEqual(evs.filter((x) => x.kind === 'failed_check').map((x) => x.snippet).sort(), ['boot: timed_out', 'legacy: error', 'unit: failure']);
  assert.equal(evs.find((x) => x.snippet === 'APPROVED')?.author, 'abucurows');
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
  assert.deepEqual([w[0].task_id, w[0].bot, w[0].reason, w[0].send_ok, w[0].outcome], ['pr-watch', 'engineer', 'pr_watch', 1, 'nothing']);
  assert.equal(w[1].done_at, null);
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

test('nothing is read or sent from Friday 1 PM to Saturday 9 PM ET; the events go out in one wake after', async () => {
  const e = setup();
  const fri = Date.parse('2026-11-27T17:30:00.000Z') - T0; // Friday 12:30 PM ET
  await e.run(fri);
  e.set(pr({ comments: [comment(1)] }));
  const during = await e.run(Date.parse('2026-11-28T15:00:00.000Z') - T0); // Saturday 10 AM ET
  assert.equal(during.skipped, 'shabbos');
  assert.equal(e.reads(), 1);
  assert.equal(e.sent.length, 0);
  await e.run(Date.parse('2026-11-29T02:30:00.000Z') - T0); // Saturday 9:30 PM ET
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

test('an unresolved, unanswered Bugbot thread present on the first pass is sent once and never again', async () => {
  const e = setup(withThreads([thread({ comments: [comment(1)] }), thread({ comments: [comment(2, 'abucurows', 'human note')] })]));
  const first = await e.run(0);
  assert.deepEqual([first.found, first.woke], [1, true]);
  assert.equal(e.sent.length, 1);
  assert.deepEqual(e.sent[0].prs[0].events.map((x) => x.url), [`${URL}#discussion_r1`], 'the human comment stays seeded');
  assert.deepEqual(seededAt(e.db), ['sent/y', 'seeded/y']);
  await e.run(40 * MIN);
  await e.run(80 * MIN);
  assert.equal(e.sent.length, 1);
});

test('a seeded Bugbot row whose thread is still unresolved and unanswered goes back to pending once; answered or resolved ones stay seeded', async () => {
  const e = setup(withThreads([thread({ comments: [comment(1)] }), thread({ comments: [comment(2), comment(3, 'abucurows', 'fixed')] }), thread({ comments: [comment(4)], resolved: true })]));
  // Old behaviour: everything marked sent on the first pass.
  e.db.exec("INSERT INTO pr_watch_meta (key, value) VALUES ('seeded', '2026-11-26T09:00:00.000Z')");
  e.db.prepare('INSERT INTO pr_watch_prs (pr, seeded_at) VALUES (?, ?)').run('rows-backend#2014', '2026-11-26T09:00:00.000Z');
  for (const n of [1, 2, 3, 4]) e.db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery) VALUES ('rows-backend#2014', 'review_comment', ?, 'x', ?, 's', '2026-11-26T09:00:00.000Z', '2026-11-26T09:00:00.000Z', 'seeded')").run(`${URL}#discussion_r${n}`, `${URL}#discussion_r${n}`);
  const r = await e.run(0);
  assert.deepEqual([r.resent, r.woke], [1, true]);
  assert.deepEqual(e.sent[0].prs[0].events.map((x) => x.url), [`${URL}#discussion_r1`]);
  assert.deepEqual(seededAt(e.db), ['sent/y', 'seeded/y', 'seeded/y', 'seeded/y']);
  await e.run(60 * MIN);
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
