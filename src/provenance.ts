// Configuration provenance (docs/telemetry.md "Provenance"): which code, skills, hooks, lessons, bot instructions and
// runtimes were active, as content hashes with first/last seen times. Local files only (no git or network subprocess, no
// AI); a row is inserted only when a value changes, so history stays small and past runs can be joined to the config that
// was active at the time (first_seen_at <= t <= last_seen_at). Hashes and versions only: never file contents.
import type { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { gitInfo, hashOf, SCHEMA_VERSION } from './telemetry.ts';

export type ProvenanceRoots = {
  /** Checkouts whose HEAD sha is recorded (name -> path). */
  repos: Record<string, string>;
  /** Directories whose files are hashed one row per file (kind -> dir), e.g. skills, hooks, lessons. */
  trees: Record<string, string>;
  /** Bot profile directory (one subdir per bot with profile.json); the instructions text is hashed, never stored. */
  agentsDir: string | null;
};

export const DEFAULT_ROOTS = (): ProvenanceRoots => ({
  repos: { 'agent-board-live': '/workspace/agent-board-live', 'agent-board': '/workspace/agent-board', 'eric-skills': '/workspace/eric-skills' },
  trees: {
    skill: '/home/box/agent-data/workflows',
    hook: '/workspace/eric-skills/hooks',
    lesson: '/workspace/eric-skills/lessons',
    ops: '/workspace/eric-skills/ops',
  },
  agentsDir: '/home/box/agent-data/agents',
});

const SKIP_DIR = /^(node_modules|__pycache__|\.git|test|fixtures|backups)$/;
const MAX_FILES = 2000;

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[] = [];
    try { names = readdirSync(d); } catch { return; }
    for (const n of names.sort()) {
      if (out.length >= MAX_FILES) return;
      const p = join(d, n);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (!SKIP_DIR.test(n)) walk(p); } else if (st.isFile() && st.size < 2_000_000 && !/\.(pyc|db|db-wal|db-shm|log|gz)$/.test(n)) out.push(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** The current values: [kind, name, value, value_sha]. value is a short safe string (sha, version), never content. */
export function currentProvenance(roots: ProvenanceRoots = DEFAULT_ROOTS()): [string, string, string | null, string][] {
  const rows: [string, string, string | null, string][] = [];
  for (const [name, path] of Object.entries(roots.repos)) {
    const g = existsSync(path) ? gitInfo(path) : null;
    if (g?.sha) rows.push(['repo_head', name, `${g.branch ?? '(detached)'}@${g.sha.slice(0, 12)}`, g.sha]);
  }
  for (const [kind, dir] of Object.entries(roots.trees)) {
    const all: string[] = [];
    for (const f of files(dir)) {
      let sha: string;
      try { sha = hashOf(readFileSync(f)); } catch { continue; }
      const rel = relative(dir, f);
      rows.push([kind, rel, null, sha]);
      all.push(`${rel}\0${sha}`);
    }
    if (all.length) rows.push([`${kind}_tree`, dir, `${all.length} files`, hashOf(all.join('\n'))]);
  }
  if (roots.agentsDir && existsSync(roots.agentsDir)) {
    for (const id of readdirSync(roots.agentsDir).sort()) {
      try {
        const p = JSON.parse(readFileSync(join(roots.agentsDir, id, 'profile.json'), 'utf8'));
        const name = typeof p.name === 'string' ? p.name : id;
        rows.push(['bot_instructions', name, `${String(p.description ?? '').length} chars`, hashOf(String(p.description ?? ''))]);
        if (typeof p.harness === 'string') rows.push(['bot_harness', name, p.harness.slice(0, 40), hashOf(p.harness)]);
      } catch { /* not a bot dir */ }
    }
  }
  rows.push(['runtime', 'node', process.version, hashOf(process.version)]);
  rows.push(['runtime', 'telemetry_schema', String(SCHEMA_VERSION), hashOf(String(SCHEMA_VERSION))]);
  return rows;
}

/**
 * Record the current values: unchanged ones only move last_seen_at; a changed one gets a new row (history kept); a value
 * that disappeared keeps its last_seen_at (so it reads as "active until"). Returns counts.
 */
export function recordProvenance(db: DatabaseSync, opts: { roots?: ProvenanceRoots; now?: string } = {}): { seen: number; changed: number } {
  const now = opts.now ?? new Date().toISOString();
  const rows = currentProvenance(opts.roots);
  let changed = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const latest = db.prepare('SELECT id, value_sha FROM config_provenance WHERE kind = ? AND name = ? ORDER BY last_seen_at DESC, id DESC LIMIT 1');
    const touch = db.prepare('UPDATE config_provenance SET last_seen_at = ? WHERE id = ?');
    const ins = db.prepare('INSERT INTO config_provenance (kind, name, value, value_sha, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const [kind, name, value, sha] of rows) {
      const cur = latest.get(kind, name) as { id: number; value_sha: string } | undefined;
      if (cur && cur.value_sha === sha) touch.run(now, cur.id);
      else { ins.run(kind, name, value, sha, now, now); changed++; }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { seen: rows.length, changed };
}

// Per-invocation config (Eric, Dec 10 2026: record each run's instruction and skill versions as content hashes; text copies may stay on the box only,
// under /workspace/agent-board-data, outside every git repo and backup, secrets scrubbed). The first ab call of a bot turn records these
// (src/telemetry-turns.ts), so every turn joins to the exact instructions and skills it ran with, not the hourly provenance pass.
export const SNAPSHOT_DIR = '/workspace/agent-board-data/config-snapshots';
export const SECRET_SCAN = '/workspace/eric-skills/ops/secret-scan.js';
export type InvocationConfig = { instructions_sha: string | null; skill_tree_sha: string | null; lesson_tree_sha: string | null; skill_files: number; snapshots: 'written' | 'present' | 'off' | 'no_scrubber' };

type Pattern = { name: string; re: RegExp };
let patterns: Pattern[] | null | undefined;
/** The backup's own secret patterns (ops/secret-scan.js), loaded once. Null when that file cannot load: then no text copy is written (fail closed). */
function secretPatterns(path: string): Pattern[] | null {
  if (patterns !== undefined) return patterns;
  try { patterns = (createRequire(import.meta.url)(path).TOKEN_PATTERNS as Pattern[]) ?? null; } catch { patterns = null; }
  return patterns;
}
export const _resetSecretPatterns = (): void => { patterns = undefined; };

export function scrubText(text: string, pats: Pattern[]): string {
  let out = text;
  for (const p of pats) out = out.replace(new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : `${p.re.flags}g`), `[redacted:${p.name}]`);
  return out;
}

/** Hashes of the bot's instructions and of the skill and lesson trees; with a snapshot dir, scrubbed text copies keyed by the original sha (written once). */
export function invocationConfig(bot: string, opts: { roots?: ProvenanceRoots; snapshotDir?: string | null; scanPath?: string } = {}): InvocationConfig {
  const roots = opts.roots ?? DEFAULT_ROOTS();
  const dir = opts.snapshotDir === undefined ? SNAPSHOT_DIR : opts.snapshotDir;
  const texts: [string, string][] = [];
  let instructions: string | null = null;
  if (roots.agentsDir && existsSync(roots.agentsDir)) {
    for (const id of readdirSync(roots.agentsDir)) {
      try {
        const p = JSON.parse(readFileSync(join(roots.agentsDir, id, 'profile.json'), 'utf8'));
        if (String(p.name ?? '').toLowerCase() !== bot.toLowerCase()) continue;
        const t = String(p.description ?? '');
        instructions = hashOf(t);
        texts.push([instructions, t]);
        break;
      } catch { /* not a bot dir */ }
    }
  }
  const tree = (d: string | undefined, keep: boolean) => {
    if (!d) return { sha: null as string | null, n: 0 };
    const all: string[] = [];
    for (const f of files(d)) {
      let buf: Buffer;
      try { buf = readFileSync(f); } catch { continue; }
      const sha = hashOf(buf);
      all.push(`${relative(d, f)}\0${sha}`);
      if (keep) texts.push([sha, buf.toString('utf8')]);
    }
    if (!all.length) return { sha: null, n: 0 };
    const sha = hashOf(all.join('\n'));
    if (keep) texts.push([`${sha}.manifest`, all.join('\n').replace(/\0/g, ' ')]);
    return { sha, n: all.length };
  };
  // Skills are not in git, so their text is copied; lessons are (eric-skills), so the tree hash is enough to find them.
  const skills = tree(roots.trees.skill, true);
  const lessons = tree(roots.trees.lesson, false);
  let snapshots: InvocationConfig['snapshots'] = 'off';
  if (dir) {
    const pats = secretPatterns(opts.scanPath ?? SECRET_SCAN);
    if (!pats) snapshots = 'no_scrubber';
    else {
      snapshots = 'present';
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        for (const [name, text] of texts) {
          const f = join(dir, name.endsWith('.manifest') ? name : `${name}.txt`);
          if (existsSync(f)) continue;
          writeFileSync(f, scrubText(text, pats), { mode: 0o600 });
          chmodSync(f, 0o600);
          snapshots = 'written';
        }
      } catch { /* a copy is a convenience; the hashes are the record */ }
    }
  }
  return { instructions_sha: instructions, skill_tree_sha: skills.sha, lesson_tree_sha: lessons.sha, skill_files: skills.n, snapshots };
}
