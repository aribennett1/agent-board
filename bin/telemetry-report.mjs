#!/usr/bin/env node
// Deterministic telemetry reports (sql/reports/*.sql) over telemetry.db, read-only. No AI, no network.
//   telemetry-report.mjs                    every report, last 7 days
//   telemetry-report.mjs <name> [...]       e.g. collector-health, wake-outcomes, verification, pr-lifecycle
//   --days N | --since <ISO>                window (default 7 days)
//   --json                                  JSON instead of text tables
//   --health                                collector/storage health JSON (same as GET /api/telemetry/health)
//   --list                                  report names
const args = process.argv.slice(2);
const m = await import('../src/telemetry-reports.ts');
const flag = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
if (flag('--list')) { console.log(m.listReports().join('\n')); process.exit(0); }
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
const cell = (v) => (v === null || v === undefined ? '' : typeof v === 'number' && !Number.isInteger(v) ? String(Math.round(v * 100) / 100) : String(v));
for (const [n, rows] of Object.entries(out)) {
  console.log(`\n== ${n} (since ${since}) ==`);
  if (!rows.length) { console.log('(no rows)'); continue; }
  const cols = Object.keys(rows[0]);
  const w = cols.map((c) => Math.min(40, Math.max(c.length, ...rows.map((r) => cell(r[c]).length))));
  console.log(cols.map((c, i) => c.padEnd(w[i])).join('  '));
  for (const r of rows) console.log(cols.map((c, i) => cell(r[c]).slice(0, 40).padEnd(w[i])).join('  '));
}
