import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openReadOnly, runReport, telemetryHealthJson } from '../src/telemetry-reports.ts';
import { writeFileSync } from 'node:fs';
import { parseQaEscape, parseQaFinding, parseQaRecord, parseQaShort } from '../src/qa-record.ts';

const AB = join(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'ab.mjs');
let dir = '';
let dbPath = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qa-rec-'));
  dbPath = join(dir, 'telemetry.db');
});

const ab = (args: string[], o: { input?: string; env?: Record<string, string> } = {}) => {
  const r = spawnSync(process.execPath, [AB, ...args], {
    encoding: 'utf8', input: o.input ?? '',
    env: { ...process.env, AGENT_BOARD_DB: join(dir, 'board.db'), AB_NO_SERVER: '1', NODE_OPTIONS: '--disable-warning=ExperimentalWarning', TELEMETRY_DB: dbPath, AGENT_BOT: '', ...o.env },
  });
  return { code: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout) : null, stderr: r.stderr };
};
const q = (sql: string) => {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all() as Record<string, any>[]; } finally { db.close(); }
};

const review = (extra: Record<string, unknown> = {}) => ({
  repo: 'acme/app', pr: 123, sha: 'abc1234def5678', verdict: 'approve',
  criteria: [{ id: 'tests', pass: true }, { id: 'security', pass: false, note: 'token logged at debug level' }],
  ...extra,
});
const escape = (extra: Record<string, unknown> = {}) => ({
  repo: 'acme/app', pr: 123, approved_sha: 'abc1234def5678', found_by: 'bugbot', ref: 'https://example.test/acme/app/pull/123#c1', summary: 'null deref in the importer', ...extra,
});

test('qa-record stores one row per criterion and is idempotent per (repo, pr, sha, criterion)', () => {
  const r = ab(['qa-record', '--bot', 'QA', JSON.stringify(review())]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.out, { ok: true, repo: 'acme/app', pr: 123, sha: 'abc1234def5678', verdict: 'approve', criteria: 2, inserted: 2, updated: 0 });
  const rows = q('SELECT criterion, pass, note, verdict, bot FROM qa_reviews ORDER BY criterion');
  assert.deepEqual(rows.map((x) => [x.criterion, x.pass, x.note, x.verdict, x.bot]), [['security', 0, 'token logged at debug level', 'approve', 'QA'], ['tests', 1, null, 'approve', 'QA']]);
  // re-run (JSON on stdin this time) upserts: security now passes, verdict changes for the whole review, no duplicates
  const again = ab(['qa-record', '--bot', 'QA'], { input: JSON.stringify(review({ verdict: 'request_changes', criteria: [{ id: 'security', pass: true, note: 'fixed' }, { id: 'docs', pass: true }] })) });
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual([again.out.inserted, again.out.updated], [1, 1]);
  const after = q('SELECT criterion, pass, note, verdict FROM qa_reviews ORDER BY criterion');
  assert.deepEqual(after.map((x) => [x.criterion, x.pass, x.note, x.verdict]), [['docs', 1, null, 'request_changes'], ['security', 1, 'fixed', 'request_changes'], ['tests', 1, null, 'request_changes']]);
  // a different SHA is a different review
  ab(['qa-record', '--bot', 'QA', JSON.stringify(review({ sha: 'fff9999' }))]);
  assert.equal(q('SELECT count(*) AS n FROM qa_reviews')[0].n, 5);
});

test('qa-escape stores one row per (repo, pr, ref) and re-runs update it', () => {
  const r = ab(['qa-escape', '--bot', 'QA', JSON.stringify(escape())]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.out, { ok: true, repo: 'acme/app', pr: 123, ref: 'https://example.test/acme/app/pull/123#c1', created: true });
  const again = ab(['qa-escape', '--bot', 'QA', JSON.stringify(escape({ found_by: 'reviewer', found_sha: 'def5678', criterion: 'tests', summary: 'missing test for the empty case' }))]);
  assert.equal(again.out.created, false);
  assert.deepEqual(q('SELECT found_by, found_sha, criterion, summary FROM qa_escapes').map((x) => ({ ...x })), [{ found_by: 'reviewer', found_sha: 'def5678', criterion: 'tests', summary: 'missing test for the empty case' }]);
  ab(['qa-escape', '--bot', 'QA', JSON.stringify(escape({ ref: 'c2' }))]);
  assert.equal(q('SELECT count(*) AS n FROM qa_escapes')[0].n, 2);
});

test('strict validation: exit 2 with the expected shape, nothing written', () => {
  const bad: [string, unknown][] = [
    ['qa-record', { ...review(), extra: 1 }],
    ['qa-record', review({ repo: 'not a repo' })],
    ['qa-record', review({ pr: 0 })],
    ['qa-record', review({ pr: '123' })],
    ['qa-record', review({ sha: 'xyz' })],
    ['qa-record', review({ verdict: 'lgtm' })],
    ['qa-record', review({ criteria: [] })],
    ['qa-record', review({ criteria: [{ id: 'tests', pass: 'yes' }] })],
    ['qa-record', review({ criteria: [{ id: 'tests', pass: true, extra: 1 }] })],
    ['qa-record', review({ criteria: [{ id: 'tests', pass: true }, { id: 'TESTS', pass: false }] })],
    ['qa-record', review({ criteria: [{ id: 'tests', pass: true, note: 'a\nb' }] })],
    ['qa-record', review({ criteria: [{ id: 'tests', pass: true, note: 'x'.repeat(201) }] })],
    ['qa-escape', escape({ found_by: 'nobody' })],
    ['qa-escape', escape({ ref: '' })],
    ['qa-escape', escape({ summary: 'x'.repeat(301) })],
    ['qa-escape', escape({ approved_sha: 'nope' })],
    ['qa-escape', escape({ found_sha: 'nope' })],
    ['qa-escape', escape({ criterion: 'bad id!' })],
    ['qa-escape', { ...escape(), surprise: true }],
  ];
  for (const [cmd, body] of bad) {
    const r = ab([cmd, '--bot', 'QA', JSON.stringify(body)]);
    assert.equal(r.code, 2, JSON.stringify(body));
    assert.match(r.stderr, new RegExp(`${cmd}: .*expected \\{"repo":"acme/app"`));
  }
  assert.equal(ab(['qa-record', '--bot', 'QA', 'not json']).code, 2);
  assert.equal(ab(['qa-record', '--bot', 'QA'], { input: '[]' }).code, 2);
  assert.equal(ab(['qa-record', JSON.stringify(review())]).code, 2, '--bot (or AGENT_BOT) is required');
  assert.equal(ab(['qa-record', '--bot', 'ops', JSON.stringify(review())]).code, 2);
  assert.equal(ab(['qa-record', JSON.stringify(review())], { env: { AGENT_BOT: 'QA' } }).code, 0, 'AGENT_BOT counts as the bot');
  assert.equal(q('SELECT count(*) AS n FROM qa_escapes')[0].n, 0);
  assert.equal(q('SELECT count(*) AS n FROM qa_reviews')[0].n, 2);
});

test('with telemetry off nothing is recorded and the command says so (exit 1)', () => {
  const r = ab(['qa-record', '--bot', 'QA', JSON.stringify(review())], { env: { AB_TELEMETRY_DISABLE: '1' } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /nothing was recorded/);
});

test('parsers normalize case and trim; a note is optional', () => {
  const p = parseQaRecord(review({ sha: 'ABC1234', criteria: [{ id: 'Tests', pass: true }] }));
  assert.ok(p.ok);
  if (p.ok) assert.deepEqual([p.value.sha, p.value.criteria[0]], ['abc1234', { id: 'tests', pass: true, note: null }]);
  assert.ok(parseQaEscape(escape({ ref: '  c1  ' })).ok);
});

test('reports: per-criterion pass rate, reviews, approvals and escapes; health carries them', () => {
  ab(['qa-record', '--bot', 'QA', JSON.stringify(review())]); // tests pass, security fail (approve)
  ab(['qa-record', '--bot', 'QA', JSON.stringify(review({ sha: 'fff9999', verdict: 'request_changes', criteria: [{ id: 'tests', pass: false }] }))]);
  ab(['qa-record', '--bot', 'QA', JSON.stringify(review({ pr: 124, criteria: [{ id: 'tests', pass: true }] }))]);
  ab(['qa-escape', '--bot', 'QA', JSON.stringify(escape({ criterion: 'security' }))]);
  ab(['qa-escape', '--bot', 'QA', JSON.stringify(escape({ ref: 'c2', found_by: 'ci' }))]);
  const db = openReadOnly(dbPath);
  const j = (n: string) => JSON.parse(JSON.stringify(runReport(db, n, '2000-01-01T00:00:00Z')));
  const crit = j('qa-criteria');
  const esc = j('qa-escapes');
  db.close();
  assert.deepEqual(crit, [
    { criterion: 'tests', reviews: 3, passed: 2, failed: 1, pass_pct: 66.7 },
    { criterion: 'security', reviews: 1, passed: 0, failed: 1, pass_pct: 0 },
  ]);
  const n = (metric: string, key: string) => esc.find((r: any) => r.metric === metric && r.key === key)?.n;
  assert.equal(n('reviews', 'all'), 3);
  assert.equal(n('approvals', 'all'), 2);
  assert.equal(n('escapes', 'all'), 2);
  assert.equal(n('escapes_by_found_by', 'bugbot'), 1);
  assert.equal(n('escapes_by_found_by', 'ci'), 1);
  assert.equal(n('escapes_by_criterion', 'security'), 1);
  const health = JSON.parse(JSON.stringify(telemetryHealthJson(dbPath)));
  assert.deepEqual(health.qa_criteria_7d, crit);
  assert.deepEqual(health.qa_escapes_7d, esc);
});

// ---- qa-finding (finding survival log) ----
const FID = 'rows-backend#2112:985f1a2:1';
const ev = (extra: Record<string, unknown> = {}) => ({ fid: FID, stage: 'found', where: 'src/a.ts:10', rules_sha: 'd3dccf8a1297d102ff7ec73ccffe9a8554993081', ...extra });
const qf = (extra: Record<string, unknown> = {}, bot = 'QA') => ab(['qa-finding', '--bot', bot, JSON.stringify(ev(extra))]);
const row = () => ({ ...q('SELECT * FROM qa_findings')[0] });

test('qa-finding parser: strict fields, fid-derived parts, stage rules', () => {
  const ok = parseQaFinding({ ...ev(), v: 1, bot: 'QA', repo: 'rows-backend', pr: 2112, sha7: '985f1a2', n: 1, rules_dirty: false, ts: '2026-12-02T16:47:23-05:00' });
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual([ok.value.repo, ok.value.pr, ok.value.sha7, ok.value.n, ok.value.ts, ok.value.source], ['rows-backend', 2112, '985f1a2', 1, '2026-12-02T21:47:23.000Z', null]);
  const bad: unknown[] = [
    { ...ev(), surprise: 1 }, ev({ fid: 'nope' }), ev({ fid: 'a#1:ABC1234:1' }), ev({ stage: 'lgtm' }), ev({ repo: 'other' }), ev({ pr: 7 }), ev({ sha7: 'abcdef0' }), ev({ n: 2 }), ev({ v: 2 }),
    ev({ stage: 'dropped' }), ev({ stage: 'omitted', reason: 'a\nb' }), ev({ stage: 'lost', reason: 'x'.repeat(201) }), ev({ stage: 'missed' }), ev({ stage: 'dismissed' }), ev({ stage: 'posted' }),
    ev({ truth: 'known_bug' }), ev({ source: 'live', truth: 'control' }), ev({ source: 'replay', truth: 'bug' }), ev({ source: 'x' }), ev({ ts: 'yesterday' }), ev({ rules_sha: 'zz' }), ev({ rules_dirty: 'no' }), ev({ url: 5 }), [],
  ];
  for (const b of bad) assert.equal(parseQaFinding(b).ok, false, JSON.stringify(b));
  assert.ok(parseQaFinding(ev({ stage: 'posted', url: 'https://x.test/1' })).ok);
  assert.ok(parseQaFinding(ev({ source: 'replay', truth: 'known_bug' })).ok);
});

test('qa-finding: stages upsert one row, never clear earlier columns, re-sends change nothing', () => {
  const r1 = qf({ ts: '2026-12-02T10:00:00Z' });
  assert.equal(r1.code, 0, r1.stderr);
  assert.deepEqual(r1.out, { ok: true, fid: FID, stage: 'found', created: true });
  assert.deepEqual([row().source, row().found_at, row().where_at, row().bot, row().rules_dirty], ['live', '2026-12-02T10:00:00.000Z', 'src/a.ts:10', 'QA', null]);
  const before = row();
  const dup = qf({ ts: '2026-12-02T10:00:00Z' });
  assert.deepEqual(dup.out, { ok: true, fid: FID, stage: 'found', created: false });
  assert.deepEqual(row(), before, 'identical re-send changes nothing');
  assert.deepEqual(qf({ where: 'src/b.ts:99' }).out?.created, false);
  assert.deepEqual([row().where_at, row().found_at, row().updated_at], ['src/a.ts:10', before.found_at, before.updated_at], 'where_at keeps the first, found_at is not moved, no timestamp churn');
  qf({ stage: 'dropped', reason: 'not ours', ts: '2026-12-02T11:00:00Z' });
  assert.deepEqual([row().verify, row().verify_at, row().drop_reason], ['dropped', '2026-12-02T11:00:00.000Z', 'not ours']);
  qf({ stage: 'kept', ts: '2026-12-02T12:00:00Z', rules_dirty: true });
  assert.deepEqual([row().verify, row().verify_at, row().drop_reason, row().rules_dirty], ['kept', '2026-12-02T12:00:00.000Z', 'not ours', 1], 'kept does not clear drop_reason');
  qf({ stage: 'omitted', reason: 'folded into c1' });
  qf({ stage: 'drafted', row: 'c1' });
  qf({ stage: 'board', ref: 'card-9' });
  qf({ stage: 'posted', url: 'https://github.test/pr#r1' });
  qf({ stage: 'lost', reason: 'answered, not posted' });
  qf({ stage: 'missed', reason: 'never listed', by: 'bugbot', ref: 'https://x.test/c' });
  qf({ stage: 'dismissed', reason: 'author reply accepted', by: 'author', ref: 'c-1' });
  const r = row();
  assert.deepEqual([r.omit_reason, r.row_id, r.card_id, r.posted_url, r.lost_reason, r.missed_by, r.missed_ref, r.outcome, r.outcome_by, r.outcome_ref, r.outcome_reason],
    ['folded into c1', 'c1', 'card-9', 'https://github.test/pr#r1', 'answered, not posted', 'bugbot', 'https://x.test/c', 'dismissed', 'author', 'c-1', 'author reply accepted']);
  for (const c of ['omitted_at', 'drafted_at', 'board_at', 'posted_at', 'lost_at', 'missed_at', 'outcome_at']) assert.ok(r[c], c);
  assert.equal(q('SELECT count(*) AS n FROM qa_findings')[0].n, 1);
  // a replay event moves source and truth only when it carries them
  const rp = qf({ stage: 'fixed', ref: 'abc1234', source: 'replay', truth: 'known_bug' });
  assert.equal(rp.out?.created, false);
  assert.deepEqual([row().source, row().truth, row().outcome], ['replay', 'known_bug', 'fixed']);
  qf({ stage: 'kept' });
  assert.deepEqual([row().source, row().truth], ['replay', 'known_bug']);
});

test('qa-finding --import: ts order, blank and bad lines, safe to run twice', () => {
  const f2 = 'rows-backend#2112:985f1a2:2';
  const lines = [
    JSON.stringify({ ...ev({ stage: 'posted', url: 'https://x.test/p', ts: '2026-12-02T16:00:00-05:00' }), v: 1, bot: 'QA' }),
    '',
    JSON.stringify({ ...ev({ stage: 'found', ts: '2026-12-02T10:00:00-05:00' }), v: 1, bot: 'QA' }),
    '{not json',
    JSON.stringify(ev({ fid: f2, stage: 'dropped', ts: '2026-12-02T11:00:00Z' })), // no reason: bad
    JSON.stringify(ev({ stage: 'kept', ts: '2026-12-02T12:00:00-05:00' })),
    JSON.stringify(ev({ stage: 'found', ts: '2026-12-02T10:00:00-05:00' })), // duplicate
  ];
  const file = join(dir, 'finding-log.jsonl');
  writeFileSync(file, lines.join('\n') + '\n');
  const a = ab(['qa-finding', '--bot', 'QA', '--import', file]);
  assert.equal(a.code, 0, a.stderr);
  assert.deepEqual(a.out, { ok: true, rows: 6, applied: 3, duplicates: 1, bad: [4, 5] });
  const r = row();
  assert.deepEqual([r.found_at, r.verify, r.posted_at, r.created_at], ['2026-12-02T15:00:00.000Z', 'kept', '2026-12-02T21:00:00.000Z', undefined]);
  const again = ab(['qa-finding', '--bot', 'QA', '--import', file]);
  assert.deepEqual(again.out, { ok: true, rows: 6, applied: 0, duplicates: 4, bad: [4, 5] });
  assert.deepEqual(row(), r);
  assert.equal(ab(['qa-finding', '--bot', 'QA', '--import', join(dir, 'missing.jsonl')]).code, 2);
  assert.equal(ab(['qa-finding', '--import', file]).code, 2, '--bot (or AGENT_BOT) is still required');
  assert.equal(ab(['qa-finding', '--bot', 'Planner', '--import', file]).code, 0, 'any board bot may import');
});

test('qa-finding CLI exit codes: 0 ok, 2 bad input with the expected shape, 1 telemetry off', () => {
  const bad = qf({ stage: 'dropped' });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /qa-finding: .*expected \{"fid":"rows-backend#2112/);
  assert.equal(ab(['qa-finding', '--bot', 'QA', 'not json']).code, 2);
  assert.equal(ab(['qa-finding', '--bot', 'ops', JSON.stringify(ev())]).code, 2);
  assert.equal(ab(['qa-finding', '--bot', 'QA'], { input: JSON.stringify(ev()) }).code, 0, 'JSON on stdin');
  assert.equal(q('SELECT count(*) AS n FROM qa_findings')[0].n, 1);
  const off = ab(['qa-finding', '--bot', 'QA', JSON.stringify(ev())], { env: { AB_TELEMETRY_DISABLE: '1' } });
  assert.equal(off.code, 1);
  assert.match(off.stderr, /nothing was recorded/);
});

test('qa-survival report: stage counts, recall on known bugs, transitions, controls; health carries it', () => {
  const fid = (pr: number, n = 1) => `rows-backend#${pr}:985f1a2:${n}`;
  const send = (e: Record<string, unknown>) => assert.equal(ab(['qa-finding', '--bot', 'QA', JSON.stringify(e)]).code, 0);
  const old = '2026-11-01T00:00:00Z';
  // known bugs (replay): 1 never found; 2 found and dropped; 3 found, kept, drafted, posted, fixed; 4 found, kept, no draft
  send({ fid: fid(1), stage: 'missed', source: 'replay', truth: 'known_bug', reason: 'not in clean list' });
  send({ fid: fid(2), stage: 'found', source: 'replay', truth: 'known_bug' }); send({ fid: fid(2), stage: 'dropped', reason: 'not ours' });
  for (const st of ['found', 'kept', 'drafted', 'board']) send({ fid: fid(3), stage: st, source: 'replay', truth: 'known_bug', ...(st === 'drafted' ? { row: 'c1' } : {}), ...(st === 'board' ? { ref: 'card-1' } : {}) });
  send({ fid: fid(3), stage: 'posted', url: 'https://x.test/p' }); send({ fid: fid(3), stage: 'fixed', ref: 'abc1234' });
  send({ fid: fid(4), stage: 'found', source: 'replay', truth: 'known_bug' }); send({ fid: fid(4), stage: 'kept' });
  // live: drafted, never on board; on board over 24h ago, never posted
  send({ fid: fid(5), stage: 'drafted', row: 'c1' });
  send({ fid: fid(6), stage: 'board', ref: 'card-2', ts: old });
  // controls: two findings on one PR, one dismissed; a rules_dirty row
  send({ fid: fid(7), stage: 'found', source: 'replay', truth: 'control' });
  send({ fid: fid(7, 2), stage: 'dismissed', source: 'replay', truth: 'control', reason: 'noise', by: 'eric', rules_dirty: true });
  const db = openReadOnly(dbPath);
  const rep = JSON.parse(JSON.stringify(runReport(db, 'qa-survival', '2000-01-01T00:00:00Z'))) as { metric: string; key: string; n: number; of: number | null }[];
  assert.deepEqual(rep[0], { metric: 'findings', key: 'all', n: 8, of: null });
  const g = (metric: string, key = 'all') => { const r = rep.find((x) => x.metric === metric && x.key === key); return r ? [r.n, r.of] : undefined; };
  assert.deepEqual(g('findings_by_source', 'replay'), [6, null]);
  assert.deepEqual(g('findings_by_truth', 'known_bug'), [4, null]);
  assert.deepEqual([g('stage_found'), g('stage_missed'), g('stage_kept'), g('stage_dropped'), g('stage_drafted'), g('stage_board'), g('stage_posted'), g('stage_fixed'), g('stage_dismissed')],
    [[4, null], [1, null], [2, null], [1, null], [2, null], [2, null], [1, null], [1, null], [1, null]]);
  assert.deepEqual([g('recall_found', 'known_bug'), g('recall_kept', 'known_bug'), g('recall_drafted', 'known_bug'), g('recall_posted', 'known_bug'), g('recall_fixed', 'known_bug'), g('never_found', 'known_bug')],
    [[3, 4], [2, 4], [1, 4], [1, 4], [1, 4], [1, null]]);
  assert.deepEqual([g('lost_dropped'), g('lost_not_drafted'), g('lost_at_board'), g('lost_at_post'), g('lost_marked')], [[1, null], [1, null], [1, null], [1, null], [0, null]]);
  assert.deepEqual(g('drop_reasons', 'not ours'), [1, null]);
  assert.deepEqual([g('control_prs'), g('control_findings_per_pr'), g('control_dismissed'), g('rules_dirty')], [[1, null], [2, null], [1, 2], [1, null]]);
  assert.deepEqual([g('post_unconfirmed'), g('answer_swallowed')], [[0, null], [0, null]]);
  db.close();
  const w = new DatabaseSync(dbPath);
  w.prepare("INSERT INTO events (event_uid, source, kind, occurred_at) VALUES ('u1', 'board_mutation', 'review.post_unconfirmed', ?), ('u2', 'board_mutation', 'review.answer_swallowed', ?)").run(new Date().toISOString(), new Date().toISOString());
  w.close();
  const db2 = openReadOnly(dbPath);
  const rep2 = runReport(db2, 'qa-survival', '2000-01-01T00:00:00Z') as any[];
  db2.close();
  assert.deepEqual(['post_unconfirmed', 'answer_swallowed'].map((m) => rep2.find((x) => x.metric === m).n), [1, 1]);
  assert.ok(Array.isArray(telemetryHealthJson(dbPath).qa_survival_7d));
  const cli = spawnSync(process.execPath, [join(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'telemetry-report.mjs'), 'qa-survival', '--days', '7'], { encoding: 'utf8', env: { ...process.env, TELEMETRY_DB: dbPath, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /post_unconfirmed/);
});

test('short form: --pass records an approve at the sha as one qa-review criterion; --fail records request_changes; a re-run updates; the JSON form still works', () => {
  const pass = ab(['qa-record', '--bot', 'QA', '--pass', 'rows-backend#2354', 'BD729B8', '--note', 'no findings']);
  assert.equal(pass.code, 0);
  assert.deepEqual([pass.out.repo, pass.out.pr, pass.out.sha, pass.out.verdict, pass.out.criteria], ['ROWSHR/rows-backend', 2354, 'bd729b8', 'approve', 1]);
  assert.deepEqual(q('SELECT repo, pr, sha, criterion, pass, note, verdict FROM qa_reviews').map((r) => ({ ...r })), [{ repo: 'ROWSHR/rows-backend', pr: 2354, sha: 'bd729b8', criterion: 'qa-review', pass: 1, note: 'no findings', verdict: 'approve' }]);
  const again = ab(['qa-record', '--bot', 'QA', '--pass', 'ROWSHR/rows-backend#2354', 'bd729b8']);
  assert.equal(again.out.updated, 1);
  const fail = ab(['qa-record', '--bot', 'QA', '--fail', 'https://github.com/ROWSHR/rows-backend/pull/2361', '4b3523b3c']);
  assert.deepEqual([fail.code, fail.out.verdict], [0, 'request_changes']);
  assert.deepEqual(q("SELECT pass FROM qa_reviews WHERE pr = 2361").map((r) => ({ ...r })), [{ pass: 0 }]);
  assert.equal(ab(['qa-record', '--bot', 'QA', JSON.stringify(review())]).code, 0);
});

test('short form: a bad PR, sha or note exits 2 with the expected syntax and records nothing', () => {
  for (const args of [['--pass', 'rows-backend', 'abc1234'], ['--pass', 'rows-backend#2354'], ['--pass', 'rows-backend#2354', 'nothex'], ['--pass', 'rows-backend#2354', 'abc1234', '--note', 'two\nlines']]) {
    const r = ab(['qa-record', '--bot', 'QA', ...args]);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /ab qa-record --bot QA --pass\|--fail <repo>#<pr> <head sha>/);
  }
  assert.equal(q('SELECT count(*) AS n FROM qa_reviews')[0].n, 0);
  assert.equal(parseQaShort('rows-backend#1', 'abc1234', true).ok, true);
});
