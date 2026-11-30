// QA review record (ab qa-record, ab qa-escape): per-criterion pass/fail per review, and escapes ("QA approved at SHA X, later
// Bugbot or a reviewer found Y"). Stored in telemetry.db (tables qa_reviews, qa_escapes in telemetry-schema.sql): short ids,
// booleans and one-line notes only, never comment bodies. Input is validated strictly; both writes are idempotent upserts.
import type { DatabaseSync } from 'node:sqlite';

type Json = Record<string, unknown>;
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
export const VERDICTS = ['approve', 'request_changes', 'comment'] as const;
export const FOUND_BY = ['bugbot', 'reviewer', 'ci', 'human'] as const;
export type QaRecord = { repo: string; pr: number; sha: string; verdict: (typeof VERDICTS)[number]; criteria: { id: string; pass: boolean; note: string | null }[] };
export type QaEscape = { repo: string; pr: number; approved_sha: string; found_by: (typeof FOUND_BY)[number]; found_sha: string | null; ref: string; summary: string; criterion: string | null };

export const QA_RECORD_USAGE = `{"repo":"acme/app","pr":123,"sha":"<head sha reviewed>","verdict":"approve|request_changes|comment","criteria":[{"id":"tests","pass":true,"note":"optional short"}]}`;
export const QA_ESCAPE_USAGE = `{"repo":"acme/app","pr":123,"approved_sha":"<sha QA approved>","found_by":"bugbot|reviewer|ci|human","found_sha":"<optional>","ref":"<comment url or id>","summary":"short","criterion":"<optional criterion id>"}`;

const REPO = /^[\w.-]{1,100}(?:\/[\w.-]{1,100})?$/;
const SHA = /^[0-9a-f]{7,40}$/i;
const CRITERION = /^[a-z0-9][a-z0-9_.-]{0,59}$/i;
const NOTE_MAX = 200;
const SUMMARY_MAX = 300;
const REF_MAX = 300;
const CRITERIA_MAX = 50;

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() && v.trim().length <= max && !/[\r\n]/.test(v.trim()) ? v.trim() : null);

function head(v: unknown, allowed: string[], what: string): Parsed<{ repo: string; pr: number; o: Json }> {
  if (!isObj(v)) return { ok: false, error: `${what}: input must be a JSON object` };
  const extra = Object.keys(v).filter((k) => !allowed.includes(k));
  if (extra.length) return { ok: false, error: `${what}: unknown field ${extra[0]} (allowed: ${allowed.join(', ')})` };
  if (typeof v.repo !== 'string' || !REPO.test(v.repo)) return { ok: false, error: `${what}: repo must be a name like acme/app` };
  if (!Number.isInteger(v.pr) || (v.pr as number) <= 0) return { ok: false, error: `${what}: pr must be a positive integer` };
  return { ok: true, value: { repo: v.repo, pr: v.pr as number, o: v } };
}

export function parseQaRecord(v: unknown): Parsed<QaRecord> {
  const h = head(v, ['repo', 'pr', 'sha', 'verdict', 'criteria'], 'qa-record');
  if (!h.ok) return h;
  const { repo, pr, o } = h.value;
  if (typeof o.sha !== 'string' || !SHA.test(o.sha)) return { ok: false, error: 'qa-record: sha must be the 7-40 hex head SHA that was reviewed' };
  if (!VERDICTS.includes(o.verdict as never)) return { ok: false, error: `qa-record: verdict must be ${VERDICTS.join(', ')}` };
  if (!Array.isArray(o.criteria) || !o.criteria.length || o.criteria.length > CRITERIA_MAX) return { ok: false, error: `qa-record: criteria must be a list of 1 to ${CRITERIA_MAX} {id, pass, note?}` };
  const seen = new Set<string>();
  const criteria: QaRecord['criteria'] = [];
  for (const [i, c] of o.criteria.entries()) {
    if (!isObj(c)) return { ok: false, error: `qa-record: criteria[${i}] must be {id, pass, note?}` };
    const extra = Object.keys(c).filter((k) => !['id', 'pass', 'note'].includes(k));
    if (extra.length) return { ok: false, error: `qa-record: criteria[${i}] has unknown field ${extra[0]}` };
    if (typeof c.id !== 'string' || !CRITERION.test(c.id)) return { ok: false, error: `qa-record: criteria[${i}].id must be a short id like tests (letters, digits, - _ .)` };
    if (typeof c.pass !== 'boolean') return { ok: false, error: `qa-record: criteria[${i}].pass must be true or false` };
    const note = c.note === undefined ? null : text(c.note, NOTE_MAX);
    if (c.note !== undefined && note === null) return { ok: false, error: `qa-record: criteria[${i}].note must be one short line (${NOTE_MAX} characters or fewer)` };
    const id = c.id.toLowerCase();
    if (seen.has(id)) return { ok: false, error: `qa-record: criteria id ${id} is repeated` };
    seen.add(id);
    criteria.push({ id, pass: c.pass, note });
  }
  return { ok: true, value: { repo, pr, sha: o.sha.toLowerCase(), verdict: o.verdict as QaRecord['verdict'], criteria } };
}

export function parseQaEscape(v: unknown): Parsed<QaEscape> {
  const h = head(v, ['repo', 'pr', 'approved_sha', 'found_by', 'found_sha', 'ref', 'summary', 'criterion'], 'qa-escape');
  if (!h.ok) return h;
  const { repo, pr, o } = h.value;
  if (typeof o.approved_sha !== 'string' || !SHA.test(o.approved_sha)) return { ok: false, error: 'qa-escape: approved_sha must be the 7-40 hex SHA QA approved' };
  if (!FOUND_BY.includes(o.found_by as never)) return { ok: false, error: `qa-escape: found_by must be ${FOUND_BY.join(', ')}` };
  if (o.found_sha !== undefined && (typeof o.found_sha !== 'string' || !SHA.test(o.found_sha))) return { ok: false, error: 'qa-escape: found_sha must be a 7-40 hex SHA when set' };
  const ref = text(o.ref, REF_MAX);
  if (!ref) return { ok: false, error: `qa-escape: ref must be the comment url or id (one line, ${REF_MAX} characters or fewer)` };
  const summary = text(o.summary, SUMMARY_MAX);
  if (!summary) return { ok: false, error: `qa-escape: summary must be one short line (${SUMMARY_MAX} characters or fewer)` };
  if (o.criterion !== undefined && (typeof o.criterion !== 'string' || !CRITERION.test(o.criterion))) return { ok: false, error: 'qa-escape: criterion must be a criterion id like tests when set' };
  return { ok: true, value: { repo, pr, approved_sha: o.approved_sha.toLowerCase(), found_by: o.found_by as QaEscape['found_by'], found_sha: typeof o.found_sha === 'string' ? o.found_sha.toLowerCase() : null, ref, summary, criterion: typeof o.criterion === 'string' ? o.criterion.toLowerCase() : null } };
}

/** Upsert one review: a row per criterion, keyed (repo, pr, sha, criterion); a re-run updates pass, note and the review's verdict. */
export function saveQaRecord(db: DatabaseSync, r: QaRecord, bot: string | null, at = new Date().toISOString()): { inserted: number; updated: number } {
  let inserted = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const has = db.prepare('SELECT 1 FROM qa_reviews WHERE repo = ? AND pr = ? AND sha = ? AND criterion = ?');
    const put = db.prepare(`INSERT INTO qa_reviews (repo, pr, sha, criterion, pass, note, verdict, bot, recorded_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (repo, pr, sha, criterion) DO UPDATE SET pass = excluded.pass, note = excluded.note, verdict = excluded.verdict, bot = excluded.bot, updated_at = excluded.updated_at`);
    for (const c of r.criteria) {
      if (!has.get(r.repo, r.pr, r.sha, c.id)) inserted++;
      put.run(r.repo, r.pr, r.sha, c.id, c.pass ? 1 : 0, c.note, r.verdict, bot, at, at);
    }
    db.prepare('UPDATE qa_reviews SET verdict = ? WHERE repo = ? AND pr = ? AND sha = ?').run(r.verdict, r.repo, r.pr, r.sha); // one verdict per review
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  return { inserted, updated: r.criteria.length - inserted };
}

/** Upsert one escape, keyed (repo, pr, ref). Returns true when it was new. */
export function saveQaEscape(db: DatabaseSync, e: QaEscape, bot: string | null, at = new Date().toISOString()): boolean {
  const isNew = !db.prepare('SELECT 1 FROM qa_escapes WHERE repo = ? AND pr = ? AND ref = ?').get(e.repo, e.pr, e.ref);
  db.prepare(`INSERT INTO qa_escapes (repo, pr, ref, approved_sha, found_by, found_sha, summary, criterion, bot, recorded_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (repo, pr, ref) DO UPDATE SET approved_sha = excluded.approved_sha, found_by = excluded.found_by, found_sha = excluded.found_sha, summary = excluded.summary,
      criterion = excluded.criterion, bot = excluded.bot, updated_at = excluded.updated_at`)
    .run(e.repo, e.pr, e.ref, e.approved_sha, e.found_by, e.found_sha, e.summary, e.criterion, bot, at, at);
  return isNew;
}
