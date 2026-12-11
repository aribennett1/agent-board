import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { CARD_KINDS, cardKindOf, claimClosesCard, isCleared, isHomeQuestion, isYourTurn, reraise, saidOf, type CardKind } from '../src/card-lifecycle.ts';
import { recordResponse } from '../src/answered.ts';
import { splitBoard } from '../src/board-view.ts';
import { SLACK_PREFIX } from '../src/slack-draft.ts';
import { abEnv } from './helpers.ts';

// One card lifecycle for every card kind (src/card-lifecycle.ts): Eric's note clears the card (off his turn, hidden from
// the board), and the bot re-raising the same id with a changed ask brings it back as his turn with an empty note box.
// The fixtures are keyed by CARD_KINDS, so a new kind with no fixture fails here (and in the UI twin of this test).

type Json = Record<string, any>;
const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') };
  }
};
const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-lifecycle-')), 'board.db');
  open(dbPath).close();
  return dbPath;
};
const boardOf = (db: string) => JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
const ok = (r: { code: number; stderr: string }, what: string) => assert.equal(r.code, 0, `${what}: ${r.stderr}`);
let tick = 0;
const soon = () => new Date(Date.now() + (tick += 1)).toISOString();

const CONTEXT = 'The checkout page is slow because it loads every product image at full size before the page can be used.';
const base = (id: string, v: 1 | 2, extra: Json = {}) => ({
  id, title: v === 1 ? 'Checkout image compression' : 'Checkout image compression, smaller scope',
  context: v === 1 ? CONTEXT : `${CONTEXT} Only the product grid needs it now.`,
  question: v === 1 ? 'Should we compress the images?' : 'Should we compress only the grid images?',
  what_happens_after: 'The assistant starts compressing them.',
  options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'Hold' }], priority: 'medium', group: 'ROWS-5207',
  card_ref: 'https://linear.app/rows/issue/ROWS-5207/checkout-images', ...extra,
});
const writtenAnswer = (id: string, text: string) => ({ event: 'decision.answered', decision_id: id, answer: 'custom', answer_label: text, custom_text: text, answered_by: 'app', answered_at: soon() });
const threadAnswer = (key: string, question: string, text: string) => ({ event: 'item.message', message_id: `m-${tick += 10}`, item_id: key.split(':')[1], item_section: 'tickets', item_title: key, text: `Answer to "${question}": ${text}`, sent_at: soon() });

type Fixture = {
  // The item the card or question sits on, and the uid prefix of its open question on Home.
  key: string;
  uid: string;
  // The bot raises it (v1) and re-raises the same id with a changed ask (v2).
  raise: (db: string, v: 1 | 2) => { code: number; stderr: string };
  // Eric's note, as the webhook forwarder records it (ab ask).
  note: (db: string) => Json;
  // The stored card, for card kinds (thread and plan questions live in details).
  card?: (b: Json) => Json | undefined;
};

const card = (id: string) => (b: Json) => b.decisions.find((d: Json) => d.id === id);
const answersComment = (pr: number) => ({ author: 'sam', pr, repo: 'rows-backend', path: 'app/Report.php', line: 10, url: `https://github.com/ROWSHR/rows-backend/pull/${pr}#discussion_r1`, body: 'Why does this drop the timezone?' });
const FIXTURES: Record<CardKind, Fixture> = {
  decision: {
    key: 'decision:planner-images', uid: 'decision:planner-images', card: card('planner-images'),
    raise: (db, v) => ab(db, 'raise', '--bot', 'Planner', JSON.stringify(base('planner-images', v))),
    note: () => writtenAnswer('planner-images', 'Only the grid, please.'),
  },
  slack_draft: {
    key: 'decision:engineer-slack-5300', uid: 'decision:engineer-slack-5300', card: card('engineer-slack-5300'),
    raise: (db, v) => ab(db, 'slack-draft', '--bot', 'Engineer', '--id', 'engineer-slack-5300', '--channel-id', 'C01234567', '--channel', '#rowsone-product',
      '--text', `${SLACK_PREFIX}\n\n${v === 1 ? 'The review is done.' : 'Shipped.'}`, '--why', 'Engineer wants to tell product the fix shipped.',
      '--group', 'ROWS-5300', '--card-ref', 'https://linear.app/rows/issue/ROWS-5300/x'),
    note: () => ({ event: 'decision.answered', decision_id: 'engineer-slack-5300', answer: 'revise', answer_label: "Revise the draft (don't send)", action: 'revise', text: 'Shorter please.', answered_by: 'app', answered_at: soon(), to_bot: 'Engineer' }),
  },
  review_findings: {
    key: 'decision:qa-review-1986', uid: 'decision:qa-review-1986#f1', card: card('qa-review-1986'),
    raise: (db, v) => ab(db, 'raise', '--bot', 'QA', JSON.stringify({
      id: 'qa-review-1986', title: 'Review of PR 1986',
      context: 'QA found one thing to post on the pull request about the logging handler and its tests.',
      question: 'Which of these comments should be posted?', what_happens_after: 'The ones you post go to GitHub.',
      options: [], group: 'rows-backend#1986', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1986', priority: 'medium',
      post_comments: [{ n: 1, label: '#1 reflection in tests', path: 'tests/A.php', line: 10, severity: 'low', context: 'Story for Eric.', body: v === 1 ? 'Use the public method.' : 'Call the public method instead of reflection.' }],
    })),
    note: () => ({ event: 'review.answer', decision_id: 'qa-review-1986:1', card_id: 'qa-review-1986', repo: 'rows-backend', pr: 1986, comment_id: '1', finding: 1, action: 'note', text: 'Soften this.', path: 'tests/A.php', line: 10, answered_at: soon() }),
  },
  github_post: {
    key: 'decision:qa-reply-77', uid: 'decision:qa-reply-77', card: card('qa-reply-77'),
    raise: (db, v) => ab(db, 'raise', '--bot', 'QA', JSON.stringify({
      ...base('qa-reply-77', v, { group: 'rows-backend#77', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/77' }),
      title: v === 1 ? 'Reply on PR 77' : 'Reply on PR 77, shorter',
      question: v === 1 ? 'Post this reply on PR 77?' : 'Post this shorter reply on PR 77?',
      options: [{ id: 'post', label: 'Post it' }, { id: 'skip', label: "Don't post" }],
      fix_sha: 'abc1234', post_text: v === 1 ? 'Thanks, fixed in the latest commit.' : 'Fixed, thanks.', answers_comment: answersComment(77),
    })),
    note: () => writtenAnswer('qa-reply-77', 'Mention the test too.'),
  },
  comment_edit: {
    key: 'decision:qa-edit-78', uid: 'decision:qa-edit-78', card: card('qa-edit-78'),
    raise: (db, v) => ab(db, 'raise', '--bot', 'QA', JSON.stringify({
      ...base('qa-edit-78', v, { group: 'rows-backend#78', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/78' }),
      title: v === 1 ? 'Edit my comment on PR 78' : 'Edit my comment on PR 78 again',
      question: v === 1 ? 'Update the comment on PR 78?' : 'Update the comment on PR 78 with the new wording?',
      options: [{ id: 'edit', label: 'Update it' }, { id: 'keep', label: 'Keep it' }],
      current_text: 'This looks wrong.', post_text: v === 1 ? 'This looks wrong; see line 10.' : 'Line 10 drops the timezone.', answers_comment: answersComment(78),
      what_happens_after: 'The bot will edit the comment on GitHub in place.',
    })),
    note: () => writtenAnswer('qa-edit-78', 'Say which timezone.'),
  },
  push: {
    key: 'decision:engineer-push-79', uid: 'decision:engineer-push-79', card: card('engineer-push-79'),
    raise: (db, v) => (ab(db, 'stamp', 'rows-backend#79', v === 1 ? 'abc1234' : 'def5678'), ab(db, 'raise', '--bot', 'Engineer', JSON.stringify({
      ...base('engineer-push-79', v, { group: 'rows-backend#79', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/79' }),
      title: v === 1 ? 'Push the fix to PR 79' : 'Push the smaller fix to PR 79',
      question: v === 1 ? 'Push the fix to the PR 79 branch?' : 'Push the smaller fix to the PR 79 branch?',
      options: [{ id: 'push', label: 'Push it' }, { id: 'squash', label: 'Squash the commits, then push' }, { id: 'hold', label: 'Hold' }], sha: v === 1 ? 'abc1234' : 'def5678',
    }))),
    note: () => writtenAnswer('engineer-push-79', 'Squash it first.'),
  },
  undo_pass: {
    // The group's stamp is an older commit: the undo-pass card's commit cannot be stamped until Eric passes it, and it still shows.
    key: 'decision:engineer-undo-80', uid: 'decision:engineer-undo-80', card: card('engineer-undo-80'),
    raise: (db, v) => (ab(db, 'stamp', '#80', 'fff0001'), ab(db, 'raise', '--bot', 'Engineer', JSON.stringify({
      ...base('engineer-undo-80', v, { group: '#80', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/80' }),
      kind: 'undo_pass', sha: v === 1 ? 'abc1234' : 'def5678',
      title: v === 1 ? 'Lunch fix needs a one-time undo pass' : 'Smaller lunch fix needs a one-time undo pass',
      question: v === 1 ? 'Let the undo check pass this hunk once on the PR 80 branch?' : 'Let the undo check pass this smaller hunk once on the PR 80 branch?',
      options: [{ id: 'pass-once-and-push', label: 'Pass once and push' }, { id: 'hold', label: 'Hold' }],
      undo_pass: { pr: 80, hunks: [{ path: 'app/Lunch.php', lines: '-4,2 +4,3', sample_lines: ['-  $skip = false;'] }] },
    }))),
    note: () => writtenAnswer('engineer-undo-80', 'Explain the second hunk.'),
  },
  assistant: {
    key: 'decision:eggbot-rule-9', uid: 'decision:eggbot-rule-9', card: card('eggbot-rule-9'),
    raise: (db, v) => ab(db, 'assistant', '--bot', 'dr eggbot', JSON.stringify({
      ...base('eggbot-rule-9', v),
      title: v === 1 ? 'QA keeps skipping the context' : 'QA keeps skipping the context on reviews',
      options: [{ id: 'apply', label: 'Apply it' }, { id: 'no', label: "Don't apply" }],
      bot: 'QA', rule: 'Every finding carries a context story.', seen: v === 1 ? 'Two findings had none.' : 'Three findings had none.', proposed_fix: 'Refuse a raise without it.',
    })),
    note: () => writtenAnswer('eggbot-rule-9', 'Only for new findings.'),
  },
  thread_question: {
    // A thread question is re-raised by asking the same Qn again on the item (ab reply mints a fresh question id).
    key: 'ticket:ROWS-5400', uid: 'ticket:ROWS-5400#',
    raise: (db, v) => ab(db, 'reply', 'ticket:ROWS-5400', '--bot', 'Planner', v === 1 ? 'One thing first.' : 'Thanks, one more round.', '--question', v === 1 ? 'Q1: Which range should be the default?' : 'Q1: Which range, now that weekends are out?',
      '--context', 'The report picks a default date range when the page opens.', '--option', 'This week', '--option', 'This month'),
    note: () => threadAnswer('ticket:ROWS-5400', 'Q1: Which range should be the default?', 'Whatever the last pick was.'),
  },
  plan_question: {
    key: 'ticket:ROWS-5401', uid: 'ticket:ROWS-5401#plan-Q1',
    // Plan questions sit in an item's details; the item has a thread, so Home shows it. Re-raised by ab detail, same id.
    raise: (db, v) => {
      if (v === 1) { const r = ab(db, 'reply', 'ticket:ROWS-5401', '--bot', 'Planner', 'The plan is up.'); if (r.code) return r; }
      return ab(db, 'detail', 'ticket:ROWS-5401', JSON.stringify({ questions: [{ id: 'Q1', question: v === 1 ? 'Should the export include archived rows?' : 'Should the export include archived rows from this year?' }] }));
    },
    note: () => ({ event: 'item.message', message_id: `m-${tick += 10}`, item_id: 'ROWS-5401', item_section: 'tickets', item_title: 'ROWS-5401', text: 'ROWS-5401 Q1: Leave them out.', sent_at: soon() }),
  },
};

/** His turn on this item, as Home shows it: an open question with the item's uid (cards: also open by the lifecycle). */
function yourTurn(f: Fixture, b: Json): boolean {
  const s = splitBoard(b);
  const open = s.topics.some((t: Json) => (t.open ?? []).some((q: Json) => q.uid.startsWith(f.uid)));
  const c = f.card?.(b);
  if (c) assert.equal(isYourTurn(c) || Boolean(c.post_comments?.length), open || Boolean(c.post_comments?.length), 'lifecycle and Home agree');
  return open;
}
/** Hidden: no open question for it anywhere; a card is cleared by the lifecycle and its topic left out of the live board. */
function hidden(f: Fixture, b: Json): boolean {
  const s = splitBoard(b);
  const c = f.card?.(b);
  if (yourTurn(f, b)) return false;
  if (!c) return true;
  return !s.openIds.has(c.id) && s.hiddenKeys.has(f.key) && (isCleared(c) || s.decisions.find((d: Json) => d.id === c.id)?.settled === true);
}

test('every card kind has a lifecycle fixture, and cardKindOf names each card fixture by its kind', () => {
  assert.deepEqual(Object.keys(FIXTURES).sort(), [...CARD_KINDS].sort());
  for (const kind of CARD_KINDS) {
    const f = FIXTURES[kind];
    if (!f.card) continue;
    const db = fresh();
    ok(f.raise(db, 1), kind);
    assert.equal(cardKindOf(f.card(boardOf(db))!), kind, `${kind} fixture is classified as ${kind}`);
  }
});

for (const kind of CARD_KINDS) {
  test(`${kind}: his note clears it (off his turn, hidden); a re-raise of the same id brings it back as his turn`, () => {
    const f = FIXTURES[kind];
    const db = fresh();
    ok(f.raise(db, 1), `${kind} raise`);
    assert.equal(yourTurn(f, boardOf(db)), true, 'raised: his turn');

    const p = f.note(db);
    assert.equal(saidOf(p)?.said, 'note', 'the shared lifecycle reads it as a note');
    ok(ab(db, 'ask', JSON.stringify(p)), `${kind} note`);
    const after = boardOf(db);
    assert.equal(yourTurn(f, after), false, 'his note: off his turn');
    assert.equal(hidden(f, after), true, 'his note: hidden');
    // No answer heal or settle pass turns his note into anything else.
    ok(ab(db, 'heal-answers'), 'heal');
    assert.equal(hidden(f, boardOf(db)), true, 'still hidden after heal-answers');

    ok(f.raise(db, 2), `${kind} re-raise`);
    const back = boardOf(db);
    assert.equal(yourTurn(f, back), true, 're-raised: his turn again');
    const c = f.card?.(back);
    if (c) {
      assert.equal(back.decisions.filter((d: Json) => d.id === c.id).length, 1, 'same card, same id');
      assert.equal(c.answer, undefined, 'no old answer on the fresh card');
      assert.equal(c.pending_bot, undefined, 'no parked note on the fresh card');
      // His old words stay as history.
      assert.ok(back.asks.some((a: Json) => a.item_key === f.key), 'his note is kept as history');
      ok(ab(db, 'heal-answers'), 'heal');
      assert.equal(yourTurn(f, boardOf(db)), true, 'heal-answers does not close the fresh card with the old note');
    }
  });
}

test('a final answer is never reopened by a re-raise, and an unchanged re-raise after a note does not reopen', () => {
  const db = fresh();
  const f = FIXTURES.decision;
  ok(f.raise(db, 1), 'raise');
  ok(ab(db, 'ask', JSON.stringify({ event: 'decision.answered', decision_id: 'planner-images', answer: 'a', answer_label: 'Yes', answered_by: 'app', answered_at: soon() })), 'answer');
  const r = f.raise(db, 2);
  assert.equal(r.code, 4);
  assert.match(r.stderr, /already answered; never restore/);

  const db2 = fresh();
  ok(f.raise(db2, 1), 'raise');
  ok(ab(db2, 'ask', JSON.stringify(f.note(db2))), 'note');
  const same = f.raise(db2, 1);
  assert.equal(same.code, 4, 'unchanged ask after his written answer');
  assert.match(same.stderr, /changes nothing he would read.*Terminal \(exit 4\)/);
  assert.equal(hidden(f, boardOf(db2)), true);
});

test('every answer path goes through the shared lifecycle: one verdict per payload, one reraise rule per card', () => {
  // Each kind's note is read by saidOf, recorded by recordResponse, and judged by isCleared; no kind has its own rule.
  for (const kind of CARD_KINDS) {
    const f = FIXTURES[kind];
    const db = fresh();
    ok(f.raise(db, 1), kind);
    const b = boardOf(db);
    const p = f.note(db);
    assert.equal(saidOf(p)?.said, 'note', kind);
    if (!f.card) continue;
    const before = structuredClone(f.card(b))!;
    const { settled } = recordResponse(b, p);
    assert.equal(settled, true, `${kind}: recordResponse changes the card`);
    const c = f.card(b)!;
    const cleared = isCleared(c) || (c.post_comments ?? []).every((x: Json) => x.pending_bot);
    assert.equal(cleared, true, `${kind}: cleared by the lifecycle`);
    const next = { ...structuredClone(before), question: `${before.question} (changed)` };
    const v = reraise(c, next);
    assert.equal(v.ok, true, kind);
  }
  // Final answers of every shape are answers, never notes; a revise is a note and never stores an answer.
  assert.equal(saidOf({ event: 'decision.answered', answer: 'a', answer_label: 'Yes' })?.said, 'answer');
  assert.equal(saidOf({ event: 'decision.answered', action: 'send', text: 'x' })?.said, 'answer');
  assert.equal(saidOf({ event: 'decision.answered', action: 'decline' })?.said, 'answer');
  assert.equal(saidOf({ event: 'review.answer', action: 'post' })?.said, 'answer');
  assert.deepEqual(saidOf({ event: 'decision.answered', action: 'revise', text: ' fix it ', answered_at: 't' }), { said: 'note', at: 't', text: 'fix it', revise: true });
  assert.equal(saidOf({ event: 'decision.clarify' }), null);
});

test('claimClosesCard: a claim from before a re-raise no longer closes the card; same copy or unknown times still do', () => {
  const card = { id: 'planner-card-9', reraised_at: '2026-11-30T10:00:00.000Z' };
  assert.equal(claimClosesCard('2026-11-30T09:59:59.999Z', card), false, 'claim on the old copy');
  assert.equal(claimClosesCard('2026-11-30T10:00:00.000Z', card), true, 'claim on the current copy');
  assert.equal(claimClosesCard('2026-11-30T10:05:00.000Z', card), true);
  assert.equal(claimClosesCard('2026-11-30T09:00:00.000Z', { id: 'planner-card-9' }), true, 'never re-raised');
  assert.equal(claimClosesCard('2026-11-30T09:00:00.000Z', undefined), true, 'card gone');
  assert.equal(claimClosesCard('not a time', card), true);
});

test('Home hides an engineer-prc statement placeholder and shows a question or Post card on that id', () => {
  const id = 'engineer-prc-2014-99';
  assert.equal(isHomeQuestion({ id, kind: 'statement' }), false);
  assert.equal(isHomeQuestion({ id, question: 'Which way?' }), true);
  assert.equal(isHomeQuestion({ id, post_text: 'Thanks, fixed.' }), true);
});

test('reraise on a final answer refuses and is terminal: no new-id advice, only a reply with --status', () => {
  const prev = { id: 'engineer-push-1', question: 'Push abc1234?', answer: { answer: 'push' } };
  const v = reraise(structuredClone(prev), { id: 'engineer-push-1', question: 'Push def5678?' });
  assert.equal(v.ok, false);
  if (v.ok) return;
  assert.equal(v.rule, 'answered');
  assert.doesNotMatch(v.reason, /new (?:card )?id/i);
  assert.match(v.reason, /Terminal \(exit 4\)/);
  assert.match(v.reason, /ab reply <id> "text" --status/);
});
