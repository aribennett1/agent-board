// A free-text note on a review finding ("Send to assistant") takes the finding off Eric's turn: the server stores the note
// on the finding as pending_bot {at, note}. It stays off his turn until the bot rewrites the draft (a changed body, or
// ab review-status --body / --answer-to-question) or posts or skips it; then pending_bot is gone and he is asked again.
// A plain bot reply on the card or PR thread (no --status) also hands it back, on read (hydrateRows).

import { botRepliedAfter, carryItem, parkNote, saidOf } from './card-lifecycle.ts';

type Json = Record<string, any>;

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * The finding number on a per-comment review card: its n (a positive integer), else #N in the label, else its 1-based place in the list (`index` + 1).
 *
 * @example
 * ```ts
 * import { findingNumber } from './finding-notes.ts'
 * assert.equal(findingNumber({ n: 3 }, 0), 3)
 * assert.equal(findingNumber({ label: '#2 c5' }, 0), 2)
 * assert.equal(findingNumber({}, 4), 5)
 * ```
 */
export function findingNumber(c: Json, index: number): number | null {
  if (Number.isInteger(c.n) && c.n > 0) return c.n;
  const m = /#(\d+)\b/.exec(String(c.label ?? ''));
  return m ? Number(m[1]) : index + 1;
}

const isNote = (p: Json) => p.event === 'review.answer' && saidOf(p)?.said === 'note';

// One finding's note parks through the shared card lifecycle (pending_bot), like a revise note on a card.
const park = (c: Json | undefined, p: Json): boolean => parkNote(c, p.answered_at, p.text);

/** Parks the finding a review.answer note is about. Handles per-comment cards (card_id) and drafted reviews (repo, pr, comment id). */
export function markNotePending(board: Json, p: Json): boolean {
  if (!isNote(p)) return false;
  if (text(p.card_id)) {
    const d = (Array.isArray(board.decisions) ? board.decisions : []).find((x: Json) => x.id === p.card_id);
    if (!d || d.answer || !Array.isArray(d.post_comments)) return false;
    const n = Number(p.finding ?? p.comment_id);
    return park(d.post_comments.find((c: Json, i: number) => findingNumber(c, i) === n), p);
  }
  if (!text(p.repo) || p.comment_id === 'pr') return false;
  const r = (Array.isArray(board.reviews) ? board.reviews : []).find((x: Json) => x.repo === p.repo && x.pr === p.pr);
  return park(r?.comments?.find((c: Json) => c.id === String(p.comment_id)), p);
}

/**
 * The bot's update of a draft. `next` comes from the bot and never carries pending_bot itself; a comment whose body is
 * unchanged keeps the parked note, a rewritten one drops it (and on a card, revision_at marks the rewrite so older notes
 * no longer count). keyOf gives the same key for the same finding in both lists. With `stampRewrite`, a rewritten finding gets
 * revision_at = `now`; without it a rewrite keeps no stamp. Mutates `next` (carryItem).
 *
 * @example
 * ```ts
 * import { carryPendingBot } from './finding-notes.ts'
 * const note = { at: '2026-12-01T00:00:00Z', note: 'shorter' }
 * const prev = [{ n: 1, body: 'a', pending_bot: note }, { n: 2, body: 'b', pending_bot: note }]
 * const next = [{ n: 1, body: 'a' }, { n: 2, body: 'b, rewritten' }]
 * carryPendingBot(prev, next, (c) => c.n, new Date('2026-12-02T00:00:00Z'), true)
 * assert.equal(next[0].pending_bot.note, 'shorter') // unchanged body keeps the note
 * assert.equal(next[1].pending_bot, undefined)
 * assert.equal(next[1].revision_at, '2026-12-02T00:00:00.000Z')
 * ```
 */
export function carryPendingBot(prev: Json[] | undefined, next: Json[], keyOf: (c: Json, i: number) => unknown, now: Date = new Date(), stampRewrite = false): void {
  next.forEach((c, i) => {
    const was = (prev ?? []).find((q, j) => keyOf(q, j) === keyOf(c, i));
    carryItem(was, c, was !== undefined && was.body !== c.body, { field: 'revision_at', ...(stampRewrite ? { now } : {}) });
  });
}

const sortAt = (a: Json, b: Json) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);

/**
 * Parks every open finding whose latest word from him is a note (older boards never stored the state). Returns "<card id>:<n>" / "<repo>#<pr>:<id>" labels.
 * Skips answered cards, a card with a "<id>:all:" ask, a finding already parked, and a note the bot already replied to on that item's thread.
 * The note text is the ask text after its first ": ". Mutates `board`.
 *
 * @example
 * ```ts
 * import { healNotes } from './finding-notes.ts'
 * const f = { n: 1, body: 'x' }
 * const board = { decisions: [{ id: 'qa-7', post_comments: [f] }], asks: [{ id: 'qa-7:1:note:1', kind: 'review', text: 'Finding 1: shorter please', at: '2026-12-01T00:00:00Z' }] }
 * assert.deepEqual(healNotes(board), ['qa-7:1'])
 * assert.deepEqual(f.pending_bot, { at: '2026-12-01T00:00:00.000Z', note: 'shorter please' })
 * ```
 */
export function healNotes(board: Json): string[] {
  const asks: Json[] = (Array.isArray(board.asks) ? board.asks : []).filter((a: Json) => a.kind === 'review' && typeof a.id === 'string').sort(sortAt);
  const parked: string[] = [];
  const lastWord = (prefix: string) => asks.filter((a) => a.id.startsWith(prefix)).pop();
  // A bot reply on the same item after his note means the bot took that batch; drafts rewritten before revision_at
  // existed carry no stamp, and parking them hid a finding that was already his turn again (rows-backend#1994 c3).
  const repliedAfter = (key: string, at: string) => botRepliedAfter(board.details?.[key]?.thread, at);
  const parkFrom = (c: Json, ask: Json | undefined, label: string, key: string) => {
    if (!ask || !/:note:/.test(ask.id) || c.pending_bot || repliedAfter(key, ask.at)) return;
    const tail = String(ask.text).includes(': ') ? String(ask.text).slice(String(ask.text).indexOf(': ') + 2) : String(ask.text);
    if (park(c, { answered_at: ask.at, text: tail })) parked.push(label);
  };
  for (const d of Array.isArray(board.decisions) ? board.decisions : []) {
    if (d.answer || !Array.isArray(d.post_comments)) continue;
    d.post_comments.forEach((c: Json, i: number) => {
      const n = findingNumber(c, i);
      const word = lastWord(`${d.id}:${n}:`);
      const all = asks.find((a) => a.id.startsWith(`${d.id}:all:`));
      if (!all) parkFrom(c, word, `${d.id}:${n}`, `decision:${d.id}`);
    });
  }
  for (const r of Array.isArray(board.reviews) ? board.reviews : []) {
    for (const c of r.comments ?? []) parkFrom(c, lastWord(`review:${r.repo}#${r.pr}:${c.id}:`), `${r.repo}#${r.pr}:${c.id}`, `pr:${r.repo}/${r.pr}`);
  }
  return parked;
}
