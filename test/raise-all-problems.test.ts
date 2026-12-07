import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

// A raise refusal names every other problem on the card, so one retry fixes them all: Engineer's raise of one card was refused
// unknown_field, bad_options, bad_triage, missing_group, no_priority on five tries and the 4th woke triage (Dec 7 2026 4:25 PM ET).
const fresh = () => { const p = join(mkdtempSync(join(tmpdir(), 'ab-all-')), 'board.db'); open(p).close(); return p; };
const run = (db: string, ...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' });
const bad = {
  id: 'engineer-all-problems-probe', title: 'Ship review fixes for accruals', color: 'blue',
  context: 'The review fixes for the time off accrual PR are built and tested on the branch.',
  question: 'Ship the time off accrual review fixes now?', what_happens_after: 'The fixes get pushed to the PR branch.',
  options: [{ id: 'ship', label: 'Ship' }, { id: 'ship', label: 'Hold' }],
  link: 'https://github.com/ROWSHR/rows-backend/pull/2262',
};
test('the first raise refusal lists every other rule the card breaks', () => {
  const r = run(fresh(), 'raise', '--check', '--bot', 'Engineer', JSON.stringify(bad));
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.rule, 'unknown_field');
  for (const rule of ['bad_options', 'missing_group', 'no_priority']) assert.match(out.error, new RegExp('\\[' + rule + '\\]'), rule);
});
test('a card with one problem gets no ALSO list', () => {
  const ok = { ...bad, color: undefined, options: [{ id: 'ship', label: 'Ship' }, { id: 'hold', label: 'Hold' }], priority: 'medium', group: '#2262', tier: 'quick', estimate: '1 min',
    glance: { ticket: { id: '#2262', summary: 'Time off accrual review fixes' }, asking: 'ship the fixes', outcomes: [{ id: 'ship', happens: 'fixes go up' }, { id: 'hold', happens: 'fixes wait' }] } };
  const r = run(fresh(), 'raise', '--check', '--bot', 'Engineer', JSON.stringify({ ...ok, priority: 'urgent' }));
  assert.equal(r.status, 1);
  assert.doesNotMatch(JSON.parse(r.stdout).error, /ALSO fix/);
  assert.equal(run(fresh(), 'raise', '--check', '--bot', 'Engineer', JSON.stringify(ok)).status, 0, run(fresh(), 'raise', '--check', '--bot', 'Engineer', JSON.stringify(ok)).stdout);
});
