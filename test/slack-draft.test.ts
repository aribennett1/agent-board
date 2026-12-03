import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { isSlackDraft, slackDraftError, SLACK_PREFIX } from '../src/slack-draft.ts';
import { slimPayload } from '../src/context.ts';
import { payloadText } from '../src/ui-routes.ts';
import { abEnv } from './helpers.ts';

const PREFIX = SLACK_PREFIX;
const TEXT = PREFIX + '\n\nThe review of [ROWS-5207](https://linear.app/rows/issue/ROWS-5207) is done.';

test('slackDraftError requires the attribution line, channel id, and a readable name', () => {
  const slack = { channel_id: 'C01234567', channel: '#qa', text: TEXT };
  assert.equal(slackDraftError({ kind: 'slack_draft', slack }), null);
  assert.equal(isSlackDraft({ kind: 'slack_draft', slack }), true);
  assert.match(slackDraftError({ kind: 'slack_draft', slack: { ...slack, text: 'Hello Slack' } }) ?? '', /must start with/);
  assert.match(slackDraftError({ kind: 'slack_draft', slack: { ...slack, channel_id: 'qa' } }) ?? '', /channel_id/);
  assert.match(slackDraftError({ kind: 'slack_draft' }) ?? '', /need a slack object/);
  assert.match(slackDraftError({ kind: 'other' }) ?? '', /kind must be slack_draft/);
});

const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') };
  }
};

const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-slack-')), 'board.db');
  open(dbPath).close();
  return dbPath;
};

const flags = [
  '--bot', 'QA', '--id', 'qa-slack-rows-5207',
  '--channel-id', 'C01234567', '--channel', '#qa-reviews',
  '--text', TEXT,
  '--why', 'QA finished the review and wants to post the result in the thread.',
  '--group', 'ROWS-5207', '--card-ref', 'https://linear.app/rows/issue/ROWS-5207/checkout-images',
  '--thread', '1732650000.123456',
  '--thread-link', 'https://rows.slack.com/archives/C01234567/p1732650000123456',
];

test('ab slack-draft writes a live card with the slack preview fields', () => {
  const db = fresh();
  const r = ab(db, 'slack-draft', ...flags);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.card.kind, 'slack_draft');
  assert.equal(r.out.card.slack.channel, '#qa-reviews');
  assert.equal(r.out.card.slack.channel_id, 'C01234567');
  assert.equal(r.out.card.slack.text, TEXT);
  assert.equal(r.out.card.slack.thread_ts, '1732650000.123456');
  const row = JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const d = row.decisions[0];
  assert.equal(d.kind, 'slack_draft');
  assert.equal(d.raised_by, 'QA');
  assert.equal(d.slack.permalink, 'https://rows.slack.com/archives/C01234567/p1732650000123456');
  assert.match(d.question, /#qa-reviews/);
  assert.equal(d.options.length, 0);
});

test('ab slack-draft adds the standing prefix when missing and refuses a missing why', () => {
  const db = fresh();
  const noPrefix = flags.map((x) => (x === TEXT ? 'Hello from QA' : x));
  const a = ab(db, 'slack-draft', ...noPrefix);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(a.out.card.slack.text, "This is Eric's bot posting on his behalf.\n\nHello from QA");
  const db2 = fresh();
  const args = flags.filter((x, i) => x !== '--why' && flags[i - 1] !== '--why');
  const b = ab(db2, 'slack-draft', ...args);
  assert.equal(b.code, 2);
  assert.match(b.stderr, /usage: ab slack-draft/);
  const row = open(db2).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json?: string } | undefined;
  assert.ok(!row?.json || JSON.parse(row.json).decisions.length === 0);
});

test('ab raise accepts kind slack_draft with a slack object', () => {
  const db = fresh();
  const r = ab(db, 'raise', '--bot', 'QA', JSON.stringify({
    id: 'qa-slack-json',
    kind: 'slack_draft',
    title: 'Slack message to #qa-reviews',
    context: 'QA finished the review and wants to post the result in the thread.',
    question: 'Send this message to #qa-reviews?',
    what_happens_after: 'If you send, QA posts this exact text to Slack once.',
    priority: 'medium',
    group: 'ROWS-5207',
    card_ref: 'https://linear.app/rows/issue/ROWS-5207/checkout-images',
    slack: { channel_id: 'C01234567', channel: '#qa-reviews', text: TEXT },
  }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.card.kind, 'slack_draft');
});

test('ab answer --action send stores the final text; decline stores the decline', () => {
  const db = fresh();
  assert.equal(ab(db, 'slack-draft', ...flags).code, 0);
  const sent = ab(db, 'answer', 'qa-slack-rows-5207', '--action', 'send', '--text', TEXT + '\nEdited by Eric.', '--by', 'app');
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal(sent.out.answer.action, 'send');
  assert.equal(sent.out.answer.text, TEXT + '\nEdited by Eric.');
  const db2 = fresh();
  assert.equal(ab(db2, 'slack-draft', ...flags).code, 0);
  const declined = ab(db2, 'answer', 'qa-slack-rows-5207', '--action', 'decline', '--by', 'app');
  assert.equal(declined.code, 0, declined.stderr);
  assert.equal(declined.out.answer.action, 'decline');
  assert.equal(declined.out.answer.answer, 'decline');
});

test('slimPayload keeps action and the unclipped Slack text; payloadText uses it', () => {
  const text = PREFIX + '\n\n' + 'x'.repeat(2000);
  const full = { event: 'decision.answered', decision_id: 'qa-slack-rows-5207', card_ref: 'https://linear.app/rows/issue/ROWS-5207', question: 'Send?', answer: 'send', answer_label: 'Send to Slack', action: 'send', text, answered_by: 'app', answered_at: 't', to_bot: 'QA', junk: 'z' };
  const s = slimPayload(full, 'QA');
  assert.equal(s.action, 'send');
  assert.equal(s.text, text);
  assert.equal(s.junk, undefined);
  assert.equal(s.answered_by, undefined);
  assert.equal(payloadText(full), text);
  assert.equal(payloadText({ event: 'decision.answered', action: 'decline', answer: 'decline', answer_label: "Don't send" }), "Don't send");
});

import { lintRaise } from '../src/raise-core.ts';
import { isSlackSendPrompt, misplacedSlackDraftError, slackPrefixUsedAsDraft } from '../src/slack-draft.ts';

const CITATION = 'It always starts with "This is Eric\'s bot posting on his behalf." and replies in the thread when there is one.';
const DRAFT_BODY = PREFIX + '\n\nSay Jane works 9 AM to 5 PM and at 1 PM asks for paid time off from 3 PM to 5 PM.';
const QUOTED_DRAFT = 'Draft for #policies-accruals-pod, not posted: "' + DRAFT_BODY + '"';

test('slackPrefixUsedAsDraft treats a short quoted mention as a citation, not a draft', () => {
  assert.equal(slackPrefixUsedAsDraft(CITATION), false);
  assert.equal(slackPrefixUsedAsDraft('The line is “' + PREFIX + '” and must stay first.'), false);
  assert.equal(slackPrefixUsedAsDraft(DRAFT_BODY), true);
  assert.equal(slackPrefixUsedAsDraft(QUOTED_DRAFT), true);
});

test('isSlackSendPrompt matches Send / Post to Slack or a #channel, not a product-ask option', () => {
  assert.equal(isSlackSendPrompt('OK, send it to #policies-accruals-pod'), true);
  assert.equal(isSlackSendPrompt('Send to Slack'), true);
  assert.equal(isSlackSendPrompt('Post to Slack'), true);
  assert.equal(isSlackSendPrompt('Send this message to #qa-reviews'), true);
  assert.equal(isSlackSendPrompt('Ask product in policies-accruals-pod (recommended)'), false);
  assert.equal(isSlackSendPrompt('Send the question to product'), false);
  assert.equal(isSlackSendPrompt('Keep refusing, no change'), false);
});

test('misplacedSlackDraftError allows slack_draft cards and citations, and refuses a draft on a regular card', () => {
  const slack = { channel_id: 'C01234567', channel: '#qa', text: TEXT };
  assert.equal(misplacedSlackDraftError({ kind: 'slack_draft', slack, question: 'Send this message to #qa?', options: [] }), null);
  assert.equal(misplacedSlackDraftError({ context: CITATION, question: 'Push Slack Send?', options: [{ id: 'a', label: 'Push' }, { id: 'b', label: "Don't push" }] }), null);
  assert.equal(misplacedSlackDraftError({ context: 'Should we ask product whether the cap is per date?', question: 'Ask product in #policies-accruals-pod?', options: [{ id: 'a', label: 'Ask product' }, { id: 'b', label: 'Decide here' }] }), null);
  assert.match(misplacedSlackDraftError({ draft: DRAFT_BODY, question: 'Should the same-day sick day question go to product?', options: [{ id: 'a', label: 'Send the question to product' }] }) ?? '', /ab slack-draft/);
  assert.match(misplacedSlackDraftError({ text: QUOTED_DRAFT, question: 'Ask product about the rest of Jane\'s shift, or keep refusing?', options: [{ label: 'Ask product in policies-accruals-pod (recommended)' }, { label: 'Keep refusing, push back on Bugbot' }] }) ?? '', /ab slack-draft/);
  assert.match(misplacedSlackDraftError({ text: 'Here is the draft. Nothing is sent yet:\n\n' + DRAFT_BODY, question: 'Send this question to product in policies-accruals-pod?', options: [{ label: 'OK, send it to #policies-accruals-pod' }, { label: 'Change the wording first' }] }) ?? '', /ab slack-draft/);
  assert.match(misplacedSlackDraftError({ question: 'Send this message to #qa-reviews?', options: [{ label: 'Send to Slack' }, { label: "Don't send" }] }) ?? '', /ab slack-draft/);
});

const card = (extra: Record<string, unknown> = {}) => ({
  id: 'engineer-shape-ok',
  title: 'Time off on a started shift',
  context: 'Bugbot asked whether an employee can request the rest of a shift that has already started.',
  question: 'Keep refusing time off on a started shift?',
  what_happens_after: 'A yes means a pushback note comes back; a no means we change the validation.',
  options: [{ id: 'a', label: 'Keep refusing' }, { id: 'b', label: 'Change the validation' }],
  priority: 'medium',
  group: 'ROWS-5088',
  card_ref: 'https://linear.app/rows/issue/ROWS-5088/time-off',
  raised_by: 'Engineer',
  ...extra,
});

test('lintRaise and ab raise --check refuse a Slack draft on a regular card and write nothing', () => {
  const bad = card({ id: 'engineer-slack-misuse', context: 'Here is the draft, not posted:\n\n' + DRAFT_BODY });
  const lint = lintRaise(structuredClone(bad), 'raise');
  assert.equal(lint?.rule, 'use_slack_draft');
  assert.match(lint?.msg ?? '', /ab slack-draft/);
  const db = fresh();
  const check = ab(db, 'raise', '--check', '--bot', 'Engineer', JSON.stringify(bad));
  assert.equal(check.code, 1, check.stderr);
  assert.match(check.stderr, /ab slack-draft/);
  const row = open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json?: string } | undefined;
  assert.ok(!row?.json || JSON.parse(row.json).decisions.length === 0);
  const real = ab(db, 'raise', '--bot', 'Engineer', JSON.stringify(bad));
  assert.equal(real.code, 2, real.stderr);
  assert.match(real.stderr, /ab slack-draft/);
  const after = open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json?: string } | undefined;
  assert.ok(!after?.json || JSON.parse(after.json).decisions.length === 0);
});

test('ab raise --check still accepts a real slack_draft and a regular card that only cites the prefix', () => {
  const db = fresh();
  const cite = card({ id: 'engineer-cite-prefix', context: 'Tapping Send posts your text. ' + CITATION + ' Nothing has been posted yet, so check the first Send.' });
  const ok = ab(db, 'raise', '--check', '--bot', 'Engineer', JSON.stringify(cite));
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.out.check, true);
  const draft = ab(db, 'raise', '--check', '--bot', 'QA', JSON.stringify({
    id: 'qa-slack-json-check',
    kind: 'slack_draft',
    title: 'Slack message to #qa-reviews',
    context: 'QA finished the review and wants to post the result in the thread.',
    question: 'Send this message to #qa-reviews?',
    what_happens_after: 'If you send, QA posts this exact text to Slack once.',
    priority: 'medium',
    group: 'ROWS-5207',
    card_ref: 'https://linear.app/rows/issue/ROWS-5207/checkout-images',
    slack: { channel_id: 'C01234567', channel: '#qa-reviews', text: TEXT },
  }));
  assert.equal(draft.code, 0, draft.stderr);
});

test('ab reply and ab reply --check refuse a Slack draft on a regular card and write nothing', () => {
  const db = fresh();
  const raised = ab(db, 'raise', '--bot', 'Engineer', JSON.stringify(card({ id: 'engineer-reply-host' })));
  assert.equal(raised.code, 0, raised.stderr);
  const args = ['reply', 'engineer-reply-host', 'Here is the draft for #policies-accruals-pod. Nothing is sent yet:\n\n' + DRAFT_BODY, '--question', 'Send this question to product in policies-accruals-pod?', '--context', 'You chose to ask product. Nothing goes to Slack until you OK this draft on a Slack Send card.', '--option', 'OK, send it to #policies-accruals-pod', '--option', 'Change the wording first'];
  const check2 = ab(db, 'reply', '--check', ...args.slice(1));
  assert.equal(check2.code, 1, check2.stderr);
  assert.match(check2.stderr, /ab slack-draft/);
  const real = ab(db, ...args);
  assert.equal(real.code, 2, real.stderr);
  assert.match(real.stderr, /ab slack-draft/);
  const row = JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  const thread = row.details?.['decision:engineer-reply-host']?.thread ?? [];
  assert.equal(thread.length, 0);
  const ok = ab(db, 'reply', 'engineer-reply-host', 'Product only answered about time that already started, not the part of the shift still ahead.');
  assert.equal(ok.code, 0, ok.stderr);
  const after = JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  assert.equal(after.details['decision:engineer-reply-host'].thread.length, 1);
});
