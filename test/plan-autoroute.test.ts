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

// Planner plan cards on a ticket whose intake Eric approved go straight to QA instead of onto his board (Eric, Dec 21 2026:
// "If I already approved to plan and nothing chnaged, you can send to QA without asking me", then "Don't refuse it, just send it to QA").
const fresh = () => { const p = join(mkdtempSync(join(tmpdir(), 'ab-planroute-')), 'board.db'); open(p).close(); return p; };
const got: any[] = [];
const stub = createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { try { got.push(JSON.parse(b)); } catch { /* */ } res.writeHead(200).end('ok'); }); });
await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
const qaUrl = `http://127.0.0.1:${(stub.address() as any).port}/qa`;
test.after(() => stub.close());
const ab = async (db: string, args: string[], input?: string) => {
  const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    const c = spawn(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AB_WEBHOOK_URL_QA: qaUrl, AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '' } });
    let stdout = '', stderr = '';
    c.stdout.on('data', (x) => (stdout += x)); c.stderr.on('data', (x) => (stderr += x));
    c.on('close', (status) => done({ status, stdout, stderr }));
    c.stdin.end(input ?? '');
  });
  let out: any = null; try { out = JSON.parse(r.stdout); } catch { try { out = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))); } catch { /* text */ } }
  return { code: r.status, out, stdout: r.stdout, stderr: r.stderr };
};
const base = (id: string, group: string) => ({
  id, title: 'Plan: benefit pay codes, pick, type or auto-generate', priority: 'medium', tier: 'decision', estimate: '4 min', group,
  card_ref: `https://linear.app/rows/issue/${group}`,
  context: `${group} lets a benefits admin set the code on Health, Dental and Vision tiers in three ways: pick an existing code, type a new one, or leave it blank.`,
  what_happens_after: 'If you OK it, Planner records your OK and sends the plan to QA. After QA passes it, Engineer builds it.',
  glance: { ticket: { id: group, summary: 'Benefits pick, type or auto-generate deduction codes' }, asking: 'Is the plan OK to send to QA then Engineer?', outcomes: [{ id: 'approve', happens: 'Planner sends the plan to QA.' }, { id: 'changes', happens: 'Planner updates the plan.' }] },
});
const intake = (t: string, n = '7240') => ({ ...base(`planner-rows-${n}-intake`, `ROWS-${n}`), title: 'Benefits: pick, type, or auto-generate pay codes',
  question: 'How do you think picking, typing or auto-generating benefit deduction codes should be built, and do my picks work?',
  options: [{ id: 'use-picks', label: 'Use your picks' }, { id: 'type-approach', label: "I'll type my approach" }], allowCustom: true,
  glance: { ticket: { id: `ROWS-${n}`, summary: 'Benefits pick, type or auto-generate deduction codes' }, asking: 'Do my picks work?', outcomes: [{ id: 'use-picks', happens: 'The plan uses the picks.' }, { id: 'type-approach', happens: 'The typed approach is used.' }] } });
const plan = (n = '7240', over: any = {}) => ({ ...base(`planner-rows-${n}-plan`, `ROWS-${n}`),
  question: `Is the ROWS-${n} plan OK to send to QA then Engineer?`,
  options: [{ id: 'approve', label: 'OK, send to QA then Engineer' }, { id: 'changes', label: 'Request changes' }], allowCustom: true,
  details: [{ label: 'Plan', items: ['Stack on #2476 and add optional custom code fields per tier.'] }], ...over });
const decisions = (db: string) => { const d = new DatabaseSync(db, { readOnly: true }); const r = d.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any; d.close(); return r ? JSON.parse(r.json).decisions ?? [] : []; };
const rows = (db: string, q: string, ...p: any[]) => { const d = new DatabaseSync(db, { readOnly: true }); const r = d.prepare(q).all(...p); d.close(); return r as any[]; };
const raiseIntake = async (db: string, n = '7240') => { const r = await ab(db, ['raise', '--bot', 'Planner', JSON.stringify(intake('', n))]); assert.equal(r.code, 0, r.stderr); };

test('generic plan card with an approved intake goes straight to QA: no card, approval recorded, QA woken, exit 0', async () => {
  const db = fresh();
  await raiseIntake(db);
  assert.equal((await ab(db, ['answer', 'planner-rows-7240-intake', 'use-picks', '--by', 'app'])).code, 0);
  const r = await ab(db, ['raise', '--bot', 'Planner', JSON.stringify(plan())]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
assert.equal(r.out?.routed_to_qa, true);
  assert.equal(r.out?.card_raised, false);
  assert.equal(r.out?.qa_wake, 'delivered');
  assert.match(r.stderr, /went straight to QA/);
  assert.ok(!decisions(db).some((c: any) => c.id === 'planner-rows-7240-plan'), 'no plan card on the board');
  const auth = rows(db, "SELECT * FROM authorizations WHERE ticket = 'ROWS-7240' AND status = 'active'");
  assert.ok(auth.some((a) => a.source_id === 'planner-rows-7240-intake'));
  assert.equal(rows(db, "SELECT * FROM handoff_notes WHERE item = 'decision:planner-rows-7240-intake' AND note LIKE '%Plan review for ROWS-7240%'").length, 1);
  const wakes = rows(db, "SELECT * FROM bot_wake_log WHERE bot = 'qa' AND task = 'plan-autoroute'");
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].ok, 1);
  const w = got.find((p) => p.event === 'plan.review');
  assert.ok(w, 'QA got the plan.review wake');
  assert.equal(w.wake, 'act');
  assert.match(w.text, /workspace\/plans\/ROWS-7240\/plan\.md/);
  assert.equal(w.items[0].key, 'decision:planner-rows-7240-intake');
  assert.ok(rows(db, "SELECT * FROM activity_log WHERE text LIKE '%ROWS-7240: plan sent straight to QA%'").length >= 1);
});

test('typed intake answer that approves ("Use your picks. ...") also routes to QA', async () => {
  const db = fresh();
  await raiseIntake(db, '7248');
  assert.equal((await ab(db, ['answer', 'planner-rows-7248-intake', '--custom', 'Use your picks. This should be built on top of the branch that gives the default statuses to codes', '--by', 'app'])).code, 0);
  const r = await ab(db, ['raise', '--bot', 'Planner', JSON.stringify(plan('7248'))]);
  assert.equal(r.out?.routed_to_qa, true, r.stderr);
});

test('without an approved intake the plan card is raised normally', async () => {
  for (const mode of ['none', 'unanswered', 'question', 'talk']) {
    const db = fresh();
    if (mode !== 'none') await raiseIntake(db);
    if (mode === 'question') assert.equal((await ab(db, ['answer', 'planner-rows-7240-intake', '--custom', 'Why are you asking me this, should this be engineer?', '--by', 'app'])).code, 0);
    if (mode === 'talk') assert.equal((await ab(db, ['answer', 'planner-rows-7240-intake', 'type-approach', '--by', 'app'])).code, 0);
    const r = await ab(db, ['raise', '--bot', 'Planner', JSON.stringify(plan())]);
    assert.equal(r.code, 0, mode + r.stderr);
    assert.ok(!r.out?.routed_to_qa, mode);
    assert.ok(decisions(db).some((c: any) => c.id === 'planner-rows-7240-plan' && !c.answer), mode + ': card is open');
  }
});

test('a plan card with its own decision, or raised with --changed, is raised normally', async () => {
  const db = fresh();
  await raiseIntake(db);
  await ab(db, ['answer', 'planner-rows-7240-intake', 'use-picks', '--by', 'app']);
  const custom = plan('7240', { options: [{ id: 'a', label: 'OK, send to QA with the lookup unchanged' }, { id: 'b', label: 'OK, but also return can_view_profile' }, { id: 'c', label: 'I want to change something (type it)' }] });
  custom.glance.outcomes = custom.options.map((o: any) => ({ id: o.id, happens: 'Planner follows this choice.' }));
  const r1 = await ab(db, ['raise', '--bot', 'Planner', JSON.stringify(custom)]);
  assert.equal(r1.code, 0, r1.stderr);
  assert.ok(decisions(db).some((c: any) => c.id === 'planner-rows-7240-plan'));
  const db2 = fresh();
  await raiseIntake(db2);
  await ab(db2, ['answer', 'planner-rows-7240-intake', 'use-picks', '--by', 'app']);
  const r2 = await ab(db2, ['raise', '--bot', 'Planner', '--changed', JSON.stringify(plan())]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.ok(decisions(db2).some((c: any) => c.id === 'planner-rows-7240-plan'));
});

test('non-Planner cards are unaffected', async () => {
  const db = fresh();
  await raiseIntake(db);
  await ab(db, ['answer', 'planner-rows-7240-intake', 'use-picks', '--by', 'app']);
  const c = { ...plan(), id: 'qa-rows-7240-plan', raised_by: 'QA' };
  const r = await ab(db, ['raise', '--bot', 'QA', JSON.stringify(c)]);
  assert.ok(!r.out?.routed_to_qa);
});

test('an open leftover generic plan card is taken down when it is raised again', async () => {
  const db = fresh();
  await raiseIntake(db);
  const r0 = await ab(db, ['raise', '--bot', 'Planner', JSON.stringify(plan())]);
  assert.equal(r0.code, 0, r0.stderr);
  await ab(db, ['answer', 'planner-rows-7240-intake', 'use-picks', '--by', 'app']);
  const r = await ab(db, ['raise', '--bot', 'Planner', JSON.stringify(plan())]);
  assert.equal(r.out?.routed_to_qa, true, r.stderr);
  assert.ok(!decisions(db).some((c: any) => c.id === 'planner-rows-7240-plan'));
  assert.equal(rows(db, "SELECT * FROM ui_tombstones WHERE card_id = 'planner-rows-7240-plan'").length, 0);
});
