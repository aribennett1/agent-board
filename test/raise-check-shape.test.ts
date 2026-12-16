import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

// `ab raise --check` must refuse whatever the real raise refuses: it used to skip the stored-card shape rules, so a made-up group
// passed --check and the real raise was refused missing_group (Grok Bot push card, Dec 4 2026 11:51 AM ET).
const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })) };
  } catch (err: any) {
    let out: any = null; try { out = JSON.parse(String(err.stdout ?? '')); } catch { /* none */ }
    return { code: typeof err.status === 'number' ? err.status : 1, out };
  }
};
const fresh = () => { const p = join(mkdtempSync(join(tmpdir(), 'ab-check-')), 'board.db'); open(p).close(); return p; };
const card = (over: any) => ({
  id: 'grok-check-shape-probe', title: 'Board fix ready to ship', priority: 'low', tier: 'quick', estimate: '1 min',
  context: 'The board fix for the setup group rule is built and tested on its own branch, ready to go live.',
  question: 'Ship the setup group board fix today?', what_happens_after: 'The fix goes live on the board right after you tap Ship.',
  options: [{ id: 'ship', label: 'Ship' }, { id: 'hold', label: 'Hold' }],
  glance: { ticket: { id: 'bots', summary: 'Board setup fix for bot cards' }, asking: 'ship the board fix', outcomes: [{ id: 'ship', happens: 'fix goes live' }, { id: 'hold', happens: 'fix waits on its branch' }] },
  ...over,
});

test('raise --check refuses a made-up group like the real raise does, and writes nothing', () => {
  const db = fresh();
  const r = ab(db, 'raise', '--check', '--bot', 'Grok Bot', JSON.stringify(card({ group: 'agent-board' })));
  assert.equal(r.code, 1);
  assert.equal(r.out?.rule, 'missing_group');
  assert.equal(ab(db, 'raise', '--bot', 'Grok Bot', JSON.stringify(card({ group: 'agent-board' }))).code, 2);
});
test('raise --check refuses a card with no priority, a rule only the write ran before', () => {
  const r = ab(fresh(), 'raise', '--check', '--bot', 'Grok Bot', JSON.stringify(card({ group: 'bots', priority: undefined })));
  assert.equal(r.out?.rule, 'no_priority');
});
test('raise --check passes a setup card spelled Bots or bots/setup', () => {
  for (const group of ['Bots', 'bots/setup']) {
    const r = ab(fresh(), 'raise', '--check', '--bot', 'Grok Bot', JSON.stringify(card({ group })));
    assert.equal(r.code, 0, group);
    assert.equal(r.out?.ok, true);
  }
});
// An empty details list means "nothing to add": the board drops it instead of refusing bad_details
// (Engineer:build refused with "details must be a non-empty array", Dec 16 2026 1:06 PM ET).
test('raise drops an empty details list instead of refusing it', () => {
  for (const details of [[]]) {
    const r = ab(fresh(), 'raise', '--check', '--bot', 'Grok Bot', JSON.stringify(card({ group: 'bots', details })));
    assert.equal(r.code, 0, JSON.stringify(details) + ' ' + JSON.stringify(r.out));
  }
  const bad = ab(fresh(), 'raise', '--check', '--bot', 'Grok Bot', JSON.stringify(card({ group: 'bots', details: 'oops' })));
  assert.equal(bad.out?.rule, 'bad_details');
});
