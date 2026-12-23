// Ready-card upkeep (Eric, Dec 23 2026): a ready card for an older head is closed as soon as the head moves, and the board raises one only
// once every ready condition is true at the head (QA pass is checked by the caller, src/work-ledger.ts reconcileReviewWork). When the PR
// merges or closes, review-push-watch (the same lookup that retires drafted reviews) clears every ready card of it.
import type { DatabaseSync } from 'node:sqlite';
import { standingChangeRequests } from '../bin/gh-enrich.mjs';
import { settleCards } from './card-write.ts';
import { ciState } from './ci-checks.ts';
import { qaReadyCard } from './raise-core.ts';
import { gateOf } from './review-gate.ts';
import { workflowRun } from './workflow-log.ts';

type Json = Record<string, any>;

/** What still keeps a QA-passed teammate PR from being ready for Eric's lookover at `head`; empty when it is. His own approval never counts. */
export function readyBlockers(data: Json, head: string, me = 'aribennett1'): string[] {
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
      else if (i.kind === 'required' && !i.who?.some((w) => w.toLowerCase() === me.toLowerCase())) out.push('required_approval');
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

/** Every open (unanswered, not replaced) QA ready card on this repo, any head. A card linked to another repo's PR is never one. */
function openReadyCards(db: DatabaseSync, repo: string): { id: string; pr: number; sha: string | null }[] {
  const name = repo.split('/').pop()!;
  let cards: Json[] = [];
  try { cards = JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json).decisions ?? []; } catch { return []; }
  return cards.flatMap((d) => {
    const q = !d.answer && !d.superseded_by ? qaReadyCard(d) : null;
    const linked = /github\.com\/[^/]+\/([\w.-]+)\/pull\//.exec(String(d.card_ref ?? ''))?.[1];
    return q && Number(q.pr) > 0 && (!linked || linked === name) ? [{ id: String(d.id), pr: Number(q.pr), sha: q.sha }] : [];
  });
}

/** PR numbers on this repo with an open ready card: review-push-watch looks each one up, so a merge or close is seen even after the PR leaves its searches. */
export const readyCardPrs = (db: DatabaseSync, repo: string): number[] => [...new Set(openReadyCards(db, repo).map((c) => c.pr))];

/** The PR merged or closed (Eric, Dec 23 2026): every open ready card of it, all heads, is cleared with "PR #<n> merged|closed" (one settleCards write, so
 *  its linked notifications go too). Only this PR's ready cards; a repeat finds none open. Returns the cleared ids. */
export function closeEndedReadyCards(db: DatabaseSync, repo: string, number: number, state: 'merged' | 'closed', now: Date): string[] {
  const ids = openReadyCards(db, repo).filter((c) => c.pr === number).map((c) => c.id);
  if (!ids.length) return [];
  const closed = settleCards(db, ids, { answer: `PR #${number} ${state}` }, now);
  for (const id of closed) workflowRun({ name: 'ready_card_close', outcome: state, key: id, repo, pr: number, avoidedWakes: 1 });
  return closed;
}
