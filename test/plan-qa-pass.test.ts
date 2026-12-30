import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { saysPassed } from '../src/plan-qa-pass.ts';

// QA's pass on a Planner plan wakes Engineer, however the plan reached QA (ROWS-6972, Dec 29 2026: Eric typed "1) Choice A / 2) Choice A",
// Planner woke QA by hand, QA passed it at 3:19 PM ET and nothing woke Engineer for ~4.5 h).
const fresh = () => { const p = join(mkdtempSync(join(tmpdir(), 'ab-qapass-')), 'board.db'); open(p).close(); return p; };
const got: any[] = [];
const stub = createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { try { got.push({ url: req.url, body: JSON.parse(b) }); } catch { /* */ } res.writeHead(200).end('ok'); }); });
await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
const url = (bot: string) => `http://127.0.0.1:${(stub.address() as any).port}/${bot}`;
test.after(() => stub.close());
const ab = async (db: string, args: string[]) => {
  const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    const c = spawn(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AB_WEBHOOK_URL_QA: url('qa'), AB_WEBHOOK_URL_ENGINEER: url('engineer'), AB_WEBHOOK_URL_PLANNER: url('planner'), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '', AB_WAKE_COALESCE_MS: '0' } });
    let stdout = '', stderr = '';
    c.stdout.on('data', (x) => (stdout += x)); c.stderr.on('data', (x) => (stderr += x));
    c.on('close', (status) => done({ status, stdout, stderr }));
    c.stdin.end('');
  });
  let out: any = null; try { out = JSON.parse(r.stdout.slice(r.stdout.lastIndexOf('\n{') + 1)); } catch { try { out = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))); } catch { /* text */ } }
  return { code: r.status, out, stdout: r.stdout, stderr: r.stderr };
};
const rows = (db: string, q: string, ...p: any[]) => { const d = new DatabaseSync(db, { readOnly: true }); const r = d.prepare(q).all(...p); d.close(); return r as any[]; };
const intake = (n: string) => ({
  id: `planner-rows-${n}-intake`, title: 'Rehired employee disappears when no positions come back', priority: 'low', tier: 'decision', estimate: '3 min',
  group: `ROWS-${n}`, card_ref: `https://linear.app/rows/issue/ROWS-${n}`,
  context: `ROWS-${n}: a rehire with zero positions vanishes from the lists. Two choices shape the plan: the stub position and who can see the employment.`,
  question: `How do you think the fix for the hidden rehired employment in ROWS-${n} should be built?`,
  what_happens_after: 'Your answer shapes the plan. I draft the plan, a fresh review challenges it, and it goes to QA, then Engineer builds from dev.',
  options: [{ id: 'stub-and-visibility', label: 'Stub position plus visibility fallback, and fix stuck rows' }, { id: 'stub-only', label: 'Only extend the stub position' }, { id: 'type-approach', label: "I'll type my approach" }],
  allowCustom: true,
  glance: { ticket: { id: `ROWS-${n}`, summary: 'Rehired employee with no positions disappears' }, asking: 'How should the fix be built?', outcomes: [
    { id: 'stub-and-visibility', happens: 'I plan both fixes.' }, { id: 'stub-only', happens: 'I plan the stub only.' }, { id: 'type-approach', happens: 'You type how.' }] },
});
const PASS = (n: string) => `QA plan review of ROWS-${n}: passed. The plan matches Eric's picks (1) Choice A and (2) Choice A, and the ticket.\\n\\nNo issues sent back to Planner. Handed to Engineer to build from dev.`;
const engineerWakes = (n: string) => got.filter((g) => g.url === '/engineer' && JSON.stringify(g.body).includes(`ticket:ROWS-${n}`));

/** The 6972 shape: typed answer on the intake, QA woken by hand (no plan-autoroute), then QA's pass reply. */
async function sixNineSevenTwo(db: string, n: string, answer: string) {
  assert.equal((await ab(db, ['raise', '--bot', 'Planner', JSON.stringify(intake(n))])).code, 0);
  const a = await ab(db, ['answer', `planner-rows-${n}-intake`, '--custom', answer, '--by', 'app']);
  assert.equal(a.code, 0, a.stderr);
  assert.equal((await ab(db, ['reply', `planner-rows-${n}-intake`, 'Plan written and sent to QA.', '--bot', 'Planner', '--status', 'done'])).code, 0);
  assert.equal(rows(db, "SELECT * FROM bot_wake_log WHERE task = 'plan-autoroute'").length, 0, 'QA was not auto-routed: it was woken by hand');
}

test('ROWS-6972 shape: custom intake answer, hand-woken QA, QA pass reply wakes Engineer on ticket:<T> once', async () => {
  const db = fresh();
  await sixNineSevenTwo(db, '6972', '1) Choice A\n2) Choice A');
  assert.equal(rows(db, "SELECT * FROM authorizations WHERE ticket = 'ROWS-6972' AND status = 'active' AND source_kind = 'plan'").length, 1, 'his typed answer is a plan authorization');
  const r = await ab(db, ['reply', 'planner-rows-6972-intake', PASS('6972'), '--bot', 'QA', '--status', 'done']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.out?.engineer, { woken: true, ticket: 'ROWS-6972' }, r.stdout + r.stderr);
  const t = rows(db, "SELECT * FROM wake_targets WHERE key = 'ask:Engineer:ticket:ROWS-6972'");
  assert.equal(t.length, 1);
  assert.equal(t[0].label, 'ROWS-6972 approved plan passed QA');
  assert.equal(t[0].wake_kind, 'act');
  assert.equal(engineerWakes('6972').length, 1);
  assert.match(engineerWakes('6972')[0].body.text, /workspace\/plans\/ROWS-6972\/plan\.md/);
  // A second pass reply on the same card (a fix-up, a rerun) never wakes Engineer again.
  const r2 = await ab(db, ['reply', 'planner-rows-6972-intake', PASS('6972'), '--bot', 'QA', '--status', 'done']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(r2.out?.engineer?.woken, false);
  assert.match(r2.out?.engineer?.why ?? '', /already woken/);
  assert.equal(engineerWakes('6972').length, 1);
  assert.equal(rows(db, "SELECT * FROM wake_outbox WHERE task = 'plan-qa-pass'").length, 1);
});

test('no Engineer wake without Eric\'s approval, on a QA reply that is not a pass, or from another bot', async () => {
  const db = fresh();
  // A hold answer grants no authorization: QA's pass alone does not send an unapproved plan to Engineer.
  await sixNineSevenTwo(db, '7001', 'Hold for now');
  const r = await ab(db, ['reply', 'planner-rows-7001-intake', PASS('7001'), '--bot', 'QA', '--status', 'done']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out?.engineer?.woken, false);
  assert.match(r.out?.engineer?.why ?? '', /not approved a plan for ROWS-7001/);
  assert.equal(engineerWakes('7001').length, 0);

  await sixNineSevenTwo(db, '7002', 'Go with A');
  const f = await ab(db, ['reply', 'planner-rows-7002-intake', 'QA plan review of ROWS-7002: did not pass. The backfill is not rerunnable; sent back to Planner.', '--bot', 'QA', '--status', 'done']);
  assert.equal(f.code, 0, f.stderr);
  assert.equal(f.out?.engineer, undefined);
  const p = await ab(db, ['reply', 'planner-rows-7002-intake', PASS('7002'), '--bot', 'Planner', '--status', 'done']);
  assert.equal(p.out?.engineer, undefined);
  assert.equal(engineerWakes('7002').length, 0);
});

test('saysPassed reads only the verdict sentence', () => {
  assert.equal(saysPassed(PASS('6972')), true);
  assert.equal(saysPassed('QA plan review of ROWS-6704: passed. The plan matches pick A.'), true);
  assert.equal(saysPassed('QA plan review: failed. Two gaps.'), false);
  assert.equal(saysPassed('QA plan review did not pass. Passed tests are missing.'), false);
  assert.equal(saysPassed('Reviewing the plan now.'), false);
});
