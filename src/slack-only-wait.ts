// A ticket whose only open item is a Slack draft that was already sent waits on product, not on Eric. Planner replied --status waiting:eric on its
// answered plan cards (planner-rows-6258-plan, planner-rows-6274-reuse, ROWS-6296) while all that was left was the Slack reply, so they came back to his turn:
// "this plan is Essentially waiting on slack? Or is there another decision that you need from me?" (Dec 9 2026 12:37 PM ET; approved on
// eggbot-bots-planner-slack-turn, Dec 14 2026 10:12 AM ET). One rule for every bot: the sent-card rule (sentOut, src/card-lifecycle.ts) already keeps the sent
// draft itself off his turn, and this refuses the reopen of a card beside it.
import { ericsTurn } from './board-view.ts';
import { isStatement, sentOut } from './card-lifecycle.ts';
import { isSlackDraft } from './slack-draft.ts';

type Json = Record<string, any>;
const same = (a: unknown, b: unknown) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

/**
 * The sent Slack draft in this card's group that the group waits on, or null. It waits on product only while no card in the group (this one aside) is on
 * Eric's turn and the draft's thread has no reply handed over yet (replied: card ids in slack_reply_seen); a product reply is news for him.
 */
export function onlySlackLeft(board: Json, d: Json, replied: ReadonlySet<string>): Json | null {
  const mates = (Array.isArray(board.decisions) ? board.decisions : []).filter((c: Json) => c?.id !== d?.id && !c.superseded_by && !isStatement(c) && d?.group && same(c.group, d.group));
  const sent = mates.find((c: Json) => isSlackDraft(c) && sentOut(c) && !replied.has(String(c.id)));
  return sent && !mates.some((c: Json) => !sentOut(c) && ericsTurn(c, board).open) ? sent : null;
}

/**
 * Refusal for ab reply --status waiting:eric (no --question) that would put an answered card back on his turn while only a sent Slack draft is left
 * (onlySlackLeft). Returns the refusal text, or null.
 *
 * @example
 * ```ts
 * import { slackOnlyReplyError } from './slack-only-wait.ts'
 * const d = { id: 'plan-1', group: 'ticket:ROWS-1', answer: { answer: 'Go' } }
 * const sent = { id: 'slack-1', group: 'ticket:ROWS-1', kind: 'slack_draft', slack: { text: 'x' }, slack_posted: { at: 't' } }
 * const board = { decisions: [d, sent] }
 * assert.match(slackOnlyReplyError(board, d, 'waiting:eric', undefined, new Set()), /waits on product, not on Eric/)
 * assert.equal(slackOnlyReplyError(board, d, 'waiting:eric', undefined, new Set(['slack-1'])), null) // product replied: news for him
 * assert.equal(slackOnlyReplyError(board, d, 'done', undefined, new Set()), null)
 * ```
 */
export function slackOnlyReplyError(board: Json, d: Json | null | undefined, status: unknown, question: unknown, replied: ReadonlySet<string>): string | null {
  if (!d?.answer || question || String(status ?? '').trim().toLowerCase() !== 'waiting:eric') return null;
  const sent = onlySlackLeft(board, d, replied);
  return sent ? `card ${d.id} is answered and the only thing left on ${d.group} is the Slack message already sent on ${sent.id}, which waits on product, not on Eric. Report with ab reply ${d.id} "text" --status waiting:product (or done); a product reply wakes you, and a real new question for him is a new card.` : null;
}
