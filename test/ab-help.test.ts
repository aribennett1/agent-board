import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { abEnv } from './helpers.ts';

const AB = join(import.meta.dirname, '..', 'bin', 'ab.mjs');

test('ab say --help prints the say usage and exits 0 instead of refusing', () => {
  const env = abEnv();
  const r = spawnSync('node', [AB, 'say', '--help'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ab say --bot/);
  assert.doesNotMatch(r.stderr, /NOT POSTED/);
});

test('ab help raise prints only the raise section', () => {
  const env = abEnv();
  const r = spawnSync('node', [AB, 'help', 'raise'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\s+ab raise/);
  assert.doesNotMatch(r.stdout, /ab say --bot/);
});
