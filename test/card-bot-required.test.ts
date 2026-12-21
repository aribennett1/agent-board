// Every card and every bot reply says which bot wrote it (Eric, Dec 10 2026 11:49 AM ET), filled where the board can tell and refused once
// (then terminal) where it cannot. A note typed on a prc: question lands on that prc: key. SYNTHETIC ids only; temp DBs, never the live one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { NoAuthorError, sqlBoardIO, stampAuthors } from '../src/raise-core.ts';
import { cardSchema } from '../src/card-builders.ts';
import { itemMessageKey, itemOfEvent } from '../src/wake-kind.ts';
import { authorOfPayload } from '../src/routing.ts';

type Json = Record<string, any>;
const PRC = 'prc:rows-backend/9001:1234567';
const fresh = (board: Json = { decisions: [], asks: [], details: {} }) => {
  const p = join(mkdtempSync(join(tmpdir(), 'ab-botreq-')), 'board.db');
  const db = open(p);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board));
  db.close();
  return p;
};
const ab = (db: string, bot: string | undefined, args: string[], input?: string) => {
  const env = { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '' } as NodeJS.ProcessEnv;
  delete env.AGENT_BOT; delete env.CURSOR_CONVERSATION_ID; delete env.AB_LEGACY_STRIKES;
  if (bot) env.AGENT_BOT = bot;
  env.CURSOR_CONVERSATION_ID = 'conv-test';
  const r = spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8', input });
  const last = r.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop();
  let json: any = null; try { json = last ? JSON.parse(last) : null; } catch { json = null; }
  return { code: r.status ?? 1, stderr: r.stderr, json };
};
const doc = (p: string): Json => JSON.parse((open(p).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
const card = (id: string) => ({
  id, title: 'Vendor sync retry choice', priority: 'medium', group: '#9001', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/9001',
  context: 'The nightly vendor sync stops after one failed page, so the morning report is missing rows on bad nights.',
  question: 'How many times should the nightly vendor sync retry a failed page?', what_happens_after: 'Engineer sets the retry count and pushes the change.',
  options: [{ id: 'two', label: 'Twice' }, { id: 'five', label: 'Five times' }],
});

test('raise with no --bot fills raised_by from the id prefix, or from AGENT_BOT', () => {
  const db = fresh();
  const r = ab(db, undefined, ['raise', JSON.stringify(card('engineer-pr-9001-retry'))]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(doc(db).decisions[0].raised_by, 'Engineer');
  const q = ab(db, 'QA', ['raise', JSON.stringify(card('qa-pr-9001-retry'))]);
  assert.equal(q.code, 0, q.stderr);
  assert.equal(doc(db).decisions.find((d: Json) => d.id === 'qa-pr-9001-retry').raised_by, 'QA');
});

test('raise refuses no_bot only when neither the id nor the caller names a bot: nothing written, field raised_by, one fix hint', () => {
  const db = fresh();
  const r = ab(db, undefined, ['raise', JSON.stringify(card('vendor-sync-retry'))]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /NOT POSTED/);
  assert.equal(r.json.error.code, 'no_bot');
  assert.equal(r.json.error.field, 'raised_by');
  assert.match(r.json.error.hint, /--bot/);
  assert.deepEqual(doc(db).decisions, []);
});

test('the DB write boundary: a NEW card or bot reply with no bot fails the whole write; ids and decision keys fill; old rows stay', () => {
  const prev = JSON.stringify({ decisions: [{ id: 'legacy-card' }], details: { [PRC]: { thread: [{ at: 't0', from: 'bot', text: 'old' }] } } });
  const ok: Json = { decisions: [{ id: 'legacy-card' }, { id: 'grok-bots-thing' }], details: { [PRC]: { thread: [{ at: 't0', from: 'bot', text: 'old' }] }, 'decision:qa-x': { thread: [{ at: 't1', from: 'bot', text: 'hi' }] } } };
  stampAuthors(ok, () => prev);
  assert.equal(ok.decisions[1].raised_by, 'Grok Bot');
  assert.equal(ok.decisions[0].raised_by, undefined, 'old row untouched');
  assert.equal(ok.details['decision:qa-x'].thread[0].bot, 'QA');
  assert.throws(() => stampAuthors({ decisions: [{ id: 'mystery-card' }] }, () => prev), NoAuthorError);
  assert.throws(() => stampAuthors({ decisions: [], details: { [PRC]: { thread: [{ at: 't0', from: 'bot', text: 'old' }, { at: 't2', from: 'bot', text: 'new' }] } } }, () => prev), /names no bot/);
  const p = fresh();
  const db = open(p);
  assert.throws(() => sqlBoardIO(db).save({ decisions: [{ id: 'mystery-card' }], details: {} }), /raised_by: card mystery-card names no bot/);
  db.close();
  assert.deepEqual(doc(p).decisions, [], 'nothing stored');
});

test('ab reply stores the bot: --bot, AGENT_BOT or the card; a prc: reply with none is refused no_bot', () => {
  const db = fresh({ decisions: [{ ...card('engineer-pr-9001-retry'), raised_by: 'Engineer' }], asks: [], details: {} });
  const none = ab(db, undefined, ['reply', PRC, 'Should the retry count be configurable per vendor?']);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /NOT POSTED.*--bot/);
  assert.equal(doc(db).details[PRC], undefined);
  assert.equal(ab(db, undefined, ['reply', PRC, '--bot', 'QA', 'Looked at the vendor sync comment now.']).code, 0);
  assert.equal(doc(db).details[PRC].thread[0].bot, 'QA');
  assert.equal(ab(db, 'Engineer', ['reply', PRC, 'Pushed the vendor sync fix today.']).code, 0);
  assert.equal(doc(db).details[PRC].thread[1].bot, 'Engineer');
  assert.equal(ab(db, undefined, ['reply', 'engineer-pr-9001-retry', 'Working on the vendor sync now.', '--status', 'working']).code, 0);
  assert.equal(doc(db).details['decision:engineer-pr-9001-retry'].thread[0].bot, 'Engineer');
});

test('a reply on a prc: key with no --bot takes the one bot the board woke for it (the 11:46 AM case)', () => {
  const p = fresh();
  const db = open(p);
  db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, label, woken_at, updated_at) VALUES ('w1', 'pr', 'Engineer', ?, 'x', 'now', 'now')").run(PRC);
  db.close();
  const r = ab(p, undefined, ['reply', PRC, 'Should the retry count be configurable per vendor?']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(doc(p).details[PRC].thread[0].bot, 'Engineer');
});

test('every refusal gets one quiet correction; a later failing try is never card_blocked, and a repeated raise or build payload is identical_resubmit', () => {
  const db = fresh();
  const say = () => ab(db, 'Engineer', ['say', '--text', 'These builds still have no draft pull request: engineer-pr-9999-nothing-here.']);
  assert.equal(say().code, 2);
  assert.equal(say().code, 2);
  const third = say();
  assert.equal(third.code, 2, third.stderr);
  assert.notEqual(third.json?.error?.code, 'card_blocked');
  const reply = () => ab(db, undefined, ['reply', PRC, 'A question for Eric about the vendor sync.']);
  assert.equal(reply().code, 2); assert.equal(reply().code, 2); const reply3 = reply(); assert.equal(reply3.code, 2, reply3.stderr); assert.notEqual(reply3.json?.error?.code, 'card_blocked');
  const build = () => ab(db, 'Engineer', ['build', 'decision', '--pr', '9001'], JSON.stringify({ title: 'Vendor sync retry choice', context: 'Too short.' }));
  const b1 = build();
  assert.equal(b1.code, 2);
  assert.ok(b1.json.errors.length >= 2, 'every problem listed in one pass');
  build();
  const b3 = build();
  assert.equal(b3.code, 4, b3.stderr);
  assert.equal(b3.json.error.code, 'identical_resubmit');
});

test('ab schema lists raised_by as required and documents every refusal, including card_not_open and unstamped_commit', () => {
  const sc = cardSchema();
  assert.ok(sc.required.includes('raised_by'));
  assert.match(sc.limits.raised_by, /AGENT_BOT.*id prefix/);
  for (const c of ['no_bot', 'bad_bot', 'card_not_open', 'unstamped_commit', 'card_blocked', 'duplicate_question']) {
    assert.ok(sc.refusals[c], c);
    assert.ok(sc.refusals[c].hint.length > 10, c);
  }
  assert.equal(sc.refusals.no_bot.field, 'raised_by');
  assert.equal(sc.refusals.card_blocked.retry, 'none');
});

test('a note typed on a prc: question is stored and routed under the prc: key, not ticket:', () => {
  const p = { event: 'item.message', message_id: 'm1', item_id: PRC, item_section: 'item', item_title: 'Q', text: 'Use five retries' };
  assert.equal(itemMessageKey(p), PRC);
  assert.equal(itemOfEvent(p)!.key, PRC);
  assert.equal(itemMessageKey({ ...p, item_section: 'tickets', item_id: 'ROWS-1' }), 'ticket:ROWS-1');
  const path = fresh({ decisions: [], asks: [], details: { [PRC]: { thread: [{ at: 't1', from: 'bot', bot: 'Engineer', text: 'Q?' }] } } });
  const db = open(path);
  assert.equal(authorOfPayload(db, p, []), 'Engineer');
  db.close();
});
