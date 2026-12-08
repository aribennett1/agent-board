// Claude Code usage on the box (docs/telemetry.md "Claude Code"): Claude Code writes one JSONL transcript per session under
// ~/.claude/projects. This reads those files incrementally (byte offset per file) and keeps metadata only: per assistant
// message the model, token counts, time, cwd-derived repo/PR/ticket and branch; per session the Claude-reported cost
// estimate (cost-state totalCostUSD) and line counts. Never message text, tool inputs or results. Deterministic, local,
// no network, no AI. This is how claude review / Claude build runs are seen, whichever script or bot started them.
import type { DatabaseSync } from 'node:sqlite';
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { attribute, gitInfo } from './telemetry.ts';

export const DEFAULT_CLAUDE_PROJECTS = () => join(homedir(), '.claude', 'projects');
const MAX_READ = 64 << 20;

type Json = Record<string, any>;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Repo / PR / ticket / category for a Claude Code cwd + branch, using the shared attribution (exact from git or args). */
function where(cwd: string | null, branch: string | null) {
  if (!cwd) return { repo: null, pr: null, ticket: null, category: null, attribution: null };
  const m = /\/(?:tmp\/)?(?:pr-|rows-backend-)(\d{3,})(?:[-/]|$)/.exec(cwd);
  const live = existsSync(cwd) ? gitInfo(cwd) : null;
  const a = attribute({ cwd: live ? cwd : undefined, branch, pr: m ? `rows-backend#${m[1]}` : null });
  // A PR number read from the checkout folder name is a naming convention (correlated); git facts or nothing decide otherwise.
  const attribution = live?.repo ? a.attribution : m ? 'correlated' : 'unknown';
  return { repo: a.repo, pr: a.pr, ticket: a.ticket, category: a.work_category, attribution };
}

/** Read new bytes of every changed transcript and upsert message and session rows. Returns counts. */
export function collectClaudeCode(db: DatabaseSync, opts: { dir?: string; now?: string } = {}): { files: number; messages: number; sessions: number } {
  const dir = opts.dir ?? DEFAULT_CLAUDE_PROJECTS();
  const now = opts.now ?? new Date().toISOString();
  if (!existsSync(dir)) return { files: 0, messages: 0, sessions: 0 };
  const state = db.prepare('SELECT size, offset FROM claude_code_files WHERE path = ?');
  const putState = db.prepare('INSERT INTO claude_code_files (path, size, offset, scanned_at) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET size = excluded.size, offset = excluded.offset, scanned_at = excluded.scanned_at');
  const insMsg = db.prepare(`INSERT OR IGNORE INTO claude_code_messages (session_id, message_id, request_id, occurred_at, model, input_tokens, output_tokens,
    cache_read_tokens, cache_write_tokens, is_sidechain, version, entrypoint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const upSess = db.prepare(`INSERT INTO claude_code_sessions (session_id, project_dir, cwd, branch, repo, pr, ticket, work_category, attribution, first_at, last_at, version, entrypoint, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET cwd = coalesce(excluded.cwd, cwd), branch = coalesce(excluded.branch, branch), repo = coalesce(excluded.repo, repo),
      pr = coalesce(excluded.pr, pr), ticket = coalesce(excluded.ticket, ticket), work_category = coalesce(excluded.work_category, work_category),
      attribution = coalesce(excluded.attribution, attribution), first_at = min(coalesce(first_at, excluded.first_at), coalesce(excluded.first_at, first_at)),
      last_at = max(coalesce(last_at, excluded.last_at), coalesce(excluded.last_at, last_at)), version = coalesce(excluded.version, version),
      entrypoint = coalesce(excluded.entrypoint, entrypoint), updated_at = excluded.updated_at`);
  const costSess = db.prepare(`UPDATE claude_code_sessions SET claude_cost_usd = ?, lines_added = ?, lines_removed = ?, api_duration_ms = ?, total_duration_ms = ?, models = ? WHERE session_id = ?`);
  let files = 0, messages = 0;
  const sessions = new Set<string>();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const proj of readdirSync(dir).sort()) {
      const pdir = join(dir, proj);
      let names: string[] = [];
      try { names = readdirSync(pdir).filter((n) => n.endsWith('.jsonl')); } catch { continue; }
      for (const n of names) {
        const path = join(pdir, n);
        let size = 0;
        try { size = statSync(path).size; } catch { continue; }
        const st = state.get(path) as { size: number; offset: number } | undefined;
        let offset = st && st.offset <= size ? st.offset : 0;
        if (offset === size) continue;
        const len = Math.min(size - offset, MAX_READ);
        const buf = Buffer.alloc(len);
        const fd = openSync(path, 'r');
        try { readSync(fd, buf, 0, len, offset); } finally { closeSync(fd); }
        const text = buf.toString('utf8');
        const lastNl = text.lastIndexOf('\n');
        if (lastNl < 0) continue; // a partial last line waits for the next pass
        files++;
        const s: Json = {};
        for (const line of text.slice(0, lastNl).split('\n')) {
          let j: Json;
          try { j = JSON.parse(line); } catch { continue; }
          const sid = typeof j.sessionId === 'string' ? j.sessionId : null;
          if (!sid) continue;
          const cur = (s[sid] ??= { cwd: null, branch: null, first: null, last: null, version: null, entry: null, cost: null });
          if (typeof j.cwd === 'string') cur.cwd = j.cwd;
          if (typeof j.gitBranch === 'string' && j.gitBranch) cur.branch = j.gitBranch;
          if (typeof j.version === 'string') cur.version = j.version;
          if (typeof j.entrypoint === 'string') cur.entry = j.entrypoint;
          if (typeof j.timestamp === 'string') { cur.first = !cur.first || j.timestamp < cur.first ? j.timestamp : cur.first; cur.last = !cur.last || j.timestamp > cur.last ? j.timestamp : cur.last; }
          if (j.type === 'assistant' && j.message && typeof j.message === 'object') {
            const u = j.message.usage ?? {};
            const r = insMsg.run(sid, String(j.message.id ?? j.uuid ?? ''), typeof j.requestId === 'string' ? j.requestId : null, typeof j.timestamp === 'string' ? j.timestamp : null,
              typeof j.message.model === 'string' ? j.message.model : null, num(u.input_tokens), num(u.output_tokens), num(u.cache_read_input_tokens), num(u.cache_creation_input_tokens),
              j.isSidechain ? 1 : 0, cur.version, cur.entry);
            if (r.changes) messages++;
          }
          if (j.type === 'cost-state') {
            cur.cost = { usd: num(j.totalCostUSD), add: num(j.totalLinesAdded), rem: num(j.totalLinesRemoved), api: num(j.totalAPIDuration), dur: num(j.totalDuration),
              models: j.modelUsage && typeof j.modelUsage === 'object' ? Object.keys(j.modelUsage).sort().join(',').slice(0, 300) : null };
          }
        }
        for (const [sid, cur] of Object.entries(s)) {
          const w = where(cur.cwd, cur.branch);
          upSess.run(sid, proj.slice(0, 200), cur.cwd ?? null, cur.branch ?? null, w.repo ?? null, w.pr ?? null, w.ticket ?? null, w.category ?? null, w.attribution ?? null, cur.first ?? null, cur.last ?? null, cur.version ?? null, cur.entry ?? null, now);
          if (cur.cost) costSess.run(cur.cost.usd, cur.cost.add, cur.cost.rem, cur.cost.api, cur.cost.dur, cur.cost.models, sid);
          sessions.add(sid);
        }
        putState.run(path, size, offset + Buffer.byteLength(text.slice(0, lastNl + 1)), now);
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { files, messages, sessions: sessions.size };
}
