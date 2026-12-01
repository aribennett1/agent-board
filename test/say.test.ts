import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { isStatement, isYourTurn } from '../src/card-lifecycle.ts';
import { liveView } from '../src/board-view.ts';
import { needsYou } from '../src/ui-modules.ts';
import { watchAttention, GRACE_MS } from '../src/attention.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { ticketCards } from '../src/planner-glance.ts';

// ab say: a statement card (a bot's response that needs no answer) in the same card document as every other card.
// Every child runs with telemetry off (abEnv) against a temp DB, never the live one.

const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') };
  }
};
const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-say-')), 'board.db');
  open(dbPath).close();
  return dbPath;
};
const board = (dbPath: string) => {
  const db = open(dbPath);
  try { return JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined)?.json ?? '{"decisions":[]}'); } finally { db.close(); }
};
const TEXT = 'Merged the checkout image fix and the page now loads quickly again.';
const PR = 'https://github.com/ROWSHR/rows-backend/pull/2014';

test('say creates a statement card and prints its id', () => {
  const db = fresh();
  const r = ab(db, 'say', '--bot', 'Engineer', '--text', TEXT);
  assert.equal(r.code, 0, r.stderr);
  const id = r.out.card.decision_id as string;
  assert.match(id, /^engineer-say-\d{14}-[a-z0-9]{4}$/);
  const [d] = board(db).decisions;
  assert.equal(d.id, id);
  assert.deepEqual([d.kind, d.raised_by, d.text], ['statement', 'Engineer', TEXT]);
  assert.ok(d.created_at && d.updated_at);
  for (const k of ['question', 'options', 'answer', 'what_happens_after']) assert.equal(k in d, false, `no ${k}`);
});

test('say keeps a PR link or a known card id as --ref, and refuses anything else', () => {
  const db = fresh();
  const first = ab(db, 'say', '--bot', 'QA', '--text', TEXT, '--ref', PR);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.out.card.ref, PR);
  const byCard = ab(db, 'say', '--bot', 'QA', '--text', 'Followed up on the earlier update as promised.', '--ref', first.out.card.decision_id);
  assert.equal(byCard.code, 0, byCard.stderr);
  const unknown = ab(db, 'say', '--bot', 'QA', '--text', TEXT, '--ref', 'qa-no-such-card');
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /not a card on the board/);
  const junk = ab(db, 'say', '--bot', 'QA', '--text', TEXT, '--ref', 'not a link');
  assert.equal(junk.code, 2);
  assert.equal(board(db).decisions.length, 2);
});

test('say lints the text like raise: bare #NNNN and ticket refs, length, empty, paragraph size', () => {
  const db = fresh();
  const bad = (args: string[], re: RegExp) => {
    const r = ab(db, 'say', ...args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, re);
  };
  bad(['--bot', 'QA', '--text', 'Fixed it in #2014 and the build is green again.'], /link PRs as \[#2014\]/);
  bad(['--bot', 'QA', '--text', 'This one is for ROWS-5207 and it is done now.'], /link tickets as \[ROWS-5207\]/);
  bad(['--bot', 'QA', '--text', '   '], /--text is required/);
  bad(['--bot', 'QA'], /--text is required/);
  bad(['--bot', 'QA', '--text', 'word '.repeat(200)], /chars; keep it to 800/);
  bad(['--bot', 'QA', '--text', 'word '.repeat(70)], /paragraph of/);
  bad(['--bot', 'Nobody', '--text', TEXT], /--bot/);
  bad(['--text', TEXT], /--bot/);
  assert.equal(ab(db, 'say', '--bot', 'QA', '--text', `Fixed it in [#2014](${PR}) and the build is green.`).code, 0);
  assert.equal(board(db).decisions.length, 1, 'refused says write nothing');
});

test('say rejects options and question flags with a clear error', () => {
  const db = fresh();
  for (const flag of ['--options', '--question', '--option', '--multi']) {
    const r = ab(db, 'say', '--bot', 'Planner', '--text', TEXT, flag, 'x');
    assert.equal(r.code, 2, flag);
    assert.match(r.stderr, new RegExp(`${flag} is not allowed: a statement has no options and no question`));
  }
  const stray = ab(db, 'say', '--bot', 'Planner', '--text', TEXT, 'extra');
  assert.equal(stray.code, 2);
  assert.deepEqual(board(db).decisions ?? [], []);
});

test('a statement is never his turn: needsYou, the live board, attention, My PRs and ticket cards all leave it out', async () => {
  const db = fresh();
  const say = ab(db, 'say', '--bot', 'Planner', '--text', TEXT, '--ref', PR).out.card.decision_id as string;
  const stored = board(db).decisions[0];
  assert.equal(isStatement(stored), true);
  assert.equal(isYourTurn(stored), false);
  const open = { id: 'planner-open', title: 'Open one', context: 'ctx', question: 'Q?', what_happens_after: 'then', options: [{ id: 'a', label: 'A' }], created_at: '2026-11-26T09:00:00Z' };
  assert.deepEqual(needsYou([stored, open] as any, {}).map((d: any) => d.id), ['planner-open']);
  // The live board keeps the statement for Home's feed, and does not count it as open.
  const view = liveView({ decisions: [stored, open], asks: [], details: {}, glance: {} }) as any;
  assert.deepEqual(view.decisions.map((d: any) => d.id).sort(), ['planner-open', say].sort());
  assert.deepEqual(view.done_summary, { total: 0, by_bot: {} });

  // A statement that names a PR does not "cover" it, so the Engineer wake still goes out.
  const mem = open_(':memory:');
  const naming = { ...stored, id: 'engineer-say-x', raised_by: 'Engineer', card_ref: PR, group: 'pr:rows-backend/2014', title: 'Looking at #2014', text: 'PR #2014' };
  mem.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x')").run(JSON.stringify({ decisions: [naming] }));
  const sent: unknown[] = [];
  const pr = { repo_full: 'ROWSHR/rows-backend', repo: 'rows-backend', number: 2014, title: 'PR 2014', link: PR, head_sha: 'sha1', branch: 'feat', body: '', state: 'draft', ci: 'failing', checks: { failing: ['test'] }, unresolved: [], changes_requested_by: [] };
  const T0 = new Date('2026-11-26T20:00:00Z');
  await watchAttention(mem, [pr], T0, async (p) => void sent.push(p));
  assert.deepEqual(await watchAttention(mem, [pr], new Date(T0.getTime() + GRACE_MS), async (p) => void sent.push(p)), [2014]);

  // My PRs: no blocker or card comes from a statement tied to the PR.
  const feed = open_(':memory:');
  const mine = { repo: 'rows-backend', repo_full: 'ROWSHR/rows-backend', number: 2014, title: 'ROWS-1 Rounding', link: PR, author: 'alice', who: 'Involves you', state: 'draft', ci: 'passing', checks: { passed: 1, failed: 0, pending: 0, failing: [] }, unresolved_count: 0, mergeable: 'MERGEABLE', branch: 'abc-1', base: 'main', head_sha: 'abc1234', updated_at: new Date().toISOString() };
  feed.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'x')").run(JSON.stringify({ tickets: [], mine: [mine], others: [], github: { ok: true } }));
  const statusWith = (decisions: unknown[]) => {
    feed.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x') ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify({ decisions, glance: {} }));
    return (boardFeed(feed).glance.mine as any[])[0].my_status;
  };
  assert.deepEqual(statusWith([{ ...naming, group: 'ROWS-1' }]), statusWith([]));

  assert.deepEqual(ticketCards([{ ...naming, group: 'ROWS-1' }, { id: 'planner-ROWS-1-a', group: 'ROWS-1' }], 'ROWS-1').map((d) => d.id), ['planner-ROWS-1-a']);
});
const open_ = open;

test('ab show reports a statement as closed, and dismissing it (ab clear) removes it like any card', () => {
  const db = fresh();
  const id = ab(db, 'say', '--bot', 'QA', '--text', TEXT).out.card.decision_id as string;
  assert.equal(ab(db, 'show', id, '--json').out.status, 'closed');
  const cleared = ab(db, 'clear', id, '--reason', 'dismissed');
  assert.equal(cleared.code, 0, cleared.stderr);
  assert.deepEqual(board(db).decisions, []);
  const tomb = open(db).prepare('SELECT card_id, json FROM ui_tombstones').all() as { card_id: string; json: string }[];
  assert.deepEqual(tomb.map((t) => t.card_id), [id]);
  assert.equal(JSON.parse(tomb[0].json).card.kind, 'statement', 'ab restore can bring it back');
});
