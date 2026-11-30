import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openReadOnly, runReport, telemetryHealthJson } from '../src/telemetry-reports.ts';
import { parseQaEscape, parseQaRecord } from '../src/qa-record.ts';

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
