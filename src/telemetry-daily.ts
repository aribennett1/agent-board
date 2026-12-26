// Daily telemetry summary (Eric, Dec 17 2026: "Generate compact daily analytical summaries from the existing SQL reports"). No new SQL:
// it runs a handful of the existing sql/reports over the day so far and keeps only the columns and rows worth a glance, written to
// <telemetry dir>/telemetry-daily/YYYY-MM-DD.{json,md} (ET day). Hourly passes rewrite today's file, so it is idempotent and the last pass of
// the day covers the whole day; earlier days are never rewritten.
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openReadOnly, runReport, renderTables } from './telemetry-reports.ts';
import { telemetryDbPath } from './telemetry.ts';

type Pick = { key: string; report: string; cols?: string[]; rows?: number };
export const DAILY_REPORTS: Pick[] = [
  { key: 'efficiency', report: 'efficiency' },
  { key: 'turn_costs', report: 'turn-costs', cols: ['bot', 'turns', 'empty_turns', 'cents', 'empty_cents', 'pct_cents_empty'], rows: 8 },
  { key: 'wake_outcomes', report: 'wake-outcomes', cols: ['bot', 'sent', 'closed', 'expired_no_ack', 'rewakes'], rows: 8 },
  { key: 'automation', report: 'automation-effectiveness', cols: ['op', 'outcome', 'runs', 'ai_involved', 'escalated', 'recovered'], rows: 12 },
  { key: 'verification', report: 'verification', cols: ['level', 'who', 'step', 'n', 'passed', 'failed', 'reruns_same_files'], rows: 8 },
  { key: 'context_reads', report: 'context-reads', cols: ['bot', 'reads', 'full_prints', 'unchanged_auto', 'kb_returned'], rows: 8 },
  { key: 'turn_attribution', report: 'turn-attribution', cols: ['dimension', 'key', 'turns', 'usd', 'unchanged_usd', 'legacy_unprompted_usd', 'turns_with_artifacts'], rows: 40 },
  { key: 'avoidable_spend', report: 'avoidable-spend', cols: ['spend_class', 'trigger_source', 'work_category', 'turns', 'usd', 'unchanged_usd', 'duplicates'], rows: 20 },
  { key: 'billing_deltas', report: 'billing-deltas', cols: ['state', 'day', 'counter_usd', 'records_usd', 'attributed_usd', 'gap_usd', 'late_records'], rows: 14 },
  { key: 'activity_attribution', report: 'activity-attribution', cols: ['activity_class', 'consumption_pool', 'bot', 'turns', 'usd', 'steps', 'context_mtok'], rows: 24 },
  { key: 'cost_per_deliverable', report: 'cost-per-deliverable', cols: ['deliverable', 'kinds', 'turns', 'usd', 'claude_usd', 'videos', 'avoidable_usd'], rows: 12 },
];
const MAX_COLS = 8;

const TZ = 'America/New_York';
/** The ET calendar day of an instant, YYYY-MM-DD. */
export function etDay(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}
/** Midnight ET of a YYYY-MM-DD day, as an ISO instant (DST-safe). */
export function etDayStart(day: string): string {
  const guess = new Date(day + 'T05:00:00Z');
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(guess).map((x) => [x.type, x.value]));
  const offsetMs = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - guess.getTime();
  return new Date(Date.parse(day + 'T00:00:00Z') - offsetMs).toISOString();
}

function compact(rows: Record<string, unknown>[], pick: Pick): Record<string, unknown>[] {
  const cols = pick.cols ?? Object.keys(rows[0] ?? {}).slice(0, MAX_COLS);
  return rows.slice(0, pick.rows ?? rows.length).map((r) => Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]])));
}

export function dailySummary(db: DatabaseSync, day: string, now = new Date()): { day: string; since: string; generated_at: string; reports: Record<string, Record<string, unknown>[] | null> } {
  const since = etDayStart(day);
  const reports: Record<string, Record<string, unknown>[] | null> = {};
  for (const p of DAILY_REPORTS) {
    try { reports[p.key] = compact(runReport(db, p.report, since), p); } catch { reports[p.key] = null; }
  }
  return { day, since, generated_at: now.toISOString(), reports };
}

export function dailyDir(dbPath = telemetryDbPath()): string { return join(dirname(dbPath), 'telemetry-daily'); }

/**
 * Writes the summary of the ET day that opts.now (default: now) falls in, as <day>.json and <day>.md in opts.dir (default: telemetry-daily next
 * to the telemetry DB), each atomically (tmp + rename). Returns the JSON path. Opens the telemetry DB read-only; throws when it is missing.
 * There is no "given day": the reports take only :since, so a summary is right only for the day in progress, and a past day's file is the
 * last hourly rewrite made on that day (a day the server was down for its last hours keeps a partial file, stated by its generated_at).
 *
 * @no-example reads the telemetry DB and writes files
 */
export function writeDailySummary(opts: { dbPath?: string; dir?: string; now?: Date } = {}): string {
  const now = opts.now ?? new Date();
  const day = etDay(now);
  const dbPath = opts.dbPath ?? telemetryDbPath();
  const dir = opts.dir ?? dailyDir(dbPath);
  const db = openReadOnly(dbPath);
  let s;
  try { s = dailySummary(db, day, now); } finally { db.close(); }
  mkdirSync(dir, { recursive: true });
  const md = '# Telemetry ' + day + ' (ET day, since ' + s.since + ', written ' + s.generated_at + ')\n' +
    renderTables(Object.fromEntries(Object.entries(s.reports).map(([k, v]) => [k, v ?? []])), s.since).replace(/^\n/, '') + '\n';
  const put = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p + '.tmp', text); renameSync(p + '.tmp', p); return p; };
  put(day + '.md', md);
  return put(day + '.json', JSON.stringify(s, null, 2) + '\n');
}
