#!/usr/bin/env node
// Deterministic telemetry reports (sql/reports/*.sql) over telemetry.db, read-only. No AI, no network.
//   telemetry-report.mjs                    every report, last 7 days
//   telemetry-report.mjs <name> [...]       e.g. collector-health, wake-outcomes, verification, pr-lifecycle
//   --days N | --since <ISO>                window (default 7 days)
//   --json                                  JSON instead of text tables
//   --health                                collector/storage health JSON (same as GET /api/telemetry/health)
//   --list                                  report names
//   --daily                                 write today's compact summary (ET day so far) to <telemetry dir>/telemetry-daily and print its path
const args = process.argv.slice(2);
const m = await import('../src/telemetry-reports.ts');
const flag = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
if (flag('--list')) { console.log(m.listReports().join('\n')); process.exit(0); }
if (flag('--daily')) { const d = await import('../src/telemetry-daily.ts'); console.log(d.writeDailySummary()); process.exit(0); }
if (flag('--health')) { console.log(JSON.stringify(m.telemetryHealthJson(), null, 2)); process.exit(0); }
const days = Number(val('--days') ?? 7);
const since = val('--since') ?? new Date(Date.now() - days * 86400_000).toISOString();
const names = args.filter((a, i) => !a.startsWith('--') && !['--days', '--since'].includes(args[i - 1]));
let db;
try { db = m.openReadOnly(); } catch (e) { console.error(`telemetry-report: ${e.message}`); process.exit(1); }
const out = {};
for (const n of names.length ? names : m.listReports()) {
  try { out[n] = m.runReport(db, n, since); } catch (e) { console.error(`telemetry-report: ${e.message}`); process.exit(2); }
}
db.close();
if (flag('--json')) { console.log(JSON.stringify({ since, reports: out }, null, 2)); process.exit(0); }
console.log(m.renderTables(out, since));
