// Box-pause recovery after a fresh answer delivery (DE-72 follow-up A, Dec 31 2026).
// Live case ROWS-7891: Eric answered card planner-rows-7891-intake at 10:07:46 AM ET while the box was paused (2281 s). The box came back at 10:08:21;
// his answer reached Planner at 10:08:21.819 (ui_ask_delivered, ask_rewakes, task_sessions row 210 at 10:08:21.441). Planner briefed (claimed) the item
// at 10:08:31.9. At 10:08:55.7 afterBoxPause re-woke Planner on the item as "reminder 1" (its only retry) with the notice "Planner did not act 60 minutes
// after its last wake": the real gap was 34 s. Now:
//   1. a recorded answer delivery since the pause began (ui_ask_delivered.delivered_at, ask_rewakes.woken_at) makes the item fresh: no recovery re-wake;
//   2. a live claim (ab brief / routed run on the bot's active task session) or an ab call on the item since its wake skips it, without marking it handled;
//   3. a recovery re-wake is labeled as one (notice kind wake.recovery, text, payload instruction, bot_wake_log refs);
//   4. every reminder notice reports the real time since the item's last wake or delivery, not the backoff interval.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { trackActWake, sendWake, type WakeTarget } from '../src/bot-wake.ts';
import { runRewakes } from '../src/rewake.ts';
import { claimSession, attachJob } from '../src/session-registry.ts';
import { openTelemetryDb, _resetTelemetryForTests } from '../src/telemetry.ts';

delete process.env.AB_LEGACY_REWAKE;
delete process.env.AB_TS_WATCH_STATE;
type Json = Record<string, any>;
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };

const CARD = 'planner-rows-7891-intake';
const KEY = `decision:${CARD}`;
const ASK = `${CARD}:answer`;
const LINK = 'https://linear.app/rows/issue/ROWS-7891';
// The live times (UTC).
const ANSWERED = '2026-12-31T15:07:46.000Z';
const RECOVERED = '2026-12-31T15:08:21.752Z'; // "box paused for 2281s": from 14:30:20.752Z
const SESSION = '2026-12-31T15:08:21.441Z';
const DELIVERED = '2026-12-31T15:08:21.819Z';
const BRIEFED = '2026-12-31T15:08:33.860Z';
const SWEEP = '2026-12-31T15:08:55.685Z';

let tel = '';
beforeEach(() => {
  tel = join(mkdtempSync(join(tmpdir(), 'bp-fresh-')), 'telemetry.db');
  process.env.TELEMETRY_DB = tel;
  delete process.env.AB_TELEMETRY_DISABLE;
  _resetTelemetryForTests();
});

let uid = 0;
/** One ab CLI call by `bot` (telemetry events, as the ab wrapper writes it). */
function abEvent(bot: string, at: string, o: { item?: string; args?: string[]; pr?: string } = {}) {
  const t = openTelemetryDb(tel);
  try {
    t.prepare("INSERT INTO events (event_uid, occurred_at, ended_at, source, kind, outcome, bot, pr, meta) VALUES (?, ?, ?, 'ab_cli', 'ab.brief', 'ok', ?, ?, ?)")
      .run(`e-${++uid}`, at, at, bot, o.pr ?? null, JSON.stringify({ command: 'brief', item: o.item ?? null, args_shape: o.args ?? [] }));
  } finally { t.close(); }
}

function setup() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ask_rewake_meta (key, value) VALUES ('since', '2026-12-01T00:00:00.000Z')").run();
  const board = {
    decisions: [{ id: CARD, bot: 'Planner', title: 'How do you think the employee bank details endpoint should be built?', group: 'ROWS-7891', card_ref: LINK, answer: { choice: 'custom', text: 'Use the payroll vault' } }],
    asks: [{ id: ASK, at: ANSWERED, item_key: KEY, kind: 'custom', text: 'Use the payroll vault', label: 'How do you think the employee bank details endpoint should be built?', link: LINK }],
  };
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board));
  const sent: Json[] = [];
  return {
    db, sent,
    run: (at: string) => quiet(() => runRewakes(db, new Date(at), async (p) => (sent.push(p as Json), true))),
    recovery: (at: string, secs: number) => db.prepare("INSERT INTO activity_log (at, bot, kind, category, text, template, source) VALUES (?, 'Grok Bot', 'bot.statement', 'recovery', ?, 'script', 'script')")
      .run(at, `Tailscale on the box was restarted (box paused for ${secs}s). Result: back online after 2s.`),
    /** The board's delivery of his answer, as src/ui-routes.ts records it: ui_ask_delivered, then trackActWake (wake target + ask_rewakes). */
    deliver: (at: string) => {
      db.prepare('INSERT OR IGNORE INTO ui_ask_delivered (ask_id, delivered_at) VALUES (?, ?)').run(ASK, at);
      trackActWake(db, { bot: 'Planner', item: { key: KEY, kind: 'answer', ref: `${KEY} – Eric's answer`, link: LINK }, askId: ASK, at });
    },
    target: () => db.prepare("SELECT state, retries, woken_at, rewoken_at FROM wake_targets WHERE key = ?").get(`ask:Planner:${KEY}`) as Json,
    lastTry: () => db.prepare('SELECT value FROM ask_rewake_meta WHERE key = ?').get(`last_try:planner:${KEY}`) as Json | undefined,
    notices: () => db.prepare("SELECT kind, text FROM activity_log WHERE kind IN ('wake.reminder', 'wake.recovery') ORDER BY id").all() as Json[],
    wakeLog: () => (db.prepare("SELECT refs FROM bot_wake_log WHERE task = 'rewake' ORDER BY id").all() as Json[]).map((r) => JSON.parse(r.refs)),
  };
}

test('ROWS-7891 replay: the 10:08:55 recovery sweep does not re-wake Planner 34 s after his answer was delivered; the retry is not burned', async () => {
  const e = setup();
  e.recovery(RECOVERED, 2281);
  claimSession(e.db, { role: 'Planner', workItem: KEY, at: SESSION });
  e.deliver(DELIVERED);
  // Nothing else: no claim, no ab call. The delivery alone makes the item fresh.
  await e.run(SWEEP);
  assert.equal(e.sent.length, 0, 'no recovery re-wake');
  assert.deepEqual([e.target().state, e.target().retries, e.target().rewoken_at], ['waiting', 0, null], 'its only retry is still unused');
  assert.equal(e.lastTry(), undefined, 'no last try recorded');
  assert.equal(e.notices().length, 0, 'no "did not act 60 minutes" notice');
  // Not marked handled either: if Planner never acts, the ordinary reminder still comes 30 minutes after the delivery, and says so in real time.
  await e.run('2026-12-31T15:39:21.819Z');
  assert.equal(e.sent.length, 1, 'the ordinary reminder still follows the item');
  assert.equal(e.notices().at(-1)!.kind, 'wake.reminder');
  // Real elapsed time since the 10:08:21 delivery (31 minutes), not the backoff interval. Planner made no ab call (telemetry), so "has not started".
  assert.match(e.notices().at(-1)!.text, /^Planner has not started a run in the 31 minutes since its last wake\./);
});

test('an answer delivery recorded only in ask_rewakes (woken_at) since the pause began is fresh too', async () => {
  const e = setup();
  e.recovery(RECOVERED, 2281);
  // The wake target's clock is older (recorded before the pause); only ask_rewakes holds the post-pause delivery.
  e.db.prepare(`INSERT INTO wake_targets (key, kind, bot, item_key, label, link, ask_ids, woken_at, retries, state, updated_at, wake_kind, item_kind)
    VALUES (?, 'ask', 'Planner', ?, 'ROWS-7891 answer', ?, ?, '2026-12-31T14:00:00.000Z', 0, 'waiting', 'x', 'act', 'answer')`).run(`ask:Planner:${KEY}`, KEY, LINK, JSON.stringify([ASK]));
  e.db.prepare("INSERT INTO ask_rewakes (ask_id, bot, item_key, state, attempts, woken_at, updated_at) VALUES (?, 'Planner', ?, 'woken', 1, ?, ?)").run(ASK, KEY, DELIVERED, DELIVERED);
  await e.run(SWEEP);
  assert.equal(e.sent.length, 0);
  assert.equal(e.target().retries, 0);
});

/** A target last woken before the pause, with no delivery since: the recovery re-wakes it unless the bot is on it. */
function preparePrePause(e: ReturnType<typeof setup>) {
  e.recovery(RECOVERED, 2281);
  e.db.prepare('INSERT INTO ui_ask_delivered (ask_id, delivered_at) VALUES (?, ?)').run(ASK, '2026-12-31T14:00:00.000Z');
  trackActWake(e.db, { bot: 'Planner', item: { key: KEY, kind: 'answer', ref: `${KEY} – Eric's answer`, link: LINK }, askId: ASK, at: '2026-12-31T14:00:00.000Z' });
}

test('a live ab brief claim by the bot on the item skips the recovery re-wake; skipping does not mark it handled', async () => {
  const e = setup();
  preparePrePause(e);
  const s = claimSession(e.db, { role: 'Planner', workItem: KEY, at: SESSION }).session;
  e.db.prepare('INSERT INTO task_session_jobs (job_id, role, work_item, session_id, added_at) VALUES (?, ?, ?, ?, ?)')
    .run(`brief:sand-subagent-3a0964f7|e0024f2c|6d662a109ba6`, 'Planner', KEY, s.id, BRIEFED);
  await e.run(SWEEP);
  assert.equal(e.sent.length, 0, 'Planner holds a claim on the item');
  assert.deepEqual([e.target().state, e.target().retries], ['waiting', 0], 'still waiting, retry unused');
});

test('a routed run open on the item (run:<event> job on the active session) is a claim too; a done or expired one is not', async () => {
  const e = setup();
  preparePrePause(e);
  const s = claimSession(e.db, { role: 'Planner', workItem: KEY, at: SESSION }).session;
  attachJob(e.db, s.id, `run:${ASK}:${SESSION}`, SESSION);
  await e.run(SWEEP);
  assert.equal(e.sent.length, 0);

  const f = setup();
  preparePrePause(f);
  const s2 = claimSession(f.db, { role: 'Planner', workItem: KEY, at: '2026-12-31T13:00:00.000Z' }).session;
  attachJob(f.db, s2.id, `run:old`, '2026-12-31T13:00:00.000Z'); // past the 60-minute TTL
  await f.run(SWEEP);
  assert.equal(f.sent.length, 1, 'an expired claim does not hold the recovery');
});

test('an ab call by the bot on the item since its wake skips it: ab brief on the item (telemetry meta.item)', async () => {
  const e = setup();
  preparePrePause(e);
  abEvent('Planner', '2026-12-31T15:08:31.915Z', { item: KEY });
  await e.run(SWEEP);
  assert.equal(e.sent.length, 0, 'ab brief on the item');
});

test('an ab call by the bot on the item since its wake skips it: ab context --card <id> (the card id in the args)', async () => {
  const f = setup();
  preparePrePause(f);
  abEvent('Planner', '2026-12-31T15:08:37.348Z', { args: ['--bot', 'Planner', '--card', CARD] });
  await f.run(SWEEP);
  assert.equal(f.sent.length, 0, 'ab context --card <id>');
});

test('an ab call on another item, or by another bot, does not skip the recovery re-wake', async () => {
  const g = setup();
  preparePrePause(g);
  abEvent('Planner', '2026-12-31T15:08:37.348Z', { item: 'decision:planner-rows-9999-intake' });
  abEvent('QA', '2026-12-31T15:08:37.348Z', { item: KEY });
  await g.run(SWEEP);
  assert.equal(g.sent.length, 1, 'another item, or another bot, does not count');
});

test('a PR target: an ab call naming the PR since the wake skips the recovery re-wake', async () => {
  const e = setup();
  e.recovery(RECOVERED, 2281);
  const t: WakeTarget = { kind: 'pr', bot: 'Engineer', item_key: 'prc:rows-backend/2446:1', pr: 'rows-backend#2446', label: '#2446 comment 1', link: 'https://github.com/ROWSHR/rows-backend/pull/2446#discussion_r1', wake_kind: 'act', comment_id: '1' };
  await quiet(() => sendWake({ db: e.db, send: async () => true, payload: {}, task: 'pr-watch', bot: 'engineer', at: '2026-12-31T14:00:00.000Z', refs: [t.item_key], okLine: 'ok', failLine: 'fail', targets: [t] }));
  abEvent('Engineer', '2026-12-31T15:08:40.000Z', { pr: 'rows-backend#2446' });
  await e.run(SWEEP);
  assert.equal(e.sent.length, 0);
});

test('a recovery re-wake is labeled as one (notice kind, text, payload, log refs) and reports the real time since the last delivery', async () => {
  const e = setup();
  preparePrePause(e);
  await e.run(SWEEP);
  assert.equal(e.sent.length, 1);
  assert.match(String(e.sent[0].instruction), /\nBox-pause recovery re-wake \(the box was paused; this is not an ordinary reminder\): Reminder 1 of 1: /);
  const [n] = e.notices();
  assert.equal(n.kind, 'wake.recovery');
  // 14:00:00 -> 15:08:55.685 is 69 minutes; the old text said the 60-minute backoff interval.
  assert.match(n.text, /^Box-pause recovery re-wake: Planner did not act 69 minutes after its last wake\. The box was paused, so the board woke it again on /);
  assert.deepEqual(e.wakeLog().at(-1), [KEY, 'reminder 1', 'box-pause recovery']);
});

test('ordinary reminders report the real elapsed time, not the backoff interval', async () => {
  const e = setup();
  const t: WakeTarget = { kind: 'pr', bot: 'Engineer', item_key: 'pr:rows-backend/9027', pr: 'rows-backend#9027', label: '#9027 review', link: 'https://github.com/ROWSHR/rows-backend/pull/9027', wake_kind: 'act' };
  await quiet(() => sendWake({ db: e.db, send: async () => true, payload: {}, task: 'pr-watch', bot: 'engineer', at: '2026-12-29T15:00:00.000Z', refs: [t.item_key], okLine: 'ok', failLine: 'fail', targets: [t] }));
  await e.run('2026-12-29T16:17:00.000Z'); // due after 30 minutes; this pass runs 77 minutes after the wake
  assert.equal(e.sent.length, 1);
  const [n] = e.notices();
  assert.equal(n.kind, 'wake.reminder');
  assert.match(n.text, /^Engineer has not started a run in the 77 minutes since its last wake\. Woke it again on #9027 review/);
});
