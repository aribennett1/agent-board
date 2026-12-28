// Ready-card upkeep (Eric, Dec 23 2026): a ready card for an older head is closed as soon as the head moves, and the board raises one only
// once every ready condition is true at the head (QA pass is checked by the caller, src/work-ledger.ts reconcileReviewWork). When the PR
// merges or closes, review-push-watch (the same lookup that retires drafted reviews) clears every ready and QA drafts card of it, old ones included.
import type { DatabaseSync } from 'node:sqlite';
import { standingChangeRequests } from '../bin/gh-enrich.mjs';
import { settleCards } from './card-write.ts';
import { ciState } from './ci-checks.ts';
import { qaReadyCard, sqlBoardIO, writeLog } from './raise-core.ts';
import { closeReview, hydrateRows, settled } from './review-rows.ts';
import { gateOf } from './review-gate.ts';
import { workflowRun } from './workflow-log.ts';

type Json = Record<string, any>;

/** What still keeps a QA-passed teammate PR from being ready for Eric's lookover at `head`; empty when it is. Missing human approvals never count,
 *  including an unmet required one such as Ethan's on a Tier 3 PR (Eric, Dec 28 2026: he is a human reviewer too, so his card goes up once CI, the QA
 *  reviewer and the bot reviews pass).
 * @example
 * ```ts
 * import { readyBlockers } from './ready-upkeep.ts'
 * const gate = (cally: string) => ({ author: { login: 'github-actions' }, body: '<!-- review-gate -->\n### Review gate: Tier 3 — 3 human approvals\n- [ ] 1/3 human approvals on the current commit\n' +
 *   '- [ ] Approval from `zedatrix`\n' + `- [${cally}] Cally approved the current commit\n` + '- [x] Bot review `Cursor Bugbot` passed\nEvaluated at `abc1234`' })
 * const checks = { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] }
 * const pr = (cally: string) => ({ headRefOid: 'abc1234def', mergeable: 'MERGEABLE', commits: checks, comments: { nodes: [gate(cally)] } })
 * assert.deepEqual(readyBlockers(pr('x'), 'abc1234def'), [])
 * assert.deepEqual(readyBlockers(pr(' '), 'abc1234def'), ['qa_reviewer_approval'])
 * assert.deepEqual(readyBlockers(pr('x'), 'fff0000'), ['head_moved'])
 * ```
 */
export function readyBlockers(data: Json, head: string): string[] {
  const out: string[] = [];
  if (data.headRefOid !== head) return ['head_moved'];
  if (data.isDraft) out.push('draft');
  if (data.mergeable !== 'MERGEABLE') out.push('not_mergeable');
  if (!ciState(data).green) out.push('checks_not_green');
  if ((data.reviewThreads?.nodes ?? []).some((t: Json) => !t.isResolved)) out.push('open_threads');
  if (standingChangeRequests(data.reviews?.nodes ?? []).length) out.push('changes_requested');
  const gate = gateOf(data.comments?.nodes ?? []);
  if (gate) {
    if (gate.sha && !head.startsWith(gate.sha)) out.push('gate_not_at_head');
    for (const i of gate.items) {
      if (i.ok) continue;
      if (i.kind === 'qa') out.push('qa_reviewer_approval');
      else if (i.kind === 'bot') out.push('bot_review');
    }
  }
  return out;
}

/** Closes every unanswered QA ready card of this PR that names another commit than `head`. Returns the closed ids. */
export function closeStaleReadyCards(db: DatabaseSync, repo: string, number: number, head: string, now: Date): string[] {
  if (!/^[0-9a-f]{7,40}$/i.test(head)) return [];
  const h = head.toLowerCase();
  const stale = openReadyCards(db, repo).filter((c) => c.pr === number && c.sha && !h.startsWith(c.sha) && !c.sha.startsWith(h)).map((c) => c.id);
  if (!stale.length) return [];
  const closed = settleCards(db, stale, { answer: `Not needed: the PR head moved to ${head.slice(0, 7)}.` }, now);
  for (const id of closed) workflowRun({ name: 'ready_card_close', outcome: 'closed', key: id, repo, pr: number, sha: head, avoidedWakes: 1 });
  return closed;
}

/** qa-<pr>-drafts or qa-<pr>-drafts-<head sha>, either with a -<n> suffix (src/review-rows.ts ensureCards). */
const QA_DRAFTS = /^qa-(?:pr-)?(\d+)-drafts(?:-[0-9a-f]{7,40})?(?:-\d+)?$/i;
type PrCard = { id: string; pr: number; sha: string | null; kind: 'ready' | 'drafts'; unposted: number };

/** Every open (unanswered, not replaced) QA ready or drafts card on this repo, any head, read from the hydrated board (so a drafts card derived from its
 *  review counts too). A card linked to another repo's PR is never one. `unposted`: a drafts card's findings not posted yet. */
function openPrCards(db: DatabaseSync, repo: string, board?: Json): PrCard[] {
  const name = repo.split('/').pop()!;
  let b: Json;
  try { b = board ?? hydrateRows(JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json)); } catch { return []; }
  const rowsOf = (pr: number): Json[] => (Array.isArray(b.reviews) ? b.reviews : []).find((r: Json) => r?.repo === name && r.pr === pr)?.comments ?? [];
  return (Array.isArray(b.decisions) ? b.decisions : []).flatMap((d: Json): PrCard[] => {
    if (!d || d.answer || d.superseded_by) return [];
    const linked = /github\.com\/[^/]+\/([\w.-]+)\/pull\//.exec(String(d.card_ref ?? ''))?.[1];
    if (linked && linked !== name) return [];
    const q = qaReadyCard(d);
    if (q) return Number(q.pr) > 0 ? [{ id: String(d.id), pr: Number(q.pr), sha: q.sha, kind: 'ready', unposted: 0 }] : [];
    const pr = Number(QA_DRAFTS.exec(String(d.id ?? ''))?.[1]);
    if (!(pr > 0)) return [];
    const rows = rowsOf(pr);
    const unposted = (Array.isArray(d.post_comments) ? d.post_comments : []).filter((f: Json) => {
      if (typeof f?.review === 'string') { const row = rows.find((c) => c?.id === f.review); return !!row && !settled(row.status); }
      return !!f && !settled(f.status) && !f.posted && !f.posted_comment_id;
    }).length;
    return [{ id: String(d.id), pr, sha: null, kind: 'drafts', unposted }];
  });
}
const openReadyCards = (db: DatabaseSync, repo: string) => openPrCards(db, repo).filter((c) => c.kind === 'ready');

/** PR numbers on this repo with an open ready or drafts card. review-push-watch looks each one up on startup and every tick, so a merge or close is seen
 *  even after the PR leaves its searches, and cards from before this sweep come down on its first tick. */
export const endedCardPrs = (db: DatabaseSync, repo: string): number[] => [...new Set(openPrCards(db, repo).map((c) => c.pr))];

/** The PR merged or closed (Eric, Dec 23 2026): every open ready and drafts card of it, all heads, is cleared with "PR #<n> merged|closed" in one board
 *  write (sqlBoardIO, so its linked notifications go too). A drafts card with findings never posted still goes; its reason adds "; N unposted drafts
 *  dropped" and it is logged (no wake). With a drafts card, the drafted review is closed in the same write (closeReview: rows settled, no card derived
 *  again); any other card closeReview would remove stays for ab review-close to tombstone. Only this PR's cards; a repeat finds none open. Returns the cleared ids. */
export function closeEndedCards(db: DatabaseSync, repo: string, number: number, state: 'merged' | 'closed', now: Date): string[] {
  const io = sqlBoardIO(db, { now: () => now });
  const at = now.toISOString();
  const done: { c: PrCard; reason: string }[] = [];
  io.tx(() => {
    const l = io.load();
    if (!('b' in l)) return { ok: false };
    const mine = openPrCards(db, repo, l.b).filter((c) => c.pr === number);
    if (!mine.length) return { ok: false };
    for (const c of mine) {
      const d = (l.b.decisions as Json[]).find((x) => x?.id === c.id && !x.answer && !x.superseded_by);
      if (!d) continue;
      const reason = `PR #${number} ${state}` + (c.unposted ? `; ${c.unposted} unposted draft${c.unposted === 1 ? '' : 's'} dropped` : '');
      d.answer = { answer: 'script', answer_label: reason, answered_by: 'script', answered_at: at };
      d.updated_at = at;
      done.push({ c, reason });
    }
    if (done.some((x) => x.c.kind === 'drafts')) {
      const keep = l.b.decisions;
      closeReview(l.b, repo.split('/').pop()!, number, state, at);
      l.b.decisions = keep;
    }
    if (done.length) io.save(l.b);
    return { ok: done.length > 0 };
  });
  for (const { c, reason } of done) {
    writeLog(db, { at, op: 'script-close', id: c.id, by: 'script' });
    if (c.unposted) console.log(`ready-upkeep: cleared ${c.id}: ${reason}`);
    workflowRun({ name: c.kind === 'ready' ? 'ready_card_close' : 'drafts_card_close', outcome: state, key: c.id, repo, pr: number, avoidedWakes: 1, ...(c.unposted ? { reason } : {}) });
  }
  return done.map((x) => x.c.id);
}
