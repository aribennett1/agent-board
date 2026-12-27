// What a decision card's answer looks like once the board has recorded it. The board server stores this on the card
// the moment it records the answer, so "answered" never depends on a browser's local storage or on a bot following up.
// What counts as an answer, a note or a revise, and when a card is cleared or reopened, is src/card-lifecycle.ts.

import { clearNote, countsFor, isRevise, isReviseAsk, parkNote, storesAnswer } from './card-lifecycle.ts';
import { markNotePending } from './finding-notes.ts';
import { markAnswered } from './review-rows.ts';

type Json = Record<string, any>;

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * A revise note on a draft card (today a Slack draft) parks on the card through the shared lifecycle (pending_bot): the
 * card is cleared from his turn and the board right away, nothing is posted, and it is never an answer or a Send. The
 * bot re-raises the same card id with a new draft, which brings the card back fresh (src/card-lifecycle.ts reraise).
 * True when it changed the card.
 */
export function markRevisePending(board: Json, p: Json): boolean {
  if (!isRevise(p)) return false;
  const d = (Array.isArray(board.decisions) ? board.decisions : []).find((x: Json) => x.id === p.decision_id);
  return parkNote(d, p.answered_at, p.text);
}

/**
 * Everything one payload from him does to the stored board, in the same write that records the ask: a finding note
 * parks the finding, a Post / Don't post closes its row, a revise note parks the card, and an answer settles the card.
 * noted: a note or row answer changed something; settled: the board changed at all. Mutates `board`.
 *
 * @example
 * ```ts
 * import { recordResponse } from './answered.ts'
 * const d = { id: 'd1', options: [{ id: 'yes', label: 'Yes' }], created_at: '2026-12-01T00:00:00Z' }
 * const p = { event: 'decision.answered', decision_id: 'd1', answer: 'yes', answer_label: 'Yes', answered_at: '2026-12-02T00:00:00Z' }
 * assert.deepEqual(recordResponse({ decisions: [d] }, p), { noted: false, settled: true })
 * assert.deepEqual(d.answer, { answer: 'yes', answer_label: 'Yes', answered_by: 'app', answered_at: '2026-12-02T00:00:00.000Z' })
 * ```
 */
export function recordResponse(board: Json, p: Json): { noted: boolean; settled: boolean } {
  const noted = markNotePending(board, p) || markAnswered(board, p) || markRevisePending(board, p);
  const settled = settleDecision((Array.isArray(board.decisions) ? board.decisions : []).find((x: Json) => x.id === p.decision_id), p) || noted;
  return { noted, settled };
}

/** The stored answer for a decision.answered payload, or null when the payload carries no answer. */
export function answerOfPayload(p: Json, now: Date = new Date()): Json | null {
  const at = text(p.answered_at) && Number.isFinite(Date.parse(p.answered_at)) ? new Date(p.answered_at).toISOString() : now.toISOString();
  const by = 'app';
  // A revise note is never an answer: it must not close the card, and above all must never read as a Send.
  if (isRevise(p)) return null;
  if (p.action === 'send') {
    const t = text(p.text ?? p.custom_text);
    return t ? { answer: 'send', answer_label: text(p.answer_label) || 'Send to Slack', answered_by: by, answered_at: at, action: 'send', text: t } : null;
  }
  if (p.action === 'decline') return { answer: 'decline', answer_label: text(p.answer_label) || "Don't send", answered_by: by, answered_at: at, action: 'decline' };
  const label = Array.isArray(p.answer_label) ? p.answer_label.join(', ') : text(p.answer_label);
  if (p.answer === 'custom' || text(p.custom_text)) {
    const t = text(p.custom_text) || label;
    return t ? { answer: 'custom', answer_label: t, answered_by: by, answered_at: at, custom_text: t } : null;
  }
  const answer = Array.isArray(p.answer) ? p.answer.filter((x) => typeof x === 'string') : text(p.answer);
  if (!answer.length) return null;
  return { answer, answer_label: Array.isArray(p.answer) ? (Array.isArray(p.answer_label) ? p.answer_label : [label]) : label, answered_by: by, answered_at: at };
}

/**
 * Marks the card answered when the payload is an answer given after the card's latest revision (a bot rewrite
 * after the answer is a new question, so an older answer must not close it). Returns true when it changed the card.
 */
export function settleDecision(d: Json | undefined, p: Json, now: Date = new Date()): boolean {
  if (!d || d.answer || !storesAnswer(p)) return false;
  const answer = answerOfPayload(p, now);
  if (!answer) return false;
  if (!countsFor(answer.answered_at, { updated_at: d.updated_at, created_at: d.created_at })) return false;
  d.answer = answer;
  clearNote(d);
  return true;
}

const isDecisionAnswer = (a: Json, id: string) => a.item_key === `decision:${id}` && a.id === `${id}:answer` && (a.kind === 'answer' || a.kind === 'custom');

/**
 * The decision.answered payload a recorded answer ask came from, as far as the ask says (option ids come back from the
 * labels). Null for a revise note: that is never an answer, and on a Slack draft it must never come back as a Send.
 */
export function payloadOfAsk(d: Json, a: Json): Json | null {
  const base = { event: 'decision.answered', decision_id: d.id, answered_at: a.at };
  const said = text(a.text);
  if (isReviseAsk(a)) return null;
  if (d.kind === 'slack_draft' || d.slack) {
    if (a.action === 'decline' || said === "Don't send") return { ...base, action: 'decline' };
    // Only an ask recorded from a Send (or an older one with no action, which only Send / Don't send could make) is a Send.
    if (a.action !== undefined && a.action !== 'send') return null;
    return { ...base, action: 'send', text: said };
  }
  if (a.kind === 'custom') return { ...base, answer: 'custom', answer_label: said, custom_text: said };
  const options: Json[] = Array.isArray(d.options) ? d.options : [];
  if (d.multiSelect) {
    const picked = options.filter((o) => said.split(', ').includes(o.label));
    if (picked.length) return { ...base, answer: picked.map((o) => o.id), answer_label: picked.map((o) => o.label) };
  }
  const one = options.find((o) => o.label === said);
  return one ? { ...base, answer: one.id, answer_label: one.label } : { ...base, answer: 'custom', answer_label: said, custom_text: said };
}

/**
 * Marks every card he answered but the board never closed (an "<id>:answer" ask exists, the card has no answer), from the newest such ask
 * (payloadOfAsk, settleDecision: an ask older than the card's latest revision does not count). Mutates `board`. Returns the ids.
 *
 * @example
 * ```ts
 * import { healAnswers } from './answered.ts'
 * const d = { id: 'd1', options: [{ id: 'yes', label: 'Yes' }] }
 * const board = { decisions: [d], asks: [{ id: 'd1:answer', item_key: 'decision:d1', kind: 'answer', text: 'Yes', at: '2026-12-01T00:00:00Z' }] }
 * assert.deepEqual(healAnswers(board), ['d1'])
 * assert.equal(d.answer.answer, 'yes')
 * assert.deepEqual(healAnswers(board), [])
 * ```
 */
export function healAnswers(board: Json): string[] {
  const healed: string[] = [];
  for (const d of Array.isArray(board.decisions) ? board.decisions : []) {
    if (d.answer) continue;
    const ask = (Array.isArray(board.asks) ? board.asks : []).filter((a: Json) => isDecisionAnswer(a, d.id)).sort((x: Json, y: Json) => (x.at < y.at ? -1 : 1)).pop();
    const p = ask ? payloadOfAsk(d, ask) : null;
    if (p && settleDecision(d, p)) healed.push(d.id);
  }
  return healed;
}
