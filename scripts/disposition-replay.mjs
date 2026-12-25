#!/usr/bin/env node
// Shadow replay of wake dispositions over a board.db snapshot and an hourly telemetry export (src/disposition-replay.ts; docs/disposition.md).
// Read-only: opens the snapshot with readOnly, reads NDJSON files, writes nothing but the --write report (or stdout). No network, no LLM.
//   npm run replay:disposition -- [flags]
//   --db <path>                 board.db snapshot (default .replay-data/board.db). Opened read-only; never the live board.
//   --hourly <dir>              hourly telemetry export directory of *.ndjson (default .replay-data/hourly)
//   --since <ISO>               first wake to replay (default 2026-12-24T00:00:00.000Z)
//   --until <ISO>               end of the range, exclusive (default 2026-12-26T00:00:00.000Z)
//   --baseline-since <ISO>      PRD baseline window start (default 2026-12-25T13:00:00.000Z, Dec 25 8 AM ET)
//   --baseline-until <ISO>      PRD baseline window end (default 2026-12-25T17:00:00.000Z, noon ET)
//   --export-through <YYYY-MM-DDTHH>  read only export files of that hour or earlier (the export as a reader saw it then)
//   --baseline-export-through <YYYY-MM-DDTHH>  add a baseline row read from export files through that hour only (late rows left out)
//   --write <path>            write the markdown report there instead of printing it
//   --explain <id,id,...>       print, per listed wake id, each item's prediction, CI edges at the as-of head and the turn's write events
//   --json                      print the per-family summary, candidates and cost estimate as JSON instead of markdown
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const val = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const dbPath = resolve(val('--db', '.replay-data/board.db'));
const hourly = resolve(val('--hourly', '.replay-data/hourly'));
const since = val('--since', '2026-12-24T00:00:00.000Z');
const until = val('--until', '2026-12-26T00:00:00.000Z');
const b0 = val('--baseline-since', '2026-12-25T13:00:00.000Z');
const b1 = val('--baseline-until', '2026-12-25T17:00:00.000Z');
const out = val('--write', null);
if (!existsSync(dbPath) || !existsSync(hourly)) { console.error(`disposition-replay: need --db (${dbPath}) and --hourly (${hourly})`); process.exit(2); }
if (/agent-board-data\/board\.db$/.test(dbPath)) { console.error('disposition-replay: refusing the live board DB; pass a snapshot copy'); process.exit(2); }

const m = await import('../src/disposition-replay.ts');
const db = new DatabaseSync(dbPath, { readOnly: true });
const board = m.readBoardHistory(db, since, until);
db.close();
const through = val('--export-through', null);
const tel = m.loadHourlyDir(hourly, through);
const result = m.runReplay(board, tel, { since, until });
const fam = m.summarize(result.rows);
if (args.includes('--explain')) {
  // Per wake: each item's prediction, the outbox target label / SHA, the CI edges at the as-of head up to the wake and just after it, and the
  // woken turn's write events (kind, outcome, source / reason codes). Ids, codes and times only.
  const ids = new Set(String(val('--explain', '')).split(',').map(Number).filter(Number.isInteger));
  for (const r of result.rows.filter((x) => ids.has(x.wakeId))) {
    const w = board.wakes.find((x) => Number(x.id) === r.wakeId);
    let tg = null; try { tg = (JSON.parse(w?.targets || '[]') || []).find((t) => t.item_key === r.item) ?? null; } catch { /* none */ }
    console.log(`#${r.wakeId} ${r.item} created=${r.at} delivered=${r.deliveredAt} ${r.disposition} ${r.reason} verdict=${r.verdict} label=${JSON.stringify(tg?.label ?? null)} target_sha=${String(tg?.sha ?? '').slice(0, 8)}`);
    const edges = (result.ix.ciRuns.get(r.pr) ?? []).slice().sort((a, b) => a.at.localeCompare(b.at));
    const before = edges.filter((e) => e.at <= r.at);
    const head = before.at(-1)?.sha ?? null;
    for (const e of edges.filter((x) => head && x.sha === head && Date.parse(x.at) <= Date.parse(r.at) + 15 * 60_000)) console.log(`   ${e.at <= r.at ? 'before' : 'AFTER '} ${e.at} ${e.edge} ${JSON.stringify(e.check)} ${e.outcome ?? ''} sha=${e.sha.slice(0, 8)}`);
    for (const t of r.outcome.turnIds) {
      const bt = [...tel.botTurns.values()].find((b) => b.id === t);
      for (const e of (bt ? result.ix.byInvocation.get(bt.invocation_id) ?? [] : [])) {
        if (!m.actionOf(e)) continue;
        let meta = {}; try { meta = JSON.parse(e.meta || '{}') || {}; } catch { /* none */ }
        console.log(`   turn ${t} ${e.occurred_at} ${e.kind} outcome=${e.outcome ?? ''} source=${meta.source ?? ''} reason=${meta.reason ?? ''} item=${meta.item_key ?? meta.item ?? ''} pr=${e.pr ?? ''}`);
      }
    }
  }
  process.exit(0);
}
if (args.includes('--json')) {
  console.log(JSON.stringify({
    policy: result.policyVersion, wakes: result.wakes, events: result.rows.length, families: fam, baseline: m.baselineOf(tel, b0, b1),
    cost: m.costOfAvoidable(result.rows, tel), candidates: result.rows.filter((r) => r.verdict === 'false_suppression_candidate').map(m.candidateLine),
    variantOnly: result.rows.filter((r) => r.verdict === 'variant_only_candidate').map(m.candidateLine), decisions: result.decisions, missing: board.missing,
  }, null, 2));
  process.exit(0);
}
const baseThrough = val('--baseline-export-through', null);
const baselineAt = baseThrough ? { through: baseThrough, tel: m.loadHourlyDir(hourly, baseThrough) } : undefined;
const md = m.renderReport({ result, baselineWindow: [b0, b1], recommendation: m.recommend(fam), baselineAt });
if (out) { writeFileSync(out, md + '\n'); console.log(`disposition-replay: ${result.wakes} wakes, ${result.rows.length} events -> ${out}`); } else console.log(md);
