// Cost-audit tooling (scripts/cost-audit, from the Dec 29 2026 audit): the one-command measurement and the before/after comparison run on a
// synthetic telemetry store and give the numbers the rows imply; the shared library's doctests pass. Synthetic data only, timestamps before 2024.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { openCollectorDb } from '../src/usage-collector.ts';
import { computeTurnCosts } from '../src/turn-costs.ts';
import { computeTurnAttribution } from '../src/turn-attribution.ts';

const DIR = join(import.meta.dirname, '..', 'scripts', 'cost-audit');
const hasPython = spawnSync('python3', ['-c', 'import sqlite3'], { encoding: 'utf8' }).status === 0;
const T0 = Date.parse('2023-06-01T12:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const SINCE = at(-60), UNTIL = at(600);

function store(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'cost-audit-')), 'telemetry.db');
  const db = openCollectorDb(path);
  let n = 0;
  const step = (conv: string, min: number, cents: number, prompt: number) => db.prepare(`INSERT INTO provider_usage_events (dedup_key, match_key, occurred_at, conversation_id,
    usage_type, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, charged_cents, raw_json, raw_sha, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, 'on-demand', 0, 100, ?, 0, ?, '{}', 's', ?, ?)`).run(`<s-${++n}>`, `<m-${n}>`, at(min), conv, prompt, cents, at(min), at(min));
  const call = (bot: string, sess: string, inv: string, min: number, kind: string, extra: { meta?: object; parent?: string; bytes?: number } = {}) =>
    db.prepare(`INSERT INTO events (event_uid, occurred_at, source, kind, outcome, bot, session_id, invocation_id, parent_invocation_id, meta, metrics)
      VALUES (?, ?, 'ab_cli', ?, 'ok', ?, ?, ?, ?, ?, ?)`).run(`<e-${++n}>`, at(min), kind, bot, sess, inv, extra.parent ?? null, JSON.stringify(extra.meta ?? {}), JSON.stringify({ returned_bytes: extra.bytes ?? 0 }));
  const turn = (bot: string, sess: string, inv: string, a: number, b: number) => db.prepare(`INSERT INTO bot_turns (bot, session_id, invocation_id, started_at, last_seen_at, calls,
    start_hash, end_hash, start_cards_hash, start_heads_hash, start_ci_hash, end_cards_hash, end_heads_hash, end_ci_hash, changed_since_prev_turn)
    VALUES (?, ?, ?, ?, ?, 1, 'h', 'h', 'h', 'h', 'h', 'h', 'h', 'h', 0)`).run(bot, sess, inv, at(a), at(b));
  // Engineer main turn (prompts 320K then 120K: one step over 300K, one compaction drop), a confirmed subagent that commits, and a
  // subagent that looks up help twice (the second is "after the first in its conversation") with no artifact.
  turn('Engineer', '<eng-main>', '<inv-m>', 0, 2);
  call('Engineer', '<eng-main>', '<inv-m>', 0.5, 'ab.brief', { meta: { args_shape: ['<item>', '--bot', 'Engineer'] } });
  step('<eng-main>', 0.4, 20, 320_000); step('<eng-main>', 1.5, 10, 120_000);
  turn('Engineer', 'sand-subagent-a', '<inv-a>', 1, 20);
  call('Engineer', 'sand-subagent-a', '<inv-a>', 1.1, 'ab.context', { parent: '<inv-m>', meta: { args_shape: ['--pr', 'rows-backend#12'] } });
  step('sand-subagent-a', 1.0, 3, 30_000); step('sand-subagent-a', 10, 5, 50_000);
  db.prepare(`INSERT INTO events (event_uid, occurred_at, source, kind, bot, invocation_id, metrics) VALUES ('<commit>', ?, 'flow', 'lifecycle.changes_committed', 'Engineer', '<inv-a>', '{"commits":2}')`).run(at(15));
  turn('Engineer', 'sand-subagent-b', '<inv-b>', 3, 6);
  step('sand-subagent-b', 2.9, 2, 20_000); step('sand-subagent-b', 4.0, 2, 24_000); step('sand-subagent-b', 5.9, 2, 26_000);
  call('Engineer', 'sand-subagent-b', '<inv-b>', 3, 'ab.help', { bytes: 4000 });
  call('Engineer', 'sand-subagent-b', '<inv-b>', 4.1, 'ab.help', { bytes: 4000, meta: { args_shape: ['<text:5>'] } });
  step('<no-bot-conv>', 30, 7, 10_000); // a conversation that never ran ab: unattributed
  const names = new Map([['<eng-main>', 'Engineer']]);
  computeTurnCosts(db, { since: SINCE, until: UNTIL, agentNames: names });
  computeTurnAttribution(db, { since: SINCE, until: UNTIL, owners: names });
  db.close();
  return path;
}
const py = (args: string[], db: string) => spawnSync('python3', ['-I', join(DIR, 'cost_metrics.py'), ...args], { encoding: 'utf8', env: { ...process.env, TELEMETRY_DB: db, AB_AGENTS_DIR: '/nonexistent' } });

test('cost_metrics measure: provider, context, parentage, discovery, work and unattributed numbers from a synthetic store', { skip: !hasPython && 'python3 not installed' }, () => {
  const db = store();
  const out = join(mkdtempSync(join(tmpdir(), 'cost-audit-out-')), 'm.json');
  const r = py(['measure', '--since', SINCE, '--until', UNTIL, '--label', 'fixture', '--json', out], db);
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(m.label, 'fixture');
  assert.equal(m.provider.usd, 0.51);
  assert.equal(m.provider.steps, 8);
  assert.deepEqual([m.context.main_steps, m.context.main_steps_over_300k, m.context.main_usd_over_300k, m.context.main_compaction_drops, m.context.main_prompt_max], [2, 1, 0.2, 1, 320000]);
  assert.equal(m.parentage.confirmed.turns, 1, 'the subagent that named its parent');
  assert.equal(m.parentage.correlated.turns, 1);
  assert.deepEqual([m.discovery.calls, m.discovery.after_first_in_conversation, m.discovery.subagent_conversations], [2, 1, 2]);
  assert.equal(m.turns.by_outcome.administrative.turns, 1, 'the main turn delegated (rules v3), not a no-op');
  assert.deepEqual([m.work.commits, m.work.completed_items, m.work.usd_per_completed_item], [2, 1, 0.51]);
  assert.equal(m.unattributed.no_ab_conversation.usd, 0.07);
  // compare against itself: no change anywhere, and the scaled column equals the raw value at the same workload
  const c = py(['compare', out, out], db);
  assert.equal(c.status, 0, c.stderr);
  const usd = c.stdout.split('\n').find((l) => l.startsWith('provider.usd\t'))!.split('\t');
  assert.deepEqual(usd, ['provider.usd', '0.51', '0.51', '0.0', '0.51']);
  // after window with half the cost and the same work: -50% raw and at baseline workload
  const half = { ...m, provider: { ...m.provider, usd: 0.255 } };
  const halfPath = out.replace('m.json', 'h.json');
  writeFileSync(halfPath, JSON.stringify(half));
  assert.match(py(['compare', out, halfPath], db).stdout, /^provider\.usd\t0\.51\t0\.255\t-50\.0\t0\.26$/m);
});

test('cost-audit library and measurement doctests pass', { skip: !hasPython && 'python3 not installed' }, () => {
  const r = spawnSync('python3', ['-I', '-m', 'doctest', 'costlib.py', 'cost_metrics.py'], { cwd: DIR, encoding: 'utf8', env: { ...process.env, AB_AGENTS_DIR: '/nonexistent' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
