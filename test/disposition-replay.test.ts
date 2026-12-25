// Shadow replay (src/disposition-replay.ts, scripts/disposition-replay.mjs): as-of state, no look-ahead, turn outcomes, dedup, cost once,
// report shape. Synthetic, sanitized event shapes only (ids, keys, times): no real wake, card, prompt or transcript text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidateLine, costOfAvoidable, loadHourlyDir, readBoardHistory, recommend, renderReport, runReplay, summarize } from '../src/disposition-replay.ts';

const SHA = 'a'.repeat(40), NEW = 'b'.repeat(40);
const T0 = '2026-12-25T13:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();

function board(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE wake_outbox (id INTEGER PRIMARY KEY, idem_key TEXT, task TEXT, bot TEXT, kind TEXT, refs TEXT, targets TEXT, payload TEXT, state TEXT, attempts INTEGER, last_error TEXT, created_at TEXT, updated_at TEXT, acked_at TEXT, completed_at TEXT, state_keys TEXT);
    CREATE TABLE ticket_events (id INTEGER PRIMARY KEY, ticket TEXT, bot TEXT, kind TEXT, at TEXT, detail TEXT, source_key TEXT);
    CREATE TABLE work_items (id TEXT PRIMARY KEY, kind TEXT, pr TEXT, sha TEXT, owner TEXT, state TEXT, waiting_on TEXT, lease_until TEXT, attempts INTEGER, next_try_at TEXT, card_id TEXT, wake_key TEXT, detail TEXT, first_seen_at TEXT, assigned_at TEXT, dispatched_at TEXT, updated_at TEXT, resolved_at TEXT, evidence TEXT);
    CREATE TABLE work_transitions (id INTEGER PRIMARY KEY, item_id TEXT, at TEXT, from_state TEXT, to_state TEXT, owner TEXT, waiting_on TEXT, reason TEXT, evidence TEXT, sha TEXT);
    CREATE TABLE ci_diagnoses (signature TEXT PRIMARY KEY, check_name TEXT, verdict TEXT, summary TEXT, pr TEXT, sha TEXT, bot TEXT, recorded_at TEXT, expires_at TEXT, hits INTEGER, last_hit_at TEXT);
    CREATE TABLE wake_targets (key TEXT PRIMARY KEY, kind TEXT, bot TEXT, item_key TEXT, pr TEXT, label TEXT, link TEXT, ask_ids TEXT, woken_at TEXT, retries INTEGER, state TEXT, notification_id INTEGER, updated_at TEXT, wake_kind TEXT, item_kind TEXT, item_ref TEXT, comment_id TEXT, branch_sha_at_wake TEXT, rewoken_at TEXT, cause TEXT);
    CREATE TABLE handoff_notes (id INTEGER PRIMARY KEY, item TEXT, bot TEXT, note TEXT, head_sha TEXT, at TEXT, seen TEXT);`);
  return db;
}
const wake = (db: DatabaseSync, id: number, task: string, bot: string, min: number, targets: object[] | null, refs: string[] = []) =>
  db.prepare("INSERT INTO wake_outbox (id, idem_key, task, bot, kind, refs, targets, state, attempts, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, 'act', ?, ?, 'completed', 1, ?, ?, ?)")
    .run(id, 'k' + id, task, bot, JSON.stringify(refs.length ? refs : (targets ?? []).map((t: any) => t.item_key)), targets ? JSON.stringify(targets) : null, at(min), at(min), at(min));
const commit = (db: DatabaseSync, pr: string, sha: string, min: number) =>
  db.prepare("INSERT INTO ticket_events (ticket, kind, at, detail) VALUES ('ROWS-1', 'pr.commit', ?, ?)").run(at(min), JSON.stringify({ pr, sha }));

/** Telemetry rows for a wake that was delivered and began a turn with these write events. */
function delivered(id: number, bot: string, task: string, event: string, min: number, inv: string, turnId: number, writes: { kind: string; source: string; min: number; pr?: string }[], o: { changedInTurn?: number; cents?: number } = {}) {
  return [
    { table: 'events', event_uid: `flow:wake:${id}`, source: 'flow', kind: 'wake.delivered', bot, occurred_at: at(min), meta: JSON.stringify({ wake_id: id, task, event, item_keys: [] }) },
    { table: 'events', event_uid: `flow:wake_begins:${id}`, source: 'flow', kind: 'lifecycle.wake_begins', bot, occurred_at: at(min + 1), meta: JSON.stringify({ wake_id: id, invocation_id: inv }) },
    ...writes.map((w, i) => ({ table: 'events', event_uid: `w:${inv}:${i}`, source: w.source, kind: w.kind, invocation_id: inv, occurred_at: at(w.min), pr: w.pr ?? null })),
    { table: 'bot_turns', id: turnId, bot, invocation_id: inv, started_at: at(min + 1), last_seen_at: at(min + 30), changed_in_turn: o.changedInTurn ?? 0, changed_since_prev_turn: 0 },
    { table: 'turn_attribution', turn_id: turnId, root_turn_id: turnId, bot, wake_id: id, cost_cents: o.cents ?? 10, steps: 2, claude_cost_usd: 0, computed_at: at(60) },
  ];
}

function withExport(rows: object[][], f: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'replay-test-'));
  try {
    rows.forEach((r, i) => writeFileSync(join(dir, `25-2026-12-25T${String(13 + i).padStart(2, '0')}.ndjson`), r.map((x) => JSON.stringify(x)).join('\n') + '\n'));
    f(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('no look-ahead: a push made by the woken turn itself never predicts its own suppression', () => {
  const db = board();
  wake(db, 1, 'claude-launch', 'engineer', 10, [{ item_key: 'claude:run1', item_kind: 'claude_code', pr: 'rows-backend#7', label: 'Claude Code finished on ROWS-1' }]);
  commit(db, 'rows-backend#7', NEW, 15); // the woken turn pushes AFTER the wake
  const tel = [
    { table: 'events', event_uid: 'cc', source: 'flow', kind: 'lifecycle.claude_execution_completes', occurred_at: at(9), outcome: 'ok', meta: JSON.stringify({ launch_id: 'run1' }) },
    ...delivered(1, 'Engineer', 'claude-launch', 'claude_code.result', 10, 'inv1', 1, [{ source: 'flow', kind: 'lifecycle.changes_pushed', min: 15, pr: 'rows-backend#7' }]),
  ];
  withExport([tel], (dir) => {
    const r = runReplay(readBoardHistory(db, at(0), at(120)), loadHourlyDir(dir), { since: at(0), until: at(120) });
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].reason, 'completion_needs_review');
    assert.equal(r.rows[0].verdict, 'not_suppressed');
    assert.equal(r.rows[0].outcome.actions.push, 1);
  });
});

test('work that landed before the wake predicts SUPPRESS; an idle turn makes it unverifiable (result text unknown), an acting turn a candidate', () => {
  const db = board();
  wake(db, 1, 'claude-launch', 'engineer', 10, [{ item_key: 'claude:run1', item_kind: 'claude_code', pr: 'rows-backend#7', label: 'Claude Code finished on ROWS-1' }]);
  wake(db, 2, 'claude-launch', 'engineer', 40, [{ item_key: 'claude:run2', item_kind: 'claude_code', pr: 'rows-backend#8', label: 'Claude Code finished on ROWS-2' }]);
  commit(db, 'rows-backend#7', NEW, 9.5); // pushed by the launcher between run end and the wake
  commit(db, 'rows-backend#8', NEW, 39.5);
  const tel = [
    { table: 'events', event_uid: 'c1', source: 'flow', kind: 'lifecycle.claude_execution_completes', occurred_at: at(9), outcome: 'ok', meta: JSON.stringify({ launch_id: 'run1' }) },
    { table: 'events', event_uid: 'c2', source: 'flow', kind: 'lifecycle.claude_execution_completes', occurred_at: at(39), outcome: 'ok', meta: JSON.stringify({ launch_id: 'run2' }) },
    ...delivered(1, 'Engineer', 'claude-launch', 'claude_code.result', 10, 'inv1', 1, [{ source: 'ab_cli', kind: 'ab.context', min: 12 }]),
    ...delivered(2, 'Engineer', 'claude-launch', 'claude_code.result', 40, 'inv2', 2, [{ source: 'board_mutation', kind: 'card.raise', min: 42, pr: 'rows-backend#8' }]),
  ];
  withExport([tel], (dir) => {
    const r = runReplay(readBoardHistory(db, at(0), at(120)), loadHourlyDir(dir), { since: at(0), until: at(120) });
    const [a, b] = r.rows;
    assert.equal(a.reason, 'completion_work_landed');
    assert.equal(a.robust, false);
    assert.deepEqual(a.dependsOn, ['result_text']);
    assert.equal(a.verdict, 'unverifiable_state');
    assert.equal(b.verdict, 'false_suppression_candidate');
    assert.match(candidateLine(b), /wake #2 · claude:run2 · Dec 25 8:40 AM ET · engineer ← claude-launch\/claude_code.result · predicted SUPPRESS completion_work_landed \(unproven: result_text\) · turn 2 did: raise \(on rows-backend#8\)/);
  });
});

const ciEdge = (uid: string, kind: string, min: number, check: string, valueKind: 'provider_reported' | 'measured' = 'provider_reported') =>
  ({ table: 'events', event_uid: uid, source: 'flow', kind, occurred_at: at(min), repo: 'rows-backend', pr: '7', sha: SHA, outcome: 'success', value_kind: valueKind, meta: JSON.stringify({ check }) });

test('CI green with a required check proven running at the head (GitHub-timestamped completion after the wake) is DEFER; the turn acted, so it is a candidate', () => {
  const db = board();
  wake(db, 5, 'ci-wait', 'engineer', 20, [{ item_key: 'ci:rows-backend#7', item_kind: 'ci_result', pr: 'rows-backend#7', sha: SHA, label: '#7 checks green' }]);
  const tel = [
    ciEdge('b1', 'lifecycle.ci_begins', 1, 'tests'), ciEdge('c1', 'lifecycle.ci_completes', 5, 'tests'), ciEdge('b2', 'lifecycle.ci_begins', 2, 'lint'),
    ciEdge('c2', 'lifecycle.ci_completes', 25, 'lint'), // GitHub says it completed AFTER the wake
    ...delivered(5, 'Engineer', 'ci-wait', 'ci.result', 20, 'inv5', 5, [{ source: 'flow', kind: 'lifecycle.changes_pushed', min: 26, pr: 'rows-backend#7' }]),
  ];
  withExport([tel], (dir) => {
    const r = runReplay(readBoardHistory(db, at(0), at(120)), loadHourlyDir(dir), { since: at(0), until: at(120) });
    assert.equal(r.rows[0].family, 'ci');
    assert.equal(r.rows[0].disposition, 'DEFER');
    assert.equal(r.rows[0].reason, 'ci_required_checks_pending');
    assert.equal(r.rows[0].verdict, 'false_suppression_candidate');
  });
});

test('a completion pr-watch only SAW after the wake (measured, no GitHub time) does not prove the check was running: pending unknown, no DEFER', () => {
  // The Dec 25 replay's ten ci DEFERs: the waiter reported green, pr-watch stamped the same completions 1-5 min later.
  const db = board();
  wake(db, 5, 'ci-wait', 'engineer', 20, [{ item_key: 'ci:rows-backend#7', item_kind: 'ci_result', pr: 'rows-backend#7', sha: SHA, label: '#7 checks green' }]);
  const tel = [
    ciEdge('b1', 'lifecycle.ci_begins', 1, 'tests'), ciEdge('c1', 'lifecycle.ci_completes', 5, 'tests', 'measured'), ciEdge('b2', 'lifecycle.ci_begins', 2, 'lint'),
    ciEdge('c2', 'lifecycle.ci_completes', 22, 'lint', 'measured'),
    ...delivered(5, 'Engineer', 'ci-wait', 'ci.result', 20, 'inv5', 5, [{ source: 'board_mutation', kind: 'card.say', min: 21 }]),
  ];
  withExport([tel], (dir) => {
    const r = runReplay(readBoardHistory(db, at(0), at(120)), loadHourlyDir(dir), { since: at(0), until: at(120) });
    const row = r.rows[0];
    assert.equal(row.disposition, 'EXECUTE');
    assert.equal(row.reason, 'ci_green');
    assert.equal(row.bases.requiredPending, 'unknown');
    assert.ok(row.dependsOn.includes('ci_required_pending'));
    assert.equal(row.verdict, 'variant_only_candidate');
    assert.doesNotMatch(candidateLine(row), /another item in the wake still wakes/);
  });
});

test('statement bookkeeping: say with its completion.recorded and notice.suppressed is statements only; a handoff is still a write', () => {
  const db = board();
  wake(db, 1, 'tooling-sync', 'grok bot', 10, null, ['failure:tooling-sync/agent-board/push']);
  wake(db, 2, 'tooling-sync', 'grok bot', 40, null, ['failure:tooling-sync/agent-board/push']);
  const say = (min: number) => [{ source: 'board_mutation', kind: 'notice.suppressed', min }, { source: 'board_mutation', kind: 'completion.recorded', min }, { source: 'board_mutation', kind: 'card.say', min }];
  const tel = [
    ...delivered(1, 'Grok Bot', 'tooling-sync', 'tooling_sync.alert', 10, 'inv1', 1, say(12)),
    ...delivered(2, 'Grok Bot', 'tooling-sync', 'tooling_sync.alert', 40, 'inv2', 2, [...say(42), { source: 'board_mutation', kind: 'card.handoff', min: 43 }]),
  ];
  withExport([tel], (dir) => {
    const r = runReplay(readBoardHistory(db, at(0), at(120)), loadHourlyDir(dir), { since: at(0), until: at(120) });
    assert.equal(r.rows[0].outcome.weakOnly, true);
    assert.equal(r.rows[0].outcome.acted, true); // still acted: a statement-only turn is never counted as idle
    assert.equal(r.rows[1].outcome.weakOnly, false);
  });
});

test('loadHourlyDir through: only export files of that hour or earlier (rows re-exported later are left out)', () => {
  const u = (k: string, c: number) => ({ table: 'provider_usage_events', provider: 'p', account: 'a', dedup_key: k, occurred_at: at(5), charged_cents: c, last_seen_at: at(5) });
  withExport([[u('s1', 1)], [u('s2', 2)]], (dir) => {
    assert.equal(loadHourlyDir(dir).usage.size, 2);
    const t = loadHourlyDir(dir, '2026-12-25T13');
    assert.equal(t.usage.size, 1);
    assert.deepEqual(t.hours, ['2026-12-25T13']);
  });
});

test('a reminder compares its dependency with the previous replayed decision for the same item; first one is unknown_state', () => {
  const db = board();
  db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, woken_at, retries, state, updated_at, item_kind) VALUES ('pr:engineer:prc:rows-backend/7:1', 'pr', 'engineer', 'prc:rows-backend/7:1', 'rows-backend#7', 'x', ?, 0, 'waiting', ?, 'comment')").run(at(0), at(0));
  wake(db, 7, 'rewake', 'engineer', 10, null, ['prc:rows-backend/7:1', 'ask-1']);
  wake(db, 8, 'rewake', 'engineer', 20, null, ['prc:rows-backend/7:1', 'ask-1']);
  const tel = [...delivered(7, 'Engineer', 'rewake', 'bot.rewake', 10, 'inv7', 7, []), ...delivered(8, 'Engineer', 'rewake', 'bot.rewake', 20, 'inv8', 8, [])];
  withExport([tel], (dir) => {
    const r = runReplay(readBoardHistory(db, at(0), at(120)), loadHourlyDir(dir), { since: at(0), until: at(120) });
    assert.deepEqual(r.rows.map((x) => x.item), ['prc:rows-backend/7:1', 'prc:rows-backend/7:1']);
    assert.equal(r.rows[0].reason, 'unknown_state');
    assert.equal(r.rows[1].disposition, 'DEFER');
    assert.equal(r.rows[1].reason, 'reminder_dependency_unchanged');
    assert.equal(r.rows[1].verdict, 'likely_correct');
  });
});

test('dedup: a row exported again in a later hour counts once; a turn linked to two wakes costs once', () => {
  const db = board();
  wake(db, 1, 'tooling-sync', 'grok bot', 10, null, ['failure:tooling-sync/agent-board/push']);
  const rows = delivered(1, 'Grok Bot', 'tooling-sync', 'tooling_sync.alert', 10, 'inv1', 1, [{ source: 'board_mutation', kind: 'card.say', min: 12 }], { cents: 40 });
  const again = rows.map((r: any) => (r.table === 'turn_attribution' ? { ...r, cost_cents: 41, computed_at: at(90) } : r));
  withExport([rows, again], (dir) => {
    const tel = loadHourlyDir(dir);
    assert.equal(tel.turnAttribution.get(1)!.cost_cents, 41);
    const r = runReplay(readBoardHistory(db, at(0), at(120)), tel, { since: at(0), until: at(120) });
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].disposition, 'ESCALATE');
    assert.equal(r.rows[0].reason, 'tooling_sync_repeated_failure');
    const fake = [{ wakeId: 1, batchAvoids: true, outcome: r.rows[0].outcome }, { wakeId: 2, batchAvoids: true, outcome: r.rows[0].outcome }];
    assert.deepEqual([costOfAvoidable(fake as any, tel).turns, costOfAvoidable(fake as any, tel).cents], [1, 41]);
  });
});

test('a wake with no observed turn is unverifiable, never "did nothing"', () => {
  const db = board();
  db.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, woken_at, retries, state, updated_at, item_kind) VALUES ('t', 'pr', 'engineer', 'prc:rows-backend/7:1', 'rows-backend#7', 'x', ?, 0, 'waiting', ?, 'comment')").run(at(0), at(0));
  wake(db, 7, 'rewake', 'engineer', 10, null, ['prc:rows-backend/7:1']);
  wake(db, 8, 'rewake', 'engineer', 20, null, ['prc:rows-backend/7:1']);
  withExport([[]], (dir) => {
    const r = runReplay(readBoardHistory(db, at(0), at(120)), loadHourlyDir(dir), { since: at(0), until: at(120) });
    assert.equal(r.rows[1].disposition, 'DEFER');
    assert.equal(r.rows[1].verdict, 'unverifiable_no_turn');
  });
});

test('report: sections, candidate lines, recommendation; ids and codes only', () => {
  const db = board();
  wake(db, 5, 'ci-wait', 'engineer', 20, [{ item_key: 'ci:rows-backend#7', item_kind: 'ci_result', pr: 'rows-backend#7', sha: SHA, label: '#7 checks green' }]);
  const tel = [
    { table: 'events', event_uid: 'b1', source: 'flow', kind: 'lifecycle.ci_begins', occurred_at: at(1), repo: 'rows-backend', pr: '7', sha: SHA, meta: JSON.stringify({ check: 'lint' }) },
    ...delivered(5, 'Engineer', 'ci-wait', 'ci.result', 20, 'inv5', 5, [{ source: 'board_mutation', kind: 'card.reply', min: 22 }]),
  ];
  withExport([tel], (dir) => {
    const t = loadHourlyDir(dir);
    const r = runReplay(readBoardHistory(db, at(0), at(120)), t, { since: at(0), until: at(120) });
    const md = renderReport({ result: r, baselineWindow: [at(0), at(240)], recommendation: recommend(summarize(r.rows)) });
    for (const h of ['## Baseline check', '## Per family, whole replay range', '## Turns and provider-reported cost', '## False-suppression candidates (1)', '## Coverage gaps', '## Recommendation']) assert.ok(md.includes(h), h);
    assert.match(md, /- wake #5 · ci:rows-backend#7 · Dec 25 8:20 AM ET/);
    assert.match(md, /\*\*ci\*\*: not yet: 1 false-suppression candidate/);
    assert.doesNotMatch(md, /instruction|summary"|claude_said/);
  });
});

test('report: the baseline-window family table counts only that window\'s wakes; an earlier export read is a second baseline row', () => {
  const db = board();
  wake(db, 1, 'tooling-sync', 'grok bot', 10, null, ['failure:tooling-sync/agent-board/push']);
  wake(db, 2, 'tooling-sync', 'grok bot', 300, null, ['failure:tooling-sync/agent-board/push']); // outside the window
  withExport([[...delivered(1, 'Grok Bot', 'tooling-sync', 'tooling_sync.alert', 10, 'inv1', 1, [])], [...delivered(2, 'Grok Bot', 'tooling-sync', 'tooling_sync.alert', 300, 'inv2', 2, [])]], (dir) => {
    const r = runReplay(readBoardHistory(db, at(0), at(600)), loadHourlyDir(dir), { since: at(0), until: at(600) });
    const md = renderReport({ result: r, baselineWindow: [at(0), at(240)], recommendation: [], baselineAt: { through: '2026-12-25T13', tel: loadHourlyDir(dir, '2026-12-25T13') } });
    const windowTable = md.split('## Per family, PRD baseline window')[1].split('Columns:')[0];
    assert.match(windowTable, /\| \*\*total\*\* \| 1 \| 1 \|/);
    assert.match(md, /\| files through 2026-12-25T13 only \| 1 \|/);
  });
});
