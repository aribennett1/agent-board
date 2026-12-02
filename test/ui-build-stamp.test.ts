import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertUiBuildFresh, uiSourceHash, writeUiStamp, readUiStamp } from '../src/ui-build-stamp.ts';

const tree = () => {
  const root = mkdtempSync(join(tmpdir(), 'ui-stamp-'));
  const ui = join(root, 'ui');
  const src = join(ui, 'src');
  const dist = join(ui, 'dist');
  mkdirSync(src, { recursive: true });
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(ui, 'index.html'), '<!doctype html><div id="root"></div>\n');
  writeFileSync(join(src, 'App.tsx'), 'export const App = () => null;\n');
  return { root, ui, dist };
};

test('writeUiStamp records the source hash; a matching tree is fresh and an edited file is stale', () => {
  const t = tree();
  const stamp = writeUiStamp(t.dist, t.ui, t.root);
  assert.equal(stamp.sourceHash, uiSourceHash(t.ui));
  assert.deepEqual(readUiStamp(t.dist)?.sourceHash, stamp.sourceHash);
  assert.deepEqual(assertUiBuildFresh({ distDir: t.dist, uiRoot: t.ui }), { ok: true, stamp: readUiStamp(t.dist) });
  writeFileSync(join(t.ui, 'src', 'App.tsx'), 'export const App = () => "nudge";\n');
  const stale = assertUiBuildFresh({ distDir: t.dist, uiRoot: t.ui });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.match(stale.reason, /stale/);
});

test('a missing or junk stamp is refused', () => {
  const t = tree();
  const missing = assertUiBuildFresh({ distDir: t.dist, uiRoot: t.ui });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.reason, /stamp missing/);
  writeFileSync(join(t.dist, 'build-stamp.json'), 'not-json\n');
  const junk = assertUiBuildFresh({ distDir: t.dist, uiRoot: t.ui });
  assert.equal(junk.ok, false);
  if (!junk.ok) assert.match(junk.reason, /stamp missing/);
  writeFileSync(join(t.dist, 'index.html'), readFileSync(join(t.ui, 'index.html')));
});
