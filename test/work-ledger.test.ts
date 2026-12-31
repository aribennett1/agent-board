import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { decideWork, ESCALATION_KIND, getWork, LEASE_MS, MAX_DISPATCHES, openWork, REDISPATCH_BACKOFF_MS, unownedWork, type ExecFacts, type PrWorkDeps } from '../src/work-ledger.ts';
import { writeCard } from '../src/card-write.ts';
import { checksRunning, classifyFailure, failureFingerprint, _resetCiPatterns } from '../src/ci-checks.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-07T15:00:00.000Z'); // Monday 10 AM ET
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const url = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;
const run = (name: string, conclusion: string | null, id = 111) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${id}/job/9` });
const gate = { __typename: 'StatusContext', context: 'review-gate', state: 'PENDING', targetUrl: null };

const dir = mkdtempSync(join(tmpdir(), 'work-ledger-'));
const patterns = join(dir, 'ci-patterns.json');
// The Docker Hub pull pattern is a copy of the one in eric-skills hooks/bin/ci-patterns.json (Eric, Dec 16 2026, card eggbot-bots-dockerhub-pull-infra).
const DOCKER_PULL = 'Error response from daemon: (authentication required|toomanyrequests|error from registry: .*(failed to authorize|toomanyrequests|429 Too Many Requests))';
writeFileSync(patterns, JSON.stringify({ platform: ['The runner (was lost|has received|lost communication)', 'no space left on device', DOCKER_PULL], real: ['Failed asserting'], categories: { pint: ['Pint\\s+failed'] } }));
process.env.AB_CI_PATTERNS = patterns;
_resetCiPatterns();

function prData(n: number, o: Json = {}): Json {
  return {
    url: url(n), number: n, headRefOid: o.sha ?? 'aaaaaaa1', isDraft: !!o.draft, title: `PR ${n}`, author: { login: o.author ?? 'aribennett1' },
    mergeable: o.mergeable ?? 'MERGEABLE', baseRefName: o.base ?? 'dev', headRefName: `ericb/pr-${n}`, updatedAt: new Date(T0).toISOString(),
    baseRef: { compare: o.mergeable === 'CONFLICTING' ? null : { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: o.threads ?? [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [] } } } }] },
  };
}

function setup(prs: { number: number; takeover?: boolean }[], data: Record<number, Json>, work: PrWorkDeps = {}) {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const grok: Json[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  const deps = { listPrs: async () => prs.map((p) => ({ repo: 'rows-backend', ...p })), prData: (_r: string, n: number) => data[n] ?? null, work: { grokSend: async (p: Json) => (grok.push(p), true), ...work } };
  return { db, sent, grok, data, prs, run: (ms: number) => runPrWatch(db, at(ms), send, deps) };
}
const board = (db: ReturnType<typeof open>): Json[] => { const r = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json | undefined; return r ? JSON.parse(r.json).decisions ?? [] : []; };
const keysOf = (p: Json | undefined) => ((p?.items ?? p?.wake?.items ?? []) as Json[]).map((i) => i.key);

test('rows-backend#1820 regression: a failed test next to the review-gate status (PENDING until approvals) wakes Engineer and is owned', async () => {
  // Dec 10 2026: "test" failed at 2966aca at 5:15 PM ET; review-gate stayed PENDING, so checksRunning() said CI was still running and the new
  // failure was held forever. Eric found it himself at 10:16 PM ET.
  assert.equal(checksRunning(prData(1820, { checks: [run('test', 'FAILURE'), gate] })), false, 'a human gate is not CI');
  const data = { 1820: prData(1820, { author: 'zachflower', checks: [run('test', null), gate] }) };
  const e = setup([{ number: 1820, takeover: true }], data);
  await e.run(0); // seeding pass: test running
  data[1820] = prData(1820, { author: 'zachflower', checks: [run('test', 'FAILURE'), gate] });
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1, 'Engineer woken once');
  assert.ok(keysOf(e.sent[0]).includes('chk:rows-backend/1820:test'), JSON.stringify(keysOf(e.sent[0])));
  const w = getWork(e.db, 'ci:rows-backend/1820:test')!;
  assert.equal(w.owner, 'Engineer');
  assert.deepEqual(unownedWork(e.db, at(5 * MIN)), [], 'the invariant holds: nothing unowned');
});

test('the ledger dispatches a failed check that the watch path dropped (no pending row, no wake target)', async () => {
  const data = { 30: prData(30, { checks: [run('test', 'FAILURE')] }) };
  const e = setup([{ number: 30 }], data);
  await e.run(0); // seeding pass: observed, nothing sent
  assert.equal(e.sent.length, 0);
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1, 'the seeded failure still has no owner, so the ledger hands it to Engineer');
  assert.equal(e.sent[0].event as string, 'work.dispatch');
  assert.equal(getWork(e.db, 'ci:rows-backend/30:test')!.state, 'assigned');
});

test('no wake storm: a backlog of unowned failures on several PRs goes out one ledger wake per owner per cooldown, each PR’s items together', async () => {
  const data = { 50: prData(50, { checks: [run('test', 'FAILURE'), run('lint', 'FAILURE', 112)] }), 51: prData(51, { checks: [run('test', 'FAILURE')] }), 52: prData(52, { checks: [run('test', 'FAILURE')] }) };
  const e = setup([{ number: 50 }, { number: 51 }, { number: 52 }], data, { lastCall: () => null });
  await e.run(0); // seeding pass: the backlog is observed, nothing sent
  await e.run(5 * MIN);
  const ledger = () => e.sent.filter((p) => p.event as string === 'work.dispatch');
  assert.equal(ledger().length, 1, 'one wake, not three');
  // Dec 15 2026: one wake per cooldown window now carries the owner's due items across all PRs, oldest first.
  assert.deepEqual(keysOf(ledger()[0]).sort(), ['chk:rows-backend/50:lint', 'chk:rows-backend/50:test', 'chk:rows-backend/51:test', 'chk:rows-backend/52:test']);
  assert.equal(getWork(e.db, 'ci:rows-backend/51:test')!.state, 'assigned');
  await e.run(10 * MIN);
  await e.run(16 * MIN);
  await e.run(27 * MIN);
  assert.equal(ledger().length, 1, 'still one wake: the whole backlog went out together');
  assert.deepEqual(unownedWork(e.db, at(27 * MIN)), []);
});

test('a bot saying it handled a check is not resolution: the check still failing is redispatched after lease + backoff, then resolved from GitHub', async () => {
  const data = { 31: prData(31) };
  const lastCall = { v: null as string | null };
  const e = setup([{ number: 31 }], data, { lastCall: () => lastCall.v });
  await e.run(0);
  data[31] = prData(31, { checks: [run('test', 'FAILURE')] });
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1);
  // Engineer "acted" (its wake target is closed by a board write) but pushed nothing; it ran and went quiet.
  e.db.prepare("UPDATE wake_targets SET state = 'acted'").run();
  lastCall.v = at(10 * MIN).toISOString();
  await e.run(5 * MIN + LEASE_MS - MIN);
  assert.equal(e.sent.length, 1, 'still inside the lease');
  await e.run(5 * MIN + LEASE_MS + REDISPATCH_BACKOFF_MS[0] + MIN);
  assert.equal(e.sent.length, 2, 'redispatched once');
  const w = getWork(e.db, 'ci:rows-backend/31:test')!;
  assert.equal(w.attempts, 2);
  data[31] = prData(31, { sha: 'bbbbbbb2', checks: [run('test', 'SUCCESS')] });
  await e.run(5 * MIN + LEASE_MS + REDISPATCH_BACKOFF_MS[0] + 10 * MIN);
  const done = getWork(e.db, 'ci:rows-backend/31:test')!;
  assert.equal(done.state, 'resolved');
  assert.match(done.evidence!, /^github: "test" passed at bbbbbbb/);
});

test('a busy owner is never woken about an unchanged item; a running check is waited on silently', () => {
  const base: ExecFacts = { now: T0, activeTarget: false, dispatchedAt: T0 - 2 * LEASE_MS, leaseUntil: T0 - LEASE_MS, lastCall: new Date(T0 - 2 * MIN).toISOString(), claudeRunning: false, waitingOn: null, cardOpen: false, attempts: 1, nextTryAt: T0 - MIN };
  assert.deepEqual([decideWork(base).action, decideWork(base).state], ['none', 'working']);
  assert.equal(decideWork({ ...base, lastCall: null }).state, 'failed_to_start');
  assert.equal(decideWork({ ...base, lastCall: null }).action, 'dispatch');
  assert.equal(decideWork({ ...base, lastCall: new Date(T0 - LEASE_MS).toISOString() }).state, 'finished_unhandled');
  assert.equal(decideWork({ ...base, waitingOn: 'ci_running', lastCall: null }).action, 'none');
  assert.equal(decideWork({ ...base, claudeRunning: true, lastCall: null }).state, 'working');
  assert.equal(decideWork({ ...base, cardOpen: true }).state, 'blocked');
  assert.equal(decideWork({ ...base, lastCall: null, attempts: MAX_DISPATCHES }).action, 'escalate');
  assert.equal(decideWork({ ...base, lastCall: null, nextTryAt: T0 + MIN }).waiting_on, 'retry_backoff');
});

test('dispatches exhausted: a conflict is told once, as an activity line and a Grok Bot wake, never a card on Eric\'s Home; a failed check on Eric\'s PR is never escalated, it keeps being followed up', async () => {
  const data = { 32: prData(32), 33: prData(33) };
  const e = setup([{ number: 32 }, { number: 33 }], data, { lastCall: () => null });
  await e.run(0);
  data[32] = prData(32, { mergeable: 'CONFLICTING' });
  data[33] = prData(33, { checks: [run('test', 'FAILURE')] });
  let t = 5 * MIN;
  await e.run(t);
  for (let i = 0; i < 12; i++) { e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); t += 60 * MIN; await e.run(t); }
  assert.deepEqual(board(e.db).filter((d) => String(d.id).startsWith('grok-work-escalation-')), [], 'no card on Eric\'s Home');
  const lines = e.db.prepare("SELECT text, json_extract(data, '$.key') AS k FROM activity_log WHERE kind = ?").all(ESCALATION_KIND) as Json[];
  assert.ok(lines.every((l) => /^grok-work-escalation-engineer-/.test(l.k) && /^Engineer could not clear \d PR blockers? after 3 tries/.test(l.text)), JSON.stringify(lines));
  assert.equal(lines.filter((l) => l.text.includes('rows-backend#32 ')).length, 1, 'the conflict on rows-backend#32 is told exactly once');
  assert.equal(lines.filter((l) => l.text.includes('rows-backend#33 ')).length, 0, 'the failed check on rows-backend#33 is not escalated (DE-72 follow-up)');
  assert.equal(e.grok.length, lines.length, 'one wake to Grok Bot per line');
  assert.ok(e.grok.every((p) => p.event === 'work.escalation'));
  const told = e.grok.length;
  const checkWakes = () => e.sent.filter((p) => keysOf(p).includes('chk:rows-backend/33:test')).length;
  const conflictWakes = () => e.sent.filter((p) => keysOf(p).some((k: string) => k.includes('rows-backend/32:conflict'))).length;
  const [c0, k0] = [conflictWakes(), checkWakes()];
  for (let i = 0; i < 10; i++) { e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); t += 60 * MIN; await e.run(t); }
  assert.equal(conflictWakes(), c0, 'nothing more is dispatched for the escalated conflict');
  assert.equal(e.grok.length, told, 'Grok Bot is not told again while the conflict stays escalated');
  assert.equal(getWork(e.db, 'conflict:rows-backend/32')!.state, 'escalated');
  assert.ok(checkWakes() > k0, 'the failed check is still handed to Engineer');
  assert.ok(checkWakes() - k0 <= 3, 'with backoff, not every pass');
  assert.notEqual(getWork(e.db, 'ci:rows-backend/33:test')!.state, 'escalated');
});

test('an infra failure on Eric\'s own PR is rerun by the script, never woken to Engineer; failing again on 2 PRs is one activity line and one wake to Grok Bot, no card', async () => {
  const reruns: string[] = [];
  const grok: Json[] = [];
  const data: Record<number, Json> = { 40: prData(40), 41: prData(41) };
  const e = setup([{ number: 40 }, { number: 41 }], data, { failureLog: async () => 'Error: The runner has received a shutdown signal.', rerun: async (a) => (reruns.push(a.pr), true), grokSend: async (p) => (grok.push(p), true) });
  await e.run(0);
  data[40] = prData(40, { checks: [run('test', 'FAILURE', 1)] });
  data[41] = prData(41, { checks: [run('test', 'FAILURE', 2)] });
  await e.run(5 * MIN);
  assert.deepEqual(reruns.sort(), ['rows-backend#40', 'rows-backend#41']);
  assert.equal(e.sent.length, 0, 'Engineer is not woken for infra');
  data[40] = prData(40, { checks: [run('test', null, 3)] });
  data[41] = prData(41, { checks: [run('test', null, 4)] });
  await e.run(10 * MIN);
  data[40] = prData(40, { checks: [run('test', 'FAILURE', 3)] });
  data[41] = prData(41, { checks: [run('test', 'FAILURE', 4)] });
  await e.run(20 * MIN);
  assert.equal(reruns.length, 2, 'one rerun per check per head');
  assert.equal(board(e.db).filter((d) => String(d.id).startsWith('grok-ci-infra-')).length, 0, 'no card on Eric\'s Home');
  const lines = e.db.prepare("SELECT text, data FROM activity_log WHERE kind = 'wake.ci_infra'").all() as Json[];
  assert.equal(lines.length, 1, 'one activity-log line');
  assert.match(lines[0].text, /2 PRs/);
  assert.equal(grok.length, 1, 'one wake to Grok Bot');
  assert.equal(grok[0].to_bot, 'Grok Bot');
  assert.equal(grok[0].event, 'ci.infra');
  assert.equal(e.sent.length, 0, 'Engineer is not woken');
  assert.ok(openWork(e.db, { kind: 'infra_check' }).every((w) => w.card_id?.startsWith('grok-ci-infra-')), 'items are marked escalated');

  // The same cause again within 2 hours (a third PR hits it): no second line, no second wake.
  e.prs.push({ number: 42 });
  data[42] = prData(42);
  await e.run(25 * MIN);
  data[42] = prData(42, { checks: [run('test', 'FAILURE', 5)] });
  await e.run(30 * MIN);
  data[42] = prData(42, { checks: [run('test', null, 6)] });
  await e.run(35 * MIN);
  data[42] = prData(42, { checks: [run('test', 'FAILURE', 6)] });
  await e.run(45 * MIN);
  const count = () => (e.db.prepare("SELECT count(*) AS n FROM activity_log WHERE kind = 'wake.ci_infra'").get() as Json).n;
  const w42 = getWork(e.db, 'ci:rows-backend/42:test');
  assert.equal(count(), 1, 'same cause within 2 hours: still one line');
  assert.equal(grok.length, 1, 'same cause within 2 hours: still one wake');
  assert.equal(board(e.db).filter((d) => String(d.id).startsWith('grok-ci-infra-')).length, 0);
});

// Dec 16 2026 3:27-3:53 PM ET: Flaky Test Check jobs on #1838, #2095, #2446 and #2103 failed in "Initialize containers" pulling postgres:15, before
// any step ran (job 153771226113), and each failed job woke Engineer (about 13 "platform, nothing to fix" notes).
const PULL_AUTH = 'Flaky Test Check (Run 1)\tInitialize containers\t2026-12-16T20:24:50.5069865Z Error response from daemon: authentication required - incorrect username or password\n'
  + 'Flaky Test Check (Run 1)\tInitialize containers\t2026-12-16T20:24:58.9554877Z ##[error]Docker pull failed with exit code 1\n';
const PULL_429 = 'Flaky Test Check (Run 2)\tInitialize containers\t2026-12-16T20:24:58.9460634Z Error response from daemon: error from registry: failed to resolve reference "docker.io/library/postgres:15": failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 429 Too Many Requests\n'
  + 'Flaky Test Check (Run 2)\tInitialize containers\t2026-12-16T20:24:58.9554877Z ##[error]Docker pull failed with exit code 1\n';

test('a Docker Hub registry auth error or 429 during container init is infra, one cause across matrix jobs; a real test failure next to it stays code', () => {
  const auth = classifyFailure({ conclusion: 'FAILURE', log: PULL_AUTH });
  const limited = classifyFailure({ conclusion: 'FAILURE', log: PULL_429 });
  assert.equal(auth.cls, 'infra');
  assert.equal(limited.cls, 'infra');
  assert.equal(failureFingerprint('Flaky Test Check (Run 1)', auth), failureFingerprint('Flaky Test Check (Run 9)', limited), 'one cause, whatever the job');
  assert.equal(classifyFailure({ conclusion: 'FAILURE', log: 'Failed asserting that 1 is 2.\n' + PULL_429 }).cls, 'code');
  const real = classifyFailure({ conclusion: 'FAILURE', log: 'Failed asserting that 1 is 2.' });
  assert.notEqual(failureFingerprint('test', real), failureFingerprint('lint', real), 'a code failure still keys on its check');
});

test('Docker Hub pull failures on 2 PRs in different matrix jobs: no Engineer wake, one activity line and one Grok Bot wake for the cause', async () => {
  const grok: Json[] = [];
  const logs: Record<string, string> = { '1': PULL_AUTH, '2': PULL_429, '3': PULL_429, '4': PULL_AUTH };
  const data: Record<number, Json> = { 60: prData(60), 61: prData(61) };
  const e = setup([{ number: 60 }, { number: 61 }], data, { failureLog: async (u) => logs[/runs\/(\d+)/.exec(u)?.[1] ?? ''] ?? null, rerun: async () => true, grokSend: async (p) => (grok.push(p), true) });
  await e.run(0);
  data[60] = prData(60, { checks: [run('Flaky Test Check (Run 1)', 'FAILURE', 1)] });
  data[61] = prData(61, { checks: [run('Flaky Test Check (Run 2)', 'FAILURE', 2)] });
  await e.run(5 * MIN);
  data[60] = prData(60, { checks: [run('Flaky Test Check (Run 1)', 'FAILURE', 3)] });
  data[61] = prData(61, { checks: [run('Flaky Test Check (Run 2)', 'FAILURE', 4)] });
  await e.run(20 * MIN);
  assert.equal(e.sent.length, 0, 'Engineer is not woken');
  assert.equal(board(e.db).filter((d) => String(d.id).startsWith('grok-ci-infra-')).length, 0, "no card on Eric's Home");
  assert.equal((e.db.prepare("SELECT count(*) AS n FROM activity_log WHERE kind = 'wake.ci_infra'").get() as Json).n, 1, 'one activity-log line');
  assert.equal(grok.filter((p) => p.event === 'ci.infra').length, 1, 'one wake to Grok Bot');
  assert.deepEqual([...grok.find((p) => p.event === 'ci.infra')!.prs].sort(), ['rows-backend#60', 'rows-backend#61']);
});

test('a real test failure in a Flaky Test Check job still wakes Engineer', async () => {
  const data: Record<number, Json> = { 62: prData(62) };
  const e = setup([{ number: 62 }], data, { failureLog: async () => 'Failed asserting that 1 is 2.', rerun: async () => { throw new Error('no rerun for a code failure'); } });
  await e.run(0);
  data[62] = prData(62, { checks: [run('Flaky Test Check (Run 3)', 'FAILURE', 7)] });
  await e.run(5 * MIN);
  assert.equal(e.sent.length, 1, 'Engineer woken');
  assert.equal(getWork(e.db, 'ci:rows-backend/62:Flaky Test Check (Run 3)')?.owner, 'Engineer');
});

test('an old open grok-ci-infra card is closed by the script', async () => {
  const e = setup([{ number: 50 }], { 50: prData(50) }, { grokSend: async () => true });
  writeCard(e.db, { id: 'grok-ci-infra-abcdefabcdef', raised_by: 'Grok Bot', priority: 'high', tier: 'quick', group: 'bots', title: 'CI infrastructure failure on 1 PR',
    context: 'The same CI failure hit this PR and it is the platform, not the code.', what_happens_after: 'Rerun: the board reruns the failed job once more.', question: 'How should this CI infrastructure failure be handled?', options: [{ id: 'retry', label: 'Rerun them once more' }, { id: 'handle', label: "I'll handle it" }] }, at(0));
  await e.run(0); // seeding pass
  await e.run(5 * MIN);
  const c = board(e.db).find((d) => d.id === 'grok-ci-infra-abcdefabcdef');
  assert.ok(c?.answer, 'closed');
  assert.equal(c?.answer.answered_by, 'script');
});

test('a code failure keeps its category; Pint is code, not infra', () => {
  assert.deepEqual(classifyFailure({ conclusion: 'FAILURE', log: 'Pint failed on 3 files' }).category, 'pint');
  assert.equal(classifyFailure({ conclusion: 'TIMED_OUT', log: '' }).cls, 'infra');
  assert.equal(classifyFailure({ conclusion: 'FAILURE', log: 'Failed asserting that 1 is 2. The runner has received a shutdown signal' }).cls, 'code');
});

test('a draft of Eric\'s is marked ready once checks are green and QA passed the head; otherwise its prerequisites are the wait', async () => {
  const ready: number[] = [];
  const qa: { sha: string; verdict: string | null }[] = [];
  const data = { 50: prData(50, { draft: true, checks: [run('test', 'SUCCESS')] }) };
  const e = setup([{ number: 50 }], data, { markReady: async (_r, n) => (ready.push(n), true), qaRecords: () => qa });
  await e.run(0);
  assert.deepEqual(ready, []);
  assert.equal(getWork(e.db, 'draft:rows-backend/50')!.waiting_on, 'prereq:qa_pass_at_head');
  qa.push({ sha: 'aaaaaaa', verdict: 'approve' });
  await e.run(5 * MIN);
  assert.deepEqual(ready, [50]);
  data[50] = prData(50, { checks: [run('test', 'SUCCESS')] });
  await e.run(10 * MIN);
  assert.equal(getWork(e.db, 'draft:rows-backend/50')!.state, 'resolved');
});

import { reconcileReviewWork } from '../src/work-ledger.ts';
import { closeStaleReadyCards } from '../src/ready-upkeep.ts';

test('review coverage: a missed request is assigned to QA, QA waits silently, a pass needs the ready card, drafts and cards are waits, a withdrawn request closes', async () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: Json[] = [];
  const send = async (p: Json) => (sent.push(p), true);
  const records: { sha: string; verdict: string | null }[] = [];
  const drafted = new Set<number>();
  const deps = { send, lastCall: () => null, qaRecords: () => records, drafted: () => drafted };
  const req = [{ number: 70, url: url(70), title: 'Teammate PR', sha: 'f'.repeat(40) }];
  const r1 = await reconcileReviewWork(db, 'rows-backend', req, at(0), deps);
  assert.deepEqual(r1.dispatched, ['review:rows-backend/70'], 'nothing covered it: QA is assigned, Eric is not told');
  assert.equal(sent[0].to_bot, 'QA');
  assert.match(sent[0].text, /review request, no QA review/);
  await reconcileReviewWork(db, 'rows-backend', req, at(20 * MIN), deps);
  assert.equal(sent.length, 1, 'QA holds it (wake target / lease): no second wake');
  records.push({ sha: 'fffffff', verdict: 'approve' });
  db.prepare("UPDATE wake_targets SET state = 'acted'").run();
  // QA passed the head: the board puts the ready card to Eric itself; QA is not asked again.
  await reconcileReviewWork(db, 'rows-backend', req, at(LEASE_MS + REDISPATCH_BACKOFF_MS[0] + MIN), deps);
  assert.equal(sent.length, 1);
  const w = getWork(db, 'review:rows-backend/70')!;
  assert.deepEqual([w.state, w.card_id], ['blocked', 'qa-pr-70-ready-fffffff']);
  assert.equal((JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions as Json[]).filter((d) => d.id === 'qa-pr-70-ready-fffffff').length, 1);
  await reconcileReviewWork(db, 'rows-backend', req, at(4 * 60 * MIN), deps);
  assert.equal(sent.length, 1);
  await reconcileReviewWork(db, 'rows-backend', [], at(5 * 60 * MIN), deps);
  assert.equal(getWork(db, 'review:rows-backend/70')!.state, 'resolved');
  assert.equal(getWork(db, 'review:rows-backend/70')!.evidence, 'github: review request satisfied or withdrawn');
});

test('ready card waits for every ready condition at the head, leads with the lookover line, and closes when the head moves', async () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const head = 'a'.repeat(40);
  const facts: Json = { headRefOid: head, isDraft: false, mergeable: 'MERGEABLE', reviewThreads: { nodes: [{ isResolved: false }] }, reviews: { nodes: [] }, comments: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } };
  const deps = { send: async () => true, lastCall: () => null, qaRecords: () => [{ sha: 'aaaaaaa', verdict: 'approve' }], prFacts: async () => facts };
  const req = [{ number: 71, url: url(71), title: 'Teammate PR', sha: head }];
  const cards = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions as Json[];
  await reconcileReviewWork(db, 'rows-backend', req, at(0), deps);
  assert.equal(cards().length, 0);
  assert.equal(getWork(db, 'review:rows-backend/71')!.waiting_on, 'ready_conditions: open_threads');
  facts.reviewThreads.nodes = [];
  await reconcileReviewWork(db, 'rows-backend', req, at(MIN), deps);
  assert.deepEqual(cards().map((d) => d.id), ['qa-pr-71-ready-aaaaaaa']);
  assert.match(cards()[0].context, /^I would approve, you're just waiting for your manual lookover\n/);
  assert.deepEqual(closeStaleReadyCards(db, 'ROWSHR/rows-backend', 71, head, new Date(at(2 * MIN))), []);
  assert.deepEqual(closeStaleReadyCards(db, 'ROWSHR/rows-backend', 71, 'b'.repeat(40), new Date(at(2 * MIN))), ['qa-pr-71-ready-aaaaaaa']);
});

test('review coverage: QA findings drafted for Eric and an author addressing them are waits, not dispatches', async () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: Json[] = [];
  const req = [{ number: 71, url: url(71), title: 'T', sha: 'e'.repeat(40) }];
  await reconcileReviewWork(db, 'rows-backend', req, at(0), { send: async (p) => (sent.push(p), true), lastCall: () => null, qaRecords: () => [], drafted: () => new Set([71]) });
  assert.equal(getWork(db, 'review:rows-backend/71')!.waiting_on, 'eric_approve_comments');
  await reconcileReviewWork(db, 'rows-backend', req, at(MIN), { send: async (p) => (sent.push(p), true), lastCall: () => null, qaRecords: () => [{ sha: 'eeeeeee', verdict: 'request_changes' }], drafted: () => new Set() });
  assert.equal(getWork(db, 'review:rows-backend/71')!.waiting_on, 'author_addressing');
  assert.equal(sent.length, 0);
});

test('review coverage: a QA handoff at the head (a re-review with no qa-record) means no dispatch and no "failed to start" escalation; a new push dispatches again (card eggbot-bots-qa-dispatch)', async () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: Json[] = [];
  const deps = { send: async (p: Json) => (sent.push(p), true), lastCall: () => null, qaRecords: () => [], drafted: () => new Set<number>(), grokSend: async (p: Json) => (sent.push(p), true) };
  db.prepare('INSERT INTO handoff_notes (item, bot, note, head_sha, at) VALUES (?, ?, ?, ?, ?)').run('rows-backend#72', 'QA', 'Re-reviewed c30680d: nothing new.', 'c'.repeat(40), at(0).toISOString());
  const req = [{ number: 72, url: url(72), title: 'T', sha: 'c'.repeat(40) }];
  for (let i = 0; i < 8; i++) await reconcileReviewWork(db, 'rows-backend', req, at(i * 60 * MIN), deps);
  assert.equal(sent.length, 0, 'QA already reviewed this head: nothing sent, nobody escalated');
  const w = getWork(db, 'review:rows-backend/72')!;
  assert.equal(w.state, 'waiting');
  assert.match(w.waiting_on!, /^qa_verdict_missing: QA handed off at ccccccc without a PASS\/FAIL verdict; QA needs to run ab qa-record --pass\|--fail \(rechecked on every review-push-watch pass\)$/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE kind = 'wake.work_escalation'").get() as Json).n, 0);
  const r = await reconcileReviewWork(db, 'rows-backend', [{ ...req[0], sha: 'd'.repeat(40) }], at(9 * 60 * MIN), deps);
  assert.deepEqual(r.dispatched, ['review:rows-backend/72'], 'a new push gets a new review request');
});

test("the owner's own open card on the PR at its head puts the item to Eric: no dispatch, and an escalated item moves to that card", async () => {
  // A taken-over PR: a failed check on Eric's own PR is never escalated (DE-72 follow-up, test/ci-followup.test.ts), one on a teammate's still is.
  const data = { 62: prData(62, { sha: 'bbbbbbb2', author: 'zachflower', checks: [run('test', 'FAILURE')] }) };
  const e = setup([{ number: 62, takeover: true }], data, { lastCall: () => null });
  data[62] = prData(62, { sha: 'bbbbbbb2', author: 'zachflower' });
  await e.run(0);
  data[62] = prData(62, { sha: 'bbbbbbb2', author: 'zachflower', checks: [run('test', 'FAILURE')] });
  let t = 5 * MIN;
  await e.run(t);
  for (let i = 0; i < 12; i++) { e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); t += 60 * MIN; await e.run(t); }
  const id = 'ci:rows-backend/62:test';
  assert.equal(getWork(e.db, id)!.state, 'escalated');
  const mk = (cid: string, sha: string) => writeCard(e.db, { id: cid, raised_by: 'Engineer', priority: 'high', tier: 'quick', title: 'Pay codes lose groups', group: '#62', card_ref: url(62), sha, context: 'Pay codes lose five earning groups after this change, and the failing test shows it clearly.', question: 'Should the pay code groups mapping keep the five earning groups?', what_happens_after: 'Engineer keeps the change as it is.', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }, at(t));
  const r0 = mk('engineer-pr-62-old', 'ccccccc3');
  assert.ok(r0.ok, JSON.stringify(r0));
  t += 60 * MIN; await e.run(t);
  assert.equal(getWork(e.db, id)!.state, 'escalated', 'a card at another head does not count');
  assert.ok(mk('engineer-pr-62-now', 'bbbbbbb2').ok);
  const sent = e.sent.length;
  t += 60 * MIN; await e.run(t);
  const w = getWork(e.db, id)!;
  assert.deepEqual([w.state, w.waiting_on, w.card_id], ['blocked', 'eric_card', 'engineer-pr-62-now']);
  t += 120 * MIN; await e.run(t);
  assert.equal(e.sent.length, sent, 'no wake while the card is open');
  assert.equal(getWork(e.db, id)!.waiting_on, 'eric_card');
});

test('CONFLICTING on a head that already contains its base tip is no conflict: no item, no wake (#2014 at 8c3206b)', async () => {
  const data = { 50: prData(50) };
  const e = setup([{ number: 50 }], data, { jobs: { start: () => null, result: () => 'lost' } });
  await e.run(0);
  data[50] = { ...prData(50, { mergeable: 'CONFLICTING' }), baseRef: { compare: { behindBy: 0 } } };
  await e.run(5 * MIN);
  assert.equal(getWork(e.db, 'conflict:rows-backend/50') ?? null, null);
  assert.equal(e.sent.length, 0);
});

test('UNKNOWN is no change for a real conflict: the item neither resolves nor re-opens and re-dispatches on the next CONFLICTING', async () => {
  const pr = (mergeable: string) => ({ ...prData(51, { mergeable }), baseRefOid: 'b'.repeat(40), baseRef: { compare: { behindBy: 2 } } });
  const data: Record<number, Json> = { 51: prData(51) };
  const e = setup([{ number: 51 }], data, { jobs: { start: () => null, result: () => 'lost' }, lastCall: () => null });
  await e.run(0);
  data[51] = pr('CONFLICTING');
  await e.run(5 * MIN);
  assert.notEqual(getWork(e.db, 'conflict:rows-backend/51')?.state, 'resolved');
  assert.ok(e.sent.some((p) => JSON.stringify(p).includes('merge conflicts with dev (tip bbbbbbb) at head aaaaaaa')), 'names the real base tip, not the head');
  data[51] = pr('UNKNOWN');
  await e.run(7 * MIN);
  assert.notEqual(getWork(e.db, 'conflict:rows-backend/51')?.state, 'resolved');
  data[51] = pr('CONFLICTING');
  await e.run(9 * MIN);
  const reasons = (e.db.prepare("SELECT reason FROM work_transitions WHERE item_id = 'conflict:rows-backend/51'").all() as { reason: string }[]).map((r) => r.reason);
  assert.ok(!reasons.includes('reopened') && !reasons.includes('verified'), reasons.join(','));
});

test('an escalation card still open on Eric\'s Home from before is closed by the script; its items stay escalated (no fresh budget)', async () => {
  // A taken-over PR: a failed check on Eric's own PR is never escalated (DE-72 follow-up), one on a teammate's still is.
  const data = { 70: prData(70, { author: 'zachflower' }) };
  const e = setup([{ number: 70, takeover: true }], data, { lastCall: () => null });
  await e.run(0);
  data[70] = prData(70, { author: 'zachflower', checks: [run('test', 'FAILURE')] });
  let t = 5 * MIN;
  await e.run(t);
  for (let i = 0; i < 12; i++) { e.db.prepare("UPDATE wake_targets SET state = 'gave-up'").run(); t += 60 * MIN; await e.run(t); }
  const id = 'ci:rows-backend/70:test';
  const marker = getWork(e.db, id)!.card_id!;
  assert.match(marker, /^grok-work-escalation-engineer-/);
  // An old-style card under that id, still open on Home.
  const doc = JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json);
  doc.decisions.push({ id: marker, raised_by: 'Grok Bot', title: 'Engineer could not clear 1 PR blocker', group: 'bots', question: 'How should this blocker be handled?', options: [{ id: 'retry', label: 'Hand them to Engineer again' }, { id: 'handle', label: "I'll handle it" }] });
  e.db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(doc));
  const n = e.sent.length;
  t += 5 * MIN; await e.run(t);
  const card = board(e.db).find((d) => d.id === marker)!;
  assert.equal(card.answer?.answered_by, 'script', 'closed by the script');
  assert.equal(getWork(e.db, id)!.state, 'escalated');
  assert.equal(e.sent.length, n, 'not handed to Engineer again');
});

// Eric, Dec 17 2026 2:18 PM ET, card eggbot-bots-test-wake-isolation: "Yes, isolate tests and drop non-feed infra events".
const setFeed = (db: ReturnType<typeof open>, prs: number[], lastOk: string | null = new Date(T0).toISOString()) =>
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(
    JSON.stringify({ mine: prs.map((n) => ({ repo: 'rows-backend', number: n })), others: [], github: { ok: !!lastOk, last_ok: lastOk } }), new Date(T0).toISOString());
async function infraOn(feed: number[] | null, lastOk?: string | null) {
  const grok: Json[] = [];
  const logs: Record<string, string> = { '1': PULL_AUTH, '2': PULL_429, '3': PULL_429, '4': PULL_AUTH };
  const data: Record<number, Json> = { 60: prData(60), 61: prData(61) };
  const e = setup([{ number: 60 }, { number: 61 }], data, { failureLog: async (u) => logs[/runs\/(\d+)/.exec(u)?.[1] ?? ''] ?? null, rerun: async () => true, grokSend: async (p) => (grok.push(p), true) });
  if (feed) setFeed(e.db, feed, lastOk);
  await e.run(0);
  data[60] = prData(60, { checks: [run('Flaky Test Check (Run 1)', 'FAILURE', 1)] });
  data[61] = prData(61, { checks: [run('Flaky Test Check (Run 2)', 'FAILURE', 2)] });
  await e.run(5 * MIN);
  data[60] = prData(60, { checks: [run('Flaky Test Check (Run 1)', 'FAILURE', 3)] });
  data[61] = prData(61, { checks: [run('Flaky Test Check (Run 2)', 'FAILURE', 4)] });
  await e.run(20 * MIN);
  const wakes = grok.filter((p) => p.event === 'ci.infra');
  const lines = (e.db.prepare("SELECT count(*) AS n FROM activity_log WHERE kind = 'wake.ci_infra'").get() as Json).n;
  return { wakes, lines, text: (e.db.prepare("SELECT group_concat(text, ' | ') AS t FROM activity_log WHERE kind = 'wake.ci_infra'").get() as Json).t ?? '' };
}

test('ci.infra for a PR not in the board feed (merged or fixture, like rows-backend#61): no Grok Bot wake, no activity line', async () => {
  const r = await infraOn([2446]);
  assert.equal(r.wakes.length, 0);
  assert.equal(r.lines, 0);
});

test('ci.infra keeps the PRs in the feed and drops the rest of the same cause', async () => {
  const r = await infraOn([60]);
  assert.equal(r.lines, 1);
  assert.equal(r.wakes.length, 1);
  assert.deepEqual(r.wakes[0].prs, ['rows-backend#60']);
  assert.doesNotMatch(r.text, /rows-backend#61/);
});

test('ci.infra is not dropped before the feed has loaded (no feed row, or GitHub never answered)', async () => {
  for (const r of [await infraOn(null), await infraOn([2446], null)]) {
    assert.equal(r.wakes.length, 1);
    assert.deepEqual([...r.wakes[0].prs].sort(), ['rows-backend#60', 'rows-backend#61']);
  }
});

// Eric, Dec 21 2026: no duplicate QA dispatch after a push-watch wake, and no QA dispatch for a merge-only head whose own diff is unchanged.
const reviewDb = () => { const db = open(':memory:'); db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] })); return db; };
const logWake = (db: ReturnType<typeof open>, at: string, refs: string[], ok = 1) =>
  db.prepare('INSERT INTO bot_wake_log (task, bot, at, ok, refs, kind) VALUES (?, ?, ?, ?, ?, ?)').run('review-push-watch', 'qa', at, ok, JSON.stringify(refs), 'act');
const cardsOf = (db: ReturnType<typeof open>) => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions as Json[];

test('review coverage: a review-push-watch wake for the new head counts as a dispatch, even when QA already acted on the PR wake target before', async () => {
  const db = reviewDb();
  const sent: Json[] = [];
  const deps = { send: async (p: Json) => (sent.push(p), true), lastCall: () => at(6 * MIN).toISOString(), qaRecords: () => [], drafted: () => new Set<number>() };
  const url73 = 'https://github.com/ROWSHR/rows-backend/pull/73';
  await reconcileReviewWork(db, 'rows-backend', [{ number: 73, url: url73, title: 'T', sha: 'a'.repeat(40) }], at(0), { ...deps, lastCall: () => null });
  assert.equal(sent.length, 1, 'first head: nothing woke QA');
  // QA acted on that wake: the target is acted, and a later push-watch wake leaves its old woken_at alone.
  db.prepare("UPDATE wake_targets SET state = 'acted' WHERE item_key = 'pr:rows-backend/73'").run();
  const head = 'b'.repeat(40);
  logWake(db, at(5 * MIN).toISOString(), ['#2511@4ca20f8', '#73@bbbbbbb']);
  await reconcileReviewWork(db, 'rows-backend', [{ number: 73, url: url73, title: 'T', sha: head }], at(5 * MIN + 5000), deps);
  assert.equal(sent.length, 1, 'push-watch woke QA for this head seconds ago: no second dispatch');
  // QA ran on the push-watch wake but recorded nothing: after the lease the ledger may hand it over again, as for any unhandled dispatch.
  await reconcileReviewWork(db, 'rows-backend', [{ number: 73, url: url73, title: 'T', sha: head }], at(5 * MIN + LEASE_MS + REDISPATCH_BACKOFF_MS[0] + MIN), deps);
  assert.equal(sent.length, 2, 'still unhandled after the lease: re-dispatched once');
});

test('review coverage: a head review-push-watch holds while QA is still reviewing the PR is a wait, not a dispatch, until the hold cap', async () => {
  const db = reviewDb();
  const sent: Json[] = [];
  const deps = { send: async (p: Json) => (sent.push(p), true), lastCall: () => null, qaRecords: () => [], drafted: () => new Set<number>() };
  const head = 'e'.repeat(40);
  db.prepare("INSERT INTO review_push_held (repo, pr, sha, since, hidden, reason, updated_at) VALUES ('ROWSHR/rows-backend', 75, ?, ?, '[]', 'qa_not_acted', ?)").run(head, at(0).toISOString(), at(0).toISOString());
  const req = [{ number: 75, url: 'https://github.com/ROWSHR/rows-backend/pull/75', title: 'T', sha: head }];
  const r = await reconcileReviewWork(db, 'rows-backend', req, at(MIN), deps);
  assert.deepEqual(r.dispatched, []);
  assert.equal(sent.length, 0);
  const late = await reconcileReviewWork(db, 'rows-backend', req, at(61 * MIN), deps);
  assert.deepEqual(late.dispatched, ['review:rows-backend/75'], 'past the hold cap the ledger covers the request again');
});

test('review coverage: a push-watch wake for another head, or a failed one, is not a dispatch of this head', async () => {
  const db = reviewDb();
  const sent: Json[] = [];
  const deps = { send: async (p: Json) => (sent.push(p), true), lastCall: () => null, qaRecords: () => [], drafted: () => new Set<number>() };
  logWake(db, at(0).toISOString(), ['#74@ccccccc']);
  logWake(db, at(0).toISOString(), ['#74@ddddddd'], 0);
  const r = await reconcileReviewWork(db, 'rows-backend', [{ number: 74, url: 'https://github.com/ROWSHR/rows-backend/pull/74', title: 'T', sha: 'd'.repeat(40) }], at(MIN), deps);
  assert.deepEqual(r.dispatched, ['review:rows-backend/74']);
});

test("review coverage: a merge-only head whose own diff is unchanged carries QA's newest record (checked against each sha's own base) and is not dispatched", async () => {
  const db = reviewDb();
  const sent: Json[] = [];
  const old = 'e37097c' + '0'.repeat(33), head = '9455166' + '0'.repeat(33);
  // Rows grouped by sha come back in sha order: the newest record (e37097c) is not the last row.
  const records = [{ sha: old, verdict: 'approve', at: '2026-12-21T14:06:19Z' }, { sha: 'e379bab' + '0'.repeat(33), verdict: 'approve', at: '2026-12-18T00:55:15Z' }];
  const deps = { send: async (p: Json) => (sent.push(p), true), lastCall: () => null, qaRecords: () => records, drafted: () => new Set<number>(),
    sameEdits: () => false, sameEditsOnBase: (_b: string, o: string) => o === old };
  const req = (sha: string) => [{ number: 75, url: 'https://github.com/ROWSHR/rows-backend/pull/75', title: 'T', sha }];
  await reconcileReviewWork(db, 'rows-backend', req(old), at(0), { ...deps, sameEditsOnBase: () => false });
  const r = await reconcileReviewWork(db, 'rows-backend', req(head), at(10 * MIN), deps);
  assert.deepEqual(r.dispatched, []);
  assert.equal(sent.length, 0, 'QA already passed the same own edits: the board puts the ready card to Eric');
  assert.equal(getWork(db, 'review:rows-backend/75')!.state, 'blocked');
  assert.equal(cardsOf(db).filter((d) => String(d.id).startsWith('qa-') && String(d.id).includes('75-ready-9455166')).length, 1);
});

test("review coverage: a merge that changed the PR's own diff (a dropped dev test) is still dispatched", async () => {
  const db = reviewDb();
  const sent: Json[] = [];
  const records = [{ sha: 'e'.repeat(40), verdict: 'request_changes', at: '2026-12-18T15:10:31Z' }];
  const deps = { send: async (p: Json) => (sent.push(p), true), lastCall: () => null, qaRecords: () => records, drafted: () => new Set<number>(), sameEdits: () => false, sameEditsOnBase: () => false };
  const r = await reconcileReviewWork(db, 'rows-backend', [{ number: 76, url: 'https://github.com/ROWSHR/rows-backend/pull/76', title: 'T', sha: 'f'.repeat(40) }], at(0), deps);
  assert.deepEqual(r.dispatched, ['review:rows-backend/76']);
});
