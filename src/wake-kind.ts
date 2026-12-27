// What kind of wake a payload is, and the one text every wake starts with. Pure (its one import is src/item-brief.ts for the brief lines): src/context.ts (slimPayload),
// src/bot-wake.ts (wakeBot) and src/ui-routes.ts (the answer forward) all use it, so no path invents its own header.
//
// act: the bot has work to do (an answer from Eric, a comment on his PR). Its instruction starts with ACT_HEADER, then one line per item
//      with the exact id the bot must act on, and the payload has a structured `items` array. Each item is followed to proof (src/rewake.ts).
// fyi: a status notice. Its instruction starts with FYI_HEADER and nothing is followed.

import { wakeBriefLines } from './item-brief.ts';

type Json = Record<string, any>;

export type WakeKind = 'act' | 'fyi';
/** One thing a wake asks a bot to handle. key: card id (decision:<id>), ticket:<id>, or prc:<repo>/<pr>:<comment id>. ref: the plain line the bot reads. proof: the exact `ab say --ref` that counts. */
export type WakeItem = { key: string; kind: string; ref: string; link: string | null; proof?: string };

export const ACT_HEADER = 'ACTION REQUIRED in this run: this is not an FYI. Work each item below before ending; staying silent is a failure.';
export const ACT_PROOF = 'Proof for each item is a card reply (`ab reply <id> --status ...`) or `ab say --ref <key>`.';
export const FYI_HEADER = 'FYI (no action required):';

/** The wake kind of every event the board sends a bot. An event not listed here is act: nothing the board sends is a silent background notice by accident. */
export const WAKE_OF: Record<string, WakeKind> = {
  'decision.answered': 'act', // Eric's answer on a card
  'item.message': 'act', // Eric's note on a card, ticket or PR
  'decision.clarify': 'act', // "Explain this better"
  'review.answer': 'act', // Post / note on a drafted review finding
  'ask.rewake': 'act', // a re-wake of an act item
  'bot.rewake': 'act', // a re-wake of a watcher item (the target's own kind is used when it was fyi)
  'pr.watch': 'act', // reviewer / teammate / Bugbot comments and reviews, failed checks on Eric's PRs
  'pr.attention': 'act', // changes requested, open human threads, failing checks
  'pr.review_push': 'act', // new commits on a PR QA reviews: refresh the draft review
  'pr.opened': 'act', // one of Eric's PRs was opened (or reopened): QA reviews it
  'pr.ready_check': 'act', // one of Eric's drafts may be ready now (its checks went green, or its base PR merged): QA marks it ready or says what blocks it
  'slack.reply': 'act', // a reply in a product thread
  'board.nudge': 'act', // Eric pressed Nudge
  'resource.alert': 'act', // untracked: triage, no per-item proof exists
  'bot.stuck': 'act', // items the board stopped following (stuck after the re-wake, or the bot is silent): still the bot's, nothing follows this wake
  'board.failure': 'act', // something on the board failed (src/failure-hook.ts): Grok Bot triages and works out how to prevent it
  'wake.batch': 'act', // several held wakes to one bot sent as one (src/bot-wake.ts flushHeldWakes); fyi when every one was fyi
  'task.answered': 'act',
  'task.message': 'act',
  'decision.not_relevant': 'fyi', // the card is closed
  'slack.sent': 'fyi', // the board already posted it
};

/** Events whose `text` is the script's own summary (Eric's words in `text` are never touched). */
const TEXT_WAKES = new Set(['pr.watch', 'pr.review_push', 'pr.opened', 'pr.ready_check', 'resource.alert']);

/**
 * The wake kind of a payload: WAKE_OF[p.event], else "act".
 *
 * @example
 * ```ts
 * import { wakeOf } from './wake-kind.ts'
 * assert.equal(wakeOf({ event: 'slack.sent' }), 'fyi')
 * assert.equal(wakeOf({ event: 'something.new' }), 'act')
 * ```
 */
export const wakeOf = (p: Json): WakeKind => WAKE_OF[String(p?.event)] ?? 'act';

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const slug = (t: unknown) => String(t ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '') || 'untitled';

/** The detail key an item.message is stored under (the board's asks, bin/ab.mjs askOfBase, use the same). Section "item" carries the key
 *  itself: a note on a question whose key has no section of its own (prc:, chk:, other wake keys) once landed under ticket:<id> (Dec 10 2026).
 *  Otherwise by item_section: tickets → ticket:<id>, decision → decision:<id>, waiting → waiting:<title slug>, a PR link → pr: (mypr: for
 *  section "mine") <repo>/<n>, else <section>:<title slug>.
 *
 * @example
 * ```ts
 * import { itemMessageKey } from './wake-kind.ts'
 * assert.equal(itemMessageKey({ item_section: 'tickets', item_id: 'ROWS-1' }), 'ticket:ROWS-1')
 * assert.equal(itemMessageKey({ item_section: 'mine', item_link: 'https://github.com/ROWSHR/rows-backend/pull/12' }), 'mypr:rows-backend/12')
 * assert.equal(itemMessageKey({ item_section: 'item', item_id: 'prc:rows-backend/12:34' }), 'prc:rows-backend/12:34')
 * ```
 */
export function itemMessageKey(p: Json): string {
  const sec = p.item_section;
  if (sec === 'item' && typeof p.item_id === 'string' && /^[a-z]+:\S/.test(p.item_id)) return p.item_id;
  const m = /github\.com\/[^/]+\/([\w.-]+)\/pull\/(\d+)/.exec(String(p.item_link ?? p.item_id ?? ''));
  return sec === 'tickets' ? `ticket:${p.item_id}` : sec === 'decision' ? `decision:${p.item_id}` : sec === 'waiting' ? `waiting:${slug(p.item_title)}` : m ? `${sec === 'mine' ? 'mypr' : 'pr'}:${m[1]}/${m[2]}` : `${sec}:${slug(p.item_title)}`;
}

/**
 * The item an answer-type payload from Eric is about, by the same key the board stores the ask under (bin/ab.mjs askOfBase). Null for events that are not about one item.
 * Handles item.message (kind note), decision.answered / decision.not_relevant (kind answer), decision.clarify (kind clarify) and review.answer (kind review).
 *
 * @example
 * ```ts
 * import { itemOfEvent } from './wake-kind.ts'
 * const a = itemOfEvent({ event: 'decision.answered', decision_id: 'd1', question: 'Merge it?' })
 * assert.deepEqual([a.key, a.kind, a.link], ['decision:d1', 'answer', null])
 * assert.equal(itemOfEvent({ event: 'item.message', item_section: 'tickets', item_id: 'ROWS-1', item_title: 'Fix it' }).key, 'ticket:ROWS-1')
 * assert.equal(itemOfEvent({ event: 'review.answer', repo: 'widgets', pr: 7, action: 'post', comment_id: 'c1' }).key, 'pr:widgets/7')
 * assert.equal(itemOfEvent({ event: 'ci.failed' }), null)
 * ```
 */
export function itemOfEvent(p: Json): WakeItem | null {
  const e = p?.event;
  if (e === 'item.message') {
    const key = itemMessageKey(p);
    return { key, kind: 'note', ref: `${key} – Eric's note on "${String(p.item_title ?? key).slice(0, 80)}"`, link: str(p.item_link) };
  }
  if (e === 'decision.answered' || e === 'decision.clarify' || e === 'decision.not_relevant') {
    const key = `decision:${p.decision_id}`;
    // An answered card refuses a bare ab reply (rule reply_needs_status), so the answer line names the flag up front (Planner refusal, Dec 2 2026 12:52 PM ET).
    const hint = e === 'decision.answered' ? ` (answered card: ab reply ${p.decision_id} needs --status done|working|waiting:eric, or a --question)` : '';
    return { key, kind: e === 'decision.clarify' ? 'clarify' : 'answer', ref: `${key} – Eric's ${e === 'decision.clarify' ? 'request to explain' : 'answer on'} "${String(p.question ?? p.decision_id).slice(0, 80)}"${hint}`, link: str(p.card_ref) };
  }
  if (e === 'review.answer') {
    const key = str(p.card_id) ? `decision:${p.card_id}` : `pr:${p.repo}/${p.pr}`;
    return { key, kind: 'review', ref: `${key} – Eric's ${p.action ?? 'note'} on ${p.repo}#${p.pr} comment ${p.comment_id}`, link: str(p.pr_link) };
  }
  return null;
}

/**
 * Where an item goes in a wake: Eric's own words first (an answer, his note, "explain this better"), then merge conflicts, then everything else, and CI
 * results and failed checks last (Engineer sat on his answer and a conflict for an hour while it worked CI notices, Dec 10 2026; card eggbot-wake-order-ci-queued).
 */
const itemRank = (i: WakeItem): number =>
  ['answer', 'note', 'clarify'].includes(i.kind) ? 0
  : i.kind === 'conflict' || /^blk:.*:conflict:/.test(i.key) ? 1
  : ['ci_result', 'check'].includes(i.kind) || /^(?:ci|chk):/.test(i.key) ? 3
  : 2;

/** The items in wake order: ranked by itemRank, each rank keeping the order it came in. */
export const wakeOrder = <T extends WakeItem>(items: T[]): T[] => items.map((i, n) => [i, n] as const).sort((x, y) => itemRank(x[0]) - itemRank(y[0]) || x[1] - y[1]).map(([i]) => i);

/**
 * The header block of a wake: the kind's header, then one line per item (`- <ref> <link>`), then (for act) what counts as proof and, when the
 * bot is known, the fresh-session line and the exact `ab brief <item> --bot <bot>` per PR or card item (src/item-brief.ts).
 */
export function wakeHeader(kind: WakeKind, items: WakeItem[], bot?: string | null): string {
  const ordered = wakeOrder(items);
  const lines = [kind === 'act' ? ACT_HEADER : FYI_HEADER, ...ordered.map((i) => `- ${i.ref}${i.link && !i.ref.includes(i.link) ? ` ${i.link}` : ''}`)];
  if (kind === 'act') lines.push(ACT_PROOF, ...wakeBriefLines(ordered.map((i) => i.key), bot));
  return lines.join('\n');
}

/**
 * The payload as the bot gets it: `wake`, the structured `items` (in wake order, each with its `ab say --ref` proof; set for every act
 * wake), and an instruction that starts with the header block. For the script-summary events (pr.watch, pr.review_push, pr.opened,
 * pr.ready_check, resource.alert) a `text` field starts with the header too; Eric's words in `text` are never touched. A payload whose
 * instruction already starts with a header only gets `wake` set, so applying this twice is safe. Pure.
 *
 * @example
 * ```ts
 * import { withWake, ACT_HEADER } from './wake-kind.ts'
 * const w: any = withWake({ event: 'item.message' }, 'act', [{ key: 'ticket:ROWS-1', kind: 'note', ref: 'ticket:ROWS-1 note', link: null }])
 * assert.equal(w.wake, 'act')
 * assert.ok(w.instruction.startsWith(ACT_HEADER + '\n- ticket:ROWS-1 note'))
 * assert.equal(w.items[0].proof, 'ab say --ref ticket:ROWS-1')
 * ```
 */
export function withWake<P extends Json>(p: P, kind: WakeKind = wakeOf(p), items: WakeItem[] = [], bot: string | null = str(p.to_bot)): P & { wake: WakeKind } {
  if (typeof p.instruction === 'string' && (p.instruction.startsWith(ACT_HEADER) || p.instruction.startsWith(FYI_HEADER))) return { ...p, wake: kind };
  const header = wakeHeader(kind, items, bot);
  const out: Json = { ...p, wake: kind };
  if (items.length || kind === 'act') out.items = wakeOrder(items).map(({ key, kind: k, ref, link }) => ({ key, kind: k, ref, link, proof: `ab say --ref ${key}` }));
  out.instruction = typeof p.instruction === 'string' && p.instruction ? `${header}\n\n${p.instruction}` : header;
  if (typeof p.text === 'string' && TEXT_WAKES.has(String(p.event))) out.text = `${header}\n\n${p.text}`;
  return out as P & { wake: WakeKind };
}
