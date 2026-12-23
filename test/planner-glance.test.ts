import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { ago, plannerGlance, plannerTicketIds, lastNotes } from '../src/planner-glance.ts';
import { etTime } from '../src/bot-wake.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { loadPlannerGlanceConfig } from '../src/config.ts';
import { SLACK_PREFIX } from '../src/slack-draft.ts';
import { abEnv } from './helpers.ts';

type Json = Record<string, any>;
const NOW = new Date('2026-11-26T23:00:00.000Z'); // 6:00 PM ET

// Every temp dir a test makes is removed when the file finishes (they used to pile up as /tmp/ab-planner-*).
const tmpDirs: string[] = [];
const tmpDbs: { close(): void }[] = [];
function makeTmp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const db of tmpDbs) { try { db.close(); } catch {} }
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});
const MIN = 60_000;
const iso = (offsetMin: number) => new Date(NOW.getTime() + offsetMin * MIN).toISOString();

function setup(board: Json = { decisions: [], asks: [] }) {
  const dir = makeTmp('ab-planner-');
  const plansDir = join(dir, 'plans');
  mkdirSync(plansDir);
  const cfg = { routedFile: join(dir, 'planner-routed.txt'), plansDir, openTicketsFile: join(dir, 'open-tickets.json') };
  const db = open(join(dir, 'board.db'));
  tmpDbs.push(db);
  writeFileSync(cfg.routedFile, 'ROWS-9001\n');
  const plan = (id: string, text: string, ageMin = 24 * 60) => {
    mkdirSync(join(plansDir, id), { recursive: true });
    const f = join(plansDir, id, 'plan.md');
    writeFileSync(f, text);
    const t = new Date(NOW.getTime() - ageMin * MIN);
    utimesSync(f, t, t);
  };
  const log = (e: Json) => db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify(e));
  const row = (id = 'ROWS-9001') => plannerGlance(db, cfg, board, NOW).find((r) => r.id === id)!;
  return { dir, cfg, db, plan, log, row, board };
}

const card = (id: string, extra: Json = {}): Json => ({ id, title: id, question: 'Go?', options: [], created_at: iso(-600), ...extra });

test('tickets: routed file, plus tickets with an open or recent Planner card or raise; the plans dir alone adds nothing', () => {
  const e = setup();
  writeFileSync(e.cfg.routedFile, 'ROWS-9002\nROWS-9001 routed to Planner\nnot a ticket\nROWS-9002\n');
  e.plan('ROWS-9003', '# Old engineer-only ticket\n');
  const ids = (board: Json) => plannerTicketIds(e.db, e.cfg, board, NOW);
  assert.deepEqual(ids({ decisions: [] }), ['ROWS-9001', 'ROWS-9002'], 'ROWS-9003 has a plan dir but no Planner card');
  const d = [
    card('planner-ROWS-9004-q', { raised_by: 'Planner' }),
    card('x-1', { group: 'ticket:ROWS-9005', raised_by: 'Planner', answer: { answer: 'a', answered_at: iso(-3 * 1440) } }),
    card('planner-ROWS-9006-q', { answer: { answer: 'a', answered_at: iso(-20 * 1440) }, created_at: iso(-21 * 1440) }),
    card('engineer-ROWS-9007-fix', { group: 'ROWS-9007', raised_by: 'Engineer' }),
  ];
  assert.deepEqual(ids({ decisions: d }), ['ROWS-9001', 'ROWS-9002', 'ROWS-9004', 'ROWS-9005'], 'old answered and Engineer cards do not count');
  e.log({ at: iso(-2 * 1440), op: 'raise', id: 'planner-rows-9008-q', bot: 'Planner' });
  e.log({ at: iso(-30 * 1440), op: 'raise', id: 'planner-rows-9009-q', bot: 'Planner' });
  e.log({ at: iso(-1440), op: 'raise', id: 'engineer-rows-9010-q', bot: 'Engineer' });
  assert.deepEqual(ids({ decisions: [] }), ['ROWS-9001', 'ROWS-9002', 'ROWS-9008'], 'recent Planner raise rows count; old and other bots do not');
  const r = loadPlannerGlanceConfig({ AGENT_BOARD_DB: '/data/x/agent-board.db' });
  assert.deepEqual(r, { routedFile: '/data/x/planner-routed.txt', openTicketsFile: '/data/x/open-tickets.json', plansDir: '/workspace/plans' });
  assert.deepEqual(loadPlannerGlanceConfig({ AB_PLANNER_ROUTED_FILE: '/a/r.txt', AB_PLANS_DIR: '/a/p' }, '/d/b.db'), { routedFile: '/a/r.txt', openTicketsFile: '/d/open-tickets.json', plansDir: '/a/p' });
});

test('title is plan.md\'s first heading, else the ticket id', () => {
  const e = setup();
  assert.match(e.row().title, /^ROWS-9001 · no bot touch yet$/);
  e.plan('ROWS-9001', 'no heading here\n');
  assert.match(e.row().title, /^ROWS-9001 · /);
  e.plan('ROWS-9001', '# Alice export\n', 90);
  assert.match(e.row().title, /^Alice export · /);
});

test('"no PR" in the Status line is never PR open from plan.md; the base branch\'s PR is not this ticket\'s', () => {
  const stage = (plan: string, board: Json = { decisions: [] }) => {
    const e = setup(board);
    e.plan('ROWS-9001', plan);
    return e.row().stage;
  };
  assert.equal(stage('# T\nStatus: draft, waiting on product and Alice. Read on origin/dev 0abc1234d and origin/alice/ROWS-9002-fix (PR #9027). No ROWS-9001 branch, no PR.\n'), 'Waiting on product');
  for (const no of ['no PR', 'No branch, no PR', 'No ROWS-9001 branch, no PR']) assert.equal(stage(`# T\nStatus: draft. Base is PR #9027. ${no}\n`), 'Planning', no);
  assert.equal(stage('# T\nStatus: base is origin/alice/ROWS-9002-fix (PR #9027)\n'), 'Planning', 'names another ticket\'s PR');
  assert.equal(stage('# T\nStatus: ROWS-9001 opened PR #2030\n'), 'PR open');
  assert.equal(stage('# T\nStatus: no PR yet\n', { decisions: [card('engineer-ROWS-9001-fix', { group: 'ROWS-9001', card_ref: 'https://github.com/example/repo/pull/2030' })] }), 'PR open', 'a pull-link card_ref still counts');
});

test('stages: first match wins', () => {
  const stage = (board: Json, plan?: string) => {
    const e = setup(board);
    e.plan('ROWS-9001', plan ?? '# Fix Alice\'s export\n');
    return e.row().stage;
  };
  assert.equal(stage({ decisions: [] }), 'Planning');
  assert.equal(stage({ decisions: [], asks: [] }, '# T\n**Status:** PR #4821 open\n'), 'PR open');
  assert.equal(stage({ decisions: [] }, '# T\nStatus: No branch, no PR yet\n'), 'Planning');
  assert.equal(stage({ decisions: [card('engineer-ROWS-9001-fix', { group: 'ROWS-9001', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/4821' })] }), 'PR open');
  assert.equal(stage({ decisions: [card('engineer-ROWS-9001-fix', { group: 'ROWS-9001', raised_by: 'Engineer' })] }), 'With Engineer');
  assert.equal(stage({ decisions: [] }, '# T\nStatus: handed to Engineer\n'), 'With Engineer');
  const approve = card('planner-ROWS-9001-approve', { group: 'ROWS-9001', raised_by: 'Planner', answer: { answer: 'send', answer_label: 'Send to QA', answered_at: iso(-90) } });
  assert.equal(stage({ decisions: [approve] }), 'QA plan review');
  assert.equal(stage({ decisions: [{ ...approve, answer: { ...approve.answer, answer_label: "Don't send to QA" } }] }), 'Planning');
  assert.equal(stage({ decisions: [approve, card('engineer-ROWS-9001-x', { group: 'ROWS-9001', raised_by: 'Engineer' })] }), 'With Engineer', 'an Engineer card beats QA plan review');
  assert.equal(stage({ decisions: [card('planner-ROWS-9001-q1', { group: 'ROWS-9001', raised_by: 'Planner' })] }), 'Waiting on Eric');
  assert.equal(stage({ decisions: [card('planner-ROWS-9001-q1', { group: 'ROWS-9001', raised_by: 'Planner', answer: { answer: 'a', answered_at: iso(-5) } })] }), 'Planning');
  assert.equal(stage({ decisions: [] }, '# T\nStatus: pending product answer\n'), 'Waiting on product');
  assert.equal(stage({ decisions: [card('planner-ROWS-9001-q1', { group: 'ROWS-9001', raised_by: 'Planner', answer: { answer: 'a', answered_at: iso(-5) } })] }, '# T\nStatus: draft, waiting on product\n'), 'Waiting on product', 'beats Planning');
  const draft = card('planner-ROWS-9001-slack', { group: 'ROWS-9001', raised_by: 'Planner', kind: 'slack_draft', slack: { channel_id: 'C01234567', channel: '#product', text: SLACK_PREFIX }, answer: { action: 'send', answered_at: iso(-60) } });
  assert.equal(stage({ decisions: [draft] }), 'Waiting on product');
  assert.equal(stage({ decisions: [draft, card('planner-ROWS-9001-next', { group: 'ROWS-9001', raised_by: 'Planner', created_at: iso(-30), answer: { answer: 'a', answered_at: iso(-20) } })] }), 'Waiting on product', 'a later unrelated card does not mean product answered');
});

test('last bot touch is the newest of log writes, bot thread entries and plan.md mtime; "ago" reads 2h 10m ago', () => {
  const board = { decisions: [card('planner-ROWS-9001-q1', { group: 'ROWS-9001', raised_by: 'Planner' })], details: { 'decision:planner-ROWS-9001-q1': { thread: [{ from: 'bot', at: iso(-300), text: 'hi' }, { from: 'eric', at: iso(-1), text: 'x' }] } } };
  const e = setup(board);
  e.plan('ROWS-9001', '# Alice export\n', 400);
  assert.equal(e.row().last_bot_touch, iso(-300), 'thread beats the older plan file; Eric\'s entry is not a bot touch');
  e.log({ at: iso(-130), op: 'reply', key: 'decision:planner-ROWS-9001-q1', bot: 'Planner' });
  e.log({ at: iso(-10), op: 'reply', key: 'decision:someone-else' });
  e.log({ at: iso(-5), op: 'answer', id: 'planner-ROWS-9001-q1', by: 'app' });
  const r = e.row();
  assert.equal(r.last_bot_touch, iso(-130));
  assert.match(r.title, /^Alice export · last bot touch 2h 10m ago$/);
  assert.equal(r.link, 'https://linear.app/rows/issue/ROWS-9001');
  e.plan('ROWS-9001', '# Alice export\n', 20);
  assert.equal(e.row().last_bot_touch, iso(-20), 'a newer plan.md wins');
  assert.equal(ago(0), 'just now');
  assert.equal(ago(12 * MIN), '12m ago');
  assert.equal(ago(27 * 60 * MIN), '1d 3h ago');
});

test('stalled: Eric answered more than 30 minutes ago and no bot touch since', () => {
  const answered = card('planner-ROWS-9001-q1', { group: 'ROWS-9001', raised_by: 'Planner', answer: { answer: 'a', answered_at: iso(-60) } });
  const e = setup({ decisions: [answered], asks: [] });
  e.plan('ROWS-9001', '# Bob checkout\n', 300);
  const r = e.row();
  assert.equal(r.stalled, true);
  assert.match(r.title, /You answered 5:00 PM ET, no Planner action since$/);
  assert.match(r.status, /· stalled$/);
  e.log({ at: iso(-20), op: 'reply', key: 'decision:planner-ROWS-9001-q1' });
  assert.equal(e.row().stalled, false, 'a bot touch after his answer clears it');
  const fresh = setup({ decisions: [{ ...answered, answer: { answer: 'a', answered_at: iso(-10) } }], asks: [] });
  fresh.plan('ROWS-9001', '# Bob checkout\n', 300);
  assert.equal(fresh.row().stalled, false, 'answered 10 minutes ago: not yet');
});

test('a recorded product post shows "Waiting on product (asked 5:20 PM ET)" with its permalink', () => {
  const ts = String(Math.floor(Date.parse('2026-11-26T22:20:00Z') / 1000)) + '.000100';
  const draft = card('planner-ROWS-9001-slack', { group: 'ROWS-9001', raised_by: 'Planner', kind: 'slack_draft', answer: { action: 'send', answered_at: iso(-45) }, slack_posted: { channel: 'C01234567', ts, permalink: 'https://rows.example.test/archives/C01234567/p1', at: iso(-40) } });
  const e = setup({ decisions: [draft], asks: [] });
  e.plan('ROWS-9001', '# Carol pricing\n');
  const r = e.row();
  assert.equal(r.stage, 'Waiting on product');
  assert.match(r.status, /^Waiting on product \(asked 5:20 PM ET\)/);
  assert.equal(r.product_link, 'https://rows.example.test/archives/C01234567/p1');
});

test('boardFeed puts the rows first in glance.tickets, and nothing when no planner config is given', () => {
  const e = setup();
  e.plan('ROWS-9001', '# Dave\n');
  assert.equal(boardFeed(e.db).glance.tickets.length, 0);
  const g = boardFeed(e.db, e.cfg, NOW).glance.tickets;
  assert.deepEqual(g.map((t: Json) => [t.id, t.status]), [['ROWS-9001', 'Planning']]);
});

test('ab slack-posted records channel, ts and permalink on the card and in the log; bad input is refused', () => {
  const dir = makeTmp('ab-posted-');
  const dbPath = join(dir, 'board.db');
  open(dbPath).close();
  const ab = (...args: string[]) => {
    try {
      return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '', AGENT_BOT: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })) };
    } catch (err: any) {
      return { code: typeof err.status === 'number' ? err.status : 1, out: null };
    }
  };
  const raised = ab('slack-draft', '--bot', 'Planner', '--id', 'planner-rows-9001-slack', '--channel-id', 'C01234567', '--channel', '#product', '--text', `${SLACK_PREFIX}\n\nQuestion for product.`, '--why', 'Planner needs the product answer before the plan is final.', '--group', 'ROWS-9001', '--card-ref', 'https://linear.app/rows/issue/ROWS-9001');
  assert.equal(raised.code, 0);
  assert.equal(ab('slack-posted', 'nope', '--channel', 'C01234567', '--ts', '1732650000.123456').code, 5);
  assert.equal(ab('slack-posted', 'planner-rows-9001-slack', '--channel', 'general', '--ts', '1732650000.123456').code, 2);
  assert.equal(ab('slack-posted', 'planner-rows-9001-slack', '--channel', 'C01234567', '--ts', 'abc').code, 2);
  assert.equal(ab('slack-posted', 'planner-rows-9001-slack', '--channel', 'C01234567', '--ts', '1732650000.123456', '--permalink', 'http://x').code, 2);
  const ok = ab('slack-posted', 'planner-rows-9001-slack', '--bot', 'Planner', '--channel', 'C01234567', '--ts', '1732650000.123456', '--permalink', 'https://rows.example.test/archives/C01234567/p1732650000123456');
  assert.equal(ok.code, 0);
  assert.equal(ok.out.slack_posted.channel, 'C01234567');
  const db = open(dbPath);
  const doc = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json);
  assert.deepEqual({ ...doc.decisions[0].slack_posted, at: 'x' }, { channel: 'C01234567', ts: '1732650000.123456', permalink: 'https://rows.example.test/archives/C01234567/p1732650000123456', at: 'x', by: 'Planner' });
  const logged = (db.prepare('SELECT json FROM ui_log ORDER BY id').all() as Json[]).map((r) => JSON.parse(r.json)).find((l) => l.op === 'slack-posted');
  assert.equal(logged.ts, '1732650000.123456');
  assert.equal(logged.id, 'planner-rows-9001-slack');
});

const slackDraft = (extra: Json = {}) => card('planner-ROWS-9001-slack', { group: 'ROWS-9001', raised_by: 'Planner', kind: 'slack_draft', answer: { answer: 'send', answered_at: iso(-60) }, ...extra });

test('open-tickets file: unsent tickets are Not started + Not sent to Planner, Done ones are left out, Linear title and state show', () => {
  const e = setup();
  writeFileSync(e.cfg.openTicketsFile, JSON.stringify({ fetched_at: iso(-1), tickets: [
    { id: 'ROWS-9001', title: 'Linear title', state: 'In Progress', url: 'https://linear.example.test/ROWS-9001' },
    { id: 'ROWS-9100', title: 'Not routed', state: 'To Do', url: 'https://linear.example.test/ROWS-9100' },
    { id: 'ROWS-9101', title: 'Finished', state: 'Done' }, { id: 'ROWS-9102', title: 'Dup', state: 'Duplicate' },
  ] }));
  const rows = plannerGlance(e.db, e.cfg, e.board, NOW);
  assert.deepEqual(rows.map((r) => r.id), ['ROWS-9001', 'ROWS-9100']);
  const r = rows[1];
  assert.deepEqual([r.received, r.stage, r.blockers, r.linear_state, r.name], [false, 'Not started', ['Not sent to Planner'], 'To Do', 'Not routed']);
  assert.equal(rows[0].name, 'Linear title');
  assert.equal(rows[0].link, 'https://linear.example.test/ROWS-9001');
  writeFileSync(e.cfg.openTicketsFile, JSON.stringify([{ id: 'ROWS-9100', title: 'Bare', state: 'To Do' }]));
  utimesSync(e.cfg.openTicketsFile, new Date(NOW.getTime() + MIN), new Date(NOW.getTime() + MIN));
  assert.deepEqual(plannerGlance(e.db, e.cfg, e.board, NOW).map((r) => r.id), ['ROWS-9001', 'ROWS-9100'], 'a bare array works; planner tickets stay');
  const f = boardFeed(e.db, e.cfg, NOW).glance;
  assert.deepEqual([f.tickets.map((t: Json) => t.id), f.planner.map((t: Json) => t.id), f.planner_linear], [['ROWS-9001'], ['ROWS-9001', 'ROWS-9100'], true], 'the Home panel keeps only tickets Planner has');
});

test('without the open-tickets file only Planner tickets are listed', () => {
  const e = setup();
  assert.deepEqual(boardFeed(e.db, e.cfg, NOW).glance.planner_linear, false);
  assert.equal(e.row().received, true);
});

test('received but nothing yet is Not started', () => {
  const e = setup();
  assert.deepEqual([e.row().stage, e.row().blockers], ['Not started', []]);
});

test('a sent Slack card waits on product: {answer:"send"} counts, a product-answered thread or a seen reply clears it', () => {
  const e = setup();
  e.plan('ROWS-9001', '# T\n');
  const wait = (board: Json) => plannerGlance(e.db, e.cfg, board, NOW)[0];
  assert.deepEqual([wait({ decisions: [slackDraft()] }).stage, wait({ decisions: [slackDraft()] }).blockers], ['Waiting on product', ['Waiting on product', 'Stalled']], 'sent an hour ago, no Planner action since');
  const answered = { decisions: [slackDraft()], details: { 'decision:planner-ROWS-9001-slack': { thread: [{ from: 'bot', at: iso(-30), text: 'Product answered: ship it' }] } } };
  assert.equal(wait(answered).stage, 'Planning');
  e.db.prepare('INSERT INTO slack_reply_seen (card_id, last_ts, updated_at) VALUES (?, ?, ?)').run('planner-ROWS-9001-slack', '1', iso(0));
  assert.equal(wait({ decisions: [slackDraft()] }).blockers.includes('Waiting on product'), false);
});

test('several blockers at once: Waiting on you + Waiting on product + Stalled, with the open cards', () => {
  const e = setup();
  e.plan('ROWS-9001', '# T\nStatus: waiting on Linear ticket details\n');
  const open = card('planner-ROWS-9001-q1', { group: 'ROWS-9001', raised_by: 'Planner', title: 'Pick one' });
  const answered = card('planner-ROWS-9001-q0', { group: 'ROWS-9001', raised_by: 'Planner', answer: { answer: 'a', answered_at: iso(-300 + 1) } });
  const r = plannerGlance(e.db, e.cfg, { decisions: [open, slackDraft(), answered] }, NOW)[0];
  assert.deepEqual(r.blockers, ['Waiting on you', 'Waiting on product', 'Waiting on Linear info', 'Stalled']);
  assert.deepEqual(r.open_cards, [{ id: 'planner-ROWS-9001-q1', title: 'Pick one' }]);
  assert.equal(r.stage, 'Waiting on Eric');
  const s = plannerGlance(e.db, e.cfg, { decisions: [slackDraft({ answer: { answer: 'send', answered_at: iso(-45) } })] }, NOW)[0];
  assert.deepEqual(s.blockers, ['Waiting on product', 'Waiting on Linear info', 'Stalled'], 'Eric answered 45 minutes ago and the plan file is a day old');
});

test('stalled when Planner was woken and has not replied', () => {
  const e = setup();
  e.plan('ROWS-9001', '# T\n');
  const wake = (at: string, retries = 0) => e.db.prepare("INSERT OR REPLACE INTO wake_targets (key, kind, bot, item_key, label, woken_at, retries, state, updated_at) VALUES ('ask:Planner:x', 'ask', 'planner', 'decision:planner-ROWS-9001-q1', 'l', ?, ?, 'waiting', ?)").run(at, retries, at);
  const board = { decisions: [card('planner-ROWS-9001-q1', { group: 'ROWS-9001', raised_by: 'Planner', answer: { answer: 'a', answered_at: iso(-3000) } })] };
  wake(iso(-10));
  assert.equal(plannerGlance(e.db, e.cfg, board, NOW)[0].stalled, false, 'woken 10 minutes ago');
  wake(iso(-60), 2);
  const r = plannerGlance(e.db, e.cfg, board, NOW)[0];
  assert.deepEqual([r.stalled, r.stalled_reason], [true, "Planner was woken 5:00 PM ET and hasn't replied (reminder 2)"]);
});

test('stalled when Planning or Not started with nobody else to wait on for over 24 hours', () => {
  const e = setup();
  assert.equal(e.row().stalled, false, 'routed file is new');
  utimesSync(e.cfg.routedFile, new Date(NOW.getTime() - 30 * 3_600_000), new Date(NOW.getTime() - 30 * 3_600_000));
  assert.deepEqual([e.row().stage, e.row().stalled_reason], ['Not started', 'No Planner progress for 1d 6h']);
  e.plan('ROWS-9001', '# T\n', 25 * 60);
  assert.equal(e.row().stalled_reason, 'No Planner progress for 1d 1h');
  e.plan('ROWS-9001', '# T\nStatus: waiting on Linear info\n', 26 * 60);
  assert.equal(e.row().stalled, false, 'it waits on Linear info, not Planner');
});

const linearFile = (e: ReturnType<typeof setup>, tickets: Json[]) => writeFileSync(e.cfg.openTicketsFile, JSON.stringify({ fetched_at: iso(-1), tickets }));

test('not received: started in Linear is Outside Planner with no blockers, not started stays Not started + Not sent to Planner', () => {
  const e = setup();
  linearFile(e, [
    { id: 'ROWS-9100', title: 'Typed started', state: 'Eric doing it', state_type: 'started' },
    { id: 'ROWS-9101', title: 'Review by state', state: 'In Review' },
    { id: 'ROWS-9102', title: 'Typed unstarted', state: 'In Progress', state_type: 'unstarted' },
    { id: 'ROWS-9103', title: 'Backlog by state', state: 'Backlog' },
    { id: 'ROWS-9104', title: 'Todo by state', state: 'Todo' },
    { id: 'ROWS-9105', title: 'Typed triage', state: 'Incoming', state_type: 'triage' },
    { id: 'ROWS-9106', title: 'Typed completed', state: 'Shipped', state_type: 'completed' },
  ]);
  const rows = Object.fromEntries(plannerGlance(e.db, e.cfg, e.board, NOW).map((r) => [r.id, r]));
  for (const id of ['ROWS-9100', 'ROWS-9101']) assert.deepEqual([rows[id].received, rows[id].stage, rows[id].blockers, rows[id].stalled], [false, 'Outside Planner', [], false], id);
  for (const id of ['ROWS-9102', 'ROWS-9103', 'ROWS-9104', 'ROWS-9105']) assert.deepEqual([rows[id].stage, rows[id].blockers], ['Not started', ['Not sent to Planner']], id);
  assert.equal(rows['ROWS-9106'], undefined, 'a completed state_type is closed');
});

test('idle stall only fires while the ticket is not started in Linear (or unknown)', () => {
  const e = setup();
  const old = new Date(NOW.getTime() - 30 * 3_600_000);
  utimesSync(e.cfg.routedFile, old, old);
  assert.equal(e.row().stalled, true, 'no Linear info');
  linearFile(e, [{ id: 'ROWS-9001', title: 'T', state: 'In Progress', state_type: 'started' }]);
  assert.deepEqual([e.row().stalled, e.row().stalled_reason], [false, null], 'built in Linear, not stalled in planning');
  linearFile(e, [{ id: 'ROWS-9001', title: 'T', state: 'To Do', state_type: 'unstarted' }]);
  utimesSync(e.cfg.openTicketsFile, new Date(NOW.getTime() + MIN), new Date(NOW.getTime() + MIN));
  assert.equal(e.row().stalled, true, 'still not started in Linear');
});

test('stalled by a or b: Waiting on QA is dropped, product stays, and both reasons are joined', () => {
  const e = setup();
  const approve = card('planner-ROWS-9001-approve', { group: 'ROWS-9001', raised_by: 'Planner', answer: { answer: 'Send to QA', answered_at: iso(-60) } });
  const wake = (at: string) => e.db.prepare("INSERT OR REPLACE INTO wake_targets (key, kind, bot, item_key, label, woken_at, retries, state, updated_at) VALUES ('ask:Planner:x', 'ask', 'planner', 'decision:planner-ROWS-9001-approve', 'l', ?, 0, 'waiting', ?)").run(at, at);
  const board = { decisions: [approve, slackDraft({ answer: { answer: 'send', answered_at: iso(-3000) } })] };
  const row = () => plannerGlance(e.db, e.cfg, board, NOW)[0];
  e.log({ op: 'raise', at: iso(-3500), id: 'planner-ROWS-9001-slack', bot: 'Planner' });
  let r = row();
  assert.deepEqual([r.stage, r.blockers, r.stalled_reason], ['QA plan review', ['Waiting on product', 'Stalled'], `You answered ${etTime(new Date(iso(-60)))}, no Planner action since`], 'rule a drops QA');
  wake(iso(-45));
  r = row();
  assert.deepEqual(r.blockers, ['Waiting on product', 'Stalled']);
  assert.equal(r.stalled_reason, `You answered ${etTime(new Date(iso(-60)))}, no Planner action since; Planner was woken ${etTime(new Date(iso(-45)))} and hasn't replied`);
  e.db.prepare('DELETE FROM wake_targets').run();
  e.log({ op: 'plan', at: iso(-5), id: 'planner-ROWS-9001-approve' });
  assert.deepEqual(row().blockers, ['Waiting on product', 'Waiting on QA'], 'Planner acted: QA is the wait again');
});

test('PR open: a pr.opened event or a live open PR naming the ticket; the last Status line wins; the row carries its newest open PR', () => {
  const e = setup();
  e.plan('ROWS-9001', '# T\nStatus: with Engineer\nmore\nStatus: waiting on product\n');
  assert.equal(e.row().stage, 'Waiting on product', 'the newest (last) Status line wins');
  const prs = [
    { repo: 'widgets', number: 7, link: 'https://github.com/acme/widgets/pull/7', title: 'ROWS-9001: old', state: 'ready', ci: 'failing', updated_at: iso(-300) },
    { repo: 'widgets', number: 9, link: 'https://github.com/acme/widgets/pull/9', title: 'ROWS-9001: newer', state: 'ready', ci: 'passing', updated_at: iso(-10) },
    { repo: 'widgets', number: 8, link: 'https://github.com/acme/widgets/pull/8', title: 'ROWS-9999: other', branch: 'x', state: 'draft', ci: 'none', updated_at: iso(-1) },
  ];
  const r = plannerGlance(e.db, e.cfg, e.board, NOW, prs).find((x) => x.id === 'ROWS-9001')!;
  assert.equal(r.stage, 'PR open');
  assert.deepEqual(r.pr, { number: 9, link: 'https://github.com/acme/widgets/pull/9', repo: 'widgets', state: 'ready', ci: 'passing' });
  assert.equal(e.row().pr, undefined, 'no live PR, no pr field');
  e.db.prepare("INSERT INTO ticket_events (ticket, bot, kind, at, detail, source_key) VALUES ('ROWS-9001', NULL, 'pr.opened', ?, '{}', 'k1')").run(iso(-20));
  assert.equal(e.row().stage, 'PR open', 'a pr.opened event alone is enough');
  e.db.prepare("INSERT INTO ticket_events (ticket, bot, kind, at, detail, source_key) VALUES ('ROWS-9001', NULL, 'pr.merged', ?, '{}', 'k2')").run(iso(-5));
  assert.equal(e.row().stage, 'Merged', 'merged with no live open PR: Merged');
  const live = plannerGlance(e.db, e.cfg, e.board, NOW, prs).find((x) => x.id === 'ROWS-9001')!;
  assert.equal(live.stage, 'PR open', 'a live open PR still naming the ticket keeps it PR open');
});

test('noted_at: the newest item.message note per ticket; card answers and other tickets do not count', () => {
  const e = setup();
  const ev = (ticket: string, at: string, event: string, key: string) => e.db.prepare('INSERT INTO ticket_events (ticket, bot, kind, at, detail, source_key) VALUES (?, ?, ?, ?, ?, ?)').run(ticket, 'Eric', 'eric.answered', at, JSON.stringify({ text: 'x', event }), key);
  assert.equal(e.row().noted_at, null);
  ev('ROWS-9001', iso(-30), 'item.message', 'k1');
  ev('ROWS-9001', iso(-10), 'item.message', 'k2');
  ev('ROWS-9001', iso(-1), 'answer', 'k3');
  ev('ROWS-9002', iso(-5), 'item.message', 'k4');
  assert.equal(e.row().noted_at, iso(-10));
  assert.deepEqual([...lastNotes(e.db)].sort(), [['ROWS-9001', iso(-10)], ['ROWS-9002', iso(-5)]]);
});

test('closed in Linear: a fresh open-tickets file without the ticket drops it from the glance and In flight; a stale, undated or missing file does not', () => {
  const e = setup();
  e.plan('ROWS-9001', '# Routed ticket\n', 6 * 24 * 60);
  const routedAt = new Date(NOW.getTime() - 7 * 86_400_000);
  utimesSync(e.cfg.routedFile, routedAt, routedAt);
  e.log({ at: iso(-6 * 24 * 60), bot: 'Planner', op: 'raise', id: 'planner-rows-9002-intake', live: true });
  let bump = 0;
  const write = (body: unknown) => {
    writeFileSync(e.cfg.openTicketsFile, JSON.stringify(body));
    const t = new Date(NOW.getTime() + ++bump * MIN);
    utimesSync(e.cfg.openTicketsFile, t, t);
  };
  const ids = () => plannerGlance(e.db, e.cfg, e.board, NOW).map((r) => r.id);
  const wontDo = { id: 'ROWS-9002', title: 'Already fixed', state: "Won't Do", state_type: '' };
  assert.deepEqual(ids(), ['ROWS-9001', 'ROWS-9002'], 'no file: Planner tickets stay');
  write({ fetched_at: iso(-60), tickets: [wontDo, { id: 'ROWS-9100', title: 'Open', state: 'To Do' }] });
  assert.deepEqual(ids(), ['ROWS-9100'], "Won't Do and absent tickets drop out");
  const feed = boardFeed(e.db, e.cfg, NOW);
  assert.deepEqual([feed.glance.tickets.map((t: Json) => t.id), feed.task_table.filter((r: Json) => /ROWS-900[12]/.test(String(r.ref))).length], [[], 0], 'nothing in In flight, so no Nudge or stall');
  write({ fetched_at: iso(-4 * 24 * 60), tickets: [wontDo] });
  assert.deepEqual(ids(), ['ROWS-9001', 'ROWS-9002'], 'a stale file says nothing about absences');
  write([wontDo]);
  assert.deepEqual(ids(), ['ROWS-9001', 'ROWS-9002'], 'a bare array has no fetched_at');
  write({ fetched_at: 'soon', tickets: [] });
  assert.deepEqual(ids(), ['ROWS-9001', 'ROWS-9002'], 'an unreadable fetched_at');
  write({ fetched_at: iso(-60), tickets: [] });
  e.plan('ROWS-9001', '# Routed ticket\n', 30);
  assert.deepEqual(ids(), ['ROWS-9001'], 'a bot touch after the fetch keeps it until the next fetch');
});

test("a ticket row waits on Eric for another bot's open card on the ticket's PR, not only for Planner's cards", () => {
  const pr = { repo: 'rows-backend', number: 2441, title: 'ROWS-9001 Pay code groups', branch: 'ericb/rows-9001', link: 'https://github.com/ROWSHR/rows-backend/pull/2441', state: 'ready', ci: 'failing', updated_at: iso(-5) };
  const eng = card('engineer-pr-2441-pay-code-groups-regression', { raised_by: 'Engineer', group: '#2441', card_ref: pr.link });
  const e = setup({ decisions: [eng, card('engineer-pr-9-other', { raised_by: 'Engineer', group: '#9', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/9' })], asks: [] });
  const r = plannerGlance(e.db, e.cfg, e.board, NOW, [pr]).find((x) => x.id === 'ROWS-9001')!;
  assert.deepEqual(r.open_cards.map((c: Json) => c.id), [eng.id]);
  assert.ok(r.blockers.includes('Waiting on you'));
  const none = plannerGlance(e.db, e.cfg, { decisions: [{ ...eng, answer: { answer: 'a', answered_at: iso(-1) } }], asks: [] }, NOW, [pr]).find((x) => x.id === 'ROWS-9001')!;
  assert.deepEqual(none.open_cards, [], 'answered: not waiting');
});
