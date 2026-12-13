import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { sendWake, type WakeTarget } from '../src/bot-wake.ts';
import { openTelemetryDb, _resetTelemetryForTests } from '../src/telemetry.ts';
import { runRewakes, placeholderSuperseded, ACT_RETRY_MS, MAX_BUSY_HOLD_MS, type BotRewakePayload, type RewakePayload } from '../src/rewake.ts';
import { runPrWatch, settleProof } from '../src/pr-watch.ts';
import { BUSY_WINDOW_MS } from '../src/bot-activity.ts';

// Three wake bugs Eric approved fixing together with the Handed off reasons (Dec 13 2026, t1314u "Push what enginner said"), in the default
// (non-legacy) re-wake mode: 1) a busy bot held a due item forever, 2) a superseded placeholder card left its wake target open,
// 3) a review thread resolved on GitHub left its item open. Synthetic fixtures only.

delete process.env.AB_LEGACY_REWAKE;
type Json = Record<string, any>;
const T0 = Date.parse('2026-11-26T10:00:00.000Z'); // Thursday 5 AM ET
const MIN = 60_000;
const DUE = T0 + ACT_RETRY_MS + MIN;
const iso = (ms: number) => new Date(ms).toISOString();
const URL = 'https://github.com/ROWSHR/rows-backend/pull/2014';
const PR = (n: number) => ({ kind: 'pr', bot: 'Engineer', item_key: `pr:rows-backend/${n}`, pr: `rows-backend#${n}`, link: `https://github.com/ROWSHR/rows-backend/pull/${n}`, label: `#${n} comment`, wake_kind: 'act' }) as WakeTarget;

let tel = '';
beforeEach(() => {
  tel = join(mkdtempSync(join(tmpdir(), 'busy-bound-')), 'telemetry.db');
  process.env.TELEMETRY_DB = tel;
  delete process.env.AB_TELEMETRY_DISABLE;
  _resetTelemetryForTests();
});

let inv = 0;
function abCall(bot: string, ms: number) {
  const db = openTelemetryDb(tel);
  try {
    db.prepare(`INSERT INTO bot_turns (bot, invocation_id, started_at, last_seen_at, start_hash, end_hash, start_cards_hash, start_heads_hash, start_ci_hash, end_cards_hash, end_heads_hash, end_ci_hash)
      VALUES (?, ?, ?, ?, 'h', 'h', 'h', 'h', 'h', 'h', 'h', 'h')`).run(bot, `inv-${++inv}`, iso(ms), iso(ms));
  } finally { db.close(); }
}

function setup(decisions: Json[] = []) {
  const db = open(':memory:');
  db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', ?)").run(iso(T0 - 60 * MIN));
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions, asks: [] }));
  const sent: (RewakePayload | BotRewakePayload)[] = [];
  const send = async (p: RewakePayload | BotRewakePayload) => (sent.push(p), true);
  return {
    db, sent,
    run: (ms: number) => runRewakes(db, new Date(ms), send),
    wake: (at: number, targets: WakeTarget[] = [PR(9027)]) => sendWake({ db, send: async () => true, payload: {}, task: 'pr-watch', bot: 'engineer', at: iso(at), refs: targets.map((t) => t.item_key), okLine: 'ok', failLine: 'fail', targets }),
    states: () => (db.prepare('SELECT item_key, state FROM wake_targets ORDER BY rowid').all() as Json[]).map((r) => [r.item_key, r.state]),
  };
}

// ---------- 1: the busy hold is bounded ----------

test('a bot that keeps calling ab holds a due item, but only for MAX_BUSY_HOLD_MS; then the item is re-woken', async () => {
  const e = setup();
  await e.wake(T0);
  abCall('Engineer', DUE);
  await e.run(DUE + MIN);
  assert.equal(e.sent.length, 0, 'busy: held');
  const justInside = T0 + ACT_RETRY_MS + MAX_BUSY_HOLD_MS - MIN;
  abCall('Engineer', justInside - MIN);
  await e.run(justInside);
  assert.equal(e.sent.length, 0, 'still inside the bound');
  const late = T0 + ACT_RETRY_MS + MAX_BUSY_HOLD_MS + MIN;
  abCall('Engineer', late - MIN);
  assert.ok(BUSY_WINDOW_MS > MIN, 'the bot is busy right now');
  await e.run(late);
  assert.equal(e.sent.length, 1, 'past the bound a busy bot is re-woken like any other miss');
});

test('a busy bot with no retries left ends in the stuck card once the hold runs out, never frozen', async () => {
  const e = setup();
  await e.wake(T0);
  e.db.prepare("UPDATE wake_targets SET retries = 2, woken_at = ?").run(iso(T0));
  const due = T0 + ACT_RETRY_MS * 4; // backoff 30m * 2^2
  abCall('Engineer', due + MIN);
  await e.run(due + 2 * MIN);
  assert.deepEqual(e.states(), [['pr:rows-backend/9027', 'waiting']], 'busy: held');
  const late = due + MAX_BUSY_HOLD_MS + MIN;
  abCall('Engineer', late - MIN);
  await e.run(late);
  assert.deepEqual(e.states(), [['pr:rows-backend/9027', 'gave-up']], 'escalated through the usual path');
  const board = JSON.parse((e.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json) as Json;
  assert.ok((board.decisions as Json[]).some((d) => String(d.id).startsWith('grok-stuck-engineer-')), 'one stuck card for Eric');
});

// ---------- 2: a superseded placeholder closes its wake target ----------

const prc = (n: number, comment: string, o: Json = {}) => ({ id: `engineer-prc-${n}-${comment}`, raised_by: 'Engineer', card_ref: `https://github.com/ROWSHR/rows-backend/pull/${n}`, ...o });
const target = (db: ReturnType<typeof open>, key: string, o: Json) =>
  db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, link, woken_at, state, updated_at, wake_kind, item_kind, comment_id) VALUES (?, 'pr', 'Engineer', ?, ?, ?, ?, ?, 'waiting', ?, 'act', ?, ?)")
    .run('pr:Engineer:' + key, key, o.pr, o.label ?? key, o.link ?? null, iso(T0), iso(T0), o.item_kind ?? null, o.comment_id ?? null);

test('placeholderSuperseded: the comment placeholder and the blocker placeholder, only when superseded', () => {
  const b = { decisions: [prc(2014, '55', { superseded_by: 'engineer-real' }), prc(2014, '56'), { id: 'engineer-prc-2014-blk-missing-approvals-973e72b', superseded_by: 'x' }] };
  const t = (o: Json) => ({ pr: 'rows-backend#2014', comment_id: null, item_key: '', ...o });
  assert.equal(placeholderSuperseded(b, t({ comment_id: '55', item_key: 'prc:rows-backend/2014:55' })), true);
  assert.equal(placeholderSuperseded(b, t({ comment_id: '56', item_key: 'prc:rows-backend/2014:56' })), false, 'still open');
  assert.equal(placeholderSuperseded(b, t({ comment_id: '57', item_key: 'prc:rows-backend/2014:57' })), false, 'no such card');
  assert.equal(placeholderSuperseded(b, t({ item_key: 'blk:rows-backend/2014:missing_approvals:973e72b669a3e6f8fd08e2db83019ac1971611b7:missing_approvals' })), true);
  assert.equal(placeholderSuperseded(b, t({ item_key: 'blk:rows-backend/2014:conflict:973e72b669a3e6f8fd08e2db83019ac1971611b7:conflict' })), false);
});

test('the re-wake pass closes the wake target of a superseded placeholder, whoever superseded it, and leaves the others', async () => {
  const e = setup([prc(2014, '55', { superseded_by: 'engineer-real', stale_reason: 'Replaced by engineer-real' }), prc(2014, '56')]);
  target(e.db, 'prc:rows-backend/2014:55', { pr: 'rows-backend#2014', link: `${URL}#discussion_r55`, comment_id: '55', item_kind: 'comment' });
  target(e.db, 'prc:rows-backend/2014:56', { pr: 'rows-backend#2014', link: `${URL}#discussion_r56`, comment_id: '56', item_kind: 'comment' });
  await e.run(T0 + MIN); // not even due yet: closing does not wait for a reminder
  assert.deepEqual(e.states(), [['prc:rows-backend/2014:55', 'closed'], ['prc:rows-backend/2014:56', 'waiting']]);
  assert.equal(e.sent.length, 0);
});

// ---------- 3: a thread resolved on GitHub closes its item ----------

const thread = (id: string, o: Json = {}) => ({ isResolved: false, isOutdated: false, path: 'app/Thing.php', line: 12, comments: { nodes: [{ author: { login: 'zedatrix' }, body: 'Check null', url: `${URL}#discussion_r${id}`, createdAt: iso(T0 - 5 * MIN) }] }, ...o });
const prData = (threads: Json[]): Json => ({ url: URL, title: 'T', isDraft: false, headRefOid: 'sha1', reviewThreads: { nodes: threads }, reviews: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] } });

test('settleProof closes the item of a thread resolved on GitHub, leaves an open thread, and never says the bot acted', () => {
  const e = setup();
  target(e.db, 'prc:rows-backend/2014:61', { pr: 'rows-backend#2014', link: `${URL}#discussion_r61`, comment_id: '61', item_kind: 'comment' });
  target(e.db, 'prc:rows-backend/2014:62', { pr: 'rows-backend#2014', link: `${URL}#discussion_r62`, comment_id: '62', item_kind: 'comment' });
  const closed = settleProof(e.db, 'rows-backend#2014', prData([thread('61', { isResolved: true }), thread('62')]), iso(T0 + MIN));
  assert.deepEqual(closed, ['prc:rows-backend/2014:61']);
  assert.deepEqual(e.states(), [['prc:rows-backend/2014:61', 'closed'], ['prc:rows-backend/2014:62', 'waiting']]);
  assert.equal((e.db.prepare("SELECT COUNT(*) n FROM activity_log WHERE kind = 'bot.acted'").get() as Json).n, 0, 'resolving is not the bot acting');
});

test('pr-watch closes a resolved thread\'s item on its normal pass, with no extra read', async () => {
  const e = setup();
  target(e.db, 'prc:rows-backend/2014:71', { pr: 'rows-backend#2014', link: `${URL}#discussion_r71`, comment_id: '71', item_kind: 'comment' });
  let reads = 0;
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: 2014 }], prData: () => (reads++, prData([thread('71', { isResolved: true })])), ignore: [] as string[] };
  await runPrWatch(e.db, new Date(T0 + 10 * MIN), async () => true, deps);
  assert.equal(reads, 1, 'one read of the PR per pass, as before');
  assert.deepEqual(e.states(), [['prc:rows-backend/2014:71', 'closed']]);
});
