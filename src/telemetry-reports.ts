// Deterministic SQL reports over telemetry.db (sql/reports/*.sql) and the read-only collector health JSON used by
// bin/telemetry-report.mjs and GET /api/telemetry/health. Opens the DB read-only; never writes, never throws past
// the caller boundary of telemetryHealthJson().
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { telemetryDbPath } from './telemetry.ts';
import { collectorHealth, storageStats } from './usage-collector.ts';

const REPORT_DIR = new URL('../sql/reports/', import.meta.url);

export function listReports(): string[] {
  return readdirSync(REPORT_DIR).filter((f) => f.endsWith('.sql')).sort().map((f) => f.replace(/\.sql$/, ''));
}

export function openReadOnly(path = telemetryDbPath()): DatabaseSync {
  if (!existsSync(path)) throw new Error(`no telemetry DB at ${path}`);
  const db = new DatabaseSync(path, { readOnly: true, timeout: 2000 });
  return db;
}

/** Run one report (name with or without the numeric prefix) for rows since `since` (ISO). */
export function runReport(db: DatabaseSync, name: string, since: string): Record<string, unknown>[] {
  const file = listReports().find((r) => r === name || r.replace(/^\d+-/, '') === name);
  if (!file) throw new Error(`unknown report ${name} (have: ${listReports().join(', ')})`);
  const sql = readFileSync(new URL(`${file}.sql`, REPORT_DIR), 'utf8');
  return db.prepare(sql).all({ since }) as Record<string, unknown>[];
}

/** The capture-only summaries (last 7 days) the health JSON carries next to the collector state; one report each, null when it cannot run. */
const HEALTH_REPORTS: Record<string, string> = { repeat_cards_7d: 'repeat-cards', bot_turns_7d: 'bot-turns', qa_criteria_7d: 'qa-criteria', qa_escapes_7d: 'qa-escapes', attention_wakes_7d: 'attention-wakes' };
function summaries(db: DatabaseSync): Record<string, unknown> {
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();
  const out: Record<string, unknown> = {};
  for (const [key, report] of Object.entries(HEALTH_REPORTS)) {
    try { out[key] = runReport(db, report, since); } catch { out[key] = null; }
  }
  return out;
}

/** Collector + storage health for GET /api/telemetry/health. Read-only; returns { available: false } on any error. */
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
