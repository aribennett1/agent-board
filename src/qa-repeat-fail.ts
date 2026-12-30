// A repeat QA FAIL statement says nothing new (card eggbot-bots-wasted-wakes-summaries-devmerge, Eric, Dec 30 2026 10:21 AM ET). On #1942 QA
// re-reviewed every "Merge dev" push and said FAIL again with the same c14 / c17 (activities 4726 at 4670e1d, 4780 at 8690be0, 5011 "FAIL,
// unchanged" at 6d68934); #2526 did the same (4879, 4912 "same medium finding remains", 4925). postNotice (src/notices.ts) drops such a line:
// a QA `ab say` that reports a FAIL re-review of a PR, names no new finding, and finds the PR's pending QA drafts (board reviews[].comments not
// posted or skipped: id + body) exactly as they were at QA's previous FAIL statement on that PR, which stored the same snapshot. The drop is one
// activity row (kind qa.repeat_fail_suppressed), nothing reaches Eric. Anything unsure keeps the statement: no PR, no pending draft, no earlier
// snapshot (statements from before this rule), a changed draft, or a new finding named (5039 at 6862cda: "New: ...").
// The card side needs no guard: src/review-rows.ts ensureCards only derives a qa-<pr>-drafts-<sha> card for rows no open (live) QA card holds,
// so the same pending drafts on an open drafts card never get a second one; qa-pr-1942-drafts-6862cda came with the new finding at 6862cda.
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { handoffVerdict } from './item-brief.ts';
import { reviewRepo, settled } from './review-rows.ts';

type Json = Record<string, any>;

/** "No new findings", "nothing new": a negated mention is not a new finding. */
const NO_NEW = /\b(?:no|not\s+any|without(?:\s+any)?|nothing)\s+new\b(?:\s+(?:findings?|issues?|problems?|bugs?|comments?|drafts?))?/gi;
const NEW_FINDING = /\bnew\b[^.;:\n]{0,24}?\b(?:findings?|c\d+|issues?|bugs?|problems?|regressions?|drafts?|comments?)\b|(?:^|[\s(*_])new\s*:|\bnewly\s+(?:found|added|raised)\b|\badd(?:s|ed|ing)?\s+c\d+\b|\bc\d+\s+(?:is\s+)?new\b/i;

/**
 * True when the text names a new finding ("New: ...", "new c3", "a new finding", "adds c18"); "no new findings" and "nothing new" do not count.
 *
 * @example
 * ```ts
 * import { namesNewFinding } from './qa-repeat-fail.ts'
 * assert.equal(namesNewFinding('FAIL at 6862cda. New: the day of a primary position switch is paid twice.'), true)
 * assert.equal(namesNewFinding('Re-review FAIL at ecdd113: new c2 on the bank rounding.'), true)
 * assert.equal(namesNewFinding('FAIL, unchanged. The push is only a merge from dev. No new findings; c14 and c17 stand.'), false)
 * ```
 */
export function namesNewFinding(text: string): boolean {
  return NEW_FINDING.test(String(text ?? '').replace(NO_NEW, ' '));
}

/**
 * True when a QA line reports a failing re-review: handoffVerdict reads FAIL, or it says FAIL / "still fails" and never PASS.
 *
 * @example
 * ```ts
 * import { isFailStatement } from './qa-repeat-fail.ts'
 * assert.equal(isFailStatement('FAIL, unchanged. The push is only a merge from dev.'), true)
 * assert.equal(isFailStatement('Re-review of #2526 at 1a2b3c4 still fails: the same medium finding remains.'), true)
 * assert.equal(isFailStatement('Delta re-review 1406afaa5..2216bc152: PASS, 0 findings.'), false)
 * assert.equal(isFailStatement('CI failed on the Pint step; rerun queued.'), false)
 * ```
 */
export function isFailStatement(text: string): boolean {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t || /\bPASS(?:ED)?\b/.test(t)) return false;
  return handoffVerdict(t) === 'fail' || /\bFAIL(?:S|ED)?\b/.test(t) || /\bstill\s+fail(?:s|ing)\b/i.test(t);
}

/**
 * The PR's pending QA drafts (not posted or skipped) as one stable hash of id + whitespace-normalized body, or null when there is none.
 *
 * @example
 * ```ts
 * import { pendingDraftsSnapshot } from './qa-repeat-fail.ts'
 * const b = (body: string, status = 'pending') => ({ reviews: [{ repo: 'ROWSHR/rows-backend', pr: 7, comments: [{ id: 'c1', status, body }] }] })
 * assert.equal(pendingDraftsSnapshot(b('Fix  this.'), 'rows-backend#7'), pendingDraftsSnapshot(b('Fix this.'), 'rows-backend#7'))
 * assert.notEqual(pendingDraftsSnapshot(b('Fix this.'), 'rows-backend#7'), pendingDraftsSnapshot(b('Fix that.'), 'rows-backend#7'))
 * assert.equal(pendingDraftsSnapshot(b('Fix this.', 'posted'), 'rows-backend#7'), null)
 * ```
 */
export function pendingDraftsSnapshot(board: Json, pr: string): string | null {
  const [repo, num] = [reviewRepo(pr.split('#')[0]), Number(pr.split('#')[1])];
  const review = (Array.isArray(board?.reviews) ? board.reviews : []).find((r: Json) => r && reviewRepo(r.repo) === repo && Number(r.pr) === num && !r.closed);
  const rows = (Array.isArray(review?.comments) ? review.comments : []).filter((c: Json) => c?.id && !settled(c.status));
  if (!rows.length) return null;
  const parts = rows.map((c: Json) => `${String(c.id)}\u0000${String(c.body ?? '').replace(/\s+/g, ' ').trim()}`).sort();
  return createHash('sha256').update(parts.join('\u0001')).digest('hex').slice(0, 32);
}

export type RepeatFail = { snapshot: string; repeatOf: number | null };

/**
 * For a QA FAIL statement on `pr`: the drafts snapshot to store with it, and repeatOf = the id of QA's previous FAIL statement on that PR when
 * this one repeats it (same snapshot, no new finding named). Null when the line is not a QA FAIL statement on a PR with pending drafts.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { repeatFail } from './qa-repeat-fail.ts'
 * const db = open(':memory:')
 * const board = { reviews: [{ repo: 'rows-backend', pr: 1942, comments: [{ id: 'c14', status: 'pending', body: 'Rates leak.' }] }] }
 * db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now')").run(JSON.stringify(board))
 * const first = repeatFail(db, { bot: 'QA', pr: 'rows-backend#1942', text: 'Re-review at 4670e1d: FAIL. c14 stands.' })
 * assert.equal(first?.repeatOf, null)
 * assert.equal(repeatFail(db, { bot: 'Engineer', pr: 'rows-backend#1942', text: 'FAIL' }), null)
 * ```
 */
export function repeatFail(db: DatabaseSync, s: { bot: string; pr: string | null; text: string }): RepeatFail | null {
  if (s.bot !== 'QA' || !s.pr || !isFailStatement(s.text)) return null;
  let board: Json = {};
  try { board = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined)?.json ?? '{}'); } catch { return null; }
  const snapshot = pendingDraftsSnapshot(board, s.pr);
  if (!snapshot) return null;
  if (namesNewFinding(s.text)) return { snapshot, repeatOf: null };
  const prev = db.prepare(`SELECT id, json_extract(data, '$.qa_fail_drafts') AS drafts FROM activity_log WHERE bot = 'QA' AND lower(pr) = lower(?)
    AND json_extract(data, '$.qa_fail_drafts') IS NOT NULL ORDER BY id DESC LIMIT 1`).get(s.pr) as { id: number; drafts: string } | undefined;
  return { snapshot, repeatOf: prev && prev.drafts === snapshot ? prev.id : null };
}
