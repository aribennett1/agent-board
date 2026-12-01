import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { SLACK_PREFIX } from '../src/slack-draft.ts';
import { answerOfPayload, healAnswers, markRevisePending, payloadOfAsk, settleDecision } from '../src/answered.ts';
import { isCleared, reraise } from '../src/card-lifecycle.ts';
import { buildContext, REVISE_INSTRUCTION, slimPayload } from '../src/context.ts';
import { askIdOf, payloadText } from '../src/ui-routes.ts';
import { splitBoard } from '../src/board-view.ts';
import { abEnv } from './helpers.ts';

// A revise note on a Slack draft card: Eric tells the bot what to change. Nothing is posted and the card is never
// answered. Through the shared card lifecycle (src/card-lifecycle.ts) his note parks on the card (pending_bot), which
// clears it from his turn and the board right away; a re-raise with a changed draft brings it back fresh.
// (Updated for gb67: 4487139 kept the card on the board "in progress" with revise_pending and a waiting line.)

const TEXT = SLACK_PREFIX + '\n\nThe review is done.';
const NOTE = 'Shorter please.\nAnd drop the second paragraph.';
const ID = 'engineer-slack-rows-5300';

const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') };
  }
};
const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-revise-')), 'board.db');
  open(dbPath).close();
  return dbPath;
};
const board = (db: string) => JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
const card = (db: string) => board(db).decisions.find((d: any) => d.id === ID);
const draft = (db: string, text = TEXT) =>
  ab(db, 'slack-draft', '--bot', 'Engineer', '--id', ID, '--channel-id', 'C01234567', '--channel', '#rowsone-product', '--text', text,
    '--why', 'Engineer wants to tell product the fix shipped.', '--group', 'ROWS-5300', '--card-ref', 'https://linear.app/rows/issue/ROWS-5300/x');
const revise = (extra: object = {}) => ({
  event: 'decision.answered', decision_id: ID, card_ref: null, question: 'Send this message to #rowsone-product?',
  answer: 'revise', answer_label: "Revise the draft (don't send)", action: 'revise', text: NOTE,
  answered_by: 'app', answered_at: new Date().toISOString(), to_bot: 'Engineer', ...extra,
});

test('ab ask with a revise note parks it on the card and never answers it', () => {
  const db = fresh();
  assert.equal(draft(db).code, 0);
  const p = revise();
  const r = ab(db, 'ask', JSON.stringify(p));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.kind, 'revise');
  assert.equal(r.out.id, `${ID}:revise:${p.answered_at}`);
  const d = card(db);
  assert.equal(d.answer, undefined, 'a revise must not settle the card');
  assert.deepEqual(d.pending_bot, { at: p.answered_at, note: NOTE });
  assert.equal(isCleared(d), true, 'cleared from his turn and the board');
  const ask = board(db).asks.find((a: any) => a.item_key === `decision:${ID}`);
  assert.equal(ask.text, NOTE, 'his words verbatim, newlines kept');
  assert.equal(ask.action, 'revise');
  // Re-sending the same payload (a browser retry) is still not an answer.
  assert.equal(ab(db, 'ask', JSON.stringify(p)).code, 0);
  assert.equal(card(db).answer, undefined);
  // heal-answers (the refresh backstop) never turns the note into a Send.
  const h = ab(db, 'heal-answers');
  assert.equal(h.code, 0, h.stderr);
  assert.deepEqual(h.out.healed, []);
  assert.equal(card(db).answer, undefined);
});

test('a re-raise with a new draft replaces it and clears the note; the same draft keeps it', () => {
  const db = fresh();
  assert.equal(draft(db).code, 0);
  assert.equal(ab(db, 'ask', JSON.stringify(revise())).code, 0);
  assert.equal(draft(db).code, 0, 'unchanged draft');
  assert.equal(card(db).pending_bot?.note, NOTE);
  const next = SLACK_PREFIX + '\n\nShipped.';
  const r = draft(db, next);
  assert.equal(r.code, 0, r.stderr);
  const d = card(db);
  assert.equal(d.slack.text, next);
  assert.equal(d.pending_bot, undefined);
  assert.equal(d.answer, undefined);
  assert.equal(isCleared(d), false, 'his turn again');
  assert.equal(board(db).decisions.filter((x: any) => x.id === ID).length, 1, 'same card, same id');
  // A note older than the rewrite does not park the new draft.
  assert.equal(ab(db, 'ask', JSON.stringify(revise({ answered_at: '2020-01-01T00:00:00.000Z' }))).code, 0);
  assert.equal(card(db).pending_bot, undefined);
  // He can still Send the new draft.
  const sent = ab(db, 'answer', ID, '--action', 'send', '--text', next, '--by', 'app');
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal(card(db).answer.action, 'send');
});

test('ab answer refuses --action revise (a revise is never recorded as an answer)', () => {
  const db = fresh();
  assert.equal(draft(db).code, 0);
  const r = ab(db, 'answer', ID, '--action', 'revise', '--text', NOTE, '--by', 'app');
  assert.equal(r.code, 2);
  assert.equal(card(db).answer, undefined);
});

test('answerOfPayload, settleDecision, payloadOfAsk and healAnswers never read a revise as a Send', () => {
  const d: any = { id: ID, kind: 'slack_draft', slack: { channel_id: 'C01234567', channel: '#x', text: TEXT }, created_at: '2026-11-28T10:00:00.000Z' };
  const p = revise({ answered_at: '2026-11-28T11:00:00.000Z' });
  assert.equal(answerOfPayload(p), null);
  assert.equal(settleDecision(d, p), false);
  assert.equal(d.answer, undefined);
  // An ask recorded as a revise, under either id shape, is skipped.
  assert.equal(payloadOfAsk(d, { id: `${ID}:revise:t`, kind: 'revise', action: 'revise', text: NOTE, at: p.answered_at }), null);
  assert.equal(payloadOfAsk(d, { id: `${ID}:answer`, kind: 'answer', action: 'revise', text: NOTE, at: p.answered_at }), null);
  // Older Send / Don't send asks (no action field) still heal as before.
  assert.equal(payloadOfAsk(d, { id: `${ID}:answer`, kind: 'answer', text: TEXT, at: p.answered_at })?.action, 'send');
  assert.equal(payloadOfAsk(d, { id: `${ID}:answer`, kind: 'answer', text: "Don't send", at: p.answered_at })?.action, 'decline');
  const b = { decisions: [d], asks: [{ id: `${ID}:answer`, item_key: `decision:${ID}`, kind: 'answer', action: 'revise', text: NOTE, at: p.answered_at }] };
  assert.deepEqual(healAnswers(b), []);
  assert.equal(d.answer, undefined);
});

test('markRevisePending parks through the lifecycle, and reraise keeps or drops it', () => {
  const d: any = { id: ID, slack: { text: TEXT }, updated_at: '2026-11-28T10:00:00.000Z' };
  const b = { decisions: [d] };
  assert.equal(markRevisePending(b, revise({ text: '   ' })), false, 'blank note');
  assert.equal(markRevisePending(b, revise({ answered_at: '2026-11-28T09:00:00.000Z' })), false, 'older than the draft');
  assert.equal(markRevisePending(b, revise({ answered_at: '2026-11-28T11:00:00.000Z' })), true);
  assert.equal(d.pending_bot.note, NOTE);
  const same: any = { id: ID, slack: { text: TEXT }, pending_bot: { at: 'forged', note: 'x' } };
  assert.deepEqual(reraise(d, same), { ok: true, reopened: false });
  assert.deepEqual(same.pending_bot, d.pending_bot);
  const changed: any = { id: ID, slack: { text: TEXT + ' v2' } };
  assert.deepEqual(reraise(d, changed), { ok: true, reopened: true });
  assert.equal(changed.pending_bot, undefined);
  // A card still carrying the older revise_pending name is read the same way.
  const legacy: any = { id: ID, slack: { text: TEXT }, revise_pending: { at: '2026-11-28T11:00:00.000Z', note: NOTE } };
  assert.equal(isCleared(legacy), true);
  // A Send later settles the card and drops the parked note.
  assert.equal(settleDecision(d, { event: 'decision.answered', action: 'send', text: TEXT, answered_at: '2026-11-28T12:00:00.000Z' }), true);
  assert.equal(d.pending_bot, undefined);
});

test('the webhook payload and ab context say plainly: revise the draft, do not send, with his note verbatim', () => {
  const p = revise();
  const s = slimPayload(p, 'Engineer');
  assert.equal(s.action, 'revise');
  assert.equal(s.text, NOTE);
  assert.equal(s.instruction, REVISE_INSTRUCTION);
  assert.match(s.instruction, /REVISE THE DRAFT, DON'T SEND/);
  assert.equal(slimPayload({ ...p, action: 'send', text: TEXT }, 'Engineer').instruction, undefined);
  assert.equal(payloadText(p), NOTE);
  assert.equal(askIdOf(p), `${ID}:revise:${p.answered_at}`);

  const now = new Date('2026-11-28T16:00:00.000Z');
  const d = { id: ID, title: 'Slack message to #rowsone-product', question: 'Send this message to #rowsone-product?', kind: 'slack_draft', raised_by: 'Engineer', slack: { channel_id: 'C01234567', channel: '#rowsone-product', text: TEXT }, options: [], created_at: '2026-11-28T15:00:00.000Z', pending_bot: { at: '2026-11-28T15:30:00.000Z', note: NOTE } };
  const asks = [{ id: `${ID}:revise:2026-11-28T15:30:00.000Z`, at: '2026-11-28T15:30:00.000Z', item_key: `decision:${ID}`, label: d.title, kind: 'revise', action: 'revise', text: NOTE }];
  const { text } = buildContext({ decisions: [d], asks }, { bot: 'Engineer', now, isOpen: (x) => !x.answer });
  assert.match(text, /OPEN CARDS \(1\)/);
  assert.match(text, /REVISE REQUESTED \(10:30 AM\): REVISE THE DRAFT, DON'T SEND\. Post nothing\./);
  assert.ok(text.includes('His note (verbatim): Shorter please.\n    And drop the second paragraph.'), text);
  assert.match(text, /Eric: Revise the draft, don't send\. His note: Shorter please\./);
  assert.match(text, /Current draft: /);
});

test('a parked revise clears the card from his turn and the live board; a redraft brings it back as his turn', () => {
  // gb67: was "stays on the live board in progress, off his turn" (4487139). Now cleared and hidden, like every kind.
  const d: any = { id: ID, title: 'Slack message', question: 'Send this message to #rowsone-product?', context: 'c', what_happens_after: 'w', card_ref: null, kind: 'slack_draft', raised_by: 'Engineer', slack: { channel_id: 'C01234567', channel: '#rowsone-product', text: TEXT }, options: [], created_at: '2026-11-28T15:00:00.000Z', updated_at: '2026-11-28T15:00:00.000Z' };
  const ask = { id: `${ID}:revise:2026-11-28T15:30:00.000Z`, at: '2026-11-28T15:30:00.000Z', item_key: `decision:${ID}`, label: 'Slack message', kind: 'revise', action: 'revise', text: NOTE };
  const pending = splitBoard({ decisions: [{ ...d, pending_bot: { at: ask.at, note: NOTE } }], asks: [ask], details: {} });
  const t: any = pending.topics.find((x: any) => x.keys.includes(`decision:${ID}`));
  assert.ok(t);
  assert.equal(t.open.length, 0, 'off his turn');
  assert.notEqual(t.group, 'progress', 'no in-progress state');
  assert.ok(!pending.openIds.has(ID));
  assert.ok(pending.hiddenKeys.has(`decision:${ID}`), 'hidden from the live board');
  const redrafted = splitBoard({ decisions: [{ ...d, slack: { ...d.slack, text: TEXT + ' v2' }, updated_at: '2026-11-28T15:40:00.000Z' }], asks: [ask], details: {} });
  const t2: any = redrafted.topics.find((x: any) => x.keys.includes(`decision:${ID}`));
  assert.equal(t2.group, 'you');
  assert.equal(t2.open.length, 1);
});
