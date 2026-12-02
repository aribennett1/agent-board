import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';
import { reconcilePosts } from '../src/post-reconcile.ts';
import { _resetTelemetryForTests, closeTelemetry, withTelemetryDb } from '../src/telemetry.ts';

// Synthetic fixtures only; no GitHub, no bot.
const NOW = new Date('2026-12-01T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const row = (id: string, extra: Record<string, any> = {}) => ({ id, severity: 'low', path: 'app/A.php', line: 5, context: 'Why.', body: 'Body.', status: 'pending', answered: { action: 'post', at: ago(10) }, ...extra });

test('lost-Post detector: logs unconfirmed Posts and swallowed answers once, changes nothing else', () => {
  const dir = mkdtempSync(join(tmpdir(), 'post-reconcile-'));
  const telPath = join(dir, 'telemetry.db');
  const saved = process.env.TELEMETRY_DB;
  process.env.TELEMETRY_DB = telPath;
  _resetTelemetryForTests();
  try {
    const db = open(join(dir, 'board.db'));
    const comments = [
      row('c1'), // candidate
      row('c2', { status: 'posted' }), row('c3', { status: 'skipped' }),
      row('c4', { auto_post: { state: 'failed', at: ago(9), attempt: 1, for: ago(10) } }),
      row('c5'), // has an attempted row at answered.at
      row('c6', { answered: { action: 'post', at: ago(2) } }), // too young
    ];
    const board = { updated_at: 'x', asks: [], decisions: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, reviews: [{ repo: 'rows-backend', pr: 2001, verdict: 'x', comments }] };
    const json = JSON.stringify(board);
    db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(json);
    withTelemetryDb((t) => t.prepare("INSERT INTO review_auto_posts (ts, repo, pr, row_id, card_id, outcome, latency_ms, bot_wake_avoided) VALUES (?, 'rows-backend', 2001, 'c5', NULL, 'attempted', 0, 0)").run(ago(10)));
    const cw = db.prepare('INSERT INTO client_writes (client_id, decision_id, event, final, closed, finding, created_at) VALUES (?, ?, ?, 0, ?, NULL, ?)');
    cw.run('cid-closed', 'card-9', 'review.answer', 1, ago(30));
    cw.run('cid-open', 'card-9', 'review.answer', 0, ago(30));
    cw.run('cid-other', 'card-9', 'item.message', 1, ago(30));

    reconcilePosts(db, NOW);
    reconcilePosts(db, new Date(NOW.getTime() + 60_000)); // second pass: same events, none added
    closeTelemetry();

    const t = new DatabaseSync(telPath);
    const ev = t.prepare("SELECT event_uid, kind, source, outcome, bot, repo, pr, meta FROM events WHERE kind LIKE 'review.%' ORDER BY kind").all() as any[];
    t.close();
    assert.equal(ev.length, 2);
    const [swallowed, lost] = [ev.find((e) => e.kind === 'review.answer_swallowed'), ev.find((e) => e.kind === 'review.post_unconfirmed')];
    assert.equal(lost.event_uid, `postlost:rows-backend#2001:c1:${ago(10)}`);
    assert.deepEqual([lost.source, lost.outcome, lost.bot, lost.repo, lost.pr], ['board_mutation', 'observed', 'QA', 'rows-backend', '2001']);
    assert.deepEqual(JSON.parse(lost.meta), { row_id: 'c1', card_id: 'qa-2001-drafts', answered_at: ago(10), age_s: 600, would_block: 1 });
    assert.equal(swallowed.event_uid, 'swallowed:cid-closed');
    assert.deepEqual(JSON.parse(swallowed.meta), { decision_id: 'card-9', created_at: ago(30) });
    assert.equal((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json, json, 'the board document is untouched');
  } finally {
    closeTelemetry();
    if (saved === undefined) delete process.env.TELEMETRY_DB; else process.env.TELEMETRY_DB = saved;
    _resetTelemetryForTests();
  }
});
