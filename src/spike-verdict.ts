// Box resource-alert verdicts (ab spike-verdict): after a resource alert, Grok Bot records whether it was a temporary spike or a
// real problem, with the top processes by short label (never command lines). Stored in telemetry.db (table spike_verdicts in
// telemetry-schema.sql). Input is validated strictly; the write is an idempotent upsert keyed (resource, alert_at).
import type { DatabaseSync } from 'node:sqlite';

type Json = Record<string, unknown>;
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
export const RESOURCES = ['cpu', 'mem', 'disk_root', 'disk_workspace'] as const;
export const SPIKE_VERDICTS = ['temporary', 'problem'] as const;
export const ACTIONS = ['none', 'recommended', 'restarted', 'other'] as const;
export type TopProc = { comm: string; args_class: string; pcpu: number; pmem: number };
export type SpikeVerdict = {
  resource: (typeof RESOURCES)[number]; alert_at: string; value: number; verdict: (typeof SPIKE_VERDICTS)[number];
  cleared_after_s: number | null; top_procs: TopProc[]; cause: string; action: (typeof ACTIONS)[number]; note: string;
};

export const SPIKE_VERDICT_USAGE = `{"resource":"cpu|mem|disk_root|disk_workspace","alert_at":"<ISO timestamp of the alert>","value":95,"verdict":"temporary|problem","cleared_after_s":60,"top_procs":[{"comm":"node","args_class":"php-check","pcpu":79,"pmem":1.2}],"cause":"php-check","action":"none|recommended|restarted|other","note":"one short line"}`;

const FIELDS = ['resource', 'alert_at', 'value', 'verdict', 'cleared_after_s', 'top_procs', 'cause', 'action', 'note'];
const PROC_FIELDS = ['comm', 'args_class', 'pcpu', 'pmem'];
const CAUSE = /^[a-z0-9][a-z0-9_.-]{0,59}$/i;
const NOTE_MAX = 200;
const LABEL_MAX = 60;
const PROCS_MAX = 10;

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() && v.trim().length <= max && !/[\r\n]/.test(v.trim()) ? v.trim() : null);
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * Validates `ab spike-verdict` JSON (SPIKE_VERDICT_USAGE) strictly: known fields only, resource, ISO alert_at, integer percent value,
 * verdict, cleared_after_s (whole seconds or null), up to 10 top_procs, a short cause id, action and a one-line note.
 * Returns {ok: true, value} or {ok: false, error} (the error starts "spike-verdict: ").
 *
 * @example
 * ```ts
 * import { parseSpikeVerdict } from './spike-verdict.ts'
 * assert.equal(parseSpikeVerdict({ resource: 'gpu' }).ok, false)
 * assert.match((parseSpikeVerdict({ resource: 'cpu', extra: 1 }) as any).error, /^spike-verdict: unknown field extra/)
 * ```
 */
export function parseSpikeVerdict(v: unknown): Parsed<SpikeVerdict> {
  const bad = (error: string): Parsed<SpikeVerdict> => ({ ok: false, error: `spike-verdict: ${error}` });
  if (!isObj(v)) return bad('input must be a JSON object');
  const extra = Object.keys(v).filter((k) => !FIELDS.includes(k));
  if (extra.length) return bad(`unknown field ${extra[0]} (allowed: ${FIELDS.join(', ')})`);
  if (!RESOURCES.includes(v.resource as never)) return bad(`resource must be ${RESOURCES.join(', ')}`);
  if (typeof v.alert_at !== 'string' || Number.isNaN(Date.parse(v.alert_at))) return bad('alert_at must be an ISO timestamp');
  if (!Number.isInteger(v.value) || (v.value as number) < 0 || (v.value as number) > 100) return bad('value must be an integer percent (0-100)');
  if (!SPIKE_VERDICTS.includes(v.verdict as never)) return bad(`verdict must be ${SPIKE_VERDICTS.join(' or ')}`);
  if (v.cleared_after_s !== null && (!Number.isInteger(v.cleared_after_s) || (v.cleared_after_s as number) < 0)) return bad('cleared_after_s must be whole seconds, or null if not cleared yet');
  if (!Array.isArray(v.top_procs) || v.top_procs.length > PROCS_MAX) return bad(`top_procs must be a list of up to ${PROCS_MAX} {comm, args_class, pcpu, pmem}`);
  const top_procs: TopProc[] = [];
  for (const [i, p] of v.top_procs.entries()) {
    if (!isObj(p)) return bad(`top_procs[${i}] must be {comm, args_class, pcpu, pmem}`);
    const x = Object.keys(p).filter((k) => !PROC_FIELDS.includes(k));
    if (x.length) return bad(`top_procs[${i}] has unknown field ${x[0]}`);
    const comm = text(p.comm, LABEL_MAX), args_class = text(p.args_class, LABEL_MAX);
    if (!comm || !args_class) return bad(`top_procs[${i}] comm and args_class must be short labels (one line, ${LABEL_MAX} characters or fewer, no command lines)`);
    if (!num(p.pcpu) || !num(p.pmem)) return bad(`top_procs[${i}] pcpu and pmem must be numbers`);
    top_procs.push({ comm, args_class, pcpu: p.pcpu as number, pmem: p.pmem as number });
  }
  if (typeof v.cause !== 'string' || !CAUSE.test(v.cause)) return bad('cause must be a short id like php-check (letters, digits, - _ .)');
  if (!ACTIONS.includes(v.action as never)) return bad(`action must be ${ACTIONS.join(', ')}`);
  const note = text(v.note, NOTE_MAX);
  if (!note) return bad(`note must be one short line (${NOTE_MAX} characters or fewer)`);
  return { ok: true, value: { resource: v.resource as SpikeVerdict['resource'], alert_at: new Date(v.alert_at).toISOString(), value: v.value as number, verdict: v.verdict as SpikeVerdict['verdict'], cleared_after_s: v.cleared_after_s as number | null, top_procs, cause: v.cause.toLowerCase(), action: v.action as SpikeVerdict['action'], note } };
}

/**
 * Upsert one verdict, keyed (resource, alert_at). Returns true when it was new.
 * @no-example writes spike_verdicts, covered by test/spike-verdict.test.ts
 */
export function saveSpikeVerdict(db: DatabaseSync, r: SpikeVerdict, bot: string | null, at = new Date().toISOString()): boolean {
  const isNew = !db.prepare('SELECT 1 FROM spike_verdicts WHERE resource = ? AND alert_at = ?').get(r.resource, r.alert_at);
  db.prepare(`INSERT INTO spike_verdicts (created_at, bot, resource, alert_at, value, verdict, cleared_after_s, cause, action, note, top_procs_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (resource, alert_at) DO UPDATE SET bot = excluded.bot, value = excluded.value, verdict = excluded.verdict, cleared_after_s = excluded.cleared_after_s,
      cause = excluded.cause, action = excluded.action, note = excluded.note, top_procs_json = excluded.top_procs_json`)
    .run(at, bot, r.resource, r.alert_at, r.value, r.verdict, r.cleared_after_s, r.cause, r.action, r.note, JSON.stringify(r.top_procs));
  return isNew;
}

/** Past verdicts for a resource and cause: counts plus the median seconds-to-clear of the temporary ones. Data shape only; nothing uses it to suppress alerts. */
export function spikeHistory(db: DatabaseSync, resource: string, cause: string): { temporary: number; problem: number; median_cleared_after_s: number | null } {
  const rows = db.prepare('SELECT verdict, cleared_after_s FROM spike_verdicts WHERE resource = ? AND cause = ?').all(resource, cause) as { verdict: string; cleared_after_s: number | null }[];
  const cleared = rows.filter((r) => r.verdict === 'temporary' && r.cleared_after_s !== null).map((r) => r.cleared_after_s as number).sort((a, b) => a - b);
  const m = cleared.length >> 1;
  return {
    temporary: rows.filter((r) => r.verdict === 'temporary').length,
    problem: rows.filter((r) => r.verdict === 'problem').length,
    median_cleared_after_s: !cleared.length ? null : cleared.length % 2 ? cleared[m] : (cleared[m - 1] + cleared[m]) / 2,
  };
}
