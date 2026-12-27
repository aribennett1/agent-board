// Deterministic SQL reports over telemetry.db (sql/reports/*.sql) and the read-only collector health JSON used by
// bin/telemetry-report.mjs and GET /api/telemetry/health. Opens the DB read-only; never writes, never throws past
// the caller boundary of telemetryHealthJson().
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { telemetryDbPath } from './telemetry.ts';
import { collectorHealth, storageStats } from './usage-collector.ts';

const REPORT_DIR = new URL('../sql/reports/', import.meta.url);

/**
 * The report names in sql/reports (file names without .sql, numeric prefix kept), sorted.
 *
 * @example
 * ```ts
 * import { listReports } from './telemetry-reports.ts'
 * const names = listReports()
 * assert.ok(names.length > 0 && names.every((n) => !n.endsWith('.sql')))
 * ```
 */
export function listReports(): string[] {
  return readdirSync(REPORT_DIR).filter((f) => f.endsWith('.sql')).sort().map((f) => f.replace(/\.sql$/, ''));
}

/**
 * Opens the telemetry DB read-only (2 s busy timeout). Throws when the file does not exist.
 *
 * @example
 * ```ts
 * import { openReadOnly } from './telemetry-reports.ts'
 * assert.throws(() => openReadOnly('/nonexistent/telemetry.db'), /no telemetry DB at/)
 * ```
 */
export function openReadOnly(path = telemetryDbPath()): DatabaseSync {
  if (!existsSync(path)) throw new Error(`no telemetry DB at ${path}`);
  const db = new DatabaseSync(path, { readOnly: true, timeout: 2000 });
  return db;
}

/**
 * Run one report (name with or without the numeric prefix) for rows since `since` (ISO). Throws on an unknown name, listing the known ones.
 * @no-example needs a telemetry DB with the report tables
 */
export function runReport(db: DatabaseSync, name: string, since: string): Record<string, unknown>[] {
  const file = listReports().find((r) => r === name || r.replace(/^\d+-/, '') === name);
  if (!file) throw new Error(`unknown report ${name} (have: ${listReports().join(', ')})`);
  const sql = readFileSync(new URL(`${file}.sql`, REPORT_DIR), 'utf8');
  return db.prepare(sql).all({ since }) as Record<string, unknown>[];
}

/** The capture-only summaries (last 7 days) the health JSON carries next to the collector state; one report each, null when it cannot run. */
const HEALTH_REPORTS: Record<string, string> = { repeat_cards_7d: 'repeat-cards', bot_turns_7d: 'bot-turns', qa_criteria_7d: 'qa-criteria', qa_escapes_7d: 'qa-escapes', attention_wakes_7d: 'attention-wakes', auto_post_7d: 'auto-posts', review_decisions_7d: 'review-decisions', qa_survival_7d: 'qa-survival', turn_costs_7d: 'turn-costs', work_ownership_7d: 'work-ownership', poller_reliability_7d: 'poller-reliability', review_coverage_7d: 'review-coverage', abandoned_work_7d: 'abandoned-work', automation_7d: 'automation-effectiveness', ai_usage_per_item_7d: 'ai-usage-per-item', attribution_coverage_7d: 'attribution-coverage', efficiency_7d: 'efficiency' };
function summaries(db: DatabaseSync): Record<string, unknown> {
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();
  const out: Record<string, unknown> = {};
  for (const [key, report] of Object.entries(HEALTH_REPORTS)) {
    try { out[key] = runReport(db, report, since); } catch { out[key] = null; }
  }
  // The three numbers worth a glance: finished auto-posts, the ones that failed (QA was woken), and QA wakes avoided.
  const n = (metric: string) => {
    const rows = out.auto_post_7d;
    return Array.isArray(rows) ? Number((rows as { metric: string; key: string; n: number }[]).find((r) => r.metric === metric && r.key === 'all')?.n ?? 0) : null;
  };
  out.auto_posts_7d = n('auto_posts');
  out.auto_post_failures_7d = n('auto_post_failures');
  out.wakes_avoided_7d = n('wakes_avoided');
  const d = (metric: string) => {
    const rows = out.review_decisions_7d;
    return Array.isArray(rows) ? Number((rows as { metric: string; n: number }[]).find((r) => r.metric === metric)?.n ?? 0) : null;
  };
  out.declines_7d = d('declines');
  out.decline_wakes_avoided_7d = d('decline_wakes_avoided');
  out.reraises_suppressed_7d = d('reraises_suppressed');
  return out;
}

/**
 * Collector + storage health for GET /api/telemetry/health. Read-only; returns { available: false, error } on any error (a missing DB included).
 *
 * @example
 * ```ts
 * import { telemetryHealthJson } from './telemetry-reports.ts'
 * assert.deepEqual(telemetryHealthJson('/nonexistent/telemetry.db'), { available: false, error: 'no telemetry DB at /nonexistent/telemetry.db' })
 * ```
 */
export function telemetryHealthJson(path = telemetryDbPath()): Record<string, unknown> {
  let db: DatabaseSync | null = null;
  try {
    db = openReadOnly(path);
    const lastBySource = db.prepare('SELECT source, max(occurred_at) AS last_event_at, count(*) AS events FROM events GROUP BY source ORDER BY source').all();
    const quota = db.prepare('SELECT captured_at, usage_percent, next_reset_at, has_available_usage FROM provider_quota_snapshots ORDER BY captured_at DESC LIMIT 1').get() ?? null;
    const health = db.prepare('SELECT key, value, updated_at FROM telemetry_health ORDER BY key').all();
    return { available: true, generated_at: new Date().toISOString(), collector: collectorHealth(db), latest_quota: quota, storage: storageStats(db, path), sources: lastBySource, telemetry_health: health, ...summaries(db) };
  } catch (e) {
    return { available: false, error: (e as Error)?.message?.split('\n')[0].slice(0, 200) ?? 'error' };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

const cell = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'number' && !Number.isInteger(v) ? String(Math.round(v * 100) / 100) : String(v));
/**
 * Plain-text tables, one per report (bin/telemetry-report.mjs and the daily summary share it). Columns come from the first row,
 * cells are cut to 40 chars, non-integers are rounded to 2 decimals; a report with no rows prints "(no rows)".
 *
 * @example
 * ```ts
 * import { renderTables } from './telemetry-reports.ts'
 * assert.equal(renderTables({ cost: [{ bot: 'QA', usd: 1.234 }], empty: [] }, '2026-12-01'),
 *   '\n== cost (since 2026-12-01) ==\nbot  usd \nQA   1.23\n\n== empty (since 2026-12-01) ==\n(no rows)')
 * ```
 */
export function renderTables(out: Record<string, Record<string, unknown>[]>, since: string): string {
  const lines: string[] = [];
  for (const [n, rows] of Object.entries(out)) {
    lines.push('', '== ' + n + ' (since ' + since + ') ==');
    if (!rows.length) { lines.push('(no rows)'); continue; }
    const cols = Object.keys(rows[0]);
    const w = cols.map((c) => Math.min(40, Math.max(c.length, ...rows.map((r) => cell(r[c]).length))));
    lines.push(cols.map((c, i) => c.padEnd(w[i])).join('  '));
    for (const r of rows) lines.push(cols.map((c, i) => cell(r[c]).slice(0, 40).padEnd(w[i])).join('  '));
  }
  return lines.join('\n');
}
