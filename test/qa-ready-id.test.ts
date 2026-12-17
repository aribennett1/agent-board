import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { canonicalQaReadyId, qaReadyKey, storedQaReadyId } from '../src/raise-core.ts';
import { abEnv } from './helpers.ts';

// QA ready cards (Dec 15 2026): QA raised qa-pr-2439-ready-879ee09 and qa-2439-ready-879ee09 for the same PR and commit. ab raise stores the
// short format as qa-pr-<N>-ready-<sha>, and refuses a new ready card while one is open for the same PR and commit, in either format.

type Json = Record<string, any>;
const ready = (id: string, extra: Json = {}): Json => ({
  id, raised_by: 'QA', group: '#2439', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2439', priority: 'medium',
  title: '[#2439](https://github.com/ROWSHR/rows-backend/pull/2439) looks ready: Org Admin department lists',
  context: 'QA reviewed [#2439](https://github.com/ROWSHR/rows-backend/pull/2439) at 879ee09 and found nothing left to fix.',
  question: 'Look over [#2439](https://github.com/ROWSHR/rows-backend/pull/2439) yourself?',
  what_happens_after: 'You check the PR yourself and decide. Not yet: the card stays open and QA checks again on the next push.',
  options: [{ id: 'look', label: "I'll look it over" }, { id: 'not-yet', label: 'Not yet' }], ...extra,
});

function setup() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-qa-ready-')), 'board.db');
  const db = open(dbPath);
  const env = { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '', AGENT_BOT: 'QA' };
  const cli = (card: Json, ...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', 'raise', '-', '--bot', 'QA', ...args], { env, encoding: 'utf8', input: JSON.stringify(card) });
  const board = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any)?.json ?? '{"decisions":[]}') as Json;
  const put = (b: Json) => db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify(b), new Date().toISOString());
  const ids = () => board().decisions.map((d: Json) => d.id);
  return { cli, board, put, ids };
}

test('qaReadyKey reads both id formats; canonicalQaReadyId rewrites only the short one', () => {
  assert.deepEqual(qaReadyKey('qa-2439-ready-879ee09'), { pr: '2439', sha: '879ee09', short: true });
  assert.deepEqual(qaReadyKey('qa-pr-2439-ready-879ee09'), { pr: '2439', sha: '879ee09', short: false });
  assert.equal(qaReadyKey('qa-2439-ready'), null);
  assert.equal(canonicalQaReadyId('qa-2439-ready-879ee09'), 'qa-pr-2439-ready-879ee09');
  assert.equal(canonicalQaReadyId('qa-pr-2439-ready-879ee09'), 'qa-pr-2439-ready-879ee09');
});

test('a short-format ready card is saved as qa-pr-<N>-ready-<sha>', () => {
  const e = setup();
  const r = e.cli(ready('qa-2439-ready-879ee09'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(e.ids(), ['qa-pr-2439-ready-879ee09']);
});

test('a second ready card for the same PR and commit is refused as duplicate_qa_ready, naming the open card, in either format', () => {
  const e = setup();
  assert.equal(e.cli(ready('qa-pr-2439-ready-879ee09')).status, 0);
  for (const id of ['qa-2439-ready-879ee09', 'qa-2439-ready-879ee091b']) {
    const r = e.cli(ready(id, { title: '[#2439](https://github.com/ROWSHR/rows-backend/pull/2439) looks ready: department lists' }));
    if (id === 'qa-2439-ready-879ee09') {
      // rewritten to the stored id: the same card, so it updates it as a re-raise does today
      assert.equal(r.status, 0, r.stderr);
    } else {
      assert.equal(r.status, 4, r.stderr);
      assert.match(r.stderr, /duplicate_qa_ready: .*qa-pr-2439-ready-879ee09/);
    }
  }
  assert.deepEqual(e.ids(), ['qa-pr-2439-ready-879ee09']);
  // the other way round: the open card is short-format (raised before this rule), the new one long-format
  const f = setup();
  const b = f.board(); b.decisions = [ready('qa-2439-ready-879ee09')]; f.put(b);
  const r = f.cli(ready('qa-pr-2439-ready-879ee09'));
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /duplicate_qa_ready: .*qa-2439-ready-879ee09/);
  assert.deepEqual(f.ids(), ['qa-2439-ready-879ee09']);
});

test('re-raising the same ready card, another commit, or after the open one is answered, still works', () => {
  const e = setup();
  assert.equal(e.cli(ready('qa-pr-2439-ready-879ee09')).status, 0);
  assert.equal(e.cli(ready('qa-pr-2439-ready-879ee09', { priority: 'high' })).status, 0, 'same id updates');
  const other = e.cli(ready('qa-2439-ready-1234567', { question: 'Is the new commit on [#2439](https://github.com/ROWSHR/rows-backend/pull/2439) ready for you to look over?' }));
  assert.equal(other.status, 0, 'another commit is its own card: ' + other.stderr);
  const b = e.board();
  b.decisions.find((d: Json) => d.id === 'qa-pr-2439-ready-879ee09').superseded_by = 'x';
  e.put(b);
  assert.equal(e.cli(ready('qa-pr-2439-ready-879ee09a')).status, 0, 'a replaced card does not block');
});

// Card eggbot-bots-qa-ready-dedupe (Eric, Dec 17 2026 4:41 PM ET: "Yes, enforce one ready card per commit"): qa-pr-2538-ready (commit only in its
// sha field) and qa-pr-2538-ready-7b18331 were both open on Home for the same commit.
test('a ready card with no commit in its id counts by its sha field: a second card for that commit is refused', () => {
  const e = setup();
  assert.equal(e.cli(ready('qa-pr-2439-ready', { sha: '879ee091b2c3' })).status, 0);
  const r = e.cli(ready('qa-pr-2439-ready-879ee09'));
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /duplicate_qa_ready: .*qa-pr-2439-ready\b/);
  assert.deepEqual(e.ids(), ['qa-pr-2439-ready']);
});

test('a ready card for a new commit replaces the open ready card for the same PR; other PRs and answered cards are left alone', () => {
  const e = setup();
  assert.equal(e.cli(ready('qa-pr-2439-ready-879ee09')).status, 0);
  assert.equal(e.cli(ready('qa-pr-2440-ready-aaaaaaa', { group: '#2440', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2440' })).status, 0);
  const r = e.cli(ready('qa-pr-2439-ready-1234567', { question: 'Is the new commit on [#2439](https://github.com/ROWSHR/rows-backend/pull/2439) ready for you to look over?' }));
  assert.equal(r.status, 0, r.stderr);
  const byId = Object.fromEntries(e.board().decisions.map((d: Json) => [d.id, d]));
  assert.equal(byId['qa-pr-2439-ready-879ee09'].superseded_by, 'qa-pr-2439-ready-1234567');
  assert.match(byId['qa-pr-2439-ready-879ee09'].stale_reason, /one QA ready card per PR/);
  assert.equal(byId['qa-pr-2440-ready-aaaaaaa'].superseded_by, undefined);
  assert.equal(byId['qa-pr-2439-ready-1234567'].superseded_by, undefined);
  const open = e.board().decisions.filter((d: Json) => !d.answer && !d.superseded_by && /^qa-pr-2439-ready/.test(d.id));
  assert.equal(open.length, 1);
});

test('re-raising one of two legacy open ready cards for the same commit replaces the other', () => {
  const e = setup();
  const b = e.board();
  b.decisions = [ready('qa-pr-2439-ready', { sha: '879ee091b' }), ready('qa-pr-2439-ready-879ee09')];
  e.put(b);
  assert.equal(e.cli(ready('qa-pr-2439-ready-879ee09', { priority: 'high' })).status, 0);
  const byId = Object.fromEntries(e.board().decisions.map((d: Json) => [d.id, d]));
  assert.equal(byId['qa-pr-2439-ready'].superseded_by, 'qa-pr-2439-ready-879ee09');
  assert.equal(byId['qa-pr-2439-ready-879ee09'].superseded_by, undefined);
});
