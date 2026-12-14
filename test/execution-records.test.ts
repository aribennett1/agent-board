// Execution records: semantic CLI records (read fingerprints, unchanged-read detection), gh operation fingerprints and
// refresh cycles, config provenance, Claude Code metadata. Synthetic data only (public repo).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { _resetTelemetryForTests, closeTelemetry, openTelemetryDb } from '../src/telemetry.ts';
import { argsShape, flagSet, ghOperation, sectionBytes, cardBlockBytes, withCycle } from '../src/telemetry-exec.ts';
import { ghEventMeta, subprocessEvent } from '../src/telemetry-board.ts';
import { recordProvenance } from '../src/provenance.ts';
import { collectClaudeCode } from '../src/claude-code-usage.ts';

const AB = new URL('../bin/ab.mjs', import.meta.url).pathname;
let dir = '';
let dbPath = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exec-rec-'));
  dbPath = join(dir, 'telemetry.db');
  process.env.TELEMETRY_DB = dbPath;
  _resetTelemetryForTests();
});
afterEach(() => closeTelemetry());

const rows = (sql: string, ...a: any[]) => { const db = new DatabaseSync(dbPath); try { return db.prepare(sql).all(...a) as any[]; } finally { db.close(); } };

test('argsShape keeps flags and id-like values, replaces free text and JSON with kind and size', () => {
  assert.deepEqual(argsShape(['context', '--bot', 'Engineer', '--last', '5', '--full']), ['--bot', 'Engineer', '--last', '5', '--full']);
  assert.deepEqual(argsShape(['reply', 'decision:planner-x-1', 'some free text here', '{"a":1}']), ['decision:planner-x-1', '<text:19>', '<json:7>']);
  assert.deepEqual(flagSet(['context', '--no-mark', '--bot', 'Engineer', '--full', '--full']), ['--bot', '--full', '--no-mark']);
});

test('sectionBytes splits a report on upper-case header lines', () => {
  const s = sectionBytes('ab context for X\n\nOPEN CARDS (2)\n• a\n• b\nRECENT ASKS (1)\n- q\n');
  assert.deepEqual(s.names, ['(header)', 'OPEN CARDS', 'RECENT ASKS']);
  assert.equal(s.bytes.reduce((a, b) => a + b, 0), Buffer.byteLength('ab context for X\n\nOPEN CARDS (2)\n• a\n• b\nRECENT ASKS (1)\n- q\n\n'));
});

test('ghOperation: graphql by query hash with target PR, REST paths normalized, other variables dropped', () => {
  const q = ['api', 'graphql', '-f', 'query=query($o:String!){ repository { id } }', '-f', 'owner=example-org', '-f', 'name=repo-a', '-F', 'number=12', '-f', 'q=secret-ish search'];
  const o = ghOperation(q);
  assert.match(o.op, /^graphql query #[0-9a-f]{12}$/);
  assert.equal(o.pr, 'repo-a#12');
  assert.ok(!JSON.stringify(o).includes('secret-ish'));
  assert.equal(ghOperation(['api', '-i', 'repos/example-org/repo-a/pulls/7']).op, 'api repos/:o/:r/pulls/:n');
  assert.equal(ghOperation(['api', '-i', 'repos/example-org/repo-a/pulls/7']).pr, 'repo-a#7');
});

test('subprocess events inside a refresh cycle carry the cycle id, op fingerprint, target and response hash', async () => {
  await withCycle('feed', 'feed:cycle-1', async () => {
    await Promise.resolve();
    subprocessEvent({ category: 'gh', startedAt: Date.now(), code: 0, outBytes: 2, meta: { caller: 'feed', subcommand: 'api graphql', ...ghEventMeta(['api', 'graphql', '-f', 'query=query{x}', '-f', 'name=repo-a', '-F', 'number=3'], '{}') } });
  });
  const [e] = rows("SELECT correlation_id, pr, json_extract(meta, '$.cycle_id') c, json_extract(meta, '$.op_sha') op, json_extract(meta, '$.out_sha256') h FROM events WHERE source = 'subprocess'");
  assert.equal(e.correlation_id, 'feed:cycle-1');
  assert.equal(e.c, 'feed:cycle-1');
  assert.equal(e.pr, 'repo-a#3');
  assert.ok(e.op && e.h);
});

test('ab reads record output hash, board revision, sections, test-board scope, and whether the output changed since the same read', () => {
  const env = { ...process.env, NODE_TEST_CONTEXT: '', TELEMETRY_DB: dbPath, AGENT_BOARD_DB: join(dir, 'board.db'), AB_NO_SERVER: '1', AB_NO_GH: '1',
    CURSOR_CONVERSATION_ID: '<conv-1>', CURSOR_REQUEST_ID: '<req-1>', NODE_OPTIONS: '--disable-warning=ExperimentalWarning' };
  const run = (...a: string[]) => spawnSync(process.execPath, [AB, ...a], { env, encoding: 'utf8' });
  assert.equal(run('context', '--bot', 'Engineer', '--no-mark').status, 0);
  assert.equal(run('context', '--bot', 'Engineer', '--no-mark').status, 0);
  const ev = rows("SELECT meta, metrics FROM events WHERE source = 'ab_cli' AND kind = 'ab.context' ORDER BY id").map((r) => ({ meta: JSON.parse(r.meta), metrics: JSON.parse(r.metrics) }));
  assert.equal(ev.length, 2);
  const [a, b] = ev;
  assert.match(a.meta.out_sha256, /^[0-9a-f]{32}$/);
  assert.equal(a.meta.board, 'other', 'a temp board DB is not the live board');
  assert.deepEqual(a.meta.flags, ['--bot', '--no-mark']);
  assert.equal(a.meta.mode, 'clipped');
  assert.ok(Array.isArray(a.meta.section_names) && a.meta.section_names.includes('OPEN CARDS'));
  assert.equal(a.meta.prev_same_uid, undefined);
  assert.equal(typeof b.meta.same_output_as_prev, 'boolean');
  assert.equal(b.meta.board_rev, a.meta.board_rev);
  assert.ok(b.meta.prev_same_uid);
  assert.equal(typeof b.metrics.prev_same_gap_ms, 'number');
  // same output twice: ab help --fresh prints its fixed text in full every time (without --fresh the second read in a session is "unchanged (<hash>)")
  run('help', '--fresh'); run('help', '--fresh');
  const r = rows("SELECT json_extract(meta, '$.same_output_as_prev') s FROM events WHERE kind = 'ab.help' ORDER BY id");
  assert.deepEqual(r.map((x) => x.s), [null, 1]);
});

test('provenance: one row per value; unchanged values move last_seen_at, a changed file adds a row', () => {
  const db = openTelemetryDb(dbPath);
  const skills = join(dir, 'skills');
  mkdirSync(join(skills, 'a'), { recursive: true });
  writeFileSync(join(skills, 'a', 'SKILL.md'), 'v1');
  const agents = join(dir, 'agents');
  mkdirSync(join(agents, '<bot-1>'), { recursive: true });
  writeFileSync(join(agents, '<bot-1>', 'profile.json'), JSON.stringify({ name: 'Engineer', description: 'do the thing', harness: 'h1' }));
  const roots = { repos: {}, trees: { skill: skills }, agentsDir: agents };
  recordProvenance(db, { roots, now: '2023-01-01T00:00:00.000Z' });
  recordProvenance(db, { roots, now: '2023-01-01T01:00:00.000Z' });
  writeFileSync(join(skills, 'a', 'SKILL.md'), 'v2');
  const r = recordProvenance(db, { roots, now: '2023-01-01T02:00:00.000Z' });
  assert.equal(r.changed, 2, 'the file and its tree hash');
  const skill = db.prepare("SELECT first_seen_at, last_seen_at FROM config_provenance WHERE kind = 'skill' ORDER BY id").all() as any[];
  assert.deepEqual(skill.map((x) => [x.first_seen_at, x.last_seen_at]), [['2023-01-01T00:00:00.000Z', '2023-01-01T01:00:00.000Z'], ['2023-01-01T02:00:00.000Z', '2023-01-01T02:00:00.000Z']]);
  const bot = db.prepare("SELECT value FROM config_provenance WHERE kind = 'bot_instructions'").get() as any;
  assert.equal(bot.value, '12 chars', 'instructions are hashed, never stored');
  db.close();
});

test('Claude Code: metadata only, read incrementally, PR from the /tmp/pr-N checkout, cost estimate per session', () => {
  const db = openTelemetryDb(dbPath);
  const proj = join(dir, 'projects', '-tmp-pr-123');
  mkdirSync(proj, { recursive: true });
  const f = join(proj, 's1.jsonl');
  const line = (o: object) => JSON.stringify(o) + '\n';
  writeFileSync(f, line({ type: 'user', sessionId: 's1', cwd: '/tmp/pr-123', timestamp: '2023-02-01T00:00:00.000Z', message: { content: 'PRIVATE PROMPT' } })
    + line({ type: 'assistant', sessionId: 's1', cwd: '/tmp/pr-123', timestamp: '2023-02-01T00:00:05.000Z', version: '9.9.9', requestId: 'r1',
      message: { id: 'm1', model: 'model-x', content: [{ type: 'text', text: 'PRIVATE ANSWER' }], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 } } }));
  let r = collectClaudeCode(db, { dir: join(dir, 'projects'), now: '2023-02-01T01:00:00.000Z' });
  assert.deepEqual([r.files, r.messages, r.sessions], [1, 1, 1]);
  r = collectClaudeCode(db, { dir: join(dir, 'projects') });
  assert.equal(r.files, 0, 'nothing new: the offset is kept');
  appendFileSync(f, line({ type: 'cost-state', sessionId: 's1', totalCostUSD: 1.25, totalLinesAdded: 3, totalLinesRemoved: 1, totalAPIDuration: 900, totalDuration: 1000, modelUsage: { 'model-x': {} } }));
  collectClaudeCode(db, { dir: join(dir, 'projects') });
  const s = db.prepare('SELECT * FROM claude_code_sessions').get() as any;
  assert.equal(s.pr, 'rows-backend#123');
  assert.equal(s.attribution, 'correlated');
  assert.equal(s.claude_cost_usd, 1.25);
  const m = db.prepare('SELECT * FROM claude_code_messages').get() as any;
  assert.deepEqual([m.model, m.input_tokens, m.output_tokens, m.cache_read_tokens, m.cache_write_tokens], ['model-x', 10, 5, 100, 7]);
  const dump = JSON.stringify(db.prepare('SELECT * FROM claude_code_messages').all()) + JSON.stringify(db.prepare('SELECT * FROM claude_code_sessions').all());
  assert.ok(!dump.includes('PRIVATE'), 'no message text is stored');
  db.close();
});

test('context section and card-block bytes split open from closed cards (synthetic text)', () => {
  const text = ['ab context for <bot> (1:00 PM ET, full).', '', 'OPEN CARDS (1) + 2 closed',
    '• card-a [high quick] Open one raised Jan 1', '    Context: aaaa',
    '• card-b [low fyi, closed] Closed one raised Jan 1', '    Context: bbbbbbbb', '    Answer: x',
    '• card-c [low fyi, closed] Closed two raised Jan 1', "ERIC'S LATEST MESSAGES TO YOU (1)", '  hi'].join('\n');
  const s = sectionBytes(text);
  assert.deepEqual(s.names, ['(header)', 'OPEN CARDS', "ERIC'S LATEST MESSAGES TO YOU"]);
  const c = cardBlockBytes(text);
  assert.equal(c.open_cards, 1); assert.equal(c.closed_cards, 2);
  assert.ok(c.closed_card_bytes > c.open_card_bytes);
  assert.equal(c.open_card_bytes, Buffer.byteLength('• card-a [high quick] Open one raised Jan 1\n    Context: aaaa\n'));
});
