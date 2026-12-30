// A repeat QA FAIL statement is dropped (card eggbot-bots-wasted-wakes-summaries-devmerge, Eric, Dec 30 2026 10:21 AM ET): src/qa-repeat-fail.ts via
// postNotice, the call `ab say --bot QA` makes. The texts below follow #1942 activities 4726 (4670e1d FAIL), 4780 (8690be0 FAIL), 5011 (6d68934
// "FAIL, unchanged"), 5039 (6862cda FAIL with "New: ...") and #2526 4879 / 4912 / 4925 as described on the card; the fixtures carry no activity
// texts, so the wording is paraphrased around the quoted parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { postNotice } from '../src/notices.ts';
import { isFailStatement, namesNewFinding } from '../src/qa-repeat-fail.ts';
import { hydrateRows } from '../src/review-rows.ts';

type Json = Record<string, any>;
const LINK = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;
const T0 = Date.parse('2026-12-29T15:00:00.000Z');
const HOUR = 3_600_000;
const C14 = { id: 'c14', severity: 'medium', path: 'app/Services/Timecard/SalariedStandardHours.php', line: 88, body: 'Salaried Regular rates still show in the pay breakdown.', status: 'pending' };
const C17 = { id: 'c17', severity: 'low', path: 'tests/Feature/TimeAndAttendance/SalariedStandardHoursTest.php', line: 40, body: 'The test never asserts the hidden rate.', status: 'pending' };
const C18 = { id: 'c18', severity: 'medium', path: 'app/Services/Timecard/PrimaryPositionSwitch.php', line: 12, body: 'The day of a primary position switch is paid twice.', status: 'pending' };

function setup(reviews: Json[], asks: Json[] = []) {
  const db = open(':memory:');
  const put = (rs: Json[], as: Json[] = asks) => db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now') ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify({ decisions: [], asks: as, reviews: rs }));
  put(reviews);
  let t = T0;
  // Json: a notification result has no `reason`; reading it there gives undefined, which is "not repeat_fail".
  const say = (n: number, text: string): Json => postNotice(db, { bot: 'QA', text, link: LINK(n), at: new Date((t += HOUR)).toISOString(), kind: 'bot.statement', dedupe: true });
  const notifications = () => (db.prepare('SELECT count(*) AS n FROM ui_notifications').get() as Json).n as number;
  const suppressed = () => db.prepare("SELECT text, json_extract(data, '$.duplicate_of') AS dup FROM activity_log WHERE kind = 'qa.repeat_fail_suppressed' ORDER BY id").all() as Json[];
  return { db, put, say, notifications, suppressed };
}
const review = (pr: number, comments: Json[]) => ({ repo: 'rows-backend', pr, comments });

test('recognizers: FAIL lines and new findings', () => {
  for (const s of ['FAIL, unchanged. The push is only a merge from dev.', 'Re-review of #1942 at 8690be0: FAIL, no new findings.', 'Re-review at 1a2b3c4 still fails: the same medium finding remains.'])
    assert.equal(isFailStatement(s), true, s);
  for (const s of ['Delta re-review a..b: PASS, 0 findings.', 'Raised the ready card for #1942.', 'CI failed on Pint.']) assert.equal(isFailStatement(s), false, s);
  for (const s of ['FAIL at 6862cda. New: the day of a primary position switch is paid twice.', 'FAIL: a new finding c18 on the switch day.', 'FAIL, adds c18.'])
    assert.equal(namesNewFinding(s), true, s);
  for (const s of ['FAIL. No new findings; c14 and c17 stand.', 'FAIL, nothing new since 4670e1d.', 'FAIL, unchanged.']) assert.equal(namesNewFinding(s), false, s);
});

test('#1942 replay: the dev-merge FAIL repeats (4726, 4780, 5011) are dropped; 5039 with a new finding and new draft posts', () => {
  const e = setup([review(1942, [C14, C17])]);
  const first = e.say(1942, 'First review FAIL at a43165e. Drafts c14 (salaried Regular rates shown) and c17 (test never asserts the hidden rate) are on the QA card.');
  assert.equal(first.channel, 'activity');
  assert.notEqual(first.reason, 'repeat_fail');
  const a4726 = e.say(1942, '[#1942](https://github.com/ROWSHR/rows-backend/pull/1942) re-review at 4670e1d: FAIL. The push is a merge of dev with a conflict in PayBreakdownControllerTest.php. No new findings, c14 and c17 stand.');
  assert.equal(a4726.reason, 'repeat_fail');
  assert.equal(a4726.channel === 'activity' && a4726.duplicate_of, first.channel === 'activity' ? first.activity_id : -1);
  assert.equal(e.say(1942, 'Re-review of #1942 at 8690be0: FAIL, no new findings. The dev merge resolved a conflict in ScheduledAccrualGrantService.php.').reason, 'repeat_fail');
  assert.equal(e.say(1942, 'FAIL, unchanged. The push is only a merge from dev at 6d68934; c14 and c17 still apply.').reason, 'repeat_fail');
  assert.equal(e.suppressed().length, 3);
  // 5039 at 6862cda: a new finding, and QA drafted it (c18).
  e.put([review(1942, [C14, C17, C18])]);
  const a5039 = e.say(1942, 'Re-review at 6862cda: FAIL. New: the day of a primary position switch is paid twice (c18). c14 and c17 stand.');
  assert.notEqual(a5039.reason, 'repeat_fail');
  // A repeat after 5039 compares with 5039's drafts (c14, c17, c18).
  assert.equal(e.say(1942, 'Re-review at 7a7a7a7: FAIL, unchanged.').reason, 'repeat_fail');
  assert.equal(e.notifications(), 0);
});

test('a FAIL that names a new finding posts even with the same drafts; a changed draft, a settled draft or a first FAIL posts too', () => {
  const e = setup([review(1942, [C14, C17])]);
  e.say(1942, 'First review FAIL at a43165e. c14 and c17 drafted.');
  assert.notEqual(e.say(1942, 'Re-review at 6862cda: FAIL. New: the switch day is paid twice.').reason, 'repeat_fail', 'the text names a new finding');
  e.put([review(1942, [{ ...C14, body: 'Salaried Regular rates still show in the pay breakdown and the PDF export.' }, C17])]);
  assert.notEqual(e.say(1942, 'Re-review at 1111111: FAIL, no new findings.').reason, 'repeat_fail', 'QA rewrote c14');
  e.put([review(1942, [{ ...C14, body: 'Salaried Regular rates still show in the pay breakdown and the PDF export.' }, { ...C17, status: 'skipped' }])]);
  assert.notEqual(e.say(1942, 'Re-review at 2222222: FAIL, no new findings.').reason, 'repeat_fail', 'c17 was settled');
  // No pending drafts at all: unsure, keep it.
  const f = setup([review(1942, [{ ...C14, status: 'posted' }])]);
  f.say(1942, 'First review FAIL at a43165e.');
  assert.notEqual(f.say(1942, 'Re-review at 3333333: FAIL, unchanged.').reason, 'repeat_fail');
  // Another PR's FAIL never counts as the previous one.
  const g = setup([review(1942, [C14]), review(2526, [C14])]);
  g.say(1942, 'First review FAIL at a43165e.');
  assert.notEqual(g.say(2526, 'Re-review FAIL at 4444444, no new findings.').reason, 'repeat_fail');
  // Another bot, or a PASS, is never touched.
  assert.notEqual((postNotice(g.db, { bot: 'Engineer', text: 'FAIL, unchanged.', link: LINK(1942), kind: 'bot.statement', dedupe: true }) as Json).reason, 'repeat_fail');
});

test('#2526 replay: 4912 "same medium finding remains" is dropped after 4879; 4925 after the finding was posted is kept', () => {
  const MED = { id: 'c1', severity: 'medium', path: 'app/Http/Controllers/Api/X.php', line: 30, body: 'The bulk update skips the permission check.', status: 'pending' };
  const e = setup([review(2526, [MED])]);
  e.say(2526, 'Delta re-review of [#2526](https://github.com/ROWSHR/rows-backend/pull/2526) at 5b5b5b5: FAIL, one medium finding (c1, bulk update skips the permission check).');
  assert.equal(e.say(2526, 'Re-review of #2526 at 6c6c6c6 still fails: the same medium finding remains.').reason, 'repeat_fail');
  e.put([review(2526, [{ ...MED, status: 'posted' }, { ...MED, id: 'c2', body: 'The bulk update also drops the audit row.' }])]);
  assert.notEqual(e.say(2526, 'Re-review of #2526 at 7d7d7d7: FAIL. c1 is posted; c2 drafted.').reason, 'repeat_fail');
});

test('nothing reaches Eric: a repeat that would answer his open question on the PR is dropped too; the first FAIL answered it', () => {
  const ask = (id: string, at: string) => ({ id, item_key: 'pr:rows-backend/1942', kind: 'custom', at, text: 'Is #1942 still failing?' });
  const e = setup([review(1942, [C14, C17])], [ask('q1', '2026-12-29T15:30:00.000Z')]);
  const first = e.say(1942, 'First review FAIL at a43165e. c14 and c17 drafted.');
  assert.equal(first.channel, 'notification');
  assert.equal(e.notifications(), 1);
  e.put([review(1942, [C14, C17])], [ask('q1', '2026-12-29T15:30:00.000Z'), ask('q2', '2026-12-29T16:30:00.000Z')]);
  const again = e.say(1942, 'Re-review at 4670e1d: FAIL, no new findings. The push is a merge of dev.');
  assert.equal(again.reason, 'repeat_fail');
  assert.equal(e.notifications(), 1, 'no second notification');
});

test('cards: the same pending drafts on an open drafts card never derive a second qa-<pr>-drafts-<sha> card across re-reviews', () => {
  const card = { id: 'qa-1942-drafts', raised_by: 'QA', title: 'Review comments: salaried rates', question: 'Which #1942 review comments should be posted inline on GitHub?', options: [],
    post_comments: [{ label: '#1 c14', n: 1, review: 'c14' }, { label: '#2 c17', n: 2, review: 'c17' }], card_ref: LINK(1942), priority: 'medium' };
  const board = (head: string) => hydrateRows({ decisions: [], asks: [], details: {}, glance: {}, reviews: [{ repo: 'rows-backend', pr: 1942, card,
    comments: [{ ...C14, head }, { ...C17, head }] }] });
  for (const head of ['a43165e0', '4670e1d7', '8690be0a', '6d689340']) {
    const ids = (board(head).decisions as Json[]).map((d) => d.id).filter((id) => String(id).startsWith('qa-1942-drafts'));
    assert.deepEqual(ids, ['qa-1942-drafts'], head);
  }
});
