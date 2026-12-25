// Runs every JSDoc @example (and Python >>> doctest) in this repo through the shared eric-skills docblock checker, the same runner
// the pre-commit hook uses (/workspace/eric-skills/ops/docblock/docblock.py examples). It works on a temp copy of the tree, so the
// generated *.example.test.* files never land here. DOCBLOCK_DIR overrides where the checker lives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = join(import.meta.dirname, '..');
const DOCBLOCK = join(process.env.DOCBLOCK_DIR ?? '/workspace/eric-skills/ops/docblock', 'docblock.py');
const CODE = /\.(ts|mts|cts|js|mjs|cjs|py)$/;

function runExamples(files: string[]) {
  assert.ok(existsSync(DOCBLOCK), `the docblock checker is missing: ${DOCBLOCK} (set DOCBLOCK_DIR)`);
  const r = spawnSync('python3', [DOCBLOCK, 'examples', ...files], { cwd: ROOT, encoding: 'utf8', timeout: 600_000 });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  // The checker fails open (a crash or a missing gen-jet only warns); a test must not.
  assert.doesNotMatch(out, /checker crashed|WARNING/, out);
  return { status: r.status, out };
}

test('the example pipeline runs a known @example (fixture)', () => {
  const { status, out } = runExamples(['test/fixtures/docblock-example.ts']);
  assert.equal(status, 0, out);
  assert.match(out, /docblock examples: 1 file\(s\) ran, 0 failed/);
  assert.ok(!existsSync(join(ROOT, 'test/fixtures/docblock-example.example.test.ts')), 'generated test file left in the tree');
});

test('every @example / doctest in the repo passes', () => {
  const ls = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(ls.status, 0, ls.stderr);
  // Extensionless scripts under bin/ and scripts/ too: the checker decides their language by shebang.
  const files = ls.stdout.split('\0').filter((f) => (CODE.test(f) || /^(bin|scripts)\/[^./]+$/.test(f))
    && !f.startsWith('test/') && existsSync(join(ROOT, f)));
  assert.ok(files.length > 0);
  const { status, out } = runExamples(files);
  assert.equal(status, 0, out);
  assert.match(out, /docblock examples: \d+ file\(s\) ran, 0 failed/);
});
