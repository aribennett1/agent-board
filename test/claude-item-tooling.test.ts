import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { claudeItemDone, claudeRun, isToolingClaudeRun } from '../src/claude-item.ts';

// Tooling Claude Code runs (claude-tool, board_dev, agent-board / eric-skills) kept reminding Engineer (activity 4240, Dec 25 2026): they now close
// as tooling_off_engineer on Engineer, merged once their head is in the live checkout, and wrong_bot when the run names another bot.
const runs = mkdtempSync(join(tmpdir(), 'claude-runs-tooling-'));
const HEAD = '7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d';
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Date.parse('2026-12-25T15:00:00.000Z');

function run(id: string, meta: Record<string, unknown>, result: Record<string, unknown> = {}) {
  mkdirSync(join(runs, id), { recursive: true });
  writeFileSync(join(runs, id, 'meta.json'), JSON.stringify({ launch_id: id, ended_at: iso(T0), ...meta }));
  writeFileSync(join(runs, id, 'result.json'), JSON.stringify({ launch_id: id, status: 'ok', ...result }));
  return 'claude:' + id;
}
const target = (key: string, bot = 'Engineer', pr: string | null = null) => ({ bot, item_key: key, pr, woken_at: iso(T0 + 60_000) });
const base = { ended_at: null, head_after: null, pr: null };

test('isToolingClaudeRun: claude-tool, board_dev, or the agent-board / eric-skills repos', () => {
  assert.equal(isToolingClaudeRun({ ...base, command: 'claude-tool' }), true);
  assert.equal(isToolingClaudeRun({ ...base, work_category: 'board_dev' }), true);
  assert.equal(isToolingClaudeRun({ ...base, repo: 'aribennett1/agent-board' }), true);
  assert.equal(isToolingClaudeRun({ ...base, repo: 'ARIBENNETT1/eric-skills' }), true);
  assert.equal(isToolingClaudeRun({ ...base, repo: 'aribennett1/agent-board-ui' }), false);
  assert.equal(isToolingClaudeRun({ ...base, command: 'claude-launch', work_category: 'pr_fix', repo: 'ROWSHR/rows-backend' }), false);
  assert.equal(isToolingClaudeRun(base), false);
});

test('claudeRun reads command, work_category, bot, repo and worktree (meta first, result as fallback)', () => {
  const key = run('tool-read', { command: 'claude-tool', work_category: 'board_dev', repo: 'aribennett1/agent-board' }, { bot: 'dr eggbot', worktree: '/workspace/ab-wt-x', head_after: HEAD, pr: null });
  const r = claudeRun(key, runs);
  assert.deepEqual([r.command, r.work_category, r.bot, r.repo, r.worktree, r.head_after, r.pr], ['claude-tool', 'board_dev', 'dr eggbot', 'aribennett1/agent-board', '/workspace/ab-wt-x', HEAD, null]);
});

test('a tooling run woken on Engineer closes as tooling_off_engineer', () => {
  const db = open(':memory:');
  const key = run('tool-eng', { command: 'claude-tool', repo: 'aribennett1/agent-board', pr: null }, { head_after: HEAD });
  assert.equal(claudeItemDone(db, target(key), runs, { isMerged: () => false }), 'tooling_off_engineer');
  assert.equal(claudeItemDone(db, target(key, 'engineer'), runs, { isMerged: () => false }), 'tooling_off_engineer', 'bot match is case-insensitive');
});

test('a run naming another bot closes as wrong_bot', () => {
  const db = open(':memory:');
  const key = run('tool-wrong', { command: 'claude-tool', bot: 'dr eggbot', repo: 'aribennett1/agent-board' }, { head_after: HEAD });
  assert.equal(claudeItemDone(db, target(key, 'Engineer'), runs), 'wrong_bot');
  assert.equal(claudeItemDone(db, target(key, 'QA'), runs), 'wrong_bot');
  const own = run('tool-own', { command: 'claude-tool', bot: 'Dr Eggbot', repo: 'aribennett1/agent-board' }, { head_after: HEAD });
  assert.equal(claudeItemDone(db, target(own, 'dr eggbot'), runs, { isMerged: () => false }), null, 'the named bot, case-insensitive, is not wrong_bot');
});

test('a tooling run on its own bot closes as merged once head_after is in the live repo HEAD; not merged or a git error leaves it open', () => {
  const db = open(':memory:');
  const ab = run('tool-merged-ab', { command: 'claude-tool', bot: 'dr eggbot', repo: 'aribennett1/agent-board' }, { head_after: HEAD });
  const es = run('tool-merged-es', { work_category: 'board_dev', bot: 'dr eggbot', repo: 'aribennett1/eric-skills' }, { head_after: HEAD });
  const calls: [string, string][] = [];
  const isMerged = (p: string, s: string) => (calls.push([p, s]), true);
  assert.equal(claudeItemDone(db, target(ab, 'dr eggbot'), runs, { isMerged }), 'merged');
  assert.equal(claudeItemDone(db, target(es, 'dr eggbot'), runs, { isMerged }), 'merged');
  assert.deepEqual(calls, [['/workspace/agent-board', HEAD], ['/workspace/eric-skills', HEAD]]);
  assert.equal(claudeItemDone(db, target(ab, 'dr eggbot'), runs, { isMerged: () => false }), null);
  assert.equal(claudeItemDone(db, target(ab, 'dr eggbot'), runs, { isMerged: () => { throw new Error('git broke'); } }), null, 'fails open');
  const noHead = run('tool-nohead', { command: 'claude-tool', bot: 'dr eggbot', repo: 'aribennett1/agent-board' });
  assert.equal(claudeItemDone(db, target(noHead, 'dr eggbot'), runs, { isMerged }), null, 'no head_after: nothing to check');
});

test('rows-backend runs keep the pushed / handoff behavior', () => {
  const db = open(':memory:');
  const key = run('rb-run', { bot: 'Engineer', command: 'claude-launch', repo: 'ROWSHR/rows-backend' }, { head_after: HEAD, pr: '2104' });
  const t = target(key, 'Engineer', 'rows-backend#2104');
  assert.equal(claudeItemDone(db, t, runs, { isMerged: () => true }), null, 'not a tooling run: the merged check never applies');
  db.prepare("INSERT INTO handoff_notes (item, bot, note, head_sha, at) VALUES ('rows-backend#2104', 'Engineer', 'Handed off.', NULL, ?)").run(iso(T0 + 2 * 60_000));
  assert.equal(claudeItemDone(db, t, runs), 'handoff');
  db.prepare("INSERT INTO ticket_events (ticket, kind, at, detail, source_key) VALUES ('ROWS-1', 'pr.commit', ?, ?, 'k1')").run(iso(T0 + 30_000), JSON.stringify({ pr: 'rows-backend#2104', sha: 'abc1234' }));
  assert.equal(claudeItemDone(db, t, runs), 'pushed');
});
