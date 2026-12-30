#!/usr/bin/env node
// Snapshot the live telemetry DB (read-only source, SQLite online backup) to a scratch file, then rerun the board's own deterministic
// recompute (computeTurnCosts -> computeTurnAttribution -> reconcileBilling) from THIS checkout's src/ on the COPY only. The live DB is
// never written. Use it to measure a window whose hourly turn tables are stale, or to see how the current attribution rules (for example
// rules v3's confirmed parentage and delegation outcome) classify past turns.
//
// Usage: node scripts/cost-audit/snapshot_recompute.mjs <sinceISO> [untilISO] [--reuse]
// Env: TELEMETRY_DB (source, default /workspace/agent-board-data/telemetry.db), COST_AUDIT_SCRATCH (default scripts/cost-audit/.scratch),
// --reuse (or REUSE_SNAPSHOT=1) recomputes an existing snapshot instead of copying again. Then the Python scripts read the copy (costlib.connect).
// Flags of other commands: --snap
import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const reuse = process.argv.includes('--reuse') || !!process.env.REUSE_SNAPSHOT;
const [since, untilArg] = process.argv.slice(2).filter((a) => a !== '--reuse');
if (!since) { console.error('usage: snapshot_recompute.mjs <sinceISO> [untilISO]'); process.exit(2); }
const live = resolve(process.env.TELEMETRY_DB || '/workspace/agent-board-data/telemetry.db');
const scratch = resolve(process.env.COST_AUDIT_SCRATCH || join(here, '.scratch'));
const snap = join(scratch, 'telemetry-snap.db');
if (snap === live) throw new Error('refusing to write the live DB');
mkdirSync(scratch, { recursive: true });
if (!reuse || !existsSync(snap)) {
  if (existsSync(snap)) rmSync(snap);
  const src = new DatabaseSync(live, { readOnly: true, timeout: 5000 });
  await backup(src, snap);
  src.close();
}
const db = new DatabaseSync(snap);
const src = join(here, '..', '..', 'src');
const { computeTurnCosts } = await import(join(src, 'turn-costs.ts'));
const { computeTurnAttribution } = await import(join(src, 'turn-attribution.ts'));
const { reconcileBilling } = await import(join(src, 'billing-reconcile.ts'));
const { defaultAgentNames } = await import(join(src, 'usage-collector.ts'));
const until = untilArg ?? new Date().toISOString();
// Agent names come from the runtime profiles when readable; otherwise from the main sessions the live collector already classified.
let names = defaultAgentNames();
if (!names.size) names = new Map(db.prepare("SELECT session_id, bot FROM turn_attribution WHERE session_kind = 'main' AND session_id IS NOT NULL GROUP BY session_id").all().map((r) => [r.session_id, r.bot]));
const tc = computeTurnCosts(db, { since, until, agentNames: names });
const ta = computeTurnAttribution(db, { since, until, owners: names });
const br = reconcileBilling(db);
console.log(JSON.stringify({ snapshot: snap, since, until, agent_names: names.size, turn_costs: tc, turn_attribution: ta, billing: br }, null, 1));
db.close();
