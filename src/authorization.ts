// Persistent authorization (spec sec. 5): Eric's plan approval or decision authorizes implementing, testing, committing and pushing
// within its scope. It is a row, not a sha: a new commit never invalidates it; only revocation (or completion) ends it. A material
// departure from the scope needs a new decision card. eric-skills hooks/bin/write-approval --authorization mints the single-use push
// approval from it (the CI stamp, revert check and git guard all still apply); Track B's dispatch reads it too.
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { attentionEvent } from './attention-telemetry.ts';
import { hasPlaceholder } from './fix-claim.ts';

type Json = Record<string, any>;
export type SourceKind = 'decision' | 'plan' | 'eric_words';
export type AuthRow = { id: string; source_kind: SourceKind; source_id: string; quote: string; granted_at: string; scope: string; repo: string | null; pr: number | null; ticket: string | null; work_item: string | null; branch: string | null; status: 'active' | 'revoked' | 'completed'; revoked_at: string | null; revoked_reason: string | null; created_by: string; updated_at: string };
export type GrantIn = { sourceKind: SourceKind; sourceId: string; quote: string; grantedAt: string; scope: string; repo?: string | null; pr?: number | null; ticket?: string | null; workItem?: string | null; branch?: string | null; createdBy?: string };

export const authId = (kind: SourceKind, source: string) => `auth-${createHash('sha256').update(`${kind}\u0000${source}`).digest('hex').slice(0, 12)}`;
const repoName = (r: string | null | undefined) => (r ? r.replace(/^[^/]+\//, '') : null);

/**
 * Stores an active authorization (id = authId of its source, so one row per source card or plan) and returns the stored row. An existing
 * row is kept; only a re-grant from an answer (createdBy "answer") replaces an older answer's quote, time and scope. repo defaults to
 * rows-backend when a PR is given (an owner/ prefix is dropped); the ticket is upper-cased; quote and scope are cut to 2000 chars.
 * A new row emits an auth.granted telemetry event.
 *
 * @no-example writes the authorizations table and telemetry
 */
export function grantAuthorization(db: DatabaseSync, g: GrantIn): AuthRow {
  const id = authId(g.sourceKind, g.sourceId);
  const now = new Date().toISOString();
  const pr = g.pr != null && Number.isInteger(Number(g.pr)) && Number(g.pr) > 0 ? Number(g.pr) : null;
  const ticket = g.ticket ? g.ticket.toUpperCase() : null;
  const r = db.prepare('INSERT OR IGNORE INTO authorizations (id, source_kind, source_id, quote, granted_at, scope, repo, pr, ticket, work_item, branch, status, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, g.sourceKind, g.sourceId, g.quote.slice(0, 2000), g.grantedAt, g.scope.slice(0, 2000), repoName(g.repo) ?? (pr ? 'rows-backend' : null), pr, ticket, g.workItem ?? null, g.branch ?? null, 'active', g.createdBy ?? 'board', now);
  // A card answered again after a bot reopened it (a written note, then his real answer) keeps one row per card: a later grant from his
  // answer replaces an earlier answer's quote and time, so the row quotes the answer that approved, not the note before it.
  if (!Number(r.changes) && g.createdBy === 'answer') {
    db.prepare("UPDATE authorizations SET quote = ?, granted_at = ?, scope = ?, updated_at = ? WHERE id = ? AND status = 'active' AND created_by = 'answer' AND granted_at < ? AND quote <> ?")
      .run(g.quote.slice(0, 2000), g.grantedAt, g.scope.slice(0, 2000), now, id, g.grantedAt, g.quote.slice(0, 2000));
  }
  const row = db.prepare('SELECT * FROM authorizations WHERE id = ?').get(id) as AuthRow;
  if (Number(r.changes)) attentionEvent('auth.granted', { refs: [pr ? `pr:${row.repo}/${pr}` : null, ticket], at: g.grantedAt, uid: `auth:${id}:granted`, meta: { auth_id: id, source_kind: g.sourceKind, source_id: g.sourceId, ticket, work_item: g.workItem ?? null, created_by: g.createdBy ?? 'board' } });
  return row;
}

/**
 * Marks an active authorization revoked with a reason (cut to 500 chars). Returns false when no active row has that id. Emits auth.revoked.
 *
 * @no-example writes the authorizations table and telemetry
 */
export function revokeAuthorization(db: DatabaseSync, id: string, o: { reason: string; at?: string }): boolean {
  const at = o.at ?? new Date().toISOString();
  const ok = Number(db.prepare("UPDATE authorizations SET status = 'revoked', revoked_at = ?, revoked_reason = ?, updated_at = ? WHERE id = ? AND status = 'active'").run(at, o.reason.slice(0, 500), at, id).changes) > 0;
  if (ok) attentionEvent('auth.revoked', { at, uid: `auth:${id}:revoked`, meta: { auth_id: id } });
  return ok;
}

export function completeAuthorization(db: DatabaseSync, id: string, at = new Date().toISOString()): void {
  if (Number(db.prepare("UPDATE authorizations SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'active'").run(at, id).changes)) attentionEvent('auth.completed', { at, uid: `auth:${id}:completed`, meta: { auth_id: id } });
}

export type AuthQuery = { repo?: string | null; pr?: number | null; ticket?: string | null; branch?: string | null; workItem?: string | null };

/**
 * Every active authorization covering any of the given handles, newest first (o.all: revoked and completed ones too). The sha never matters.
 * Handles: pr (with repo, default rows-backend; a row with no repo matches as rows-backend), ticket, branch (also its ROWS-N ticket), work
 * item. No handle gives [].
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { authorizationsFor } from './authorization.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec('CREATE TABLE authorizations (id TEXT, pr INTEGER, repo TEXT, ticket TEXT, branch TEXT, work_item TEXT, status TEXT, granted_at TEXT)')
 * const add = db.prepare('INSERT INTO authorizations VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
 * add.run('auth-1', 12, null, null, null, null, 'active', '2026-12-01')
 * add.run('auth-2', null, null, 'ROWS-5', null, null, 'revoked', '2026-12-02')
 * assert.deepEqual(authorizationsFor(db, { repo: 'ROWSHR/rows-backend', pr: 12 }).map((r) => r.id), ['auth-1']) // no repo on the row: rows-backend
 * assert.deepEqual(authorizationsFor(db, { branch: 'eric/rows-5-fix' }).map((r) => r.id), []) // revoked
 * assert.deepEqual(authorizationsFor(db, { branch: 'eric/rows-5-fix' }, { all: true }).map((r) => r.id), ['auth-2'])
 * ```
 */
export function authorizationsFor(db: DatabaseSync, q: AuthQuery, o: { all?: boolean } = {}): AuthRow[] {
  const ors: string[] = [], ps: (string | number)[] = [];
  if (q.pr) { ors.push('(pr = ? AND coalesce(repo, ?) = ?)'); ps.push(Number(q.pr), repoName(q.repo) ?? 'rows-backend', repoName(q.repo) ?? 'rows-backend'); }
  if (q.ticket) { ors.push('ticket = ?'); ps.push(q.ticket.toUpperCase()); }
  if (q.branch) {
    ors.push('branch = ?'); ps.push(q.branch);
    const t = /\b(rows-\d+)\b/i.exec(q.branch); if (t) { ors.push('ticket = ?'); ps.push(t[1].toUpperCase()); }
  }
  if (q.workItem) { ors.push('work_item = ?'); ps.push(q.workItem); }
  if (!ors.length) return [];
  return db.prepare(`SELECT * FROM authorizations WHERE (${ors.join(' OR ')}) ${o.all ? '' : "AND status = 'active'"} ORDER BY granted_at DESC`).all(...ps) as AuthRow[];
}
/**
 * The newest active authorization covering any of the given handles (authorizationsFor), or null.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { activeAuthorizationFor } from './authorization.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec('CREATE TABLE authorizations (id TEXT, pr INTEGER, repo TEXT, ticket TEXT, branch TEXT, work_item TEXT, status TEXT, granted_at TEXT)')
 * db.prepare("INSERT INTO authorizations VALUES ('auth-1', 12, 'rows-backend', NULL, NULL, NULL, 'active', '2026-12-01')").run()
 * assert.equal(activeAuthorizationFor(db, { pr: 12 })?.id, 'auth-1')
 * assert.equal(activeAuthorizationFor(db, { pr: 13 }), null)
 * assert.equal(activeAuthorizationFor(db, {}), null)
 * ```
 */
export const activeAuthorizationFor = (db: DatabaseSync, q: AuthQuery): AuthRow | null => authorizationsFor(db, q)[0] ?? null;

/**
 * Logs one use of an authorization (a push, a dispatch) in authorization_uses and emits auth.used telemetry.
 *
 * @no-example writes authorization_uses and telemetry
 */
export function recordAuthorizationUse(db: DatabaseSync, u: { authId: string; action: string; sha?: string | null; repo?: string | null; pr?: number | null; branch?: string | null; outcome: string; at?: string }): void {
  const at = u.at ?? new Date().toISOString();
  db.prepare('INSERT INTO authorization_uses (auth_id, action, sha, repo, pr, branch, outcome, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(u.authId, u.action, u.sha ?? null, repoName(u.repo), u.pr ?? null, u.branch ?? null, u.outcome, at);
  attentionEvent('auth.used', { refs: [u.pr ? `pr:${repoName(u.repo) ?? 'rows-backend'}/${u.pr}` : null, u.branch], at, outcome: u.outcome, meta: { auth_id: u.authId, action: u.action, sha: u.sha ?? null } });
}

// ── decisions that authorize ──────────────────────────────────────────
/** Options that hold, defer or decline: choosing one authorizes nothing. */
const HOLD_RE = /\b(hold|defer|later|wait|not now|no\b|don'?t|do not|skip|leave (it|as)|decline|cancel|stop|i'?ll handle|keep (it )?as is|neither|none)\b/i;
/** Card shapes that never authorize code: message approvals, undo passes, setup cards, statements. */
const nonCodeCard = (d: Json) => !!(d.slack || d.kind === 'slack_draft' || d.kind === 'undo_pass' || d.kind === 'statement' || d.post_text || d.answers_comment || d.current_text
  || (Array.isArray(d.options) && d.options.some((o: Json) => o?.post_text)) || (Array.isArray(d.post_comments) && d.post_comments.length));

/** The reply Eric approved on a PR review-thread card: the text he sent with Post, else the post_text of the option he picked (or the card's). His own words approve no reply. */
function approvedReply(d: Json, a: Json): string {
  if (a.action === 'send') return typeof a.text === 'string' ? a.text : '';
  const ids = [a.answer].flat();
  return (Array.isArray(d.options) ? d.options : []).filter((o: Json) => ids.includes(o?.id)).map((o: Json) => String(o.post_text ?? d.post_text ?? '')).join('\n');
}
/**
 * A review-fix card answers a PR review thread with a reply that still holds a {commit} placeholder (src/fix-claim.ts): the fix is not built
 * yet and the board posts the reply only once that commit is on the PR. Approving that reply approves the fix and its push (one card, Dec 10).
 * A reply with no placeholder (an explanation, or "Fixed in <sha>" for a fix already pushed) approves no code.
 */
const reviewFix = (d: Json, a: Json) => !!d.answers_comment && !d.slack && d.kind !== 'slack_draft' && d.kind !== 'undo_pass' && d.kind !== 'statement' && !d.current_text
  && hasPlaceholder(approvedReply(d, a));

/** The PR (repo, number) and ticket a card is about, from its group, card_ref and link. */
export function cardScope(d: Json): { repo: string | null; pr: number | null; ticket: string | null } {
  const hay = [d.group, d.card_ref, d.link].filter((x) => typeof x === 'string').join(' ');
  const g = /(?:^|\s)(?:pr|mypr):([\w.-]+)\/(\d+)/.exec(hay) ?? /(?:^|\s)([\w.-]+)#(\d+)\b/.exec(hay) ?? /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/.exec(hay);
  const t = /\b(ROWS-\d+)\b/i.exec(hay);
  return { repo: g ? g[1] : null, pr: g ? Number(g[2]) : null, ticket: t ? t[1].toUpperCase() : null };
}

/** Undo-check exception telemetry (spec sec. 15 I): his answer on an undo-pass card, with hashed file paths so recurrence is countable. */
export function undoExceptionEvent(d: Json, at: string): void {
  if (!d?.answer || !(d.kind === 'undo_pass' || d.undo_pass)) return;
  const hunks: Json[] = Array.isArray(d.undo_pass?.hunks) ? d.undo_pass.hunks : [];
  const label = String(Array.isArray(d.answer.answer_label) ? d.answer.answer_label.join(' / ') : d.answer.answer_label ?? '');
  const approved = d.answer.action !== 'decline' && /pass once/i.test(label);
  const fileHashes = [...new Set(hunks.map((h) => createHash('sha256').update(String(h?.file ?? h?.path ?? '')).digest('hex').slice(0, 16)))];
  attentionEvent('undo.exception', { bot: 'Eric', refs: [d.undo_pass?.pr ? `${d.repo ?? 'ROWSHR/rows-backend'}#${d.undo_pass.pr}` : null], outcome: approved ? 'approved' : 'rejected', at: d.answer.answered_at ?? at,
    meta: { card: d.id, sha: d.sha ?? null, rule: 'revert-check', file_hashes: fileHashes }, metrics: { hunks: hunks.length, files: fileHashes.length } });
}

/**
 * A plan approval card offers an OK option ("OK, send to QA then Engineer"). His own written words on it (answer "custom": a question, a
 * clarification) are a note to the bot, not his OK, so they authorize nothing (Dec 14 2026: the ROWS-6393, ROWS-6516 and ROWS-6300 plan rows
 * quoted his questions). Picking the OK option, or typing its label, still approves.
 */
function noteOnApprovalCard(d: Json, a: Json, labels: string[]): boolean {
  if (a.answer !== 'custom' || !(/^planner-/i.test(String(d.id)) || /\bplan\b/i.test(String(d.question ?? '')))) return false;
  const ok = (Array.isArray(d.options) ? d.options : []).map((o: Json) => String(o?.label ?? '').trim()).filter((l: string) => /^(ok|yes)\b/i.test(l));
  return ok.length > 0 && !labels.some((l) => ok.includes(l.trim()));
}

/**
 * Eric's answer on a decision or plan card authorizes the work it approves, when the card is about a PR or ticket, is not a message or
 * undo-pass card (a review-fix reply that still needs its {commit} counts as code), and the chosen option (or his own words) is not a hold/decline.
 * His written note on a plan approval card that offers an OK option does not count. Grants (grantAuthorization, createdBy "answer", kind
 * plan for planner- ids or plan questions, else decision) and returns the authorization, or null. Also emits undo-exception telemetry for
 * an undo-pass card. Never throws.
 *
 * @no-example writes the authorizations table and telemetry
 */
export function authorizeFromAnswer(db: DatabaseSync, d: Json, at: string): AuthRow | null {
  try { undoExceptionEvent(d, at); } catch { /* telemetry only */ }
  try {
    const a = d?.answer;
    if (!a || (nonCodeCard(d) && !reviewFix(d, a))) return null;
    const labels: string[] = (Array.isArray(a.answer_label) ? a.answer_label : [a.answer_label ?? a.custom_text ?? a.answer]).map((x: unknown) => String(x ?? ''));
    if (a.action === 'decline' || !labels.some((l) => l.trim() && !HOLD_RE.test(l))) return null;
    if (noteOnApprovalCard(d, a, labels)) return null;
    const { repo, pr, ticket } = cardScope(d);
    if (!pr && !ticket) return null;
    const plan = /^planner-/i.test(String(d.id)) || /\bplan\b/i.test(String(d.question ?? ''));
    return grantAuthorization(db, {
      sourceKind: plan ? 'plan' : 'decision', sourceId: String(d.id), quote: labels.join(' / '), grantedAt: a.answered_at ?? at,
      scope: [d.title, d.question, `Eric chose: ${labels.join(' / ')}`].filter(Boolean).join(' — '), repo, pr, ticket, workItem: `decision:${d.id}`, createdBy: 'answer',
    });
  } catch { return null; }
}
