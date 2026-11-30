import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// ui/src modules loaded by src/ui-modules.ts must not (transitively) import React or .tsx at runtime:
// CI has no ui/node_modules, so the failure is hidden on dev boxes where it exists.
const UI_SRC = resolve('ui/src');
const roots = ['topics', 'visibility', 'triage', 'delivery', 'messages', 'others', 'boardDelta', 'reviewFindings'];

const specifiers = (src: string): string[] => {
  const out: string[] = [];
  for (const m of src.matchAll(/^\s*(?:import|export)\b(?!\s+type\b)[^;'"]*?(?:from\s*)?['"]([^'"]+)['"]/gm)) out.push(m[1]);
  for (const m of src.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]);
  return out;
};

test('ui modules used by the server are free of react and .tsx runtime imports', () => {
  const seen = new Set<string>();
  const bad: string[] = [];
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of specifiers(readFileSync(file, 'utf8'))) {
      if (/^react(-dom)?(\/|$)/.test(spec) || /\.tsx$/.test(spec)) bad.push(`${file}: ${spec}`);
      if (!spec.startsWith('.')) continue;
      const base = resolve(dirname(file), spec);
      const target = [base, `${base}.ts`, `${base}.tsx`].find((p) => /\.[tj]sx?$/.test(p) && existsSync(p));
      if (!target) continue;
      if (target.endsWith('.tsx')) bad.push(`${file}: ${spec} (resolves to .tsx)`);
      else visit(target);
    }
  };
  for (const r of roots) visit(`${UI_SRC}/${r}.ts`);
  assert.ok(seen.size >= roots.length);
  assert.deepEqual(bad, []);
});
