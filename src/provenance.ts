// Configuration provenance (docs/telemetry.md "Provenance"): which code, skills, hooks, lessons, bot instructions and
// runtimes were active, as content hashes with first/last seen times. Local files only (no git or network subprocess, no
// AI); a row is inserted only when a value changes, so history stays small and past runs can be joined to the config that
// was active at the time (first_seen_at <= t <= last_seen_at). Hashes and versions only: never file contents.
import type { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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
