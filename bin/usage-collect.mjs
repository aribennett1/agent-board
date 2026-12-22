#!/usr/bin/env node
// Cursor provider usage collector CLI (src/usage-collector.ts). Run by eric-skills ops/usage-collect-loop.sh.
//   usage-collect.mjs            run whatever is due (quota every USAGE_QUOTA_INTERVAL_S=900, detail every
//                                USAGE_DETAIL_INTERVAL_S=3600, storage health hourly, retention daily)
//   --once                       quota + detail now
//   --quota | --detail           just that group now
//   --backfill <days>            usage events + daily aggregates for the last <days> days
//   --import-csv <file>          dashboard usage CSV export (fallback when the API is unavailable)
//   --health                     print collector health JSON (read-only)
//   --turn-costs <since> [until] recompute per-turn costs (bot_turn_costs), then turn attribution (turn_attribution), for turns started in [since, until), ISO
//                                times, until defaults to now; local SQL only, no API call (the hourly pass does 3 days)
// Prints one summary line per endpoint (counts and outcomes only; never tokens or response bodies). Exit 0 unless
// the arguments are wrong, so the supervising loop never dies on a collector failure.
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const known = new Set(['--once', '--quota', '--detail', '--backfill', '--import-csv', '--health', '--due', '--turn-costs']);
for (let i = 0; i < args.length; i++) {
  if (!known.has(args[i])) { console.error(`usage-collect: unknown argument ${args[i]}`); process.exit(2); }
  if (args[i] === '--backfill' || args[i] === '--import-csv') i++;
  if (args[i] === '--turn-costs') { i++; if (args[i + 1] && !args[i + 1].startsWith('--')) i++; }
}
const m = await import('../src/usage-collector.ts');
if (has('--health')) {
  const db = m.openCollectorDb();
  console.log(JSON.stringify({ ...m.collectorHealth(db), storage: m.storageStats(db) }, null, 2));
  db.close();
  process.exit(0);
}
if (has('--import-csv')) {
  const f = val('--import-csv');
  if (!f) { console.error('usage-collect: --import-csv needs a file'); process.exit(2); }
  console.log(JSON.stringify(m.importCsv(f)));
  process.exit(0);
}
let backfillDays;
if (has('--backfill')) {
  backfillDays = Number(val('--backfill'));
  if (!Number.isFinite(backfillDays) || backfillDays <= 0 || backfillDays > 400) { console.error('usage-collect: --backfill needs 1..400 days'); process.exit(2); }
}
let turnCosts;
if (has('--turn-costs')) {
  const i = args.indexOf('--turn-costs');
  const since = args[i + 1], untilArg = args[i + 2] && !args[i + 2].startsWith('--') ? args[i + 2] : undefined;
  if (!since || Number.isNaN(Date.parse(since)) || (untilArg && Number.isNaN(Date.parse(untilArg)))) { console.error('usage-collect: --turn-costs needs <sinceISO> [untilISO]'); process.exit(2); }
  turnCosts = { since: new Date(since).toISOString(), until: new Date(untilArg ?? Date.now()).toISOString() };
}
const what = {
  quota: has('--once') || has('--quota'),
  detail: has('--once') || has('--detail'),
  backfillDays,
  turnCosts,
};
const explicit = what.quota || what.detail || backfillDays || turnCosts;
const r = await m.withLock(() => m.runPass(explicit ? what : { due: true }));
const stamp = new Date().toISOString();
if (!r) { console.log(`${stamp} skipped: another collector pass is running`); process.exit(0); }
if (r.skipped) console.log(`${stamp} skipped: ${r.skipped}`);
for (const x of r.results) {
  console.log(`${stamp} ${x.endpoint} ${x.outcome} seen=${x.counts.seen} inserted=${x.counts.inserted} revised=${x.counts.revised} calls=${x.httpCalls} bytes=${x.bytes}${x.error ? ` error=${x.error}` : ''}`);
}
if (r.turnCosts) console.log(`${stamp} turn_costs ${JSON.stringify(r.turnCosts)}`);
if (r.turnAttribution) console.log(`${stamp} turn_attribution ${JSON.stringify(r.turnAttribution)}`);
if (!r.results.length && !r.skipped && r.ran.length) console.log(`${stamp} ran: ${r.ran.join(',')}`);
