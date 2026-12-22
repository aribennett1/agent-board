import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { buildPlansReport, categorize, parseBase, parseStatus } from '../src/plans-report.ts';
import { carryCards } from '../src/carry-cards.ts';
import { cardStale } from '../src/ui-modules.ts';

type Json = Record<string, any>;
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);

test('plan status and base lines parse in the shapes plans use', () => {
  assert.equal(parseStatus('# Plan\n\nStatus: approved (Dec 9)\n').kind, 'approved');
  assert.equal(parseStatus('Status: **approved** (v5)\n').kind, 'approved');
  assert.equal(parseStatus('Status: dropped (Dec 7)\n').kind, 'dropped');
  assert.equal(parseStatus('Status: cleared (2026-11-28)\nStatus: draft\n').kind, 'dropped');
  assert.equal(parseStatus('Status: **blocked (not approved)**\n').kind, 'pending');
  assert.equal(parseStatus('Status: draft (held for product)\n').kind, 'pending');
  assert.equal(parseStatus('no status here').kind, 'unknown');
  assert.equal(parseBase('x\n- **Base: stack on #2521** (Eric)\n'), 'stack on 2521 (Eric)');
  assert.equal(parseBase('## Base branch\nBase branch: dev.\n'), 'dev.');
  assert.equal(parseBase('nothing'), null);
});

test('categories follow PR state first, then plan status', () => {
  const pr = (state: string) => ({ number: 1, title: '', state, headRefName: '', baseRefName: 'dev' });
  assert.equal(categorize('approved', []), 'approved_no_pr');
  assert.equal(categorize('approved', [pr('CLOSED')]), 'approved_closed_pr');
  assert.equal(categorize('approved', [pr('CLOSED'), pr('OPEN')]), 'open_pr');
  assert.equal(categorize('approved', [pr('MERGED')]), 'merged');
  assert.equal(categorize('dropped', [pr('OPEN')]), 'open_pr');
  assert.equal(categorize('dropped', []), 'dropped');
  assert.equal(categorize('pending', []), 'pending_or_blocked');
  assert.equal(categorize('pending', [pr('CLOSED')]), 'pending_or_blocked');
});

function plansDir() {
  const d = mkdtempSync(join(tmpdir(), 'plans-'));
  const put = (t: string, body: string) => { mkdirSync(join(d, t)); writeFileSync(join(d, t, 'plan.md'), body); };
  put('ROWS-3841', 'Status: approved\n- Base: stack on #2521\n');
  put('ROWS-7237', 'Status: approved\n');
  put('ROWS-7238', 'Status: approved\n');
  put('ROWS-7239', 'Status: **blocked (not approved)**\n');
  put('ROWS-2780', 'Status: dropped\n');
  put('ROWS-4484', 'Status: approved\n');
  mkdirSync(join(d, 'ROWS-9999'));
  mkdirSync(join(d, 'pr-1234'));
  return d;
}
const PRS = [
  { number: 2652, title: 'ROWS-7237 Keep default earning codes', state: 'CLOSED', headRefName: 'ericb/ROWS-7237-x', baseRefName: 'dev', isDraft: true },
  { number: 2663, title: 'ROWS-7238: Edit earning codes', state: 'OPEN', headRefName: 'ericb/ROWS-7238-y', baseRefName: 'dev' },
  { number: 2360, title: 'Something', state: 'MERGED', headRefName: 'ericb/rows-4484-z', baseRefName: 'dev' },
  { number: 2700, title: 'ROWS-72380 unrelated', state: 'OPEN', headRefName: 'x', baseRefName: 'dev' },
];

test('plans report joins PRs by ticket and lists open cards by ticket or PR', () => {
  const r = buildPlansReport({ plansDir: plansDir(), prs: PRS, openCards: [
    { id: 'engineer-prc-2663-5012086349', group: '#2663' },
    { id: 'planner-rows-3841-plan', group: 'ROWS-3841' },
    { id: 'engineer-rows-3435-push-5e88d2663', group: 'ROWS-3435' },
  ] });
  const by = Object.fromEntries(r.plans.map((p) => [p.ticket, p]));
  assert.equal(r.count, 6);
  assert.equal(by['ROWS-3841'].category, 'approved_no_pr');
  assert.equal(by['ROWS-3841'].base, 'stack on 2521');
  assert.deepEqual(by['ROWS-3841'].open_cards, ['planner-rows-3841-plan']);
  assert.equal(by['ROWS-7237'].category, 'approved_closed_pr');
  assert.equal(by['ROWS-7238'].category, 'open_pr');
  assert.deepEqual(by['ROWS-7238'].open_cards, ['engineer-prc-2663-5012086349']);
  assert.equal(by['ROWS-7239'].category, 'pending_or_blocked');
  assert.equal(by['ROWS-2780'].category, 'dropped');
  assert.equal(by['ROWS-4484'].category, 'merged');
  assert.deepEqual(r.by_category.approved_no_pr, ['ROWS-3841']);
});

const ab = (dbPath: string, ...args: string[]) => {
  try { return { code: 0, out: execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' }) }; }
  catch (err: any) { return { code: typeof err.status === 'number' ? err.status : 1, out: String(err.stdout ?? '') + String(err.stderr ?? '') }; }
};
const dbWith = (b: Json) => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-plans-')), 'board.db');
  const db = open(dbPath);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(b));
  db.close();
  return dbPath;
};
const board = (path: string): Json => { const db = new DatabaseSync(path); const j = JSON.parse((db.prepare("select json from ui_doc where key = 'board'").get() as Json).json); db.close(); return j; };

test('ab plans reads --plans-dir and --prs-json and prints JSON or a table', () => {
  const prsFile = join(mkdtempSync(join(tmpdir(), 'prs-')), 'prs.json');
  writeFileSync(prsFile, JSON.stringify(PRS));
  const db = dbWith({ decisions: [], stamps: {} });
  const dir = plansDir();
  const j = ab(db, 'plans', '--plans-dir', dir, '--prs-json', prsFile);
  assert.equal(j.code, 0, j.out);
  assert.equal(JSON.parse(j.out).counts.approved_closed_pr, 1);
  const t = ab(db, 'plans', '--plans-dir', dir, '--prs-json', prsFile, '--table');
  assert.match(t.out, /ROWS-7237\s+approved_closed_pr/);
  assert.equal(ab(db, 'plans', '--bogus').code, 2);
});

const card = (id: string, extra: Json = {}) => ({ id, raised_by: 'Engineer', title: 'Review comment on the earning code', context: 'ctx', question: 'How should this be answered?', options: [{ id: 'ok', label: 'OK' }], created_at: '2026-12-01T10:00:00.000Z', ...extra });

test('carry-cards carries only open engineer-prc review cards hidden by the moved stamp', () => {
  const b: Json = {
    decisions: [
      card('engineer-prc-2663-1', { group: '#2663', sha: A }),
      card('engineer-prc-2663-2', { group: '#2663', sha: A, answer: { answer: 'ok' } }),
      card('engineer-prc-2663-3', { group: '#2663', sha: B }),
      card('engineer-prc-2663-4', { group: '#2663', sha: A, title: 'Push the fix' }),
      card('engineer-prc-2663-5', { group: '#2663', sha: A, superseded_by: 'x' }),
      card('engineer-prc-2664-6', { group: '#2664', sha: A }),
      card('qa-2663-7', { group: '#2663', sha: A }),
    ],
    stamps: { '#2663': B },
  };
  const r = carryCards(b, 2663, B, () => true);
  assert.deepEqual(r.carried.map((c) => c.id), ['engineer-prc-2663-1']);
  const d = b.decisions[0];
  assert.equal(d.carried_sha, B);
  assert.equal(d.sha, A, 'the original sha stays on record');
  assert.equal(cardStale(d, { stamps: b.stamps }).stale, false);
  assert.equal(cardStale({ ...d, carried_sha: undefined }, { stamps: b.stamps }).stale, true);
  assert.equal(cardStale(d, { stamps: { '#2663': C } }).stale, true);
  const why = Object.fromEntries(r.skipped.map((s) => [s.id, s.why]));
  assert.equal(why['engineer-prc-2663-2'], 'answered');
  assert.equal(why['engineer-prc-2663-3'], 'already on the stamped sha');
  assert.equal(why['engineer-prc-2663-4'], 'push card');
  assert.equal(carryCards(b, 2663, B, () => true).carried.length, 0);
});

test('carry-cards refuses to carry to a sha that is not the stamp', () => {
  const b: Json = { decisions: [card('engineer-prc-2663-1', { group: '#2663', sha: A })], stamps: { '#2663': B } };
  const r = carryCards(b, 2663, C, () => true);
  assert.equal(r.carried.length, 0);
  assert.match(r.skipped[0].why, /not ccccccccc/);
});

test('ab carry-cards writes carried_sha, dry-run writes nothing, and ab open lists the card again', () => {
  const db = dbWith({ updated_at: 'now', decisions: [card('engineer-prc-2663-1', { group: '#2663', sha: A })], stamps: { '#2663': B }, heads: {}, asks: [], details: {}, reviews: [] });
  const before = JSON.parse(ab(db, 'open').out);
  assert.ok(!(before.open_on_board ?? []).includes('engineer-prc-2663-1'));
  assert.ok((before.stale_hidden ?? []).some((x: Json) => x.id === 'engineer-prc-2663-1'), JSON.stringify(before));
  const dry = JSON.parse(ab(db, 'carry-cards', '--pr', '2663', '--sha', B, '--dry-run').out);
  assert.equal(dry.carried.length, 1);
  assert.equal(board(db).decisions[0].carried_sha, undefined);
  const res = ab(db, 'carry-cards', '--pr', '#2663', '--sha', B);
  assert.equal(res.code, 0, res.out);
  assert.equal(board(db).decisions[0].carried_sha, B);
  const after = JSON.parse(ab(db, 'open').out);
  assert.ok(after.open_on_board.includes('engineer-prc-2663-1'), JSON.stringify(after));
  assert.equal(ab(db, 'carry-cards', '--pr', 'x', '--sha', B).code, 2);
});
