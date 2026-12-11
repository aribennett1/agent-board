import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { ciStatusOnly } from '../src/ci-status-notice.ts';

// ciStatusOnly classifies CI-progress text; ab say / notify log it to the activity log (category ci), never a notification (spec sec. 4). Temp DB, synthetic text.

test('queued, pending, "not failed" and waiting-for-a-runner texts with no failing check are caught', () => {
  for (const t of [
    'CI is only queued on the pull request, not failed.',
    'The checks are still pending; nothing has failed yet.',
    'GitHub is waiting for a runner, so the workflow has not started.',
    'CI jobs are queued behind a runner backlog.',
    'No checks failed, they are just pending.',
  ]) assert.equal(ciStatusOnly(t), true, t);
});

test('a notice that names a failing check, or has nothing to do with CI, is not caught', () => {
  for (const t of [
    'The Tests check failed on the pull request; the other checks are still pending.',
    'CI is red: lint failed, tests are queued.',
    'The workflow timed out after queueing for an hour.',
    'The build is pending Eric review of the plan.',
    'Merged the time-zone fix and updated the notes.',
  ]) assert.equal(ciStatusOnly(t), false, t);
});

const fresh = () => { const p = join(mkdtempSync(join(tmpdir(), 'ab-ci-')), 'board.db'); open(p).close(); return p; };
const say = (db: string, text: string, cmd = 'say', extra: string[] = []) => {
  try { return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', cmd, '--bot', 'Engineer', '--text', text, ...extra], { env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' })), stderr: '' }; }
  catch (err: any) { let out: any = null; try { out = JSON.parse(String(err.stdout ?? '')); } catch { /* not JSON */ } return { code: err.status as number, out, stderr: String(err.stderr ?? '') }; }
};
const rows = (db: string) => { const d = open(db); try { return d.prepare('SELECT bot, text FROM activity_log').all() as { bot: string; text: string }[]; } finally { d.close(); } };

test('a CI-status say or notify is never a notification: it is logged to the activity log (category ci), exit 0, and is never a strike', () => {
  const db = fresh();
  const text = 'CI is only queued on the pull request, not failed. Waiting for a runner to pick it up.';
  for (const cmd of ['say', 'notify', 'say']) {
    const r = say(db, text, cmd);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out.channel, 'activity');
    assert.equal(r.out.posted, null);
  }
  const d = open(db);
  try {
    assert.equal((d.prepare('SELECT count(*) AS n FROM ui_notifications').get() as { n: number }).n, 0);
    assert.deepEqual((d.prepare('SELECT DISTINCT category FROM activity_log').all() as { category: string }[]).map((r) => r.category), ['ci']);
  } finally { d.close(); }
  assert.equal(rows(db).some((x) => /refused by the linter/.test(x.text)), false);
});
