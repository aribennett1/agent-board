import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { autoNudgeLabel, taskTableOf, type TaskRow } from '../src/task-table.ts';
import { afterShabbos } from '../src/bot-wake.ts';
import { REWAKE_AFTER_MS } from '../src/rewake.ts';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

// These tests cover the reminder mechanics, kept behind AB_LEGACY_REWAKE=1 (rollback). The default is no re-wakes: test/ecost-admin.test.ts.
process.env.AB_LEGACY_REWAKE ??= '1';

// The pinned task table, from synthetic in-memory rows. Everything here is made up.

const NOW = new Date('2026-11-26T12:00:00.000Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const autoNext = (minAgo: number, retries: number) =>
  autoNudgeLabel(retries, afterShabbos(new Date(NOW.getTime() - minAgo * 60_000 + REWAKE_AFTER_MS)), NOW);
const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `Title ${id}`, question: 'Q?', options: [], created_at: ago(300), ...extra });
const mk = (decisions: unknown[] = [], details: Record<string, unknown> = {}) => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x')").run(JSON.stringify({ decisions, details }));
  return { db, decisions, details };
};
let n = 0;
const target = (db: ReturnType<typeof open>, bot: string, o: Record<string, unknown> = {}) =>
  db.prepare('INSERT INTO wake_targets (key, kind, bot, item_key, label, link, woken_at, retries, state, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(`k${++n}`, String(o.kind ?? 'ask'), bot, String(o.item_key ?? `item:x${n}`), String(o.label ?? `Label ${n}`), (o.link as string) ?? `#decision/x${n}`, String(o.at ?? ago(10)), Number(o.retries ?? 0), String(o.state ?? 'woken'), String(o.at ?? ago(10)));
const thread = (...t: Record<string, unknown>[]) => ({ thread: t.map((e) => ({ from: 'bot', text: 'noisy reply text', ...e })) });
const table = (m: ReturnType<typeof mk>, glance: Record<string, unknown> = {}): TaskRow[] => taskTableOf(m.db, { decisions: m.decisions, details: m.details }, glance, NOW);
const pr = (number: number, status: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  repo: 'widgets', repo_full: 'acme/widgets', number, title: `PR ${number}`, link: `https://github.com/acme/widgets/pull/${number}`, state: 'ready', updated_at: ago(30),
  my_status: { stage: 'ready', blockers: [], stalled: null, unattended: null, ...status }, ...extra,
});

test('waiting on you: open cards group per (bot, group), unattributed cards are skipped, answered ones are not open', () => {
  const m = mk([
    card('planner-a1', { group: 'ROWS-9001', title: 'First', created_at: ago(200) }),
    card('planner-a2', { group: 'ROWS-9001', title: 'Second', created_at: ago(100), updated_at: ago(20) }),
    card('qa-b1', { group: 'pr:widgets/12' }),
    card('qa-b2', { answer: { answer: 'x' } }),
    card('mystery-1'),
    card('engineer-s1', { kind: 'statement' }),
  ]);
  const rows = table(m);
  assert.deepEqual(rows.map((r) => [r.state, r.bot, r.ref, r.title, r.link, r.progress]), [
    ['you', 'Planner', null, '2 cards waiting on you', '#decision/planner-a2', 'Second · First'],
    ['you', 'QA', '#12', 'Title qa-b1', '#decision/qa-b1', null],
  ]);
  assert.deepEqual(rows.map((r) => r.id), ['you:Planner', 'you:QA']);
  assert.deepEqual(rows[0].next, { who: 'You', label: '' });
  assert.equal(rows[0].at, ago(20));
});

test('waiting on you: 3 groups for one bot collapse to one row with N cards, newest card link, progress from newest card', () => {
  const m = mk([
    card('qa-g1', { group: 'ROWS-9301', title: 'One', created_at: ago(300) }),
    card('qa-g2', { group: 'pr:widgets/31', title: 'Two', created_at: ago(200) }),
    card('qa-g3', { group: 'other', title: 'Three', created_at: ago(100) }),
    card('qa-g4', { group: 'other', title: 'Four', created_at: ago(50) }),
  ]);
  const rows = table(m);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].id, rows[0].ref, rows[0].title, rows[0].link, rows[0].progress, rows[0].at],
    ['you:QA', null, '4 cards waiting on you', '#decision/qa-g4', 'Four · Three +2 more', ago(50)]);
  // Keys keep every card link and ref so My PR rows still dedupe.
  const merged = table(m, { mine: [pr(31, { blockers: [{ who: 'ci', label: 'CI' }] })] });
  assert.deepEqual(merged.map((r) => [r.state, r.ref]), [['you', null], ['ci', '#31']].map((x) => x));
  const withProgress = mk(m.decisions, { 'decision:qa-g4': thread({ at: ago(5), progress: 'Working through them' }) });
  assert.equal(table(withProgress)[0].progress, 'Working through them');
});

test('waiting on you: Home and In flight share one your-turn rule — a review card with every finding settled, or a SHA-stale card, is not counted', () => {
  const settled = card('qa-settled-drafts', {
    title: 'Review comments for #9',
    question: 'Which comments should be posted inline on GitHub?',
    group: '#9',
    post_comments: [{ n: 1, label: '#1 c1', path: 'a.php', line: 2, status: 'posted', answered: { action: 'post', at: ago(10) } }],
  });
  const stale = card('qa-stale-drafts', {
    title: 'Review comments for #8',
    question: 'Which comments should be posted?',
    group: '#8',
    sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  });
  const open = card('qa-open-drafts', {
    title: 'Review comment for #7',
    question: 'Should the #7 scope comment be posted inline on GitHub?',
    group: '#7',
    post_comments: [{ n: 1, label: '#1 c8', path: 'b.php', line: 4, body: 'still open', context: 'why' }],
  });
  const rows = taskTableOf(mk([settled, stale, open]).db, {
    decisions: [settled, stale, open], details: {}, asks: [],
    stamps: { '#8': 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
  }, {}, NOW);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].id, rows[0].bot, rows[0].title, rows[0].link], ['you:QA', 'QA', 'Review comment for #7', '#decision/qa-open-drafts']);
  assert.deepEqual(rows[0].next, { who: 'You', label: '' });
});

test('waiting on you: a You row never shows auto-nudged, even when a wake for one of its cards is still retrying', () => {
  const m = mk([card('qa-open1', { title: 'Open card' })]);
  target(m.db, 'QA', { item_key: 'decision:qa-open1', label: 'Open card', retries: 0, at: ago(10), link: '#decision/qa-open1' });
  const you = table(m).find((r) => r.state === 'you');
  assert.ok(you);
  assert.deepEqual(you.next, { who: 'You', label: '' });
  assert.ok(!(you.next?.label ?? '').startsWith('auto-nudged'));
});

test('My PRs: blocker maps to a state, first non-contradicted blocker wins, ready with none is done, otherwise skipped', () => {
  const blk = (who: string, extra: Record<string, unknown> = {}) => ({ who, label: `${who} label`, ...extra });
  const mine = [
    pr(1, { blockers: [blk('eric')] }),
    pr(2, { blockers: [blk('ci', { contradicted: true }), blk('engineer')], note: { bot: 'QA', text: 'Fixing two comments', set_at: ago(4) } }),
    pr(3, { blockers: [blk('ci')] }, { state: 'draft' }),
    pr(4, { blockers: [blk('base', { label: 'Behind #2 (not merged)' })] }),
    pr(5, { blockers: [blk('reviewers')] }, { other_requested: ['sam'] }),
    pr(6, { stage: 'approved' }),
    pr(7, { stage: 'draft' }),
    pr(8, { blockers: [blk('product')] }),
  ];
  const rows = table(mk(), { mine });
  const by = (num: number) => rows.find((r) => r.ref === `#${num}`);
  assert.deepEqual(rows.map((r) => r.ref), ['#1', '#2', '#3', '#4', '#5', '#8', '#6']);
  assert.equal(by(1)!.state, 'you');
  assert.deepEqual([by(2)!.state, by(2)!.bot, by(2)!.progress, by(2)!.at], ['working', 'QA', 'Fixing two comments', ago(4)]);
  assert.deepEqual([by(3)!.state, by(3)!.draft, by(3)!.bot], ['ci', true, 'Engineer']);
  assert.deepEqual([by(4)!.state, by(4)!.next?.who], ['reviewer', '#2 to merge']);
  assert.equal(by(5)!.next?.who, 'Reviewers: sam');
  assert.deepEqual([by(6)!.state, by(6)!.progress], ['done', 'Ready to merge']);
  assert.equal(by(8)!.state, 'reviewer');
});

test('a still-waiting auto-nudge wake stays; a later bot reply on its item drops the row', () => {
  const m = mk();
  target(m.db, 'Engineer', { item_key: 'item:c9', label: 'Waiting item', retries: 1, state: 'waiting', at: ago(40) });
  const [row] = table(m);
  assert.deepEqual([row.state, row.title, row.progress?.includes('No reply since the wake')], ['working', 'Waiting item', true]);
  m.details['item:c9'] = thread({ at: ago(5), status: 'working' });
  assert.deepEqual(table(m), []);
});

test('working: an open wake target and a bot\'s latest working reply; signed-off targets are not rows', () => {
  const m = mk([card('qa-c1', { answer: { answer: 'x' } }), card('engineer-c2', { answer: { answer: 'x' } })], {
    'decision:qa-c1': thread({ at: ago(5), status: 'working' }),
    'decision:engineer-c2': thread({ at: ago(1), status: 'done' }),
  });
  target(m.db, 'Engineer', { kind: 'pr', label: 'PR 33', link: 'https://github.com/acme/widgets/pull/33', at: ago(15) });
  target(m.db, 'Engineer', { item_key: 'decision:engineer-c2', at: ago(8), label: 'Signed off' });
  const rows = table(m);
  const working = rows.filter((r) => r.state === 'working').map((r) => [r.bot, r.title, r.ref]);
  assert.deepEqual(working.sort(), [['Engineer', 'PR 33', '#33'], ['QA', 'Title qa-c1', null]].sort());
  assert.ok(!rows.some((r) => r.title === 'Signed off'));
});

test('stuck: open target after 3 auto re-wakes, gave-up within 24h, a failed wake_outbox row; stale ones are not shown', () => {
  const m = mk();
  target(m.db, 'QA', { label: 'Exhausted', retries: 3, at: ago(40) });
  target(m.db, 'Planner', { label: 'Gave up', state: 'gave-up', retries: 3, at: ago(600) });
  target(m.db, 'Engineer', { label: 'Gave up long ago', state: 'gave-up', retries: 3, at: ago(60 * 30) });
  target(m.db, 'Grok Bot', { label: 'Fresh', retries: 0 });
  m.db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, state, last_error, created_at, updated_at) VALUES ('i1', 't', 'QA', NULL, '[]', 'failed', 'HTTP 500', ?, ?)").run(ago(30), ago(30));
  m.db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, state, created_at, updated_at) VALUES ('i2', 't', 'QA', NULL, '[]', 'acked', ?, ?)").run(ago(30), ago(30));
  const rows = table(m);
  assert.deepEqual(rows.map((r) => [r.state, r.title]), [
    ['stuck', 'Wake not delivered'], ['stuck', 'Exhausted'], ['stuck', 'Gave up'], ['working', 'Fresh'],
  ]);
  assert.equal(rows[0].progress, 'HTTP 500');
  assert.deepEqual(rows[1].next, { who: 'You', label: 'Nudge or check' });
  assert.deepEqual(rows[3].next, { who: '', label: autoNext(10, 0) });
  assert.equal(rows[3].progress, 'No reply since the wake');
});

test('open target with retries left is working, auto-nudged N× with the next re-wake time, not You — Nudge or check', () => {
  const m = mk();
  target(m.db, 'Engineer', { label: 'First reminder', retries: 1, at: ago(40) });
  target(m.db, 'QA', { label: 'Second reminder', retries: 2, at: ago(20) });
  const rows = table(m);
  assert.deepEqual(rows.map((r) => [r.state, r.title, r.next, r.progress]), [
    ['working', 'Second reminder', { who: '', label: autoNext(20, 2) }, 'No reply since the wake'],
    ['working', 'First reminder', { who: '', label: autoNext(40, 1) }, 'No reply since the wake'],
  ]);
});

test('done: done / passed:* in the last 60 minutes shows, then expires; an open turn card outranks it', () => {
  const m = mk([card('qa-d1'), card('qa-d2'), card('qa-d3'), card('qa-d4')], {
    'decision:qa-d1': thread({ at: ago(10), status: 'done' }),
    'decision:qa-d2': thread({ at: ago(30), status: 'passed:ops' }),
    'decision:qa-d3': thread({ at: ago(61), status: 'done' }),
    'decision:qa-d4': thread({ at: ago(5), status: 'waiting:eric' }),
  });
  const rows = table(m);
  // qa-d1, qa-d2, qa-d3 and qa-d4 are all unanswered cards, so they stay "you" rows (the stronger state).
  assert.ok(rows.every((r) => r.state === 'you'));
  const closed = mk([card('qa-d1', { answer: { answer: 'ok' } }), card('qa-d2', { answer: { answer: 'ok' } }), card('qa-d3', { answer: { answer: 'ok' } })], m.details);
  assert.deepEqual(table(closed).map((r) => [r.state, r.link]), [['done', '#decision/qa-d1'], ['done', '#decision/qa-d2']]);
});

test('Planner stages: stalled -> stuck, open cards -> you, waiting on product -> reviewer; others, unreceived, merged and PR-row duplicates are skipped', () => {
  const t = (id: string, extra: Record<string, unknown>) => ({ id, name: `Name ${id}`, link: `https://linear.example/${id}`, received: true, stage: 'Planning', blockers: [], open_cards: [], stalled: false, last_bot_touch: ago(50), ...extra });
  const planner = [
    t('ROWS-9101', { stalled: true, stalled_reason: 'Nobody replied' }),
    t('ROWS-9102', { open_cards: [{ id: 'planner-x', title: 'Approve?' }], stage: 'Waiting on Eric' }),
    t('ROWS-9103', { blockers: ['Waiting on product'], stage: 'Waiting on product' }),
    t('ROWS-9104', {}),
    t('ROWS-9105', { received: false, stalled: true }),
    t('ROWS-9106', { stage: 'Merged', stalled: true }),
    t('ROWS-9107', { stalled: true, stage: 'PR open', pr: { number: 5, link: 'https://github.com/acme/widgets/pull/5' } }),
  ];
  const rows = table(mk(), { planner, mine: [pr(5, { blockers: [{ who: 'ci', label: 'CI' }] })] });
  assert.deepEqual(rows.map((r) => [r.state, r.bot, r.ref]), [
    ['stuck', 'Planner', 'ROWS-9101'], ['you', 'Planner', 'ROWS-9102'], ['ci', 'Engineer', '#5'], ['reviewer', 'Planner', 'ROWS-9103'],
  ]);
  assert.equal(rows[3].next?.who, 'Product');
  assert.equal(rows[0].progress, 'Planning');
});

test('dedupe: one row per task by link or ref; the stronger state wins', () => {
  const m = mk([card('planner-e1', { group: 'ROWS-9201' })]);
  target(m.db, 'Engineer', { kind: 'pr', label: 'PR 9', link: 'https://github.com/acme/widgets/pull/9', at: ago(3) });
  target(m.db, 'Planner', { item_key: 'ticket:ROWS-9201', label: 'Plan ROWS-9201', link: 'https://linear.example/ROWS-9201', at: ago(2) });
  const rows = table(m, { mine: [pr(9, { blockers: [{ who: 'ci', label: 'CI' }] })] });
  // Wake follow-through rows stay distinct from the card and PR rows so the auto-nudge line is visible.
  assert.deepEqual(rows.map((r) => [r.state, r.ref, r.title]), [
    ['you', 'ROWS-9201', 'Title planner-e1'],
    ['working', 'ROWS-9201', 'Plan ROWS-9201'],
    ['working', '#9', 'PR 9'],
    ['ci', '#9', 'PR 9'],
  ]);
});

test('progress comes only from --progress entries, never reply text; newest wins; null when none', () => {
  const m = mk([card('qa-p1'), card('planner-p2')], {
    'decision:qa-p1': thread({ at: ago(30), progress: 'Old line' }, { at: ago(20), progress: 'Reading the review threads' }, { at: ago(10), text: 'a very long chatty reply' }),
    'decision:planner-p2': thread({ at: ago(10), text: 'chatty only' }),
    'mypr:widgets/3': thread({ at: ago(2), progress: 'Pushed the fix' }),
  });
  const rows = table(m, { mine: [pr(3, { blockers: [{ who: 'ci', label: 'CI' }], note: { text: 'Note text', set_at: ago(60) } })] });
  const prog = Object.fromEntries(rows.map((r) => [r.title, [r.progress, r.at]]));
  assert.deepEqual(prog['Title qa-p1'], ['Reading the review threads', ago(20)]);
  assert.deepEqual(prog['Title planner-p2'], [null, ago(300)]);
  assert.deepEqual(prog['PR 3'], ['Pushed the fix', ago(2)]);
});

test('sorting: stuck, you, working, ci, reviewer, done; newest first within a state', () => {
  const m = mk([card('qa-s1', { updated_at: ago(90) }), card('planner-s2', { group: 'g2', updated_at: ago(20) })]);
  target(m.db, 'Engineer', { label: 'Older work', at: ago(50) });
  target(m.db, 'Engineer', { label: 'Newer work', at: ago(5) });
  target(m.db, 'QA', { label: 'Stuck one', retries: 3, at: ago(100) });
  const rows = table(m, { mine: [pr(21, { blockers: [{ who: 'ci', label: 'CI' }] }), pr(22, { blockers: [{ who: 'reviewers', label: 'R' }] }), pr(23, {})] });
  assert.deepEqual(rows.map((r) => r.title), ['Stuck one', 'Title planner-s2', 'Title qa-s1', 'Newer work', 'Older work', 'PR 21', 'PR 22', 'PR 23']);
});

const run = (db: string, ...args: string[]) =>
  spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' });

test('ab reply --progress: stored on the entry, trimmed; alone, with text or --status; blank or over 90 characters exits 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-progress-'));
  const db = join(dir, 'board.db');
  open(db).close();
  execFileSync(process.execPath, ['bin/ab.mjs', 'raise', '--bot', 'QA', JSON.stringify({
    id: 'qa-progress-demo', title: 'Demo widget sizing',
    context: 'The demo widget is too large on small screens because it never shrinks below its default width.',
    question: 'Shrink the widget?', what_happens_after: 'The assistant shrinks it.',
    options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }], priority: 'medium', group: 'ROWS-9001', card_ref: 'https://linear.app/rows/issue/ROWS-9001/widget',
  })], { env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' });
  assert.equal(run(db, 'reply', 'qa-progress-demo', 'hello', '--progress', '  Reading the threads ').status, 0);
  assert.equal(run(db, 'reply', 'qa-progress-demo', '--progress', 'Alone').status, 0);
  assert.equal(run(db, 'reply', 'qa-progress-demo', '--status', 'working', '--progress', 'With status').status, 0);
  assert.equal(run(db, 'reply', 'qa-progress-demo', 'x', '--progress', '   ').status, 2);
  assert.equal(run(db, 'reply', 'qa-progress-demo', 'x', '--progress', 'y'.repeat(91)).status, 2);
  assert.equal(run(db, 'reply', 'qa-progress-demo', 'x', '--progress', 'y'.repeat(90)).status, 0);
  const json = JSON.parse(run(db, 'show', 'qa-progress-demo', '--json').stdout);
  assert.deepEqual(json.replies.map((r: Record<string, unknown>) => r.progress), ['Reading the threads', 'Alone', 'With status', 'y'.repeat(90)]);
});
