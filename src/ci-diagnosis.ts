// CI failure diagnoses cached by a normalized failure fingerprint (Eric, Dec 17 2026: "Cache diagnoses using normalized failure fingerprints").
// src/ci-checks.ts classifyFailure already sorts a failed check into infra vs code (and a category); its failureFingerprint keys on the rule that
// matched, which is right for grouping infra causes but too coarse to say "this exact failure was diagnosed before". This file adds:
//   - failureSignature: the check name without its matrix suffix plus the log's failure lines (test names, assertion and error lines) with every
//     run-specific token (timestamps, shas, numbers, line numbers, temp paths, durations) normalized away, sorted and de-duplicated. Same
//     failure on another matrix job, another run or another PR = same signature. No failure lines = no signature (never a guess).
//   - ci_diagnoses: one row per signature, written by a bot after it diagnosed the failure (ab ci-diagnosis) with a verdict:
//       code      the PR's code causes it; the summary is attached to the next wake for the same failure, so nobody re-investigates
//       not_ours  it fails without the PR's change (the base is red, an unrelated test, the CI platform): the work ledger waits as known_failure
//                 instead of waking Engineer; on Eric's own PR it first asks ops/ci-rerun for one rerun per check and head when that run was
//                 never rerun (GitHub run attempt 1); a refusal or a second failure just waits
//       flaky     a known flaky test: never rerun (rerun-ci reruns platform failures only). On Eric's PR Engineer handles it once per check and
//                 head (fix under the standing flaky OK, or report); recorded at that head, or after that one dispatch, it waits as known_failure
//     Rows expire (DEFAULT_TTL_DAYS), so a stale verdict never hides a real failure for long. A failure whose log named no failure line has no
//     signature: its diagnosis is stored under itemDiagnosisKey(item, head sha) instead, honored for that item at that head only.
//   - duplicateOf: the same signature on several checks of one PR head (Flaky Test Check Run 1..10) is one item to work, the rest wait on it.
// Pure apart from the table reads and writes; the work ledger (src/work-ledger.ts) decides what to do with the answers.
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const VERDICTS = ['code', 'not_ours', 'flaky'] as const;
export type Verdict = (typeof VERDICTS)[number];
export const DEFAULT_TTL_DAYS = 3;
export const MAX_SUMMARY = 300;
const MAX_LINES = 40;

export type Diagnosis = {
  signature: string; check_name: string | null; verdict: Verdict; summary: string; pr: string | null; sha: string | null; bot: string;
  recorded_at: string; expires_at: string; hits: number; last_hit_at: string | null;
};

export function ensureCiDiagnoses(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ci_diagnoses (
    signature TEXT PRIMARY KEY, check_name TEXT, verdict TEXT NOT NULL CHECK (verdict IN ('code','not_ours','flaky')), summary TEXT NOT NULL,
    pr TEXT, sha TEXT, bot TEXT NOT NULL, recorded_at TEXT NOT NULL, expires_at TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 0, last_hit_at TEXT)`);
}

/** "Flaky Test Check (Run 3)" and "Flaky Test Check (Run ${{ matrix.run }})" are one check. */
export const normalizeCheckName = (name: string): string =>
  String(name ?? '').replace(/\s*\((?:run|shard|part|node|attempt)\b[^)]*\)\s*$/i, '').replace(/\s+\d+\s*$/, '').trim().toLowerCase();

// A line that says what failed. Anything else in a failed log (setup, install, progress) varies between runs without meaning.
const SIGNAL = /(\bFAIL(?:ED|URE|S)?\b|\bError\b|Exception|Failed asserting|\u2a2f|\u2715|\u2717|\[ERROR\]|\bTests?:\s|\bassert|Expected|\.php:\d+|\bat .+:\d+)/i;
const NOISE = /(##\[group\]|##\[endgroup\]|Process completed with exit code|Error: Process completed|^\s*at (node:|internal\/))/i;

/** One log line with everything run-specific replaced: what is left names the failure, not the run. */
export function normalizeLine(raw: string): string {
  return raw
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')                 // ANSI colour
    .replace(/^[^\t]*\t[^\t]*\t/, '')                          // gh run view --log-failed: "<job>\t<step>\t"
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z?\s*/g, '') // timestamps
    .replace(/##\[(?:error|warning)\]/gi, '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[0-9a-f]{7,40}\b/gi, (m) => (/\d/.test(m) && /[a-f]/i.test(m) ? '<hex>' : m))
    .replace(/\/(?:tmp|var\/folders|home\/runner\/work\/_temp)\/[^\s:'"]+/g, '<tmp>')
    .replace(/\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|MB|KB|GB|%)\b/gi, '<n>')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The failure lines of a log, normalized, unique and sorted (at most MAX_LINES). */
export function failureLines(log: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const raw of String(log ?? '').split('\n')) {
    if (!SIGNAL.test(raw) || NOISE.test(raw)) continue;
    const n = normalizeLine(raw);
    if (n.length >= 6) out.add(n.slice(0, 240));
    if (out.size >= MAX_LINES) break;
  }
  return [...out].sort();
}

/** The normalized failure fingerprint of a failed check's log, or null when the log names no failure line. */
export function failureSignature(check: string, log: string | null | undefined): string | null {
  const lines = failureLines(log);
  if (!lines.length) return null;
  return 'cf' + createHash('sha256').update(normalizeCheckName(check) + '\u0000' + lines.join('\n')).digest('hex').slice(0, 14);
}

/**
 * The diagnosis key of a failed-check item whose log named no failure line (no signature): "cf" + 14 hex derived from the item id and its head
 * sha, so `ab ci-diagnosis ci:<repo>/<n>:<check>` still stores what the bot found and the work ledger reads it back for that item at that sha
 * only (DE-72, rows-backend#2754). A new head is a new key: nothing carries over to another head or another item.
 *
 * @example
 * ```ts
 * import { itemDiagnosisKey } from './ci-diagnosis.ts'
 * const k = itemDiagnosisKey('ci:rows-backend/2754:test', '40b738fd8c5d363b090d2a2c480be809b1fe7e0e')
 * assert.match(k, /^cf[0-9a-f]{14}$/)
 * assert.notEqual(k, itemDiagnosisKey('ci:rows-backend/2754:test', '0000000000000000000000000000000000000000'))
 * ```
 */
export function itemDiagnosisKey(itemId: string, sha: string): string {
  return 'cf' + createHash('sha256').update('item\u0000' + itemId + '\u0000' + sha).digest('hex').slice(0, 14);
}

export const isVerdict = (v: unknown): v is Verdict => typeof v === 'string' && (VERDICTS as readonly string[]).includes(v);

/**
 * Why a diagnosis can't be stored, or null: the signature must be "cf" + 14 hex, the verdict one of VERDICTS (code, not_ours, flaky),
 * and the summary one non-blank line of MAX_SUMMARY (300) characters or fewer.
 *
 * @example
 * ```ts
 * import { diagnosisError } from './ci-diagnosis.ts'
 * assert.equal(diagnosisError({ signature: 'cf0123456789abcd', verdict: 'flaky', summary: 'Redis timeout in setup.' }), null)
 * assert.match(diagnosisError({ signature: 'ci:widgets/7', verdict: 'flaky', summary: 'x' }), /^signature must be a failure signature/)
 * assert.match(diagnosisError({ signature: 'cf0123456789abcd', verdict: 'maybe', summary: 'x' }), /^--verdict must be one of code, not_ours, flaky/)
 * ```
 */
export function diagnosisError(d: { signature?: unknown; verdict?: unknown; summary?: unknown }): string | null {
  if (typeof d.signature !== 'string' || !/^cf[0-9a-f]{14}$/.test(d.signature)) return 'signature must be a failure signature (cf + 14 hex), or a ci: work item that has one';
  if (!isVerdict(d.verdict)) return '--verdict must be one of ' + VERDICTS.join(', ');
  if (typeof d.summary !== 'string' || !d.summary.trim()) return '--summary is required: one line on the cause (and the fix, for code)';
  if (/\n/.test(d.summary.trim()) || d.summary.trim().length > MAX_SUMMARY) return '--summary must be one line, ' + MAX_SUMMARY + ' characters or fewer';
  return null;
}

/**
 * Store (or replace) the diagnosis for a signature, live for `ttlDays` (default DEFAULT_TTL_DAYS, 3) from `at`. A replace keeps the hit count
 * and keeps the old check_name when none is given. Creates ci_diagnoses when missing. Does not validate: run diagnosisError first.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { recordDiagnosis } from './ci-diagnosis.ts'
 * const db = new DatabaseSync(':memory:')
 * const d = recordDiagnosis(db, { signature: 'cf0123456789abcd', verdict: 'flaky', summary: ' Redis timeout in setup. ', bot: 'Engineer', at: '2026-12-01T00:00:00.000Z' })
 * assert.deepEqual([d.summary, d.expires_at, d.hits], ['Redis timeout in setup.', '2026-12-04T00:00:00.000Z', 0])
 * ```
 */
export function recordDiagnosis(db: DatabaseSync, d: { signature: string; verdict: Verdict; summary: string; bot: string; check_name?: string | null; pr?: string | null; sha?: string | null; at?: string; ttlDays?: number }): Diagnosis {
  ensureCiDiagnoses(db);
  const at = d.at ?? new Date().toISOString();
  const expires = new Date(Date.parse(at) + Math.max(0.01, d.ttlDays ?? DEFAULT_TTL_DAYS) * 86400_000).toISOString();
  db.prepare(`INSERT INTO ci_diagnoses (signature, check_name, verdict, summary, pr, sha, bot, recorded_at, expires_at, hits, last_hit_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
    ON CONFLICT(signature) DO UPDATE SET check_name = coalesce(excluded.check_name, check_name), verdict = excluded.verdict, summary = excluded.summary, pr = excluded.pr, sha = excluded.sha,
      bot = excluded.bot, recorded_at = excluded.recorded_at, expires_at = excluded.expires_at`)
    .run(d.signature, d.check_name ?? null, d.verdict, d.summary.trim(), d.pr ?? null, d.sha ?? null, d.bot, at, expires);
  return lookupDiagnosis(db, d.signature, at)!;
}

/** The live (not expired) diagnosis for a signature, or null. */
export function lookupDiagnosis(db: DatabaseSync, signature: string | null | undefined, at = new Date().toISOString()): Diagnosis | null {
  if (!signature) return null;
  try {
    ensureCiDiagnoses(db);
    return (db.prepare('SELECT * FROM ci_diagnoses WHERE signature = ? AND expires_at > ?').get(signature, at) as Diagnosis | undefined) ?? null;
  } catch { return null; }
}

/** Count a reuse (once per item and head: the caller passes a key it remembers). */
export function hitDiagnosis(db: DatabaseSync, signature: string, at: string): void {
  try { db.prepare('UPDATE ci_diagnoses SET hits = hits + 1, last_hit_at = ? WHERE signature = ?').run(at, signature); } catch { /* a missed count is harmless */ }
}

/**
 * Every unexpired CI diagnosis (expires_at after `at`), newest first. Creates the ci_diagnoses table when missing.
 *
 * @no-example reads (and may create) ci_diagnoses in the board database
 */
export function listDiagnoses(db: DatabaseSync, at = new Date().toISOString()): Diagnosis[] {
  ensureCiDiagnoses(db);
  return db.prepare('SELECT * FROM ci_diagnoses WHERE expires_at > ? ORDER BY recorded_at DESC').all(at) as Diagnosis[];
}

/**
 * The open failed-check item this one duplicates: the same signature on the same PR head, where the smallest item id is the one worked.
 * Null when this item is that one (or has no signature). Resolved items drop out, so the next one takes over by itself.
 */
export function duplicateOf(db: DatabaseSync, w: { id: string; pr: string; sha: string | null }, signature: string | null | undefined, failingNow?: ReadonlySet<string>): string | null {
  if (!signature || !w.sha) return null;
  try {
    // failingNow: the item ids GitHub shows failing in this pass, so a copy that just passed (resolved later in the same pass) hands over at once.
    const rows = db.prepare(`SELECT id FROM work_items WHERE pr = ? AND sha = ? AND kind = 'failed_check' AND state <> 'resolved' AND json_extract(detail, '$.signature') = ? ORDER BY id`)
      .all(w.pr, w.sha, signature) as { id: string }[];
    const first = rows.find((r) => !failingNow || failingNow.has(r.id));
    return first && first.id !== w.id ? first.id : null;
  } catch { return null; }
}

/**
 * The line a wake carries for a failure with a signature: the cached diagnosis when there is one, else how to record one. A flaky diagnosis
 * also says the flake path (DE-72): no rerun, fix it under the standing flaky OK or report it, record the outcome, handled once per head.
 */
export function diagnosisWakeNote(signature: string | null | undefined, d: Diagnosis | null): string {
  if (!signature) return '';
  const flake = d?.verdict === 'flaky'
    ? ' A known flaky test: no rerun (rerun-ci reruns platform failures only). Fix it under the standing flaky OK or report it, then record the outcome with ab ci-diagnosis ' + signature + ' --verdict flaky|code; it is not dispatched again at this head.'
    : '';
  if (d) return ' Known failure ' + signature + ' (' + d.verdict + ', diagnosed by ' + d.bot + (d.pr ? ' on ' + d.pr : '') + '): ' + d.summary + flake;
  return ' Failure ' + signature + ': once diagnosed, record it with ab ci-diagnosis ' + signature + ' --verdict code|not_ours|flaky --summary "<cause>" so a repeat is not re-investigated.';
}

/** The diagnosis line for a failed check's wake from pr-watch: the open work item for <pr> + <check> names the signature (the ledger runs first). */
export function checkDiagnosisNote(db: DatabaseSync, pr: string, check: string, now = new Date()): string {
  try {
    const row = db.prepare("SELECT json_extract(detail, '$.signature') AS sig FROM work_items WHERE pr = ? AND kind = 'failed_check' AND state <> 'resolved' AND json_extract(detail, '$.check') = ?").get(pr, check) as { sig: string | null } | undefined;
    return row?.sig ? diagnosisWakeNote(row.sig, lookupDiagnosis(db, row.sig, now.toISOString())) : '';
  } catch { return ''; }
}

