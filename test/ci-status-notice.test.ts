import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { ciStatusOnly } from '../src/ci-status-notice.ts';

// ab say / notify refuse a CI-status notice that names no failing check; a real failure notice posts. Temp DB, synthetic text.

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
const rows = (db: string) => { const d = open(db); try { return d.prepare('SELECT bot, text FROM ui_notifications').all() as { bot: string; text: string }[]; } finally { d.close(); } };

test('say and notify refuse the CI-status notice with a structured terminal error and write nothing; --check refuses the same way', () => {
  const db = fresh();
  const text = 'CI is only queued on the pull request, not failed. Waiting for a runner to pick it up.';
  for (const cmd of ['say', 'notify']) {
    const r = say(db, text, cmd);
    assert.equal(r.code, 2);
    assert.equal(r.out.ok, false);
    assert.equal(r.out.error.code, 'ci_status_notice');
    assert.equal(r.out.error.class, 'terminal');
    assert.equal(r.out.error.retry, 'none');
    assert.equal(r.out.error.field, 'text');
    assert.match(r.out.error.hint, /Nothing to tell Eric: keep waiting/);
    assert.match(r.stderr, /Nobody was woken or pinged/);
  }
  assert.equal(say(db, text, 'say', ['--check']).code, 1);
  assert.deepEqual(rows(db), []);
});

test('the refusal is never a strike: repeating it wakes nobody, and a real failure notice still posts afterwards', () => {
  const db = fresh();
  for (let i = 0; i < 3; i++) { const r = say(db, 'The checks are still pending, none failed.'); assert.equal(r.code, 2); assert.equal(r.out.error.code, 'ci_status_notice'); assert.doesNotMatch(r.stderr, /card_blocked|woken to fix/); }
  const ok = say(db, 'The Tests check failed on the pull request at the latest commit, and the lint check is still pending.');
  assert.equal(ok.code, 0);
  assert.equal(rows(db).length, 1);
  assert.equal(rows(db).some((x) => /refused by the linter/.test(x.text)), false);
});
