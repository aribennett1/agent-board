// Engineer cost build "admin" (Eric, Dec 10 2026 10:20 AM ET): wakes only on a real change, no re-wakes, one Slack wake per thread, CI failures
// once per finished run, per-turn wake link and config hashes. Synthetic fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { claimWake, retryFailedWakes, wakeBot, wakeStateKey } from '../src/bot-wake.ts';
import { maxRetries, runRewakes, STUCK_KIND } from '../src/rewake.ts';
import { checkSlackReplies, slackThreads, type SlackFetch } from '../src/slack-replies.ts';
import { checksRunning } from '../src/pr-watch.ts';
import { invocationConfig, scrubText, _resetSecretPatterns } from '../src/provenance.ts';
import { wakesBefore } from '../src/telemetry-turns.ts';

type Json = Record<string, any>;
const AT = '2026-12-10T15:00:00.000Z'; // Thursday 10 AM ET
const later = (min: number) => new Date(Date.parse(AT) + min * 60_000).toISOString();
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };
const check = (sha: string, extra: Json = {}) => ({ key: 'chk:rows-backend/2365:tests', kind: 'check', ref: `rows-backend#2365 failed check "tests" at ${sha.slice(0, 7)}`, label: '#2365 failed check', pr: 'rows-backend#2365', sha, ...extra });
const wake = (db: ReturnType<typeof open>, send: (p: unknown) => Promise<boolean>, items: Json[], at = AT, extra: Json = {}) =>
  quiet(() => wakeBot({ db, send, kind: 'act', bot: 'engineer', task: 'pr-watch', at, refs: items.map((i) => `${i.key}@${i.sha ?? ''}`), items, payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'fail', ...extra } as any));

test('duplicate delivery: the same failure fingerprint at the same sha wakes once; the caller\'s rows still settle; a new sha wakes again', async () => {
  const db = open(':memory:');
  const sent: unknown[] = [];
  const send = async (p: unknown) => (sent.push(p), true);
  let settled = 0;
  assert.equal(await wake(db, send, [check('a'.repeat(40))], AT, { onDelivered: () => settled++ }), true);
  assert.equal(await wake(db, send, [check('a'.repeat(40))], later(20), { onDelivered: () => settled++ }), true, 'suppressed counts as handed over');
  assert.equal(await wake(db, send, [check('a'.repeat(40))], later(60 * 30)), true, 'no TTL for an item with a sha');
  assert.equal(sent.length, 1, 'one webhook, so one model call');
  assert.equal(settled, 2, 'the suppressed wake still marks its rows sent, so nothing loops');
  assert.equal(await wake(db, send, [check('b'.repeat(40))], later(40)), true);
  assert.equal(sent.length, 2, 'a new head sha is a real change');
  const row = db.prepare("SELECT suppressed, state FROM wake_state_keys WHERE sha = ?").get('a'.repeat(40)) as Json;
  assert.deepEqual([row.suppressed, row.state], [2, 'delivered']);
});

test('a wake with one new item among old ones goes out whole; nudge and failure-hook wakes are never suppressed', async () => {
  const db = open(':memory:');
  const sent: unknown[] = [];
  const send = async (p: unknown) => (sent.push(p), true);
  const comment = { key: 'prc:rows-backend/2365:9', kind: 'comment', ref: 'comment 9', comment_id: '9', pr: 'rows-backend#2365', sha: 'a'.repeat(40) };
  await wake(db, send, [check('a'.repeat(40))]);
  await wake(db, send, [check('a'.repeat(40)), comment], later(5));
  assert.equal(sent.length, 2);
  await wake(db, send, [{ key: 'pr:rows-backend/2365', kind: 'nudge', ref: 'nudge' }], later(6), { task: 'board-nudge' });
  await wake(db, send, [{ key: 'pr:rows-backend/2365', kind: 'nudge', ref: 'nudge' }], later(7), { task: 'board-nudge' });
  assert.equal(sent.length, 4, 'Eric pressing Nudge is always a real change');
});

test('a new human answer is a real change: a new ask id on the same card wakes again', async () => {
  const db = open(':memory:');
  const sent: unknown[] = [];
  const send = async (p: unknown) => (sent.push(p), true);
  const ask = (id: string) => ({ key: 'decision:engineer-2365-pay-date', kind: 'answer', ref: 'answer', ask_ids: [id] });
  await wake(db, send, [ask('a1')], AT, { task: 'slack-replies' });
  await wake(db, send, [ask('a1')], later(1), { task: 'slack-replies' });
  await wake(db, send, [ask('a2')], later(2), { task: 'slack-replies' });
  assert.equal(sent.length, 2);
});

test('a failed send puts the claim back: the next tick sends again and nothing is lost', async () => {
  const db = open(':memory:');
  let ok = false;
  const sent: unknown[] = [];
  const send = async (p: unknown) => (sent.push(p), ok);
  let settled = 0;
  assert.equal(await wake(db, send, [check('a'.repeat(40))], AT, { onDelivered: () => settled++ }), false);
  assert.equal(settled, 0);
  assert.equal((db.prepare('SELECT count(*) n FROM wake_state_keys').get() as Json).n, 0);
  ok = true;
  assert.equal(await wake(db, send, [check('a'.repeat(40))], later(1), { onDelivered: () => settled++ }), true);
  assert.deepEqual([sent.length, settled], [2, 1]);
});

test('concurrent workers: while one worker holds the claim, a second identical wake is not sent and keeps its rows pending; a crashed claim expires', async () => {
  const db = open(':memory:');
  const k = [wakeStateKey('engineer', 'pr-watch', check('a'.repeat(40)) as any)];
  assert.equal(claimWake(db, k, AT).verdict, 'send', 'worker 1 claims');
  const sent: unknown[] = [];
  let settled = 0;
  assert.equal(await wake(db, async (p) => (sent.push(p), true), [check('a'.repeat(40))], later(1), { onDelivered: () => settled++ }), false);
  assert.deepEqual([sent.length, settled], [0, 0], 'worker 2 neither sends nor marks its rows sent');
  assert.equal(await wake(db, async (p) => (sent.push(p), true), [check('a'.repeat(40))], later(6)), true, 'a claim older than 5 minutes is a crashed worker\'s');
  assert.equal(sent.length, 1);
});

test('stale sha: a queued failed wake about an old head is expired once the same item was delivered at a newer head', async () => {
  const db = open(':memory:');
  await wake(db, async () => false, [check('a'.repeat(40))], AT);
  await wake(db, async () => true, [check('b'.repeat(40))], later(2));
  const retried: unknown[] = [];
  const r = await quiet(() => retryFailedWakes(db, later(10), { send: async (p) => (retried.push(p), true), hasLink: () => true }));
  assert.equal(retried.length, 0);
  assert.equal(r.expired, 1);
  assert.match((db.prepare("SELECT last_error FROM wake_outbox WHERE state = 'expired'").get() as Json).last_error, /stale sha/);
});

test('default rewake: a failed check is the work ledger\'s (no reminder, no stuck card); other act items get one re-wake, then (nothing changed) one activity statement and one hand-back wake per bot, no card', async () => {
  assert.equal(maxRetries(), 1);
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const sent: unknown[] = [];
  await wake(db, async (p) => (sent.push(p), true), [check('a'.repeat(40))]);
  const rewakes: unknown[] = [];
  await quiet(() => runRewakes(db, new Date(later(31)), async (p) => (rewakes.push(p), true)));
  assert.equal(rewakes.length, 0, 'a check is followed by the ledger, which reads GitHub');
  const doc = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json);
  assert.equal((doc().decisions as Json[]).filter((d) => String(d.id).startsWith('grok-stuck-')).length, 0);
  assert.equal((db.prepare("SELECT state FROM wake_targets").get() as Json).state, 'gave-up');
  // Two review-thread items (not ledger kinds) of the same bot that nobody handles.
  const item = (id: string) => ({ key: `prc:rows-backend/2365:${id}`, kind: 'comment', ref: `rows-backend#2365 comment ${id}`, label: `#2365 comment ${id}`, pr: 'rows-backend#2365', comment_id: id, link: `https://github.com/ROWSHR/rows-backend/pull/2365#discussion_r${id}`, sha: 'c'.repeat(40) });
  await wake(db, async () => true, [item('11'), item('12')], later(40));
  // Engineer keeps taking turns (it writes on other cards) but never handles these two: finished_unhandled, not silent.
  const ran = (min: number) => db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ op: 'raise', bot: 'Engineer', id: `other-${min}`, at: later(min) }));
  const told: Json[] = [];
  const tick = (min: number) => { ran(min - 1); return quiet(() => runRewakes(db, new Date(later(min)), async (p) => (((p as Json).event === 'bot.stuck' ? told : rewakes).push(p as Json), true))); };
  await tick(71); assert.equal(rewakes.length, 1, 'redispatch 1 after 30 min');
  await tick(120); assert.equal(rewakes.length, 1, 'the wait doubles: not yet');
  await tick(132); assert.equal(rewakes.length, 1, 'nothing changed since the re-wake: escalated, not woken again (card eggbot-bots-spend-cap)');
  await tick(253); assert.equal(rewakes.length, 1, 'no second reminder');
  assert.equal((doc().decisions as Json[]).filter((d) => String(d.id).startsWith('grok-stuck-')).length, 0, 'no card on Eric\'s Home');
  const said = db.prepare('SELECT text FROM activity_log WHERE kind = ?').all(STUCK_KIND) as Json[];
  assert.equal(said.length, 1, 'one statement for the bot, not one per item');
  assert.match(said[0].text, /comment 11.*comment 12/);
  assert.equal(told.length, 1, 'one hand-back wake for both items');
  assert.deepEqual(told[0].items.map((i: Json) => i.key), ['prc:rows-backend/2365:11', 'prc:rows-backend/2365:12']);
});

test('Slack: one owner per thread (the newest open card), closed cards never wake, and a reply is handed over once per thread', async () => {
  const db = open(':memory:');
  const now = new Date(AT);
  const ts = (min: number) => `${Math.floor(now.getTime() / 1000) - 3600 + min * 60}.000100`;
  const root = ts(0);
  const card = (id: string, by: string, t: string, extra: Json = {}) => ({ id, title: 'PTO times', raised_by: by, kind: 'slack_draft', slack: { thread_ts: root }, slack_posted: { channel: 'C0SYNTH01', ts: t, by }, ...extra });
  const cards = [card('planner-rows-1-pto', 'Planner', ts(1)), card('engineer-rows-1-pto-a', 'Engineer', ts(2), { superseded_by: 'x' }), card('engineer-rows-1-pto-b', 'Engineer', ts(3))];
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: cards, asks: [] }));
  db.prepare("INSERT INTO ui_tombstones (card_id, json) VALUES ('engineer-rows-1-pto-b', '{}')").run();
  const t = slackThreads(db, cards, now);
  assert.equal(t.length, 1);
  assert.equal(t[0].owner.id, 'planner-rows-1-pto', 'the closed Engineer cards are skipped');
  let reads = 0;
  const fetchImpl: SlackFetch = async (url) => (reads += url.includes('conversations.replies') ? 1 : 0, { ok: true, status: 200, json: async () => ({ ok: true, user_id: 'UERIC0001', messages: [{ ts: ts(10), user: 'UALICE0001', text: 'Yes' }] }) });
  const sent: Json[] = [];
  const woke = await quiet(() => checkSlackReplies(db, now, { token: 'xoxp-synthetic', fetchImpl, send: async (p) => (sent.push(p), true) }));
  assert.deepEqual(woke, ['planner-rows-1-pto']);
  assert.equal(reads, 1, 'one read per thread');
  assert.deepEqual(sent.map((p) => p.to_bot), ['Planner']);
  await quiet(() => checkSlackReplies(db, now, { token: 'xoxp-synthetic', fetchImpl, send: async (p) => (sent.push(p), true) }));
  assert.equal(sent.length, 1, 'the same reply never wakes twice');
});

test('CI: failures are held while other checks at the head still run', () => {
  const node = (n: Json[]) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: n } } } }] } });
  assert.equal(checksRunning(node([{ __typename: 'CheckRun', name: 'a', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'b', status: 'IN_PROGRESS' }])), true);
  assert.equal(checksRunning(node([{ __typename: 'StatusContext', context: 'c', state: 'PENDING' }])), true);
  assert.equal(checksRunning(node([{ __typename: 'CheckRun', name: 'a', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'StatusContext', context: 'c', state: 'SUCCESS' }])), false);
});

test('per-turn config: instruction and skill hashes; text copies scrubbed, content-addressed, written once; none without the scrubber', () => {
  const d = mkdtempSync(join(tmpdir(), 'cfg-'));
  mkdirSync(join(d, 'agents', 'eng'), { recursive: true });
  mkdirSync(join(d, 'skills', 's1'), { recursive: true });
  mkdirSync(join(d, 'lessons'), { recursive: true });
  const fakeToken = ['ghp', 'A'.repeat(30)].join('_');
  writeFileSync(join(d, 'agents', 'eng', 'profile.json'), JSON.stringify({ name: 'Engineer', description: `Be careful. token ${fakeToken}` }));
  writeFileSync(join(d, 'skills', 's1', 'SKILL.md'), 'skill text');
  writeFileSync(join(d, 'lessons', 'l.md'), 'lesson');
  const scan = join(d, 'scan.mjs');
  writeFileSync(scan, "export const TOKEN_PATTERNS = [{ name: 'github-token', re: /\\bghp_[A-Za-z0-9_]{20,}/ }];");
  const roots = { repos: {}, trees: { skill: join(d, 'skills'), lesson: join(d, 'lessons') }, agentsDir: join(d, 'agents') };
  _resetSecretPatterns();
  const c = invocationConfig('Engineer', { roots, snapshotDir: join(d, 'snap'), scanPath: scan });
  assert.equal(c.snapshots, 'written');
  assert.match(String(c.instructions_sha), /^[0-9a-f]{64}$/);
  const inst = readFileSync(join(d, 'snap', `${c.instructions_sha}.txt`), 'utf8');
  assert.ok(!inst.includes(fakeToken) && inst.includes('[redacted:github-token]'));
  assert.equal(statSync(join(d, 'snap', `${c.instructions_sha}.txt`)).mode & 0o777, 0o600);
  assert.ok(readdirSync(join(d, 'snap')).some((f) => f.endsWith('.manifest')));
  assert.equal(invocationConfig('Engineer', { roots, snapshotDir: join(d, 'snap'), scanPath: scan }).snapshots, 'present', 'content-addressed: written once');
  _resetSecretPatterns();
  const none = invocationConfig('Engineer', { roots, snapshotDir: join(d, 'snap2'), scanPath: join(d, 'missing.mjs') });
  assert.equal(none.snapshots, 'no_scrubber');
  assert.equal(none.instructions_sha, c.instructions_sha, 'the hashes are still recorded');
  assert.equal(scrubText('a xoxb-1234567890ab', [{ name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ }]), 'a [redacted:slack-token]');
});

test('turn wake link: the wakes delivered to that bot since its previous turn started', () => {
  const d = mkdtempSync(join(tmpdir(), 'wl-'));
  const path = join(d, 'board.db');
  const db = open(path);
  const ins = db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, state, created_at, updated_at, completed_at) VALUES (?, ?, ?, 'act', '[]', ?, ?, ?, ?)");
  ins.run('k1', 'pr-watch', 'engineer', 'completed', AT, AT, later(1));
  ins.run('k2', 'ci-wait', 'Engineer', 'completed', AT, AT, later(5));
  ins.run('k3', 'pr-watch', 'qa', 'completed', AT, AT, later(5));
  ins.run('k4', 'pr-watch', 'engineer', 'failed', AT, AT, null);
  db.close();
  assert.deepEqual(wakesBefore(path, 'Engineer', AT, later(10)).map((w) => w.task), ['ci-wait', 'pr-watch']);
  assert.deepEqual(wakesBefore(path, 'Engineer', later(2), later(10)).map((w) => w.task), ['ci-wait']);
});
