import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { lintRaise, raiseShapeError } from '../src/raise-core.ts';
import { writeCard, type NewCard } from '../src/card-write.ts';
import { abEnv, PRC_SHOWS } from './helpers.ts';

// The one raise implementation (src/raise-core.ts): `ab raise` and the script cards use the same rules and the same atomic board write.

type Json = Record<string, any>;
const base = (o: Json = {}): NewCard => ({
  id: 'engineer-core-1', raised_by: 'Engineer', priority: 'medium', title: 'A fine card title', card_ref: null,
  context: 'A new note arrived on the totals code and Engineer is looking into it.', question: 'Which way should totals round?',
  what_happens_after: 'Engineer applies the choice and updates the code.', options: [{ id: 'a', label: 'Round up' }, { id: 'b', label: 'Round down' }], ...o,
}) as NewCard;
const boardIds = (db: DatabaseSync): string[] => (JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json).decisions as Json[]).map((d) => d.id);

test('a script card is refused by the rules ab raise has, not a weaker copy', () => {
  const db = open(':memory:');
  const bad = (o: Json) => writeCard(db, base({ id: 'engineer-core-bad', ...o }), new Date());
  // each of these passes the old hand-written script check and fails `ab raise`
  assert.equal(bad({ question: 'Should the PR go in?' }).ok, false, 'vague question');
  assert.equal(bad({ context: 'A note arrived.\n\n' + 'x'.repeat(300) }).ok, false, 'paragraph over 280');
  assert.equal(bad({ group: 'rows-backend#12', card_ref: 'https://example.com/x' }).ok, false, 'PR group needs a GitHub PR link');
  assert.equal(bad({ card_ref: 'https://github.com/ROWSHR/rows-backend/pull/12' }).ok, false, 'a PR link needs its group');
  assert.equal(bad({ group: 'rows-backend#12', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/12' }).ok, true);
  assert.equal(boardIds(db).length, 1, 'refused cards write nothing');
  // the same function ab raise calls says so
  assert.equal(lintRaise({ ...base({ id: 'engineer-core-2', question: 'Should the PR go in?' }) }, 'raise')?.rule, 'vague_question');
  assert.equal(raiseShapeError({ ...base(), raised_by: 'QA' }, 'raise')?.rule, 'bad_id_prefix');
});

test('only a script may write a statement card; ab raise still refuses kind statement', () => {
  const d = { ...base({ id: 'engineer-core-3', kind: 'statement', options: [] }) };
  assert.equal(raiseShapeError({ ...d }, 'raise')?.rule, 'bad_slack_draft');
  assert.equal(raiseShapeError({ ...d }, 'raise', true), null);
});

test('a script card and ab raise in its own process never lose each other\'s write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-core-'));
  const path = join(dir, 'board.db');
  open(path).close();
  const env = abEnv({ AGENT_BOARD_DB: path, AB_NO_SERVER: '1', AB_FILE: '', AGENT_BOT: 'QA' });
  const cli = (n: number) => new Promise<number | null>((done) => {
    const card = base({ id: `qa-core-${n}`, raised_by: 'QA' });
    const p = spawn(process.execPath, ['bin/ab.mjs', 'raise', '--bot', 'QA', JSON.stringify(card)], { env, stdio: 'ignore' });
    p.on('close', done);
  });
  const db = open(path);
  const running = Promise.all([1, 2, 3, 4, 5, 6].map(cli));
  let n = 0;
  let live = true;
  running.then(() => { live = false; });
  while (live || n < 6) {
    assert.equal(writeCard(db, base({ id: `engineer-core-s${n}` }), new Date()).ok, true);
    n++;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.deepEqual(await running, [0, 0, 0, 0, 0, 0]);
  const ids = new Set(boardIds(db));
  for (let i = 1; i <= 6; i++) assert.ok(ids.has(`qa-core-${i}`), `qa-core-${i} survived`);
  for (let i = 0; i < n; i++) assert.ok(ids.has(`engineer-core-s${i}`), `engineer-core-s${i} survived`);
  assert.equal(ids.size, 6 + n);
});

test('glance.ticket is required only when the card has a ticket', () => {
  const glance = {
    asking: 'Whether to go ahead with this change.',
    outcomes: [{ id: 'a', happens: 'The change is applied as written.' }, { id: 'b', happens: 'Nothing is applied yet.' }],
  };
  const setup = { ...base({ id: 'grok-core-glance', raised_by: 'Grok Bot' }), glance };
  delete (setup as Json).card_ref;
  assert.equal(lintRaise(setup, 'raise'), null);
  const ticket = { ...base({ id: 'planner-core-glance', raised_by: 'Planner', group: 'ROWS-5207', card_ref: 'https://linear.app/rows/issue/ROWS-5207/checkout-images' }), glance };
  const bad = lintRaise(ticket, 'raise');
  assert.equal(bad?.ok, false);
  assert.match(bad?.msg ?? '', /glance\.ticket needs an id/);
  assert.equal(lintRaise({ ...ticket, glance: { ticket: { id: 'ROWS-5207', summary: 'Checkout page loads images at full size.' }, ...glance } }, 'raise'), null);
});

test('a nested glance.ticket { ticket: { id, summary } } is refused, even on a card with no Linear ticket', () => {
  const glance = {
    asking: 'Whether the PTO chip should hide fully for viewers without pay access.',
    outcomes: [{ id: 'post', happens: 'Reply posted on the thread as written.' }, { id: 'leave', happens: 'Nothing is posted on GitHub.' }],
    ticket: { ticket: { id: 'ROWS-4410', summary: 'Approved time off shows on the timecard' } },
  };
  const card = { ...base({ id: 'engineer-prc-2027-4740143140', raised_by: 'Engineer', group: 'rows-backend#2027', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2027' }), glance, options: [{ id: 'post', label: 'Post the reply' }, { id: 'leave', label: 'Leave it' }] };
  const bad = lintRaise(card, 'raise');
  assert.equal(bad?.ok, false);
  assert.match(bad?.msg ?? '', /glance\.ticket should be \{id, summary\}/);
});

test('a real card naming a comment supersedes its leftover placeholder; others, self re-raises and statements do not', () => {
  const db = open(':memory:');
  const URL = 'https://github.com/ROWSHR/rows-backend/pull/2014#discussion_r99';
  const PH = 'engineer-prc-2014-99';
  const phCard = (id = PH, o: Json = {}) => base({ id, kind: 'statement', options: [], card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2014', group: 'rows-backend#2014', context: `A new review note arrived on the totals code and Engineer is looking into it. ${URL}`, ...o });
  const supersededBy = (id: string) => (JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json).decisions as Json[]).find((d) => d.id === id)?.superseded_by;
  assert.ok(writeCard(db, phCard(), new Date()).ok);
  assert.ok(writeCard(db, phCard('engineer-prc-2014-98', { context: 'A new review note arrived on the totals code and Engineer is looking into it. https://github.com/ROWSHR/rows-backend/pull/2014#discussion_r98' }), new Date()).ok);
  assert.ok(writeCard(db, phCard('engineer-core-st', { context: `A new review note arrived on the totals code and Engineer is looking into it. ${URL}` }), new Date()).ok);
  assert.equal(supersededBy(PH), undefined, 'a statement does not supersede');
  assert.ok(writeCard(db, base({ id: PH, context: `A new review note arrived on the totals code and this asks about it. ${URL}${PRC_SHOWS}`, card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2014', group: 'rows-backend#2014' }), new Date(), { replace: true }).ok);
  assert.equal(supersededBy(PH), undefined, 're-raising the placeholder id does not self-supersede');
  assert.ok(writeCard(db, phCard(`${PH}-2`), new Date()).ok);
  assert.ok(writeCard(db, base({ id: 'engineer-core-real', context: `A new review note arrived on the totals code and this asks about it. ${URL}` }), new Date()).ok);
  assert.equal(supersededBy(`${PH}-2`), 'engineer-core-real');
  assert.equal(supersededBy('engineer-prc-2014-98'), undefined, 'a different comment is left alone');
});

test('a card with no options, no post_comments and "No answer needed" is refused nothing_to_answer', () => {
  const notice = { options: [], what_happens_after: 'No answer needed; Engineer keeps going.' };
  const bad = lintRaise({ ...base({ id: 'engineer-core-fyi', ...notice }) }, 'raise');
  assert.equal(bad?.rule, 'nothing_to_answer');
  assert.match(bad!.msg, /nothing for Eric to answer: post it with ab say --ref engineer-core-fyi/);
  const noOptions = { ...base({ id: 'engineer-core-fyi2', what_happens_after: 'no ANSWER needed here, just so you know.' }) } as Json;
  delete noOptions.options;
  assert.equal(lintRaise(noOptions, 'raise')?.rule, 'nothing_to_answer', 'missing options counts as none; case-insensitive');
  // something to pick, something to post, or free text: not this rule
  assert.notEqual(lintRaise({ ...base({ id: 'engineer-core-fyi3', what_happens_after: 'No answer needed unless you disagree.' }) }, 'raise')?.rule, 'nothing_to_answer');
  assert.notEqual(lintRaise({ ...base({ id: 'engineer-core-fyi4', ...notice, post_comments: [{ path: 'a.php', line: 1, body: 'x' }] }) }, 'raise')?.rule, 'nothing_to_answer');
  assert.notEqual(lintRaise({ ...base({ id: 'engineer-core-fyi5', ...notice, allowCustom: true }) }, 'raise')?.rule, 'nothing_to_answer');
  assert.notEqual(lintRaise({ ...base({ id: 'engineer-core-fyi6', options: [] }) }, 'raise')?.rule, 'nothing_to_answer');
});

// Engineer's new reply card engineer-prc-2027-4879712503 (Dec 10 2026 ~5 PM ET) was refused as edit_card_fields because an option said
// "Change the fix or reply". Only a card that really edits a posted comment needs current_text.
test('isPostedCommentEditCard: a new reply with loose fix/reply wording is not an edit card; a posted id, edit kind or repost option is', async () => {
  const { isPostedCommentEditCard, editCardError } = await import('../src/raise-core.ts');
  const reply = {
    id: 'engineer-prc-2027-111', title: 'Reply on the guard comment', question: 'Post this reply to the reviewer comment?',
    what_happens_after: 'If you pick Post the board posts the reply. Nothing is built or posted otherwise.', post_text: 'Good catch, fixed in abc1234.',
    answers_comment: { author: 'reviewer', pr: 2027, url: 'https://github.com/ROWSHR/rows-backend/pull/2027#discussion_r111', body: 'This guard looks wrong.' },
    options: [{ id: 'post', label: 'Post' }, { id: 'change', label: 'Change the fix or reply' }, { id: 'skip', label: "Don't post" }],
  };
  assert.equal(isPostedCommentEditCard(reply), false);
  assert.equal(editCardError(reply), null);
  assert.equal(isPostedCommentEditCard({ ...reply, kind: 'comment_edit' }), true);
  assert.equal(isPostedCommentEditCard({ ...reply, edit_comment_id: 4879712503 }), true);
  assert.equal(isPostedCommentEditCard({ ...reply, options: [...reply.options, { id: 'repost', label: 'Delete and repost' }] }), true);
  assert.equal(isPostedCommentEditCard({ ...reply, options: [{ id: 'post', label: 'Post' }, { id: 'keep', label: 'Leave as posted' }] }), true);
  assert.match(String(editCardError({ ...reply, kind: 'comment_edit' })), /current_text/);
});
