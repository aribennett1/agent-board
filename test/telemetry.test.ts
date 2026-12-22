import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_TELEMETRY_DB, telemetryDisabled, _resetTelemetryForTests, attribute, boardOp, emit, hashOf, openTelemetryDb, span, telemetryHealth,
} from '../src/telemetry.ts';
import { feedTransitions, wakesAboutToClose } from '../src/telemetry-board.ts';
import { deliverToBot } from '../src/deliver.ts';
import { open } from '../src/db.ts';
import { abEnv, env as boardEnv } from './helpers.ts';
import { addTask, runLiveness, CHECKIN_MS } from '../src/board.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const AB = join(ROOT, 'bin', 'ab.mjs');
const EMIT = join(ROOT, 'bin', 'telemetry-emit');
const TEL = join(ROOT, 'src', 'telemetry.ts');

let dir = '';
let dbPath = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tel-'));
  dbPath = join(dir, 'telemetry.db');
  process.env.TELEMETRY_DB = dbPath;
  delete process.env.AB_TELEMETRY_DISABLE;
  delete process.env.AB_TELEMETRY_ACTOR;
  _resetTelemetryForTests();
});

const rows = (where = '1') => {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare(`SELECT * FROM events WHERE ${where} ORDER BY id`).all() as Record<string, any>[];
  } finally {
    db.close();
  }
};

test('dedup: the same event_uid twice is one row; ingested_at is DB-generated', () => {
  assert.equal(emit({ source: 'collector', kind: 'x', event_uid: 'same-1' }), true);
  assert.equal(emit({ source: 'collector', kind: 'x', event_uid: 'same-1', outcome: 'second' }), true);
  const r = rows();
  assert.equal(r.length, 1);
  assert.equal(r[0].outcome, null, 'first write wins');
  assert.match(r[0].ingested_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(telemetryHealth().duplicates, 1);
});

test('missing fields are stored as nulls (value_kind defaults to measured)', () => {
  emit({ source: 'resource', kind: 'sample' });
  const [r] = rows();
  for (const k of ['outcome', 'bot', 'pr', 'ticket', 'repo', 'duration_ms', 'metrics', 'meta', 'parent_event_uid']) assert.equal(r[k], null, k);
  assert.equal(r.value_kind, 'measured');
  assert.ok(r.event_uid && r.occurred_at);
});

test('metrics keep finite numbers only; meta keeps small primitives', () => {
  emit({ source: 'x', kind: 'y', metrics: { a: 1, b: NaN, c: null, d: 2.5 }, meta: { s: 'v', n: 1, o: { nested: 1 } as unknown, long: 'z'.repeat(1000) } });
  const [r] = rows();
  assert.deepEqual(JSON.parse(r.metrics), { a: 1, d: 2.5 });
  const meta = JSON.parse(r.meta);
  assert.equal(meta.s, 'v');
  assert.equal(meta.o, undefined);
  assert.equal(meta.long.length, 300);
});

function fakeRepo(name: string, branch: string, remote = `git@github.com:ROWSHR/${name}.git`) {
  const root = join(dir, name);
  mkdirSync(join(root, '.git', 'refs', 'heads', ...branch.split('/').slice(0, -1)), { recursive: true });
  mkdirSync(join(root, 'ops'), { recursive: true });
  writeFileSync(join(root, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  writeFileSync(join(root, '.git', 'refs', 'heads', ...branch.split('/')), 'a'.repeat(40) + '\n');
  writeFileSync(join(root, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  return root;
}

test('attribution: repo/branch/ticket/sha from git files, deterministic work categories, exact vs correlated vs unknown', () => {
  const rb = fakeRepo('rows-backend', 'arib/rows-5368-payroll');
  let a = attribute({ cwd: join(rb, 'ops'), withSha: true });
  assert.equal(a.repo, 'rows-backend');
  assert.equal(a.ticket, 'ROWS-5368');
  assert.equal(a.sha, 'a'.repeat(40));
  assert.equal(a.work_category, 'product_dev');
  assert.equal(a.attribution, 'exact');
  assert.equal(a.worktree, rb);

  const tm = fakeRepo('rows-backend-teammate', 'feature/x', 'https://github.com/ROWSHR/rows-backend.git');
  a = attribute({ cwd: tm, prAuthor: 'someone-else', pr: 'rows-backend#2104' });
  assert.equal(a.work_category, 'teammate_review');
  assert.equal(a.pr, 'rows-backend#2104');

  assert.equal(attribute({ cwd: fakeRepo('agent-board', 'main') }).work_category, 'board_dev');
  const es = fakeRepo('eric-skills', 'main');
  assert.equal(attribute({ cwd: es }).work_category, 'skills_dev');
  assert.equal(attribute({ cwd: join(es, 'ops') }).work_category, 'ops_maintenance');

  a = attribute({ conventionRefs: ['engineer-pr-2104-push-fixes'] });
  assert.equal(a.pr, '2104');
  assert.equal(a.attribution, 'correlated');

  a = attribute({ refs: ['https://github.com/ROWSHR/rows-backend/pull/1886'] });
  assert.equal(a.pr, 'rows-backend#1886');
  assert.equal(a.attribution, 'exact');
  assert.equal(a.work_category, 'unknown', 'own vs teammate is unknown without an author or branch');

  a = attribute({ cwd: dir });
  assert.equal(a.attribution, 'unknown');
  assert.equal(a.work_category, 'unknown');
  assert.equal(attribute({ bot: 'engineer' }).bot, 'Engineer');
  assert.equal(attribute({ bot: 'Grok Bot' }).bot, 'Grok Bot');
});

test('concurrent writes: several processes emitting at once all land, none throws', async () => {
  const N = 6, EACH = 25;
  const code = `import { emit } from ${JSON.stringify(TEL)}; for (let i = 0; i < ${EACH}; i++) if (!emit({ source: 'collector', kind: 'conc', meta: { i } })) process.exitCode = 3;`;
  const results = await Promise.all(Array.from({ length: N }, () => new Promise<number | null>((done) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TELEMETRY_DB: dbPath }, stdio: 'ignore' });
    c.on('close', done);
  })));
  assert.deepEqual(results, Array(N).fill(0));
  assert.equal(rows("kind = 'conc'").length, N * EACH);
});

test('DB dir missing is created; unwritable path: caller unaffected, dropped counted', () => {
  process.env.TELEMETRY_DB = join(dir, 'new', 'deeper', 't.db');
  _resetTelemetryForTests();
  assert.equal(emit({ source: 'x', kind: 'y' }), true);

  const ro = join(dir, 'ro');
  mkdirSync(ro);
  chmodSync(ro, 0o500);
  process.env.TELEMETRY_DB = join(ro, 'sub', 't.db');
  _resetTelemetryForTests();
  const t0 = Date.now();
  assert.doesNotThrow(() => assert.equal(emit({ source: 'x', kind: 'y' }), false));
  assert.equal(emit({ source: 'x', kind: 'y' }), false, 'second try backs off without reopening');
  assert.ok(Date.now() - t0 < 500);
  assert.ok(telemetryHealth().dropped >= 2);
  chmodSync(ro, 0o700);
});

test('corrupt DB file: emit returns false and never throws', () => {
  writeFileSync(dbPath, 'this is not a sqlite database at all, just text'.repeat(200));
  assert.doesNotThrow(() => assert.equal(emit({ source: 'x', kind: 'y' }), false));
  assert.equal(telemetryHealth().dropped, 1);
});

test('locked DB: write dropped within the short busy timeout, counted in telemetry_health once unlocked', () => {
  assert.equal(emit({ source: 'x', kind: 'warm' }), true);
  const locker = new DatabaseSync(dbPath);
  locker.exec('BEGIN EXCLUSIVE');
  const t0 = Date.now();
  assert.equal(emit({ source: 'x', kind: 'while-locked' }), false);
  assert.ok(Date.now() - t0 < 1500, 'busy timeout is short');
  locker.exec('COMMIT');
  locker.close();
  assert.equal(emit({ source: 'x', kind: 'after' }), true);
  const db = new DatabaseSync(dbPath);
  const h = Object.fromEntries((db.prepare('SELECT key, value FROM telemetry_health').all() as { key: string; value: number }[]).map((r) => [r.key, r.value]));
  db.close();
  assert.equal(h.dropped_writes, 1);
  assert.equal(h.dropped_writes_busy, 1);
  assert.equal(rows("kind = 'while-locked'").length, 0);
});

test('parent/child: nested spans link by parent_event_uid; top-level and leaf views never double count', async () => {
  const outer = span({ source: 'ab_cli', kind: 'outer', propagateEnv: true }, (o) => {
    assert.equal(process.env.AB_TELEMETRY_PARENT, o.uid, 'children see this span as parent');
    span({ source: 'subprocess', kind: 'inner', parent_event_uid: o.uid, correlation_id: o.correlation_id }, () => 1);
    return o.uid;
  });
  assert.equal(process.env.AB_TELEMETRY_PARENT, undefined, 'env restored');
  await assert.rejects(span({ source: 'x', kind: 'async-fail' }, async () => { throw new Error('boom'); }), /boom/);
  await new Promise((r) => setImmediate(r));
  const all = rows();
  const inner = all.find((r) => r.kind === 'inner')!;
  assert.equal(inner.parent_event_uid, outer);
  assert.equal(all.find((r) => r.kind === 'async-fail')!.outcome, 'error');
  const db = new DatabaseSync(dbPath);
  const top = db.prepare("SELECT count(*) n FROM events_top WHERE kind IN ('outer','inner')").get() as { n: number };
  const leaf = db.prepare("SELECT count(*) n FROM events_leaf WHERE kind IN ('outer','inner')").get() as { n: number };
  db.close();
  assert.equal(top.n, 1);
  assert.equal(leaf.n, 1);
});

test('wake given up without a check-in: board keeps "nothing", telemetry says expired_no_ack with work_result unknown', () => {
  const e = boardEnv();
  addTask(e.db, { id: 't1', title: 'T', state: 'building' }, e.clock);
  e.db.prepare("INSERT INTO wakes (task_id, bot, reason, cycle, sent_at, send_ok, created_at) VALUES ('t1', 'engineer', 'state:building', 1, ?, 1, ?)").run(e.clock.now().toISOString(), e.clock.now().toISOString());
  e.advance(CHECKIN_MS + 1000);
  runLiveness(e.db, e.run);
  assert.equal(e.wakes()[0].outcome, 'nothing', 'board data unchanged');
  const closed = rows("kind = 'wake.closed'");
  assert.equal(closed.length, 1);
  assert.equal(closed[0].outcome, 'expired_no_ack');
  assert.equal(JSON.parse(closed[0].meta).work_result, 'unknown');
  assert.equal(JSON.parse(closed[0].meta).board_outcome, 'nothing');
  assert.ok(rows("kind = 'task.create'").length === 1);

  // pr-watch's bulk close goes through the same label
  const db = open(':memory:');
  db.prepare("INSERT INTO tasks (id, title, state) VALUES ('pr-watch', 'w', 'building')").run();
  db.prepare("INSERT INTO wakes (task_id, bot, reason, cycle, sent_at, send_ok) VALUES ('pr-watch', 'engineer', 'pr_watch', 1, '2026-01-01T00:00:00Z', 1)").run();
  wakesAboutToClose(db, 'task_id = ? AND done_at IS NULL', ['pr-watch'], 'nothing', '2026-01-01T01:00:00Z', 'pr_watch_superseded');
  assert.equal(rows("kind = 'wake.closed'").filter((r) => r.outcome === 'expired_no_ack').length, 2);
});

test('webhook delivery success is recorded as delivered, never completed', async () => {
  const envFile = join(dir, '.env');
  writeFileSync(envFile, 'AB_WEBHOOK_URL_ENGINEER=https://engineer.example.test/hook\nAB_WEBHOOK_SECRET_ENGINEER=Bearer s3cret\n');
  const db = open(':memory:');
  const fetchImpl = async () => ({ ok: true, status: 200 });
  const r = await deliverToBot(db, { event: 'pr.watch', to_bot: 'Engineer', prs: [] }, { envFile, fetchImpl });
  assert.equal(r, 'delivered');
  const [ev] = rows("source = 'webhook'");
  assert.equal(ev.kind, 'deliver.pr.watch');
  assert.equal(ev.outcome, 'delivered');
  assert.equal(ev.bot, 'Engineer');
  assert.equal(JSON.parse(ev.metrics).http_status, 200);
  assert.equal(rows("outcome = 'completed'").length, 0);
  const text = JSON.stringify(rows());
  assert.ok(!text.includes('s3cret') && !text.includes('engineer.example.test'), 'no URL or secret stored');
});

test('board ops: metadata only, actor human when the UI ran ab, lifecycle state recorded', () => {
  process.env.AB_TELEMETRY_ACTOR = 'human';
  boardOp({ at: '2026-11-29T00:00:00.000Z', op: 'answer', id: 'engineer-pr-2104-push-fixes', by: 'app' });
  delete process.env.AB_TELEMETRY_ACTOR;
  boardOp({ at: '2026-11-29T00:01:00.000Z', op: 'clear', id: 'engineer-pr-2104-push-fixes' }, 'Engineer');
  const [a, c] = rows("source = 'board_mutation'");
  assert.equal(a.kind, 'card.answer');
  assert.equal(a.trigger, 'human');
  assert.equal(JSON.parse(a.meta).to_state, 'answered');
  assert.equal(a.pr, '2104');
  assert.equal(a.attribution, 'correlated');
  assert.equal(c.bot, 'Engineer');
  assert.equal(JSON.parse(c.meta).actor, 'bot');
  assert.equal(JSON.parse(c.meta).to_state, 'cleared');
});

test('feed transitions: state/CI/review changes and PRs leaving the feed become pr.lifecycle events', () => {
  const pr = (n: number, x: Record<string, unknown> = {}) => ({ link: `https://github.com/ROWSHR/rows-backend/pull/${n}`, author: 'aribennett1', state: 'ready', ci: 'pending', review_decision: null, reviews: 0, comments: 0, branch: 'arib/rows-1-x', ...x });
  const prev = { mine: [pr(1), pr(2)], others: [] };
  const next = { mine: [pr(1, { ci: 'failing', reviews: 2, state: 'changes requested' })], others: [pr(3, { author: 'teammate' })] };
  feedTransitions(prev, next, '2026-11-29T00:00:00.000Z', 10, true);
  const ev = rows("kind = 'pr.lifecycle'");
  const by = Object.fromEntries(ev.map((e) => [e.pr, e]));
  assert.equal(by['rows-backend#1'].outcome, 'changed');
  assert.equal(JSON.parse(by['rows-backend#1'].meta).ci_to, 'failing');
  assert.equal(JSON.parse(by['rows-backend#1'].metrics).reviews_delta, 2);
  assert.equal(by['rows-backend#1'].work_category, 'product_dev');
  assert.equal(by['rows-backend#2'].outcome, 'left_feed');
  assert.equal(by['rows-backend#3'].outcome, 'appeared');
  assert.equal(by['rows-backend#3'].work_category, 'teammate_review');
  assert.equal(rows("kind = 'feed.refresh'").length, 1);
});

// node 22 prints "(node:<pid>) ExperimentalWarning: SQLite ..." on stderr (node 24 does not); the pid differs per
// process, so two otherwise identical runs would never compare equal. Silence only that warning class.
function nodeQuiet(): Record<string, string> {
  return { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --disable-warning=ExperimentalWarning`.trim() };
}

function runAb(args: string[], extra: Record<string, string>) {
  return spawnSync(process.execPath, [AB, ...args], { encoding: 'utf8', env: { ...process.env, CURSOR_REQUEST_ID: undefined, AGENT_BOARD_DB: join(dir, 'board.db'), AB_NO_SERVER: '1', ...nodeQuiet(), ...extra } });
}

test('ab CLI wrapper: stdout, stderr and exit code are identical with telemetry on and off', () => {
  for (const args of [['context', '--bot', 'QA'], ['bogus-command'], ['lint']]) {
    const off = runAb(args, { AB_TELEMETRY_DISABLE: '1' });
    const on = runAb(args, { TELEMETRY_DB: dbPath });
    assert.equal(on.status, off.status, `exit code for ${args[0]}`);
    assert.equal(on.stdout, off.stdout, `stdout for ${args[0]}`);
    assert.equal(on.stderr, off.stderr, `stderr for ${args[0]}`);
  }
  const ev = rows("source = 'ab_cli' AND kind != 'turn.started'"); // a bot turn's own start event is not one of the three calls
  assert.equal(ev.length, 3);
  const ctx = ev.find((e) => e.kind === 'ab.context')!;
  const out = runAb(['context', '--bot', 'QA'], { AB_TELEMETRY_DISABLE: '1' }).stdout;
  assert.equal(JSON.parse(ctx.metrics).stdout_bytes, Buffer.byteLength(out));
  assert.equal(ctx.bot, 'QA');
  assert.equal(JSON.parse(ctx.meta).args_sha256, hashOf(JSON.stringify(['context', '--bot', 'QA'])));
  const bad = ev.find((e) => e.kind === 'ab.bogus-command')!;
  assert.equal(bad.outcome, `exit_${runAb(['bogus-command'], { AB_TELEMETRY_DISABLE: '1' }).status}`);
});

test('telemetry-emit always exits 0 silently (good args, bad args, bad stdin, unwritable DB)', () => {
  const cases: [string[], Record<string, string>, string?][] = [
    [['--source', 'verification', '--kind', 'php_check.job', '--outcome', 'pass', '--duration-ms', '12', '--metric', 'files=3', '--meta', 'step=pint'], { TELEMETRY_DB: dbPath }],
    [['--nonsense'], { TELEMETRY_DB: dbPath }],
    [['--metric'], { TELEMETRY_DB: dbPath }],
    [['--stdin-jsonl'], { TELEMETRY_DB: dbPath }, '{"source":"verification","kind":"batch"}\nnot json\n{"kind":"no-source"}\n'],
    [['--source', 'x', '--kind', 'y'], { TELEMETRY_DB: '/proc/1/forbidden/t.db' }],
  ];
  for (const [args, env, input] of cases) {
    const r = spawnSync(EMIT, args, { encoding: 'utf8', env: { ...process.env, ...env }, input: input ?? '' });
    assert.equal(r.status, 0, args.join(' '));
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  }
  const ev = rows();
  assert.equal(ev.length, 2);
  assert.deepEqual(JSON.parse(ev[0].metrics), { files: 3 });
  assert.equal(ev[1].kind, 'batch');
});

test('schema is idempotent and versioned', () => {
  openTelemetryDb(dbPath).close();
  const db = openTelemetryDb(dbPath);
  const v = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const m = db.prepare('SELECT version FROM schema_migrations').all();
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
  db.close();
  assert.equal(v, 10);
  assert.equal(m.length, 10);
  for (const t of ['events', 'provider_revisions', 'provider_quota_snapshots', 'provider_usage_breakdown', 'provider_usage_events', 'provider_aggregated_usage', 'provider_period_usage', 'collector_runs', 'collector_state', 'telemetry_health', 'bot_turns', 'qa_reviews', 'qa_escapes', 'review_auto_posts', 'qa_findings']) assert.ok(tables.includes(t), t);
});

test('ab --bot sets AGENT_BOT before telemetry: CLI and board events carry the bot without per-bot env', () => {
  const env = { TELEMETRY_DB: dbPath, AGENT_BOT: '' };
  const r = runAb(['context', '--bot', 'Engineer'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(rows("source = 'ab_cli' AND kind = 'ab.context'").pop()!.bot, 'Engineer');
  // bot named only in the card JSON (no --bot): the raise events still carry it
  const card = { id: 'qa-adopt-bot', title: 'Adopt bot check', context: 'A synthetic card used to check that the bot name is picked up from the card JSON itself.', question: 'Approve the synthetic adopt check?', what_happens_after: 'The assistant records the answer.', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }], priority: 'low', raised_by: 'QA', group: 'ROWS-5207', card_ref: 'https://linear.app/rows/issue/ROWS-5207/adopt-check' };
  const raised = runAb(['raise', JSON.stringify(card)], env);
  assert.equal(raised.status, 0, raised.stderr);
  assert.equal(rows("source = 'ab_cli' AND kind = 'ab.raise'").pop()!.bot, 'QA');
  assert.equal(rows("source = 'board_mutation' AND kind = 'card.raise'").pop()!.bot, 'QA');
});

test('a refused raise records the stable rule id in the ab.raise event meta, never the message', () => {
  const env = { TELEMETRY_DB: dbPath, AGENT_BOT: '' };
  const card = { id: 'planner-rule-ids', title: 'Rule id check', context: 'A synthetic card used to check which refusal rule id the telemetry event keeps.', question: 'Approve the synthetic rule check?', what_happens_after: 'The assistant records the answer.', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }], priority: 'low', group: 'setup' };
  const cases: [string, Record<string, unknown>, string][] = [
    ['no_context', { context: '' }, 'planner-rule-ids'],
    ['vague_question', { question: 'Should we ship it?' }, 'planner-rule-ids'],
    ['missing_link', { group: 'acme-app#123' }, 'planner-rule-ids'],
    ['link_mismatch', { group: 'ROWS-123', card_ref: 'https://linear.app/rows/issue/ROWS-999/other' }, 'planner-rule-ids'],
    ['unknown_field', { bogus: 1 }, 'planner-rule-ids'],
    ['bad_id', {}, 'X'],
  ];
  // one card id per case: two refusals of the SAME card escalate and a third is card_blocked (one correction per card, Dec 10 2026)
  for (const [i, [, extra, id]] of cases.entries()) runAb(['raise', '--bot', 'Planner', JSON.stringify({ ...card, ...extra, id: id === 'X' ? id : id + '-' + i })], env);
  const metas = rows("kind = 'ab.raise'").map((e) => JSON.parse(e.meta));
  assert.deepEqual(metas.map((m) => m.rule), cases.map(([rule]) => rule));
  assert.ok(rows("kind = 'ab.raise'").every((e) => e.outcome === 'exit_2'));
  // a refusal of an existing card: answered / cleared / archived-style refusals come from the lifecycle and tombstones
  assert.equal(runAb(['raise', '--bot', 'Planner', JSON.stringify(card)], env).status, 0);
  runAb(['answer', card.id, 'a', '--by', 'app'], env);
  runAb(['raise', '--bot', 'Planner', JSON.stringify(card)], env);
  assert.equal(JSON.parse(rows("kind = 'ab.raise'").pop()!.meta).rule, 'answered');
  runAb(['clear', 'planner-rule-ids', '--reason', 'test'], env);
  runAb(['raise', '--bot', 'Planner', JSON.stringify(card)], env);
  const last = rows("kind = 'ab.raise'").pop()!;
  assert.equal(JSON.parse(last.meta).rule, 'cleared');
  assert.ok(!last.meta.includes('lowercase-kebab'), 'no message text in meta');
  // a successful raise carries no rule
  assert.equal('rule' in JSON.parse(rows("kind = 'ab.raise' AND outcome = 'ok'")[0].meta), false);
});

test('repeat cards: counted once per card, total and per bot, in the repeat-cards report and the health JSON', async () => {
  const env = { TELEMETRY_DB: dbPath, AGENT_BOT: '' };
  const mk = (id: string, extra: Record<string, unknown> = {}) => JSON.stringify({ id, title: 'Repeat count check', context: 'A synthetic card used to count repeats of an earlier answered card in the report.', question: 'Approve the synthetic repeat check?', what_happens_after: 'The assistant records the answer.', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }], priority: 'low', group: 'setup', ...extra });
  for (const id of ['qa-orig', 'qa-again', 'engineer-again']) assert.equal(runAb(['raise', '--bot', id.startsWith('qa') ? 'QA' : 'Engineer', mk(id)], env).status, 0);
  runAb(['already-answered', '--card', 'qa-again', '--repeat-of', 'qa-orig', '--bot', 'QA'], env);
  runAb(['raise', '--bot', 'QA', mk('qa-again', { repeat_of: 'qa-orig' })], env); // same card twice: one repeat
  runAb(['already-answered', '--card', 'engineer-again', '--repeat-of', 'qa-orig', '--bot', 'QA'], env); // counted for the card's raiser
  const { openReadOnly, runReport, telemetryHealthJson } = await import('../src/telemetry-reports.ts');
  const db = openReadOnly(dbPath);
  const rep = JSON.parse(JSON.stringify(runReport(db, 'repeat-cards', '2000-01-01T00:00:00Z')));
  db.close();
  assert.deepEqual(rep, [{ bot: '(all)', repeat_cards: 2 }, { bot: 'Engineer', repeat_cards: 1 }, { bot: 'QA', repeat_cards: 1 }]);
  assert.deepEqual(JSON.parse(JSON.stringify((telemetryHealthJson(dbPath) as any).repeat_cards_7d)), rep);
});

test('a v2 telemetry DB migrates to the current version in place and keeps its events', () => {
  const old = new DatabaseSync(dbPath);
  old.exec(readFileSync(new URL('../telemetry-schema.sql', import.meta.url), 'utf8'));
  old.exec('DROP TABLE bot_turns; DROP TABLE qa_reviews; DROP TABLE qa_escapes; DROP TABLE review_auto_posts; DROP TABLE spike_verdicts; DROP TABLE review_decisions; DROP TABLE qa_findings; DROP TABLE bot_turn_costs; DROP TABLE config_provenance; DROP TABLE claude_code_files; DROP TABLE claude_code_messages; DROP TABLE claude_code_sessions; DROP VIEW turn_spend; DROP VIEW turn_trees; DROP TABLE turn_attribution; DELETE FROM schema_migrations WHERE version >= 3; PRAGMA user_version = 2');
  old.prepare("INSERT INTO events (event_uid, source, kind) VALUES ('keep-1', 'collector', 'x')").run();
  old.close();
  const db = openTelemetryDb(dbPath);
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
  const v = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  db.close();
  assert.equal(v, 10);
  for (const t of ['bot_turns', 'qa_reviews', 'qa_escapes', 'review_auto_posts', 'review_decisions', 'qa_findings', 'bot_turn_costs', 'config_provenance', 'claude_code_sessions', 'turn_attribution']) assert.ok(tables.includes(t), t);
  assert.equal(rows("event_uid = 'keep-1'").length, 1);
});

test('bot turns: derived from ab calls by (bot, CURSOR_REQUEST_ID); changes since the previous turn and within a turn, per dimension', async () => {
  open(join(dir, 'board.db')).close();
  const ids = (turn: string) => ({ TELEMETRY_DB: dbPath, AGENT_BOT: '', CURSOR_REQUEST_ID: turn, CURSOR_CONVERSATION_ID: 'conv-1' });
  const turns = () => {
    const db = new DatabaseSync(dbPath);
    try { return db.prepare('SELECT * FROM bot_turns ORDER BY id').all() as Record<string, any>[]; } finally { db.close(); }
  };
  const card = JSON.stringify({ id: 'qa-turn-card', title: 'Turn snapshot check', context: 'A synthetic card used to check that a bot turn notices the bot own cards changing.', question: 'Approve the synthetic turn check?', what_happens_after: 'The assistant records the answer.', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }], priority: 'low', group: 'setup' });

  // turn 1: nothing changes; it is the bot's first turn, so there is nothing to compare with
  assert.equal(runAb(['context', '--bot', 'QA'], ids('req-1')).status, 0);
  // turn 2: the bot raises a card (its own write); nothing changed while it was away
  assert.equal(runAb(['context', '--bot', 'QA'], ids('req-2')).status, 0);
  assert.equal(runAb(['raise', '--bot', 'QA', card], ids('req-2')).status, 0);
  // someone else moves a PR head and answers the bot's card while the bot is away
  runAb(['heads', 'acme/app#1', 'abc1234'], { TELEMETRY_DB: dbPath });
  assert.equal(runAb(['answer', 'qa-turn-card', 'a', '--by', 'app'], { TELEMETRY_DB: dbPath }).status, 0);
  // turn 3: one call
  assert.equal(runAb(['context', '--bot', 'QA'], ids('req-3')).status, 0);
  // another bot's turn: its own previous-turn chain; a call without CURSOR_REQUEST_ID is not a turn
  assert.equal(runAb(['context', '--bot', 'Planner'], ids('req-p1')).status, 0);
  assert.equal(runAb(['context', '--bot', 'QA'], { TELEMETRY_DB: dbPath, AGENT_BOT: '', CURSOR_REQUEST_ID: '' }).status, 0);

  const t = turns();
  assert.deepEqual(t.map((r) => [r.bot, r.invocation_id, r.calls]), [['QA', 'req-1', 1], ['QA', 'req-2', 2], ['QA', 'req-3', 1], ['Planner', 'req-p1', 1]]);
  assert.ok(t.every((r) => r.session_id === 'conv-1' && /^[0-9a-f]{16}$/.test(r.start_hash) && r.started_at && r.last_seen_at));
  const [t1, t2, t3, p1] = t;
  assert.equal(t1.changed_since_prev_turn, null);
  assert.equal(t1.changed_in_turn, 0);
  assert.equal(t2.changed_since_prev_turn, 0, 'nothing changed while the bot was away');
  assert.deepEqual([t2.changed_in_turn, t2.cards_changed, t2.heads_changed, t2.ci_changed], [1, 1, 0, 0], 'its own raise moved its cards');
  assert.equal(t3.changed_since_prev_turn, 1);
  assert.deepEqual([t3.cards_changed_prev, t3.heads_changed_prev, t3.ci_changed_prev], [1, 1, 0], 'the head moved and its card was answered');
  assert.equal(t3.changed_in_turn, 0);
  assert.equal(t3.prev_turn_id, t2.id);
  assert.equal(p1.changed_since_prev_turn, null);
  assert.equal(p1.prev_turn_id, null);

  // the report and the health JSON summarize it
  const { openReadOnly, runReport, telemetryHealthJson } = await import('../src/telemetry-reports.ts');
  const ro = openReadOnly(dbPath);
  const rep = JSON.parse(JSON.stringify(runReport(ro, 'bot-turns', '2000-01-01T00:00:00Z')));
  ro.close();
  const all = rep.find((r: any) => r.bot === '(all)');
  const qa = rep.find((r: any) => r.bot === 'QA');
  assert.equal(all.turns, 4);
  assert.deepEqual([qa.turns, qa.compared_to_prev, qa.no_change_since_prev, qa.pct_no_change_since_prev], [3, 2, 1, 50]);
  assert.deepEqual([qa.cards_changed_since_prev, qa.heads_changed_since_prev, qa.ci_changed_since_prev], [1, 1, 0]);
  assert.deepEqual(JSON.parse(JSON.stringify((telemetryHealthJson(dbPath) as any).bot_turns_7d)), rep);

  // observational: same stdout and exit code with CURSOR ids as without telemetry
  // (separate invocation ids: a second identical read in one invocation prints only "unchanged", src/context-reads.ts)
  const off = runAb(['context', '--bot', 'QA'], { AB_TELEMETRY_DISABLE: '1', CURSOR_REQUEST_ID: 'req-x-off' });
  const on = runAb(['context', '--bot', 'QA'], ids('req-x'));
  assert.equal(on.stdout, off.stdout);
  assert.equal(on.status, off.status);
});

test('bot turns: a missing, locked or unreadable telemetry or board DB never fails or changes an ab command', () => {
  open(join(dir, 'board.db')).close();
  const ref = runAb(['context', '--bot', 'QA'], { AB_TELEMETRY_DISABLE: '1' });
  const cases: Record<string, string>[] = [{ TELEMETRY_DB: '/proc/1/forbidden/t.db' }, { TELEMETRY_DB: dir }, { TELEMETRY_DB: dbPath, AGENT_BOARD_DB: join(dir, 'nope', 'board.db') }];
  for (const [i, extra] of cases.entries()) {
    // A new invocation id each time: the same read twice in one invocation prints only "unchanged" (src/context-reads.ts).
    const r = runAb(['context', '--bot', 'QA'], { CURSOR_REQUEST_ID: `req-z${i}`, AGENT_BOT: '', ...extra });
    if (!extra.AGENT_BOARD_DB) { assert.equal(r.status, ref.status); assert.equal(r.stdout, ref.stdout); }
  }
});

test('under node --test the live telemetry file is never written: unset or live-path TELEMETRY_DB disables telemetry in CLI children', () => {
  // Probe child (no writes): same env construction as the other tests' ab children ({ ...process.env, ... }).
  const probe = (extra: Record<string, string | undefined>) => {
    const env: Record<string, string | undefined> = { ...process.env, ...extra };
    for (const k of Object.keys(extra)) if (extra[k] === undefined) delete env[k];
    const code = `import { telemetryDisabled as d } from ${JSON.stringify(TEL)}; console.log(d())`;
    return spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: env as NodeJS.ProcessEnv, encoding: 'utf8' }).stdout.trim();
  };
  assert.ok(process.env.NODE_TEST_CONTEXT, 'NODE_TEST_CONTEXT reaches this process');
  assert.equal(probe({ TELEMETRY_DB: undefined, AB_TELEMETRY_DISABLE: undefined }), 'true', 'child inherits NODE_TEST_CONTEXT; no TELEMETRY_DB => off');
  assert.equal(probe({ TELEMETRY_DB: DEFAULT_TELEMETRY_DB, AB_TELEMETRY_DISABLE: undefined }), 'true', 'live path exported in the shell => still off');
  assert.equal(probe({ TELEMETRY_DB: DEFAULT_TELEMETRY_DB + '/../telemetry.db', AB_TELEMETRY_DISABLE: undefined }), 'true', 'live path, unnormalised');
  assert.equal(probe({ TELEMETRY_DB: dbPath, AB_TELEMETRY_DISABLE: undefined }), 'false', 'a test temp TELEMETRY_DB still works');
  assert.equal(telemetryDisabled({ NODE_TEST_CONTEXT: 'x', TELEMETRY_DB: DEFAULT_TELEMETRY_DB }), true);
  assert.equal(telemetryDisabled({ TELEMETRY_DB: DEFAULT_TELEMETRY_DB }), false, 'outside tests the live path is the normal one');
});

test('abEnv, the env test helpers give a spawned ab, turns telemetry off and never writes a telemetry db even outside node --test', () => {
  assert.equal(abEnv().AB_TELEMETRY_DISABLE, '1');
  assert.equal(abEnv({ AB_TELEMETRY_DISABLE: undefined }).AB_TELEMETRY_DISABLE, undefined, 'a telemetry test can turn it back on');
  // A runner that is not node --test (vitest sets VITEST; a bare `node file.test.ts` sets neither) must not depend on the NODE_TEST_CONTEXT guard.
  const env = abEnv({ NODE_TEST_CONTEXT: undefined, TELEMETRY_DB: dbPath, AGENT_BOARD_DB: join(dir, 'board.db'), AB_NO_SERVER: '1', AB_NO_GH: '1', AB_FILE: '' });
  assert.equal(spawnSync(process.execPath, [AB, 'lint', '{}'], { env, encoding: 'utf8' }).error, undefined);
  assert.throws(() => readFileSync(dbPath), /ENOENT/);
  assert.equal(telemetryDisabled({ VITEST: 'true' }), true);
  assert.equal(telemetryDisabled({ VITEST: 'true', TELEMETRY_DB: dbPath }), false);
});
