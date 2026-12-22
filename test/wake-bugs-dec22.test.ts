// Dec 22 2026 afternoon check: three wake bugs.
// 1. afterBoxPause re-woke #2682's fresh ci-wait wake (19:13:42Z) 4s after the box came back, and the held reminder went out at 19:16:45Z
//    after Engineer had acted (19:14:05Z).
// 2. pr-ready-watch woke QA on #2682 checks_green at 322deb8, a head QA had already failed at 18:38Z.
// 3. pr-watch woke Engineer on transient missing_approvals: #2648 at d69141d on a stale gate comment, #2678 at 9d48f9c as ready steps finished.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { wakeBot, flushHeldWakes } from '../src/bot-wake.ts';
import { runRewakes } from '../src/rewake.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { runPrReadyWatch, type ReadyPayload } from '../src/pr-ready-watch.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { githubBlockers, readySetupRecent } from '../src/pr-blockers.ts';
import { ensureWorkLedger } from '../src/work-ledger.ts';

delete process.env.AB_LEGACY_REWAKE;
type Json = Record<string, any>;
const MIN = 60_000;
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };

// ---- 1. afterBoxPause ------------------------------------------------------------------------------------------------------------
const P0 = Date.parse('2026-12-22T18:49:40.000Z'); // the box pauses here
const iso = (ms: number) => new Date(ms).toISOString();
const ciItem = (n: number) => ({ key: `ci:rows-backend#${n}`, kind: 'ci_result', ref: `ci:rows-backend#${n} - green`, label: `#${n} checks green`, pr: `rows-backend#${n}`, link: `https://github.com/ROWSHR/rows-backend/pull/${n}` });

function pauseSetup() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: Json[] = [];
  return {
    db, sent,
    run: (ms: number) => quiet(() => runRewakes(db, new Date(ms), async (p) => (sent.push(p as Json), true))),
    wake: (ms: number, n: number) => quiet(() => wakeBot({ db, send: async () => true, kind: 'act', bot: 'engineer', task: 'ci-wait', at: iso(ms), refs: [`ci:rows-backend#${n}`], items: [ciItem(n)], payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'fail' } as any)),
    recovery: (ms: number, secs: number) => db.prepare("INSERT INTO activity_log (at, bot, kind, category, text, template, source) VALUES (?, 'Grok Bot', 'bot.statement', 'recovery', ?, 'script', 'script')")
      .run(iso(ms), `Tailscale on the box was restarted (box paused for ${secs}s). Result: back online after 1s.`),
    target: (n: number) => db.prepare('SELECT state, retries, rewoken_at FROM wake_targets WHERE item_key = ?').get(`ci:rows-backend#${n}`) as Json,
  };
}
const reminders = (e: { sent: Json[] }) => e.sent.filter((p) => p.event === 'bot.rewake' || p.event === 'ask.rewake');

test('afterBoxPause: a target woken after the box came back, before the recovery line, is not re-woken; one woken before the pause is', async () => {
  const e = pauseSetup();
  const dir = mkdtempSync(join(tmpdir(), 'box-pause-'));
  const state = join(dir, 'tailscale-watch.state');
  writeFileSync(state, `fails=0\nlast_restart=0\nlast_pass=${Math.floor(P0 / 1000)}\n`);
  process.env.AB_TS_WATCH_STATE = state;
  try {
    await e.wake(P0 - 10 * MIN, 2600); // before the pause: its wake was cut off
    const back = P0 + 24 * MIN; // box back around here
    await e.wake(back + 2_000, 2682); // fresh ci-wait wake after recovery (#2682, 19:13:42Z)
    await e.run(back + 7_000); // the sweep, no recovery line yet: the state file shows the pause ending now
    assert.equal(e.target(2682).retries, 0, 'the fresh post-recovery wake is not overdue');
    assert.equal(e.target(2682).rewoken_at, null);
    assert.equal(e.target(2600).retries, 1, 'the pre-pause item still gets its recovery re-wake');
    assert.deepEqual(reminders(e).flatMap((p) => (p.items ?? []).map((i: Json) => i.key)), ['ci:rows-backend#2600']);
  } finally { delete process.env.AB_TS_WATCH_STATE; }
});

test('afterBoxPause: with the recovery line written, a target woken after the pause began is left alone', async () => {
  const e = pauseSetup();
  delete process.env.AB_TS_WATCH_STATE;
  await e.wake(P0 - 10 * MIN, 2600);
  const end = P0 + 1460_000;
  e.recovery(end, 1460);
  await e.wake(end - 19_000, 2682); // after the box came back, before the line
  await e.run(end + 5_000);
  assert.equal(e.target(2682).retries, 0);
  assert.equal(e.target(2600).retries, 1);
});

test('flushHeldWakes: a held reminder whose target the bot already acted on is dropped; one still waiting goes out', async () => {
  const db = open(':memory:');
  const t = '2026-12-22T19:13:47.231Z';
  const target = db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, woken_at, retries, state, updated_at, wake_kind) VALUES (?, 'pr', 'Engineer', ?, ?, ?, ?, 1, ?, ?, 'act')");
  target.run('pr:Engineer:ci:rows-backend#2682', 'ci:rows-backend#2682', 'rows-backend#2682', '#2682 checks green', t, 'acted', '2026-12-22T19:14:47.232Z');
  target.run('pr:Engineer:ci:rows-backend#2700', 'ci:rows-backend#2700', 'rows-backend#2700', '#2700 checks green', t, 'waiting', t);
  const held = db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, state, created_at, updated_at, payload) VALUES (?, 'rewake', 'engineer', 'act', ?, 'held', ?, ?, ?)");
  held.run('r1', JSON.stringify(['rows-backend#2682', 'reminder 1']), t, t, JSON.stringify({ event: 'bot.rewake', to_bot: 'Engineer', item_key: 'ci:rows-backend#2682', items: [{ key: 'ci:rows-backend#2682' }] }));
  held.run('r2', JSON.stringify(['rows-backend#2700', 'reminder 1']), t, t, JSON.stringify({ event: 'bot.rewake', to_bot: 'Engineer', item_key: 'ci:rows-backend#2700', items: [{ key: 'ci:rows-backend#2700' }] }));
  const sent: Json[] = [];
  await quiet(() => flushHeldWakes(db, '2026-12-22T19:16:45.392Z', { send: async (p) => (sent.push(p), true) }));
  const rows = db.prepare("SELECT idem_key, state, last_error FROM wake_outbox WHERE task = 'rewake' ORDER BY idem_key").all() as Json[];
  assert.equal(rows[0].state, 'coalesced');
  assert.match(rows[0].last_error, /acted on the reminder/);
  assert.equal(rows[1].state, 'completed', 'a reminder still waiting goes out');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].item_key, 'ci:rows-backend#2700');
});

// ---- 2. pr-ready-watch -----------------------------------------------------------------------------------------------------------
const cfg = loadReviewPushConfig({});
const chk = (name: string): Json => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'SUCCESS' });
const draft = (number: number, sha: string): Json => ({
  number, url: `https://github.com/ROWSHR/rows-backend/pull/${number}`, title: `PR ${number}`, headRefOid: sha, headRefName: `eric/pr-${number}`, baseRefName: 'dev', isDraft: true,
  author: { login: 'aribennett1' }, mergeable: 'MERGEABLE', statusCheckRollup: [chk('test'), chk('lint')],
});

function readySetup(records: Record<number, { sha: string }[]>) {
  const db = open(':memory:');
  const sent: ReadyPayload[] = [];
  const open_: Json[] = [];
  const gh = async (args: string[]) => JSON.stringify(args[args.indexOf('--state') + 1] === 'merged' ? [] : (args[args.indexOf('--author') + 1] === 'aribennett1' ? open_ : []));
  return {
    db, sent, open_,
    pass: () => quiet(() => runPrReadyWatch(db, { gh, send: async (p) => (sent.push(p), true), now: () => new Date('2026-12-22T19:14:56.000Z'), config: cfg, qaRecords: (_r, pr) => records[pr] ?? [] })),
  };
}

test('pr-ready-watch: checks_green does not wake QA on a head QA already reviewed; a new head still does', async () => {
  const head = '322deb8065f5f53154bc7c4faecf2fff62d66745';
  const records: Record<number, { sha: string }[]> = { 2682: [{ sha: '322deb8' }], 2690: [] };
  const e = readySetup(records);
  e.open_.push(draft(2682, head), draft(2690, 'abcdef1234'));
  await e.pass();
  assert.deepEqual(e.sent.flatMap((p) => p.prs.map((x) => `${x.number}:${x.reason}`)), ['2690:checks_green'], 'QA failed 2682 at this head already');
  e.open_[0] = draft(2682, 'ffff999888777');
  await e.pass();
  assert.deepEqual(e.sent.flatMap((p) => p.prs.map((x) => `${x.number}:${x.head_sha}`)), ['2690:abcdef1234', '2682:ffff999888777'], 'a new head is not covered by the old review');
});

// ---- 3. missing_approvals --------------------------------------------------------------------------------------------------------
const T0 = Date.parse('2026-12-22T17:00:00.000Z');
const GATE = (evaluated: string) => `<!-- review-gate -->\n### Review gate: Tier 2 — 2 human approvals\n\n**Waiting on:**\n- ⏳ 0/2 human approvals on the current commit\n\n**Why this tier**\n\nEvaluated at \`${evaluated}\`\n`;
function prData(n: number, sha: string, evaluated: string): Json {
  return {
    url: `https://github.com/ROWSHR/rows-backend/pull/${n}`, number: n, headRefOid: sha, isDraft: false, title: `PR ${n}`,
    mergeable: 'MERGEABLE', baseRefName: 'dev', headRefName: `ericb/pr-${n}`, updatedAt: iso(T0),
    baseRef: { compare: { behindBy: 0 } },
    comments: { nodes: [{ author: { login: 'github-actions' }, body: GATE(evaluated) }] },
    reviews: { nodes: [] }, author: { login: 'aribennett1' },
    reviewRequests: { nodes: [] }, latestReviews: { nodes: [] },
    reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
  };
}

test('githubBlockers: a stale gate comment (evaluated at an older commit) is not a missing_approvals blocker; the re-run gate at head is', () => {
  assert.deepEqual(githubBlockers(prData(2648, 'd69141db63cf', 'aaaaaaa'), 'rows-backend', 2648).map((b) => b.kind), []);
  assert.deepEqual(githubBlockers(prData(2648, 'd69141db63cf', 'd69141d'), 'rows-backend', 2648).map((b) => b.kind), ['missing_approvals']);
});

test('readySetupRecent: active ready steps, or resolved within the grace window, count; older or blocked ones do not', () => {
  const db = open(':memory:');
  ensureWorkLedger(db);
  const put = db.prepare("INSERT INTO work_items (id, kind, pr, state, first_seen_at, updated_at, resolved_at) VALUES (?, 'ready_setup', ?, ?, ?, ?, ?)");
  put.run('ready:rows-backend/1', 'rows-backend#1', 'waiting', iso(T0), iso(T0), null);
  put.run('ready:rows-backend/2', 'rows-backend#2', 'resolved', iso(T0), iso(T0), iso(T0));
  put.run('ready:rows-backend/3', 'rows-backend#3', 'blocked', iso(T0), iso(T0), null);
  const now = new Date(T0);
  assert.equal(readySetupRecent(db, 'rows-backend', 1, now), true);
  assert.equal(readySetupRecent(db, 'rows-backend', 2, now), true);
  assert.equal(readySetupRecent(db, 'rows-backend', 2, new Date(T0 + 11 * MIN)), false);
  assert.equal(readySetupRecent(db, 'rows-backend', 3, now), false);
  assert.equal(readySetupRecent(db, 'rows-backend', 4, now), false);
});

test('pr-watch: missing_approvals while the ready steps just finished does not wake Engineer; after the grace it does if still missing', async () => {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const data: Record<number, Json> = { 2678: prData(2678, 'aaaaaaa1', 'aaaaaaa') };
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 2678 }], prData: (_r: string, n: number) => data[n] ?? null };
  const pass = (ms: number) => quiet(() => runPrWatch(db, new Date(T0 + ms), async (p) => (sent.push(p), true), deps));
  await pass(0); // seeding
  data[2678] = prData(2678, '9d48f9c194db', '9d48f9c');
  db.prepare("INSERT INTO work_items (id, kind, pr, state, first_seen_at, updated_at, resolved_at) VALUES ('ready:rows-backend/2678', 'ready_setup', 'rows-backend#2678', 'resolved', ?, ?, ?)")
    .run(iso(T0 + MIN), iso(T0 + 5 * MIN), iso(T0 + 5 * MIN));
  await pass(5 * MIN);
  assert.equal(sent.length, 0, 'transient: the reviewers are being assigned');
  await pass(20 * MIN);
  const kinds = sent.flatMap((p) => (p.prs ?? []).flatMap((g) => g.events.map((x) => x.kind)));
  assert.deepEqual(kinds, ['missing_approvals'], 'still missing after the grace: wakes');
});

test('pr-watch: a gate comment left over from an older head never wakes Engineer for missing approvals', async () => {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  let data = prData(2648, 'aaaaaaa1', 'aaaaaaa');
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 2648 }], prData: () => data };
  const pass = (ms: number) => quiet(() => runPrWatch(db, new Date(T0 + ms), async (p) => (sent.push(p), true), deps));
  await pass(0); // seeding
  data = prData(2648, 'd69141db63cf', 'aaaaaaa'); // pushed; the gate has not re-run yet
  await pass(5 * MIN);
  await pass(20 * MIN);
  assert.equal(sent.length, 0);
});
