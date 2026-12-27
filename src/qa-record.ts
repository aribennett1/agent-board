// QA review record (ab qa-record, ab qa-escape, ab qa-finding): per-criterion pass/fail per review, and escapes ("QA approved at SHA X, later
// Bugbot or a reviewer found Y"). Stored in telemetry.db (tables qa_reviews, qa_escapes, qa_findings in telemetry-schema.sql): short ids,
// booleans and one-line notes only, never comment bodies. Input is validated strictly; all writes are idempotent upserts.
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

function strict(v: unknown, allowed: string[], what: string): Parsed<Json> {
  if (!isObj(v)) return { ok: false, error: `${what}: input must be a JSON object` };
  const extra = Object.keys(v).filter((k) => !allowed.includes(k));
  if (extra.length) return { ok: false, error: `${what}: unknown field ${extra[0]} (allowed: ${allowed.join(', ')})` };
  return { ok: true, value: v };
}

function head(v: unknown, allowed: string[], what: string): Parsed<{ repo: string; pr: number; o: Json }> {
  const s = strict(v, allowed, what);
  if (!s.ok) return s;
  const o = s.value;
  if (typeof o.repo !== 'string' || !REPO.test(o.repo)) return { ok: false, error: `${what}: repo must be a name like acme/app` };
  if (!Number.isInteger(o.pr) || (o.pr as number) <= 0) return { ok: false, error: `${what}: pr must be a positive integer` };
  return { ok: true, value: { repo: o.repo, pr: o.pr as number, o } };
}

/**
 * Validates `ab qa-record` JSON (QA_RECORD_USAGE): only the known fields, repo like acme/app, positive pr, 7-40 hex sha, a known verdict,
 * and 1-50 criteria {id, pass, note?} with unique ids. Returns {ok: true, value} with sha and criterion ids lower-cased, or {ok: false, error}.
 *
 * @example
 * ```ts
 * import { parseQaRecord } from './qa-record.ts'
 * const r = parseQaRecord({ repo: 'ROWSHR/rows-backend', pr: 12, sha: 'ABCDEF1', verdict: 'approve', criteria: [{ id: 'Tests', pass: true }] })
 * assert.deepEqual(r, { ok: true, value: { repo: 'ROWSHR/rows-backend', pr: 12, sha: 'abcdef1', verdict: 'approve', criteria: [{ id: 'tests', pass: true, note: null }] } })
 * assert.equal(parseQaRecord({ repo: 'x', pr: 0 }).ok, false)
 * ```
 */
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

export const QA_PASS_USAGE = 'ab qa-record --bot QA --pass|--fail <repo>#<pr> <head sha> [--note "one short line"]   (repo: rows-backend or ROWSHR/rows-backend, or the PR link in place of <repo>#<pr>)';
const PR_REF = /^(?:([\w.-]+)\/)?([\w.-]+)#(\d+)$/;
const PR_LINK = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/;

/**
 * The short form of a QA result: `--pass` (verdict approve) or `--fail` (request_changes) for one PR head, stored as one criterion, qa-review.
 * It is the same row ab qa-record's JSON writes, so a full review's JSON for the same sha refines it; My PRs reads "QA passed at <sha>" from it.
 * `ref` is <repo>#<pr> (owner ROWSHR when left out), owner/repo#<pr> or the PR link; the sha and note go through parseQaRecord.
 *
 * @example
 * ```ts
 * import { parseQaShort } from './qa-record.ts'
 * assert.deepEqual(parseQaShort('rows-backend#12', 'ABCDEF1', true),
 *   { ok: true, value: { repo: 'ROWSHR/rows-backend', pr: 12, sha: 'abcdef1', verdict: 'approve', criteria: [{ id: 'qa-review', pass: true, note: null }] } })
 * assert.equal(parseQaShort('https://github.com/ROWSHR/rows-backend/pull/12', 'abcdef1', false, 'Login broken').value.verdict, 'request_changes')
 * assert.equal(parseQaShort('12', 'abcdef1', true).ok, false)
 * ```
 */
export function parseQaShort(ref: string | undefined, sha: string | undefined, pass: boolean, note?: string): Parsed<QaRecord> {
  const m = PR_REF.exec(ref ?? '') ?? PR_LINK.exec(ref ?? '');
  if (!m) return { ok: false, error: 'qa-record: the PR must look like rows-backend#2354, ROWSHR/rows-backend#2354 or its https://github.com/<owner>/<repo>/pull/<n> link' };
  const owner = m[1] || 'ROWSHR', name = m[2], pr = Number(m[3]);
  return parseQaRecord({ repo: `${owner}/${name}`, pr, sha, verdict: pass ? 'approve' : 'request_changes', criteria: [{ id: 'qa-review', pass, ...(note === undefined ? {} : { note }) }] });
}

/**
 * Validates `ab qa-escape` JSON (QA_ESCAPE_USAGE): repo, pr, approved_sha, found_by (bugbot, reviewer, ci, human), optional found_sha,
 * ref (one line, 300 max), summary (one line, 300 max), optional criterion. Returns {ok: true, value} (shas and criterion lower-cased,
 * missing found_sha / criterion as null) or {ok: false, error}.
 *
 * @example
 * ```ts
 * import { parseQaEscape } from './qa-record.ts'
 * const r: any = parseQaEscape({ repo: 'acme/app', pr: 1, approved_sha: 'abcdef1', found_by: 'bugbot', ref: 'r1', summary: 'Missed null check' })
 * assert.equal(r.ok, true)
 * assert.equal(r.value.found_sha, null)
 * assert.match((parseQaEscape({ repo: 'acme/app', pr: 1, approved_sha: 'abcdef1', found_by: 'robot' }) as any).error, /found_by must be/)
 * ```
 */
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

/**
 * Upsert one review: a row per criterion, keyed (repo, pr, sha, criterion); a re-run updates pass, note and the review's verdict. One transaction.
 * @no-example writes qa_reviews in the telemetry DB, covered by test/qa-record.test.ts
 */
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

/**
 * Upsert one escape, keyed (repo, pr, ref). Returns true when it was new.
 * @no-example writes qa_escapes in the telemetry DB, covered by test/qa-record.test.ts
 */
export function saveQaEscape(db: DatabaseSync, e: QaEscape, bot: string | null, at = new Date().toISOString()): boolean {
  const isNew = !db.prepare('SELECT 1 FROM qa_escapes WHERE repo = ? AND pr = ? AND ref = ?').get(e.repo, e.pr, e.ref);
  db.prepare(`INSERT INTO qa_escapes (repo, pr, ref, approved_sha, found_by, found_sha, summary, criterion, bot, recorded_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (repo, pr, ref) DO UPDATE SET approved_sha = excluded.approved_sha, found_by = excluded.found_by, found_sha = excluded.found_sha, summary = excluded.summary,
      criterion = excluded.criterion, bot = excluded.bot, updated_at = excluded.updated_at`)
    .run(e.repo, e.pr, e.ref, e.approved_sha, e.found_by, e.found_sha, e.summary, e.criterion, bot, at, at);
  return isNew;
}

// ---- Finding survival ledger (ab qa-finding): one row per finding (qa_findings), upserted from QA's stage events. ----
export const STAGES = ['found', 'missed', 'kept', 'dropped', 'omitted', 'drafted', 'board', 'posted', 'lost', 'fixed', 'dismissed'] as const;
const REASON_STAGES: string[] = ['missed', 'dropped', 'omitted', 'lost', 'dismissed'];
export type QaFinding = { fid: string; repo: string; pr: number; sha7: string; n: number; stage: (typeof STAGES)[number]; source: 'live' | 'replay' | null; truth: 'known_bug' | 'control' | null;
  where: string | null; reason: string | null; row: string | null; url: string | null; ref: string | null; by: string | null; rules_sha: string | null; rules_dirty: boolean | null; ts: string | null; bot: string | null };
export const QA_FINDING_USAGE = `{"fid":"rows-backend#2112:985f1a2:1","stage":"found|missed|kept|dropped|omitted|drafted|board|posted|lost|fixed|dismissed","source":"live|replay","truth":"known_bug|control (replay only)","where":"path:line","reason":"one line, required for missed|dropped|omitted|lost|dismissed","row":"c1","url":"required for posted","ref":"card id, commit sha or comment url","by":"eric|author|bugbot|reviewer|qa","rules_sha":"<eric-skills commit>","rules_dirty":false,"ts":"<ISO time of the event>"}`;
const FID = /^([\w.-]+)#(\d+):([0-9a-f]{7}):(\d+)$/;
const FINDING_FIELDS = ['fid', 'stage', 'source', 'truth', 'where', 'reason', 'row', 'url', 'ref', 'by', 'rules_sha', 'rules_dirty', 'ts', 'v', 'repo', 'pr', 'sha7', 'n', 'bot'];

/**
 * Validates one `ab qa-finding` stage event (QA_FINDING_USAGE). fid (<repo>#<pr>:<sha7>:<n>) gives repo, pr, sha7 and n (any of those
 * also given must match); stage must be one of STAGES; reason is required for missed / dropped / omitted / lost / dismissed and url for
 * posted; truth only with source "replay". Returns {ok: true, value} or {ok: false, error}.
 *
 * @example
 * ```ts
 * import { parseQaFinding } from './qa-record.ts'
 * const r: any = parseQaFinding({ fid: 'rows-backend#2112:985f1a2:1', stage: 'found' })
 * assert.equal(r.ok, true)
 * assert.equal(r.value.pr, 2112)
 * assert.match((parseQaFinding({ fid: 'rows-backend#2112:985f1a2:1', stage: 'dropped' }) as any).error, /reason .* is required for dropped/)
 * ```
 */
export function parseQaFinding(v: unknown): Parsed<QaFinding> {
  const w = 'qa-finding';
  const s = strict(v, FINDING_FIELDS, w);
  if (!s.ok) return s;
  const o = s.value;
  const bad = (m: string): Parsed<QaFinding> => ({ ok: false, error: `${w}: ${m}` });
  const m = typeof o.fid === 'string' ? FID.exec(o.fid) : null;
  if (!m) return bad('fid must look like rows-backend#2112:985f1a2:1 (<repo>#<pr>:<sha7>:<n>)');
  const [, repo, pr, sha7, n] = m;
  if (o.repo !== undefined && o.repo !== repo) return bad('repo does not match fid');
  if (o.pr !== undefined && o.pr !== Number(pr)) return bad('pr does not match fid');
  if (o.sha7 !== undefined && o.sha7 !== sha7) return bad('sha7 does not match fid');
  if (o.n !== undefined && o.n !== Number(n)) return bad('n does not match fid');
  if (o.v !== undefined && o.v !== 1) return bad('v must be 1 when set');
  if (!STAGES.includes(o.stage as never)) return bad(`stage must be ${STAGES.join(', ')}`);
  const stage = o.stage as QaFinding['stage'];
  if (o.source !== undefined && o.source !== 'live' && o.source !== 'replay') return bad('source must be live or replay');
  if (o.truth !== undefined && o.truth !== 'known_bug' && o.truth !== 'control') return bad('truth must be known_bug or control');
  if (o.truth !== undefined && o.source !== 'replay') return bad('truth is only allowed with source=replay');
  const opt = (k: string, max: number): string | null | undefined => {
    if (o[k] === undefined) return null;
    const t = text(o[k], max);
    return t ?? undefined;
  };
  const f: Record<string, string | null> = {};
  for (const [k, max] of [['where', 200], ['reason', NOTE_MAX], ['row', 60], ['url', REF_MAX], ['ref', REF_MAX], ['by', 60], ['bot', 60]] as const) {
    const t = opt(k, max);
    if (t === undefined) return bad(`${k} must be one short line (${max} characters or fewer)`);
    f[k] = t;
  }
  if (REASON_STAGES.includes(stage) && !f.reason) return bad(`reason (one line, ${NOTE_MAX} characters or fewer) is required for ${stage}`);
  if (stage === 'posted' && !f.url) return bad('url is required for posted');
  if (o.rules_sha !== undefined && (typeof o.rules_sha !== 'string' || !SHA.test(o.rules_sha))) return bad('rules_sha must be the 7-40 hex eric-skills commit');
  if (o.rules_dirty !== undefined && typeof o.rules_dirty !== 'boolean') return bad('rules_dirty must be true or false');
  let ts: string | null = null;
  if (o.ts !== undefined) {
    const d = typeof o.ts === 'string' ? new Date(o.ts) : null;
    if (!d || Number.isNaN(d.getTime())) return bad('ts must be an ISO 8601 time');
    ts = d.toISOString();
  }
  return { ok: true, value: { fid: o.fid as string, repo, pr: Number(pr), sha7, n: Number(n), stage, source: (o.source as QaFinding['source']) ?? null, truth: (o.truth as QaFinding['truth']) ?? null,
    where: f.where, reason: f.reason, row: f.row, url: f.url, ref: f.ref, by: f.by, rules_sha: typeof o.rules_sha === 'string' ? o.rules_sha.toLowerCase() : null, rules_dirty: typeof o.rules_dirty === 'boolean' ? o.rules_dirty : null, ts, bot: f.bot } };
}

/** The stage's own columns (the *_at one first); null values are never written, so a later event never clears an earlier column. */
function stageColumns(f: QaFinding): [string, string | null][] {
  switch (f.stage) {
    case 'found': return [['found_at', ''], ['where_at', f.where]];
    case 'missed': return [['missed_at', ''], ['missed_reason', f.reason], ['missed_by', f.by], ['missed_ref', f.ref]];
    case 'kept': return [['verify_at', ''], ['verify', 'kept']];
    case 'dropped': return [['verify_at', ''], ['verify', 'dropped'], ['drop_reason', f.reason]];
    case 'omitted': return [['omitted_at', ''], ['omit_reason', f.reason]];
    case 'drafted': return [['drafted_at', ''], ['row_id', f.row]];
    case 'board': return [['board_at', ''], ['card_id', f.ref]];
    case 'posted': return [['posted_at', ''], ['posted_url', f.url]];
    case 'lost': return [['lost_at', ''], ['lost_reason', f.reason]];
    default: return [['outcome_at', ''], ['outcome', f.stage], ['outcome_by', f.by], ['outcome_ref', f.ref], ['outcome_reason', f.reason]];
  }
}

/**
 * Apply one stage event to its finding row. created: the fid row was new. changed: anything was written; a re-sent identical event
 * (same values in the stage's columns, same source/truth when carried) writes nothing, so replays and a second --import are safe.
 * The stage's *_at is the event's ts (or now); recorded_at and updated_at are `at`.
 * @no-example writes qa_findings in the telemetry DB, covered by test/qa-record.test.ts
 */
export function saveQaFinding(db: DatabaseSync, f: QaFinding, bot: string | null, at = new Date().toISOString()): { created: boolean; changed: boolean } {
  db.exec('BEGIN IMMEDIATE');
  try {
    const cur = db.prepare('SELECT * FROM qa_findings WHERE fid = ?').get(f.fid) as Record<string, unknown> | undefined;
    const set: Record<string, unknown> = {};
    const [[stageAt], ...cols] = stageColumns(f);
    for (const [col, val] of cols) {
      if (val === null || (col === 'where_at' && cur?.where_at)) continue; // never clear; where_at keeps the first value
      if (cur?.[col] !== val) set[col] = val;
    }
    if (!cur?.[stageAt] || Object.keys(set).length) set[stageAt] = f.ts ?? at; // a re-send that changes nothing must not move the time
    if (f.source && cur?.source !== f.source) set.source = f.source;
    if (f.truth && cur?.truth !== f.truth) set.truth = f.truth;
    const changed = !cur || Object.keys(set).length > 0;
    if (!cur) {
      const row = { fid: f.fid, repo: f.repo, pr: f.pr, sha7: f.sha7, n: f.n, source: 'live', ...set, rules_sha: f.rules_sha, rules_dirty: f.rules_dirty === null ? null : +f.rules_dirty, bot: f.bot ?? bot, recorded_at: at, updated_at: at };
      const cols = Object.keys(row);
      db.prepare(`INSERT INTO qa_findings (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...(Object.values(row) as never[]));
    } else if (changed) {
      if (f.rules_sha) set.rules_sha = f.rules_sha;
      if (f.rules_dirty !== null) set.rules_dirty = +f.rules_dirty;
      if (f.bot ?? bot) set.bot = f.bot ?? bot;
      set.updated_at = at;
      const cols = Object.keys(set);
      db.prepare(`UPDATE qa_findings SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE fid = ?`).run(...(Object.values(set) as never[]), f.fid);
    }
    db.exec('COMMIT');
    return { created: !cur, changed };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * One-shot import of QA's finding-log.jsonl: ts order (stable), blank lines skipped, a bad line is reported (1-based line number) and never fatal.
 * @no-example writes qa_findings in the telemetry DB through saveQaFinding, covered by test/qa-record.test.ts
 */
export function importQaFindings(db: DatabaseSync, jsonl: string, bot: string | null): { rows: number; applied: number; duplicates: number; bad: number[] } {
  const good: { f: QaFinding; i: number }[] = [];
  const bad: number[] = [];
  let rows = 0;
  jsonl.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    rows++;
    let p: Parsed<QaFinding>;
    try { p = parseQaFinding(JSON.parse(line)); } catch { p = { ok: false, error: 'not JSON' }; }
    if (p.ok) good.push({ f: p.value, i }); else bad.push(i + 1);
  });
  good.sort((a, b) => (a.f.ts ?? '\uffff').localeCompare(b.f.ts ?? '\uffff') || a.i - b.i);
  let applied = 0;
  for (const { f } of good) { if (saveQaFinding(db, f, bot).changed) applied++; }
  return { rows, applied, duplicates: good.length - applied, bad };
}
