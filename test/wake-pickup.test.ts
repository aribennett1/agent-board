import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { openTelemetryDb, closeTelemetry } from '../src/telemetry.ts';
import { flushHeldWakes } from '../src/bot-wake.ts';
import { checkWakePickup, pickupKey, notPickedUpKey } from '../src/wake-pickup.ts';
import { isItemKey, parseSayRef } from '../src/item-keys.ts';

// GB-272: wakes to Engineer from 10:23 to 11:38 AM ET on Dec 15 2026 were delivered, but no Engineer turn started until 11:41 AM ET.
type Json = Record<string, any>;
const MIN = 60_000;
const iso = (s: string) => new Date(s).toISOString();

let tel = '';
beforeEach(() => {
  closeTelemetry();
  tel = join(mkdtempSync(join(tmpdir(), 'wake-pickup-')), 'telemetry.db');
  process.env.TELEMETRY_DB = tel;
  delete process.env.AB_TELEMETRY_DISABLE;
  openTelemetryDb(tel);
});

function outbox(db: ReturnType<typeof open>, id: number, task: string, at: string, bot = 'engineer') {
  db.prepare("INSERT INTO wake_outbox (id, idem_key, task, bot, kind, refs, state, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, 'act', '[]', 'completed', ?, ?, ?)")
    .run(id, `k${id}`, task, bot, at, at, at);
  // A tracked wake registers its targets; tests that model untracked wakes (track: false) pass null.
  db.prepare('UPDATE wake_outbox SET targets = ? WHERE id = ?').run(JSON.stringify([{ kind: 'pr', item_key: 'pr:rows-backend/' + id }]), id);
}
function turn(bot: string, startedAt: string, inv: string, cmds: string[]) {
  const t = openTelemetryDb(tel);
  t.prepare(`INSERT INTO bot_turns (bot, invocation_id, started_at, last_seen_at, start_hash, end_hash, start_cards_hash, start_heads_hash, start_ci_hash, end_cards_hash, end_heads_hash, end_ci_hash)
    VALUES (?, ?, ?, ?, '', '', '', '', '', '', '', '')`).run(bot, inv, startedAt, startedAt);
  for (const [i, c] of cmds.entries()) t.prepare("INSERT INTO events (event_uid, occurred_at, source, kind, invocation_id, bot) VALUES (?, ?, 'ab_cli', ?, ?, ?)").run(`${inv}:${i}`, startedAt, `ab.${c}`, inv, bot);
}

test('delivered wakes with no Engineer turn: one wake to the main session after 10 min, then one activity line and one wake to Grok Bot, no card', async () => {
  const db = open(':memory:');
  const sent: Json[] = [];
  const send = async (p: Json) => (sent.push(p), true);
  outbox(db, 1961, 'rewake', iso('2026-12-15T15:23:22Z'));
  outbox(db, 1964, 'wake-coalesce', iso('2026-12-15T15:26:35Z'));
  outbox(db, 1967, 'work-ledger', iso('2026-12-15T15:59:53Z'));
  const tick = (s: string) => checkWakePickup(db, new Date(s), send);

  await tick('2026-12-15T15:30:00Z');
  assert.equal(sent.length, 0, 'under 10 minutes: wait');
  await tick('2026-12-15T15:34:00Z');
  assert.equal(sent.length, 1, 'one wake to the main session');
  assert.equal(sent[0].to_bot, 'Engineer');
  assert.equal(sent[0].event, 'wake.not_picked_up');
  await tick('2026-12-15T15:40:00Z');
  assert.equal(sent.length, 1, 'the main-session wake goes out once');
  await tick('2026-12-15T15:45:00Z');
  assert.equal(sent.length, 2, 'still not picked up 10 min after the main-session wake: Grok Bot');
  assert.equal(sent[1].to_bot, 'Grok Bot');
  await tick('2026-12-15T16:30:00Z');
  assert.equal(sent.length, 2, 'once per cause');
  const log = db.prepare("SELECT text FROM activity_log WHERE kind = 'wake.stuck' AND json_extract(data, '$.key') LIKE '%not-picked-up:engineer:%'").all() as Json[];
  assert.equal(log.length, 1);
  assert.match(log[0].text, /Engineer did not pick up/);
  const cards = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json | undefined;
  const ids = cards ? (JSON.parse(cards.json).decisions ?? []).map((d: Json) => d.id) : [];
  assert.deepEqual(ids.filter((id: string) => /pickup|stuck/.test(id)), [], 'no Home card');
});

test('a turn that only read the board is not picked up; a turn that wrote is', async () => {
  const db = open(':memory:');
  const sent: Json[] = [];
  const send = async (p: Json) => (sent.push(p), true);
  outbox(db, 10, 'pr-watch', iso('2026-12-15T15:00:00Z'));
  turn('Engineer', iso('2026-12-15T15:02:00Z'), 'inv-read', ['brief', 'context']);
  await checkWakePickup(db, new Date('2026-12-15T15:11:00Z'), send);
  assert.equal(sent.length, 1, 'read-only turn counts as not picked up');

  const db2 = open(':memory:');
  const sent2: Json[] = [];
  outbox(db2, 11, 'pr-watch', iso('2026-12-15T15:00:00Z'));
  turn('Engineer', iso('2026-12-15T15:02:00Z'), 'inv-write', ['brief', 'say']);
  await checkWakePickup(db2, new Date('2026-12-15T15:11:00Z'), async (p: Json) => (sent2.push(p), true));
  assert.equal(sent2.length, 0, 'a turn that wrote picked it up');
});

test('the held-wake sender marks a held pr-watch wake\'s events sent when it delivers them', async () => {
  const db = open(':memory:');
  db.prepare("INSERT OR IGNORE INTO pr_watch_meta (key, value) VALUES ('x', 'y')").run();
  const seen = db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, first_seen, sent_at) VALUES (?, ?, ?, ?, ?, NULL)");
  seen.run('rows-backend#2446', 'review_comment', 'https://github.com/ROWSHR/rows-backend/pull/2446#discussion_r4933303390', 'x', iso('2026-12-15T16:58:53Z'));
  seen.run('rows-backend#2312', 'missing_approvals', 'dbc500e:missing_approvals', 'x', iso('2026-12-15T16:41:56Z'));
  seen.run('rows-backend#2095', 'review', 'https://github.com/ROWSHR/rows-backend/pull/2095#pullrequestreview-1', 'x', iso('2026-12-15T16:58:53Z'));
  const refs = ['rows-backend#2446:review_comment:discussion_r4933303390', 'rows-backend#2312:missing_approvals:dbc500e:missing_approvals'];
  db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, state, created_at, updated_at, payload) VALUES ('h1', 'pr-watch', 'engineer', 'act', ?, 'held', ?, ?, ?)")
    .run(JSON.stringify(refs), iso('2026-12-15T16:58:53Z'), iso('2026-12-15T16:58:53Z'), JSON.stringify({ event: 'pr.watch', to_bot: 'Engineer', items: [] }));
  db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, state, created_at, updated_at, completed_at) VALUES ('d0', 'claude-launch', 'engineer', 'act', '[]', 'completed', ?, ?, ?)")
    .run(iso('2026-12-15T17:02:41Z'), iso('2026-12-15T17:02:41Z'), iso('2026-12-15T17:02:41Z'));
  await flushHeldWakes(db, iso('2026-12-15T17:05:14Z'), { send: async () => true });
  const rows = db.prepare('SELECT pr, kind, sent_at, delivery FROM pr_watch_seen ORDER BY pr, kind').all() as Json[];
  const by = (pr: string, kind: string) => rows.find((r) => r.pr === pr && r.kind === kind)!;
  assert.equal(by('rows-backend#2446', 'review_comment').delivery, 'sent');
  assert.equal(by('rows-backend#2312', 'missing_approvals').delivery, 'sent');
  assert.equal(by('rows-backend#2095', 'review').sent_at, null, 'an event the held wake did not carry stays pending');
});

test('pickup keys are item keys: attn:pickup:<bot>:<id> and attn:not-picked-up:<bot>:<id>, accepted by ab say --ref and ab done; the wakes carry them', async () => {
  assert.equal(pickupKey('Engineer', 1961), 'attn:pickup:engineer:1961');
  assert.equal(notPickedUpKey('dr eggbot', 7), 'attn:not-picked-up:dr%20eggbot:7');
  for (const k of [pickupKey('engineer', 1961), notPickedUpKey('engineer', 2027)]) {
    assert.ok(isItemKey(k), k);
    assert.equal(parseSayRef(k).kind, 'item', k);
  }
  assert.equal(parseSayRef('pickup:engineer:1961').kind, 'bad', 'the old key was refused');
  const db = open(':memory:');
  const sent: Json[] = [];
  const send = async (p: Json) => (sent.push(p), true);
  outbox(db, 1961, 'rewake', iso('2026-12-15T15:23:22Z'));
  await checkWakePickup(db, new Date('2026-12-15T15:34:00Z'), send);
  await checkWakePickup(db, new Date('2026-12-15T15:45:00Z'), send);
  const main = (db.prepare("SELECT id FROM wake_outbox WHERE task = 'pickup-main'").get() as Json).id;
  assert.deepEqual(sent.map((p) => p.items.map((i: Json) => i.key)), [['attn:pickup:engineer:1961'], ['attn:not-picked-up:engineer:' + main]]);
});

test('an escalation already told under the old not-picked-up key is not told again', async () => {
  const db = open(':memory:');
  const sent: Json[] = [];
  const send = async (p: Json) => (sent.push(p), true);
  outbox(db, 1961, 'rewake', iso('2026-12-15T15:23:22Z'));
  await checkWakePickup(db, new Date('2026-12-15T15:34:00Z'), send);
  const main = (db.prepare("SELECT id FROM wake_outbox WHERE task = 'pickup-main'").get() as Json).id;
  db.prepare("INSERT INTO activity_log (at, bot, kind, category, text, template, data, source) VALUES (?, 'Grok Bot', 'wake.stuck', 'recovery', 'old', 'script', ?, 'script')")
    .run(iso('2026-12-15T15:44:00Z'), JSON.stringify({ key: 'not-picked-up:engineer:' + main }));
  await checkWakePickup(db, new Date('2026-12-15T15:45:00Z'), send);
  assert.equal(sent.length, 1, 'no second escalation');
});
