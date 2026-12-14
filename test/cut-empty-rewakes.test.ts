// Cut empty re-wakes (Eric, Dec 14 2026 10:11 AM ET, card eggbot-bots-spend-cap: "Cut empty re-wakes"), default (non-legacy) mode:
// 1) an unhandled item is re-woken once; nothing changed since -> escalated with the cause "no change after re-wake", no more wakes; the escalation
//    goes to the activity log and back to the bot, never a card on Eric's Home (Dec 14 2026);
// 2) a real change after the re-wake (his answer, CI result, new commit, new comment) resets that: one more wake for the new state;
// 3) ab context in a bot run prints one "unchanged since rev N" line when the bot's view has not moved since its last call;
// 4) ab help / --help / rules / schema print in full once per session, then "unchanged (<hash>)"; each call records its bot. Synthetic fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { wakeBot } from '../src/bot-wake.ts';
import { itemChangedAfter, runRewakes, STUCK_KIND, UNCHANGED_CAUSE } from '../src/rewake.ts';
import { abEnv } from './helpers.ts';

delete process.env.AB_LEGACY_REWAKE;
type Json = Record<string, any>;
const AT = '2026-12-10T15:00:00.000Z';
const later = (min: number) => new Date(Date.parse(AT) + min * 60_000).toISOString();
const PR = 'rows-backend#2365';
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };
const item = (id: string) => ({ key: `prc:rows-backend/2365:${id}`, kind: 'comment', ref: `${PR} comment ${id}`, label: `#2365 comment ${id}`, pr: PR, comment_id: id, link: `https://github.com/ROWSHR/rows-backend/pull/2365#discussion_r${id}`, sha: 'c'.repeat(40) });

function setup() {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify({ decisions: [], asks: [] }));
  const rewakes: Json[] = [], told: Json[] = [];
  // Engineer keeps taking turns (it writes on other cards) but never handles the item: finished_unhandled, not silent.
  const tick = (min: number) => {
    db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify({ op: 'raise', bot: 'Engineer', id: `other-${min}`, at: later(min - 1) }));
    return quiet(() => runRewakes(db, new Date(later(min)), async (p) => (((p as Json).event === 'bot.stuck' ? told : rewakes).push(p as Json), true)));
  };
  const target = () => db.prepare('SELECT state, retries, cause, rewoken_at FROM wake_targets').get() as Json;
  const cards = () => (JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json).decisions as Json[]).filter((d) => String(d.id).startsWith('grok-stuck-'));
  const said = () => db.prepare('SELECT text FROM activity_log WHERE kind = ?').all(STUCK_KIND) as Json[];
  const comment = (min: number, kind = 'review_comment', author = 'teammate') =>
    db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, first_seen) VALUES (?, ?, ?, ?, ?)").run(PR, kind, `c${min}${kind}`, author, later(min));
  const event = (min: number, kind: string) => db.prepare('INSERT INTO ticket_events (ticket, kind, at, detail) VALUES (?, ?, ?, ?)').run('ROWS-1', kind, later(min), JSON.stringify({ pr: PR }));
  return { db, rewakes, told, tick, target, cards, said, comment, event,
    wake: () => quiet(() => wakeBot({ db, send: async () => true, kind: 'act', bot: 'engineer', task: 'pr-watch', at: AT, refs: ['x'], items: [item('11')], payload: { to_bot: 'Engineer' }, okLine: 'ok', failLine: 'fail' } as any)) };
}

test('an unchanged item gets ONE re-wake, then the board escalates it with the cause "no change after re-wake" and stops waking', async () => {
  const e = setup();
  await e.wake();
  await e.tick(31);
  assert.equal(e.rewakes.length, 1, 're-woken once after its wait');
  assert.equal(e.target().rewoken_at, later(31));
  await e.tick(92);
  assert.equal(e.rewakes.length, 1, 'nothing changed since the re-wake: no second wake');
  assert.deepEqual([e.target().state, e.target().cause], ['gave-up', UNCHANGED_CAUSE]);
  // Not a Home card (Eric, Dec 14 2026, card grok-stuck-engineer-c86c4af481: "I don't want to see these cards"): the activity log and the bot.
  assert.equal(e.cards().length, 0, 'no card for Eric');
  assert.equal(e.said().length, 1);
  assert.match(e.said()[0].text, /^Engineer has not acted on 1 item after 2 wakes \(escalated: no change after re-wake\): #2365 comment 11/);
  assert.equal(e.told.length, 1, 'handed back to Engineer once');
  assert.equal(e.told[0].item_key, 'prc:rows-backend/2365:11');
  await e.tick(400);
  assert.equal(e.rewakes.length, 1, 'never woken again');
  assert.deepEqual([e.told.length, e.said().length], [1, 1], 'handed back once, never again');
});

test('a real change after the re-wake (a new review comment) resets the count: one more wake for the new state, then escalation', async () => {
  const e = setup();
  await e.wake();
  await e.tick(31);
  e.comment(50);
  await e.tick(92);
  assert.equal(e.rewakes.length, 2, 'the item changed since the re-wake: woken again');
  assert.equal(e.target().state, 'waiting');
  await e.tick(153);
  assert.equal(e.rewakes.length, 2, 'unchanged since that wake: not woken a third time');
  assert.equal(e.target().cause, UNCHANGED_CAUSE);
});

test('itemChangedAfter: his answer, a CI result, a new commit or a new comment after the time count; the board\'s own rows and older ones do not', () => {
  const e = setup();
  const t = { item_key: 'prc:rows-backend/2365:11', pr: PR, link: null };
  const b: Json = { asks: [] };
  const after = later(10);
  e.comment(5); e.event(5, 'checks.failed');
  e.db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, first_seen) VALUES (?, 'missing_approvals', 'x', 'board', ?)").run(PR, later(20));
  e.event(20, 'bot.acted');
  assert.equal(itemChangedAfter(e.db, b, t, after), false, 'older rows and board bookkeeping are no change');
  for (const kind of ['checks.passed', 'checks.failed', 'pr.commit']) {
    const s = setup(); s.event(20, kind);
    assert.equal(itemChangedAfter(s.db, b, t, after), true, kind);
  }
  const s = setup(); s.comment(20, 'issue_comment');
  assert.equal(itemChangedAfter(s.db, b, t, after), true, 'a new PR comment');
  const ask = { id: 'k1', at: later(20), item_key: t.item_key, kind: 'note', text: 'Look again' };
  assert.equal(itemChangedAfter(e.db, { asks: [ask] }, t, after), true, 'his note on the item');
  assert.equal(itemChangedAfter(e.db, { asks: [{ ...ask, item_key: 'decision:other' }] }, t, after), false, 'a note on another item');
});

// ---------- ab context / help / rules / schema ----------
const AB = join(import.meta.dirname, '..', 'bin', 'ab.mjs');
const run = (db: string, args: string[], env: Record<string, string | undefined> = {}) =>
  spawnSync(process.execPath, [AB, ...args], { encoding: 'utf8', env: abEnv({ AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_NO_WAKE: '1', AGENT_BOT: undefined, ...env }) });
const tmpDb = () => join(mkdtempSync(join(tmpdir(), 'cut-empty-')), 'board.db');
const lines = (s: string) => s.trim().split('\n').length;

test('ab context: a bot whose view has not moved since its last call (another run too) gets one "unchanged since rev N" line; a change, --fresh, another bot or no bot run print it', () => {
  const db = tmpDb();
  const ctx = (bot: string, conv: string, ...more: string[]) => run(db, ['context', '--bot', bot, ...more], { CURSOR_CONVERSATION_ID: conv, CURSOR_REQUEST_ID: conv + '-req' });
  const first = ctx('QA', 'conv-1');
  assert.equal(first.status, 0, first.stderr);
  const rev = /rev (r[0-9a-f]+)/.exec(first.stdout)![1];
  const again = ctx('QA', 'conv-2');
  assert.equal(lines(again.stdout), 1);
  assert.match(again.stdout, new RegExp(`unchanged since rev ${rev}`));
  assert.doesNotMatch(ctx('QA', 'conv-2', '--fresh').stdout, /unchanged since rev/);
  assert.doesNotMatch(ctx('Planner', 'conv-3').stdout, /unchanged since rev/, 'each bot has its own last read');
  assert.doesNotMatch(run(db, ['context', '--bot', 'QA']).stdout, /unchanged since rev/, 'outside a bot run the view is always printed');
  // A new card for QA moves its view.
  const d = new DatabaseSync(db);
  const doc = JSON.parse((d.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json)?.json ?? '{"decisions":[]}');
  doc.decisions = [...(doc.decisions ?? []), { id: 'qa-new-card', title: 'New card', question: 'Ship it?', options: [{ id: 'a', label: 'Yes' }], raised_by: 'QA', priority: 'medium', created_at: '2026-12-14T15:00:00.000Z' }];
  d.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now') ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify(doc));
  d.close();
  assert.doesNotMatch(ctx('QA', 'conv-4').stdout, /unchanged since rev/, 'its view changed');
});

test('ab help / --help / rules / schema: in full on the first read in a session, then "unchanged (<hash>)"; --fresh and a new session print it; --json stays whole; each call records its bot', () => {
  const db = tmpDb();
  const s1 = { CURSOR_CONVERSATION_ID: 'conv-a', CURSOR_REQUEST_ID: 'req-a' };
  const full = run(db, ['rules'], s1);
  assert.equal(full.status, 0, full.stderr);
  assert.ok(lines(full.stdout) > 10);
  const short = run(db, ['rules'], s1).stdout;
  assert.equal(lines(short), 1);
  assert.match(short, /^ab rules: unchanged \(h[0-9a-f]{10}\)/);
  assert.ok(lines(run(db, ['rules', '--fresh'], s1).stdout) > 10, '--fresh prints it again');
  assert.ok(lines(run(db, ['rules'], { CURSOR_CONVERSATION_ID: 'conv-b' }).stdout) > 10, 'a new session reads it in full');
  assert.ok(lines(run(db, ['rules']).stdout) > 10, 'outside a bot run: always in full');
  assert.ok(lines(run(db, ['rules']).stdout) > 10);
  // help: either spelling of the same help counts as the first read.
  assert.ok(lines(run(db, ['help', 'say'], s1).stdout) > 3);
  assert.match(run(db, ['say', '--help'], s1).stdout, /^ab help say: unchanged \(h/);
  assert.ok(lines(run(db, ['--help'], s1).stdout) > 50);
  assert.match(run(db, ['--help'], s1).stdout, /^ab help: unchanged \(h/);
  assert.match(run(db, ['help'], s1).stdout, /^ab help: unchanged \(h/);
  // schema: text is remembered, --json is machine output and always whole.
  assert.ok(lines(run(db, ['schema'], s1).stdout) > 10);
  assert.match(run(db, ['schema'], s1).stdout, /^ab schema: unchanged \(h/);
  const j1 = run(db, ['schema', '--json'], s1).stdout, j2 = run(db, ['schema', '--json'], s1).stdout;
  assert.equal(j1, j2); assert.doesNotThrow(() => JSON.parse(j2));
  // Who called: the caller's own bot, else the bot its session named in an ab context read; unknown stays empty.
  const s2 = { CURSOR_CONVERSATION_ID: 'conv-c', CURSOR_REQUEST_ID: 'req-c' };
  run(db, ['context', '--bot', 'Engineer'], s2);
  run(db, ['rules'], s2);
  run(db, ['schema'], { ...s2, AGENT_BOT: 'QA' });
  const d = new DatabaseSync(db);
  const who = Object.fromEntries((d.prepare("SELECT invocation_id k, args_sha256 a, bot FROM context_reads WHERE session_id = 'conv-c'").all() as Json[]).map((r) => [r.k + ' ' + r.a, r.bot]));
  d.close();
  const bots = Object.values(who).sort();
  assert.deepEqual(bots, ['Engineer', 'Engineer', 'QA'], JSON.stringify(who));
});
