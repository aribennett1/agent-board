import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Written next to the Vite output so a restart can refuse a stale or unstamped UI. */
export const STAMP_NAME = 'build-stamp.json';

export type UiStamp = { sourceHash: string; head: string | null; builtAt: string };

const walk = (dir: string, acc: string[] = []): string[] => {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
};

/** SHA-256 of the UI source Vite builds (ui/src, ui/index.html, vite config). Stable until those files change. */
export function uiSourceHash(uiRoot: string): string {
  const h = createHash('sha256');
  const files = [
    ...walk(join(uiRoot, 'src')),
    ...['index.html', 'vite.config.ts', 'vite.config.js', 'vite.config.mjs'].map((n) => join(uiRoot, n)).filter(existsSync),
  ].sort();
  for (const file of files) {
    h.update(relative(uiRoot, file).replaceAll('\\', '/'));
    h.update('\0');
    h.update(readFileSync(file));
    h.update('\0');
  }
  return h.digest('hex');
}

/**
 * Writes the UI build stamp (STAMP_NAME in distDir): the UI source hash, the repo's git HEAD (null when git fails) and the build time.
 * Returns the stamp. assertUiBuildFresh compares it later.
 *
 * @no-example runs git and writes a file into distDir
 */
export function writeUiStamp(distDir: string, uiRoot: string, repoRoot: string, now = () => new Date()): UiStamp {
  let head: string | null = null;
  try {
    head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    head = null;
  }
  const stamp: UiStamp = { sourceHash: uiSourceHash(uiRoot), head, builtAt: now().toISOString() };
  writeFileSync(join(distDir, STAMP_NAME), `${JSON.stringify(stamp)}\n`);
  return stamp;
}

export function readUiStamp(distDir: string): UiStamp | null {
  const file = join(distDir, STAMP_NAME);
  if (!existsSync(file)) return null;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as Partial<UiStamp>;
    if (typeof j.sourceHash !== 'string' || !j.sourceHash) return null;
    return { sourceHash: j.sourceHash, head: typeof j.head === 'string' ? j.head : null, builtAt: typeof j.builtAt === 'string' ? j.builtAt : '' };
  } catch {
    return null;
  }
}

export type UiBuildCheck = { ok: true; stamp: UiStamp } | { ok: false; reason: string };

/** The running UI must have been built from this checkout's current ui source. */
export function assertUiBuildFresh(opts: { distDir: string; uiRoot: string }): UiBuildCheck {
  const stamp = readUiStamp(opts.distDir);
  if (!stamp) return { ok: false, reason: 'UI build stamp missing; run: cd ui && npm run build' };
  const want = uiSourceHash(opts.uiRoot);
  if (stamp.sourceHash !== want) return { ok: false, reason: 'UI build is stale (source changed since the last build); run: cd ui && npm run build' };
  return { ok: true, stamp };
}
