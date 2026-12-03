// ab started from the old /workspace/agent-board tree runs the live checkout's bin (Dec 3 2026: a stale tree refused an
// Engineer slack-draft with a ticket_link rule already fixed on main). Any other tree runs its own code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const ab = path.join(root, 'bin', 'ab.mjs');

function fakeLive(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-live-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'ab.mjs'), 'process.stdout.write("LIVE " + process.argv.slice(2).join(" ")); process.exit(7);\n');
  return dir;
}

test('ab from the forwarded tree runs the live bin with the same args and exit code', () => {
  const live = fakeLive();
  const r = spawnSync(process.execPath, [ab, 'open', '--x', 'y z'], { encoding: 'utf8', env: { ...process.env, AB_FORWARD_FROM: root, AB_LIVE_DIR: live, AB_NO_FORWARD: '' } });
  assert.equal(r.stdout, 'LIVE open --x y z');
  assert.equal(r.status, 7);
});

test('ab from any other tree runs its own code', () => {
  const live = fakeLive();
  const r = spawnSync(process.execPath, [ab, 'nope-cmd'], { encoding: 'utf8', env: { ...process.env, AB_FORWARD_FROM: live, AB_LIVE_DIR: live, AB_NO_FORWARD: '' } });
  assert.doesNotMatch(r.stdout, /LIVE/);
  assert.equal(r.status, 2);
});

test('AB_NO_FORWARD=1 keeps ab in the tree it started from', () => {
  const live = fakeLive();
  const r = spawnSync(process.execPath, [ab, 'nope-cmd'], { encoding: 'utf8', env: { ...process.env, AB_FORWARD_FROM: root, AB_LIVE_DIR: live, AB_NO_FORWARD: '1' } });
  assert.doesNotMatch(r.stdout, /LIVE/);
});
