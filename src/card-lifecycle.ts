// One card lifecycle for every card kind on the board. The board server, bin/ab.mjs, the answer/heal/settle code
// (src/answered.ts, src/finding-notes.ts), ab context (src/context.ts) and the UI (ui/src/cardLifecycle.ts re-exports
// this file) all decide here, never per kind:
//
// - what Eric said: a final answer (an option, Send, Don't send, Post, Don't post, not relevant) or a note (his own
//   words to the bot: a written answer on a card, a revise note on a draft, a note on a review finding, a reply to a
//   thread or plan question). A revise note is a note that must never be read as Send;
// - when a card (or one finding, or one question) is cleared: his answer or note takes it off his turn and off the
//   board right away. There is no "waiting for the bot" state with an empty note box;
// - that a re-raise with the same id and a changed ask brings a card that his note cleared back fresh: his turn again,
//   an empty note box, his old note kept only as history (the asks). A final answer is never reopened: the bot raises a
//   new id for a genuinely new decision.
//
// A parked note is stored as pending_bot {at, note} on the card or the finding it is about (revise_pending is the older
// name on a draft card and is read the same way). A written answer on an ordinary card stays the card's answer
// (answer: "custom"), because bots take it as the answer; it is still a note here, so a changed re-raise reopens it.
//
// A parked note comes back to him when the bot replies on the card's thread (or the PR thread) without rewriting the
// draft and without --status (a --status reply keeps it parked): see handedBack / releaseHandedBack, applied on every read.
// "Is a review finding on his turn" is one rule, findingOnEricsTurn; Home, the Reviews tab and the PR status all use it.
//
// Pure and dependency-free: Node runs it with type stripping (server, ab) and Vite bundles it (UI), so it must stay
// erasable TypeScript with no imports.

type Json = Record<string, any>;

/** Every card kind the board has. Adding a kind here makes the lifecycle tests require a fixture for it. */
export const CARD_KINDS = [
  'decision',
  'slack_draft',
  'review_findings',
  'github_post',
  'comment_edit',
  'push',
  'undo_pass',
  'assistant',
  'thread_question',
  'plan_question',
] as const;
export type CardKind = (typeof CARD_KINDS)[number];

/**
 * A statement card (`ab say`): a bot's response to Eric that needs no answer. It lives in the same card document as every
 * other card (kind: "statement"), is never on his turn, and only leaves the board when he dismisses it (`ab clear`, the
 * same cleared state as any card). Every count of cards waiting on him goes through isYourTurn / isOpen, which exclude it.
 *
 * @example
 * ```ts
 * import { isStatement } from './card-lifecycle.ts'
 * assert.equal(isStatement({ id: 'x', kind: 'statement' }), true)
 * assert.equal(isStatement({ id: 'x' }), false)
 * assert.equal(isStatement(null), false)
 * ```
 */
export const isStatement = (d: Json | null | undefined): boolean => d?.kind === 'statement';

/** Engineer's "handling a new note" placeholder (src/pr-comment-card.ts, id engineer-prc-<pr>-<comment id>, kind statement): it belongs on that PR's row, not on Home. A re-raise of the same id as a real question is not a placeholder. */
export const isPrCommentPlaceholder = (d: Json | null | undefined): boolean => isStatement(d) && /^engineer-prc-/i.test(String(d?.id ?? ''));

/** Home lists only cards that ask Eric a real question: not a statement / FYI and not a handling placeholder. A re-raised engineer-prc-* question is included. The data is untouched. */
export const isHomeQuestion = (d: Json | null | undefined): boolean => !isStatement(d) && !isPrCommentPlaceholder(d);

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const ms = (v: unknown) => {
  const t = Date.parse(str(v));
  return Number.isFinite(t) ? t : NaN;
};

/**
 * An undo-pass card (`ab build undo-pass`): asks Eric to let the undo check (eric-skills hooks/bin/revert-check) pass the hunks it flagged on
 * one exact commit, once, and push it. That commit cannot be stamped until he says yes, so it is never a push card (no stamp needed to raise
 * it, never hidden for an unstamped sha) and goes stale only when a different sha is stamped or becomes the PR head (`ab stamp` / `ab heads`).
 *
 * @example
 * ```ts
 * import { isUndoPassCard } from './card-lifecycle.ts'
 * assert.equal(isUndoPassCard({ kind: 'undo_pass' }), true)
 * assert.equal(isUndoPassCard({ kind: 'push' }), false)
 * ```
 */
export const isUndoPassCard = (d: Json | null | undefined): boolean => d?.kind === 'undo_pass';
/** The option id of "Pass once and push": `ab undo-pass <sha>` reads only cards answered with it, and revert-check passes their hunks. */
export const UNDO_PASS_YES = 'pass-once-and-push';

/**
 * Which kind a decision card is (thread and plan questions live in an item's details, not in decisions). For naming
 * and tests only: no lifecycle rule below branches on it.
 */
export function cardKindOf(d: Json): CardKind {
  if (d.section === 'assistant') return 'assistant';
  if (isUndoPassCard(d)) return 'undo_pass';
  if (d.kind === 'slack_draft' || d.slack) return 'slack_draft';
  if (Array.isArray(d.post_comments) && d.post_comments.length > 0) return 'review_findings';
  if (str(d.current_text) && str(d.post_text)) return 'comment_edit';
  if (d.answers_comment || typeof d.post_text === 'string' || (Array.isArray(d.options) && d.options.some((o: Json) => typeof o?.post_text === 'string'))) return 'github_post';
  if (/\bpush(?:ed)?\b/i.test(`${d.title ?? ''} ${d.question ?? ''}`)) return 'push';
  return 'decision';
}

/**
 * The text a github_post card posts, when the board can post it for him: the card's post_text, else the first option's.
 * Null when there is nothing to edit and post (a 👍 with no text, a diff against an existing comment, per-finding review
 * comments, a Slack draft, or any other kind of card). The Post button always sends the text left in the field, not this.
 *
 * @example
 * ```ts
 * import { githubDraftOf } from './card-lifecycle.ts'
 * assert.equal(githubDraftOf({ answers_comment: 'https://github.com/o/r/pull/1#issuecomment-2', post_text: 'Fixed in abc123.' }), 'Fixed in abc123.')
 * assert.equal(githubDraftOf({ answers_comment: 'u', options: [{ label: 'Post', post_text: 'Thanks!' }] }), 'Thanks!')
 * assert.equal(githubDraftOf({ title: 'Merge it?', options: [{ label: 'Yes' }] }), null)
 * ```
 */
export function githubDraftOf(d: Json): string | null {
  if (cardKindOf(d) !== 'github_post') return null;
  const own = str(d.post_text) ? d.post_text : (Array.isArray(d.options) ? d.options : []).map((o: Json) => o?.post_text).find((t: unknown) => str(t));
  return typeof own === 'string' ? own : null;
}

// ---- What Eric said -------------------------------------------------------------------------------------------

/**
 * A revise note on a draft card: his words telling the bot what to change. Never an answer and never a Send.
 *
 * @example
 * ```ts
 * import { isRevise } from './card-lifecycle.ts'
 * assert.equal(isRevise({ event: 'decision.answered', action: 'revise', text: 'shorter' }), true)
 * assert.equal(isRevise({ event: 'decision.answered', action: 'send' }), false)
 * ```
 */
export const isRevise = (p: Json | null | undefined): boolean => p?.event === 'decision.answered' && p.action === 'revise';

/** An ask (board.asks entry) recorded from a revise note, under any id shape it was ever stored with. */
export const isReviseAsk = (a: Json | null | undefined): boolean =>
  !!a && (a.kind === 'revise' || a.action === 'revise' || /:revise:/.test(String(a.id ?? '')));

/**
 * The ask id of a revise note: its own id per note (never "<id>:answer"), so nothing reads it as the card's answer.
 *
 * @example
 * ```ts
 * import { reviseAskId } from './card-lifecycle.ts'
 * assert.equal(reviseAskId({ decision_id: 'd1', answered_at: '2026-12-01T10:00:00.000Z' }), 'd1:revise:2026-12-01T10:00:00.000Z')
 * ```
 */
export const reviseAskId = (p: Json): string => `${p.decision_id}:revise:${p.answered_at}`;

/** "Q3: ..." or "PROJ-12 Q3b. ...": words that answer a labelled plan or thread question. */
const QUESTION_LABEL = /^(?:[A-Z]+-\d+\s+)?Q\d+[a-z]?\s*[:.]/i;

export type Said = { said: 'answer' | 'note'; at: string; text: string; revise: boolean };

/**
 * What a board payload says, in lifecycle terms: a final answer, a note (his own words to the bot), or null (nothing
 * that clears anything, e.g. "Explain this better" or a plain message).
 */
export function saidOf(p: Json | null | undefined): Said | null {
  if (!p || typeof p !== 'object') return null;
  if (p.event === 'decision.answered') {
    const at = str(p.answered_at);
    if (isRevise(p)) return str(p.text) ? { said: 'note', at, text: str(p.text), revise: true } : null;
    if (p.action === 'send' || p.action === 'decline') return { said: 'answer', at, text: str(p.text), revise: false };
    if (p.answer === 'custom' || str(p.custom_text)) return { said: 'note', at, text: str(p.custom_text) || str(p.answer_label), revise: false };
    return { said: 'answer', at, text: Array.isArray(p.answer_label) ? p.answer_label.join(', ') : str(p.answer_label), revise: false };
  }
  if (p.event === 'decision.not_relevant') return { said: 'answer', at: str(p.cleared_at), text: 'Not relevant anymore', revise: false };
  if (p.event === 'review.answer') {
    if (p.action === 'note') return str(p.text) ? { said: 'note', at: str(p.answered_at), text: str(p.text), revise: false } : null;
    if (p.action === 'post' || p.action === 'skip') return { said: 'answer', at: str(p.answered_at), text: p.action, revise: false };
    return null;
  }
  // A message is a note on a question when it answers one: a reply to a thread question ('Answer to "<q>": ...') or a
  // plan question by its label ("Q3: ..."). Other messages are conversation and clear nothing.
  if (p.event === 'item.message' && (str(p.reply_to) || /^Answer to "/.test(str(p.text)) || QUESTION_LABEL.test(str(p.text)))) {
    return { said: 'note', at: str(p.sent_at ?? p.at), text: str(p.text), revise: false };
  }
  return null;
}

/** True when the payload gives the card a stored answer (an option, Send, Don't send, or a written answer). A revise never does. */
export const storesAnswer = (p: Json | null | undefined): boolean => p?.event === 'decision.answered' && !isRevise(p);

/**
 * An ask that is his note on a card (a written answer, a revise note, or a note on a review finding). Such a note clears
 * the card for good until the bot re-raises it, so the topic is done rather than "in progress".
 */
export function isCardNoteAsk(a: Json | null | undefined): boolean {
  if (!a || !String(a.item_key ?? '').startsWith('decision:')) return false;
  if (a.kind === 'custom' || isReviseAsk(a)) return true;
  return a.kind === 'review' && /:note:/.test(String(a.id ?? ''));
}

// ---- Thread questions that post ------------------------------------------------------------------------------

/** His reply to a thread question, as the board sends it: 'Answer to "<question>": <answer>'. */
const THREAD_ANSWER = /^Answer to "([\s\S]+?)": ([\s\S]+)$/;

/**
 * The thread question on item `key` that a reply 'Answer to "<q>": <answer>' answers (the newest live one with that text, else the newest),
 * and his answer. Null when the text is not in that shape or no question on the item has that text.
 *
 * @example
 * ```ts
 * import { threadAnswerOf } from './card-lifecycle.ts'
 * const b = { details: { 'pr:o/r/1': { thread: [{ question: { id: 'q1', text: 'Ship it?' } }] } } }
 * const r = threadAnswerOf(b, 'pr:o/r/1', 'Answer to "Ship it?": yes')
 * assert.equal(r.question.id, 'q1')
 * assert.equal(r.answer, 'yes')
 * assert.equal(threadAnswerOf(b, 'pr:o/r/1', 'just a message'), null)
 * ```
 */
export function threadAnswerOf(b: Json, key: string, text: string): { entry: Json; question: Json; answer: string } | null {
  const m = THREAD_ANSWER.exec(String(text ?? '').trim());
  if (!m) return null;
  const th: Json[] = [...(b?.details?.[key]?.thread ?? [])].reverse();
  const entry = th.find((t) => t?.question?.text === m[1] && !t.question.superseded_by) ?? th.find((t) => t?.question?.text === m[1]);
  return entry ? { entry, question: entry.question, answer: m[2].trim() } : null;
}

/**
 * A thread question by its id, with the item key it sits on (searches every item's details thread). Null when no item has it.
 *
 * @example
 * ```ts
 * import { threadQuestionById } from './card-lifecycle.ts'
 * const b = { details: { 'pr:o/r/1': { thread: [{ question: { id: 'q1', text: 'Ship it?' } }] } } }
 * assert.equal(threadQuestionById(b, 'q1').key, 'pr:o/r/1')
 * assert.equal(threadQuestionById(b, 'q9'), null)
 * ```
 */
export function threadQuestionById(b: Json, id: string): { key: string; entry: Json; question: Json } | null {
  for (const [key, det] of Object.entries((b?.details ?? {}) as Record<string, Json>)) {
    const entry = (Array.isArray(det?.thread) ? det.thread : []).find((t: Json) => t?.question?.id === id);
    if (entry) return { key, entry, question: entry.question };
  }
  return null;
}

/**
 * The thread's Post / Don't post block (ui/src/GithubDraft.tsx) answers 'Post\n<the text left in the field>', so an edited reply
 * reaches the poster inside the item message. Returns that answer word ('Post') and the edited text; any other answer comes back
 * trimmed as `words`, with no `text`.
 *
 * @example
 * ```ts
 * import { threadPostWords } from './card-lifecycle.ts'
 * assert.deepEqual(threadPostWords('Post\nEdited reply'), { words: 'Post', text: 'Edited reply' })
 * assert.deepEqual(threadPostWords(" Don't post "), { words: "Don't post" })
 * ```
 */
export function threadPostWords(answer: string): { words: string; text?: string } {
  const m = /^(Post)\n([\s\S]+)$/i.exec(String(answer ?? '').trim());
  return m && m[2].trim() ? { words: 'Post', text: m[2].trim() } : { words: String(answer ?? '').trim() };
}

/**
 * Whether his answer on a question picks the option that posts its text: the option holding post_text, else one labelled Post (never Don't post).
 * The block's own Post (with or without an edited text) posts whenever the question carries post_text, whatever its options are labelled.
 */
export function picksPost(q: Json, answer: string): boolean {
  const words = threadPostWords(answer).words;
  if (/^post$/i.test(words) && typeof q?.post_text === 'string') return true;
  const opt = (Array.isArray(q?.options) ? q.options : []).find((o: Json) => str(o?.label) && o.label.trim().toLowerCase() === words.toLowerCase());
  return !!opt && (!!str(opt.post_text) || (/^post\b/i.test(opt.label.trim()) && !/don.?t post/i.test(opt.label)));
}

// ---- Card, finding and question state -------------------------------------------------------------------------

/** His note parked with the bot on a card or a finding, if any (revise_pending is the older name on draft cards). */
export function noteOf(x: Json | null | undefined): { at: string; note: string } | undefined {
  if (x?.pending_bot && str(x.pending_bot.note)) return x.pending_bot;
  if (x?.revise_pending && str(x.revise_pending.note)) return x.revise_pending;
  return undefined;
}

/** When the thing was last (re)asked: a card's updated_at (else created_at), a finding's revision_at, a question's asked_at. */
export function revisionOf(x: Json | null | undefined): string {
  if (!x) return '';
  const stamps = [str(x.updated_at) || str(x.created_at), str(x.revision_at), str(x.asked_at)].filter((s) => Number.isFinite(ms(s)));
  return stamps.sort((a, b) => ms(a) - ms(b)).pop() ?? '';
}

/** Words given at `at` count for the thing as it is now: not older than its latest re-ask. Unknown times count. */
export function countsFor(at: unknown, x: Json | null | undefined): boolean {
  const t = ms(at);
  const rev = ms(revisionOf(x));
  return !Number.isFinite(t) || !Number.isFinite(rev) || t >= rev;
}

/** The time a browser-local record was made: a stored answer ({payload}), a local note, or a bare {at}. */
function localAt(rec: unknown): string | undefined {
  if (!rec || typeof rec !== 'object') return undefined;
  const r = rec as Json;
  return str(r.payload?.answered_at) || str(r.answered_at) || str(r.at) || undefined;
}

/**
 * Cleared: off his turn and off the board. The board has his answer, the card is settled (a review card with every
 * finding settled), his note is parked with the bot, the board already sent its text (sentOut), or this browser has an
 * answer or note for the card as it is now (`local`, when given). A re-raise after a note makes `local` stale, so the fresh card shows.
 *
 * @example
 * ```ts
 * import { isCleared } from './card-lifecycle.ts'
 * assert.equal(isCleared({ id: 'd1' }), false)
 * assert.equal(isCleared({ id: 'd1', answer: { answer: 'yes' } }), true)
 * assert.equal(isCleared({ id: 'd1', posted: { url: 'u' } }), true)
 * const card = { id: 'd1', updated_at: '2026-12-02T00:00:00Z' }
 * assert.equal(isCleared(card, { at: '2026-12-01T00:00:00Z' }), false) // local answer predates the re-raise
 * assert.equal(isCleared(card, { at: '2026-12-03T00:00:00Z' }), true)
 * ```
 */
export function isCleared(d: Json, local?: unknown): boolean {
  if (d.answer || d.settled || noteOf(d) || sentOut(d)) return true;
  if (local === undefined) return false;
  return countsFor(localAt(local), d);
}

/**
 * The board already sent the card's text (a GitHub comment: posted; a Slack message: slack_posted): the card's action is done
 * and nothing is left for him on it, so it is cleared even without an answer, and a re-raise or a waiting:eric reply never
 * reopens it (engineer-prc-2095-4861008319-ptr came back as "Posted to GitHub" with nothing to do after a waiting:eric reply,
 * Dec 10 2026 12:24 PM ET). A new ask goes in a reply --question or a new card.
 */
export const sentOut = (d: Json | null | undefined): boolean => Boolean(d?.posted || d?.slack_posted);

/** The one terminal refusal for reopening a sent card (exit 4): what to do instead when there is something new to ask. */
export const sentOutReason = (d: Json): string =>
  `was already ${d.posted ? 'posted to GitHub' : 'sent to Slack'}${d.posted?.url ? ' (' + d.posted.url + ')' : ''}, so nothing is left for Eric on it and it never comes back to his turn. ` +
  'To ask him something new, reply with --question (plus --answers-comment and --post-text for another GitHub reply), or raise a new card. ' + TERMINAL_TAIL;

/** His turn on a card: not cleared, given this browser's local record for it. Staleness (SHA moved, superseded) is the caller's. */
export const isYourTurn = (d: Json, local?: unknown): boolean => !isStatement(d) && !isCleared(d, local);

/** The key a browser remembers "I just answered this" under: a re-asked card, finding or question gets a new key. */
export const turnKey = (uid: string, rev?: string): string => (rev ? `${uid}@${rev}` : uid);

/** A finding is done for good (posted or skipped on GitHub): notes no longer park on it. */
const doneItem = (x: Json) => x.status === 'posted' || x.status === 'skipped';

/**
 * A reply card whose drafted GitHub comments (post_comments) are all posted or skipped is finished, even with no top-level answer: Eric answered
 * on the comment rows and the board sent them (the same rule src/rewake.ts isClosed uses for a ":all" ask). False for a card with no post_comments.
 * rows-backend#2446: engineer-prc-2446-5050320855-reply, posted Dec 24 2026, kept the conflict "waiting on Eric's card" until Dec 29.
 *
 * @example
 * ```ts
 * import { postCommentsDone } from './card-lifecycle.ts'
 * assert.equal(postCommentsDone({ id: 'r', post_comments: [{ status: 'posted' }, { status: 'skipped' }] }), true)
 * assert.equal(postCommentsDone({ id: 'r', post_comments: [{ status: 'posted' }, { status: 'draft' }] }), false)
 * assert.equal(postCommentsDone({ id: 'q', question: 'Keep it?' }), false)
 * assert.equal(postCommentsDone({ id: 'r', post_comments: [] }), false)
 * ```
 */
export const postCommentsDone = (d: Json | null | undefined): boolean =>
  Array.isArray(d?.post_comments) && d.post_comments.length > 0 && d.post_comments.every((c: Json) => !!c && doneItem(c));

/**
 * Parks his note on a card or a finding: pending_bot {at, note}. Skips answered or finished things, blank notes, notes
 * older than the thing's latest re-ask, and notes older than one already parked. True when it changed the thing.
 */
export function parkNote(x: Json | undefined, at: unknown, note: unknown): boolean {
  if (!x || x.answer || doneItem(x)) return false;
  const words = str(note);
  const t = ms(at);
  if (!words || !Number.isFinite(t)) return false;
  // A finding's rewrite stamp is exclusive (a note at the same instant was about the old draft); a card's raise time is not.
  if (x.revision_at && t <= ms(x.revision_at)) return false;
  if (!countsFor(at, { updated_at: x.updated_at, created_at: x.created_at })) return false;
  const kept = noteOf(x);
  if (kept && (ms(kept.at) > t || (ms(kept.at) === t && kept.note === words))) return false;
  x.pending_bot = { at: new Date(t).toISOString(), note: words };
  delete x.revise_pending;
  return true;
}

/**
 * The board tried to post his answer to GitHub and GitHub refused it for good for this very answer (auto_post.for is answered.at): it went back to the
 * bot that wrote it to re-anchor and re-queue. It is never his turn again (Eric, Dec 10 2026 12:08 PM ET: "I click post, so I gave you my approval").
 */
export const postFailed = (f: Json | null | undefined): boolean =>
  !!f && f.answered?.action === 'post' && f.auto_post?.state === 'failed' && !!f.auto_post.for && f.auto_post.for === f.answered.at && f.status !== 'posted' && f.status !== 'skipped';

/**
 * The code under an open drafted comment changed on a newer PR head (row.code_changed {head, at}, set by src/review-stale-drafts.ts or
 * a failed post with reason anchor_changed). It is QA's to recheck: hidden from Eric (no Post, no card) until QA re-raises it
 * (the field is cleared) or marks it addressed (settled). Never deleted, never skipped by the hide itself.
 */
export const hiddenFromEric = (f: Json | null | undefined): boolean => !!f && !!f.code_changed && !doneItem(f);

/** A finding is on his turn: not posted or skipped, not hidden (code changed), not answered on its row, and no live parked note. Once he tapped Post it is the board's
 *  (queued, held for a commit, or handed back to the bot), never his again. */
export const findingOnEricsTurn = (f: Json | null | undefined): boolean => !!f && !doneItem(f) && !hiddenFromEric(f) && !f.answered && !noteOf(f);

/** True when a thread has a plain bot message (no --status) after `at`: the bot answered the note without rewriting. */
export const botRepliedAfter = (thread: unknown, at: unknown): boolean => {
  const t = ms(at);
  return Array.isArray(thread) && thread.some((e: Json) => e?.from === 'bot' && !e.status && Number.isFinite(t) && ms(e.at) > t);
};

/** Hands a parked note back (deletes pending_bot) when a thread has a bot reply after it. True when it released. */
export function releaseHandedBack(x: Json | undefined, ...threads: unknown[]): boolean {
  const n = noteOf(x);
  if (!x || !n || !threads.some((t) => botRepliedAfter(t, n.at))) return false;
  clearNote(x);
  return true;
}

/**
 * Drops any parked note (a final answer or the bot's rewrite answered it): deletes pending_bot and revise_pending in place.
 *
 * @example
 * ```ts
 * import { clearNote } from './card-lifecycle.ts'
 * const d = { id: 'd1', pending_bot: { at: '2026-12-01T00:00:00Z', note: 'shorter' }, revise_pending: { at: 'x', note: 'y' } }
 * clearNote(d)
 * assert.deepEqual(d, { id: 'd1' })
 * ```
 */
export function clearNote(x: Json | undefined): void {
  if (!x) return;
  delete x.pending_bot;
  delete x.revise_pending;
}

/**
 * Carries the lifecycle state of one card, finding or question across the bot's update of it (`next` is the bot's copy
 * and never brings lifecycle fields of its own). Unchanged: his parked note and the re-ask stamp stay. Changed: the note
 * is dropped (the bot answered it) and, when `stamp.now` is given, that field marks the re-ask so older words stop counting.
 * Mutates `next` only.
 *
 * @example
 * ```ts
 * import { carryItem } from './card-lifecycle.ts'
 * const prev = { pending_bot: { at: '2026-12-01T00:00:00Z', note: 'why?' }, revision_at: '2026-11-30T00:00:00Z' }
 * const same = { body: 'x' }
 * carryItem(prev, same, false, { field: 'revision_at' })
 * assert.equal(same.pending_bot.note, 'why?')
 * assert.equal(same.revision_at, '2026-11-30T00:00:00Z')
 * const rewritten = { body: 'y' }
 * carryItem(prev, rewritten, true, { field: 'revision_at', now: new Date('2026-12-02T00:00:00Z') })
 * assert.equal(rewritten.pending_bot, undefined)
 * assert.equal(rewritten.revision_at, '2026-12-02T00:00:00.000Z')
 * ```
 */
export function carryItem(prev: Json | undefined, next: Json, changed: boolean, stamp?: { field: 'revision_at' | 'asked_at'; now?: Date }): void {
  clearNote(next);
  if (!prev) return;
  if (!changed) {
    const n = noteOf(prev);
    if (n && !doneItem(next) && !next.answer) next.pending_bot = n;
    // The bot's copy may drop the stamp; keep it so a later heal still knows the note was handled.
    if (stamp && prev[stamp.field] && !next[stamp.field]) next[stamp.field] = prev[stamp.field];
  } else if (stamp?.now) next[stamp.field] = stamp.now.toISOString(); // always now: a stamp the bot copied back would be stale
}

/**
 * The bot re-asked this finding or question in place (a rewrite): his parked note is answered and older words stop counting.
 * Mutates `x`: drops the parked note and sets `field` (default revision_at) to `now`.
 *
 * @example
 * ```ts
 * import { reaskItem } from './card-lifecycle.ts'
 * const q = { pending_bot: { at: '2026-12-01T00:00:00Z', note: 'why?' } }
 * reaskItem(q, new Date('2026-12-02T00:00:00Z'), 'asked_at')
 * assert.deepEqual(q, { asked_at: '2026-12-02T00:00:00.000Z' })
 * ```
 */
export function reaskItem(x: Json, now: Date, field: 'revision_at' | 'asked_at' = 'revision_at'): void {
  clearNote(x);
  x[field] = now.toISOString();
}

/** The fields that make up what a card asks him. A re-raise that changes any of them is a new ask. */
export const ASK_FIELDS = [
  'title', 'question', 'context', 'details', 'options', 'multiSelect', 'slack', 'post_text', 'current_text', 'answers_comment',
  'what_happens_after', 'glance', 'rule', 'seen', 'proposed_fix', 'fixes', 'svg', 'video', 'sha',
] as const;

/** True when the re-raised card asks something different from the stored one. */
export function askChanged(prev: Json, next: Json): boolean {
  const pick = (d: Json) => JSON.stringify(ASK_FIELDS.map((k) => (d[k] === undefined ? null : d[k])));
  return pick(prev) !== pick(next);
}

/** A card his note cleared (a written answer or a parked note), as opposed to one he gave a final answer on. */
export const clearedByNote = (d: Json): boolean => Boolean(noteOf(d)) || (Boolean(d.answer) && d.answer.answer === 'custom');

/** The one wording of a terminal raise refusal (answered, cleared, archived, identical resubmit): stop, never re-ask under another id
 *  (Eric, Dec 10 2026 10:20 AM ET: already-answered and duplicate refusals are terminal outcomes, not invitations to retry). */
export const TERMINAL_TAIL = 'Terminal (exit 4): do not retry, and do not raise the same ask under another id. To report on the card, use ab reply <id> "text" --status <working|done|waiting:eric>.';

export type Reraise = { ok: true; reopened: boolean } | { ok: false; rule: string; reason: string };

/**
 * A bot raising a card id that may already be on the board. `next` is the bot's copy; its lifecycle fields are reset
 * here. A final answer refuses (never restore an answered decision). A card his note cleared comes back fresh when the
 * ask changed (reopened: the caller retires the old answer asks with retireAnswerAsks), and is refused (answered) or
 * keeps the note parked (unanswered) when nothing he would read changed.
 */
export function reraise(prev: Json | undefined, next: Json): Reraise {
  delete next.answer;
  delete next.settled;
  clearNote(next);
  if (!prev) return { ok: true, reopened: false };
  if (sentOut(prev)) return { ok: false, rule: 'already_sent', reason: sentOutReason(prev) };
  const changed = askChanged(prev, next);
  if (prev.answer) {
    if (!clearedByNote(prev)) return { ok: false, rule: 'answered', reason: 'is already answered; never restore an answered decision. ' + TERMINAL_TAIL };
    if (!changed) return { ok: false, rule: 'answered_note_unchanged', reason: 'is already answered with his note and this re-raise changes nothing he would read (question, context, options or draft). ' + TERMINAL_TAIL };
    return { ok: true, reopened: true };
  }
  const n = noteOf(prev);
  if (n && !changed) {
    next.pending_bot = n;
    return { ok: true, reopened: false };
  }
  return { ok: true, reopened: Boolean(n) };
}

/**
 * After a reopen: his old answer asks for the card keep their words and time (history) under a retired id, so the
 * answer heal and the "same ask twice" check never read them as an answer to the fresh card. Renames each `<id>:answer` ask of
 * item decision:<id> in board.asks to `<id>:answer:<its at>`, in place. Returns the new ids.
 *
 * @example
 * ```ts
 * import { retireAnswerAsks } from './card-lifecycle.ts'
 * const board = { asks: [{ id: 'd1:answer', item_key: 'decision:d1', at: '2026-12-01T00:00:00Z' }, { id: 'd2:answer', item_key: 'decision:d2', at: 't' }] }
 * assert.deepEqual(retireAnswerAsks(board, 'd1'), ['d1:answer:2026-12-01T00:00:00Z'])
 * assert.equal(board.asks[1].id, 'd2:answer')
 * ```
 */
export function retireAnswerAsks(board: Json, id: string): string[] {
  const out: string[] = [];
  for (const a of Array.isArray(board.asks) ? board.asks : []) {
    if (a?.item_key === `decision:${id}` && a.id === `${id}:answer`) {
      a.id = `${id}:answer:${a.at}`;
      out.push(a.id);
    }
  }
  return out;
}

/** The --status values a bot reply on an answered card must carry (ab reply refuses one without, rule reply_needs_status). */
export const REPLY_STATUSES = 'working, done, passed:assistant, passed:ops or waiting:<who> (waiting:eric puts the card back on his turn)';

/**
 * A bot reply on a card he already answered must say where things stand (--status), so a "waiting on you" never hides on a
 * closed card (reviewer-rings sat 14 hours, Dec 2 2026). A reply that asks him a question (--question) already asks.
 * Returns the refusal text, or null when the reply is fine.
 *
 * @example
 * ```ts
 * import { replyStatusError } from './card-lifecycle.ts'
 * const answered = { id: 'd1', answer: { answer: 'yes' } }
 * assert.match(replyStatusError(answered, undefined, undefined), /^card d1 is already answered, so a reply on it needs --status/)
 * assert.equal(replyStatusError(answered, 'done', undefined), null)
 * assert.equal(replyStatusError({ id: 'd2' }, undefined, undefined), null)
 * ```
 */
export function replyStatusError(d: Json | null | undefined, status: unknown, question: unknown): string | null {
  if (!d?.answer || str(status) || str(question)) return null;
  return `card ${d.id} is already answered, so a reply on it needs --status: ${REPLY_STATUSES}`;
}

/**
 * A waiting:eric reply (no --question) on a card whose text the board already sent: refused terminally (rule already_sent), never reopened.
 * Returns the refusal text, or null when the reply is fine.
 *
 * @example
 * ```ts
 * import { sentOutReplyError } from './card-lifecycle.ts'
 * const sent = { id: 'd1', posted: { url: 'https://github.com/o/r/pull/1#issuecomment-2' } }
 * assert.match(sentOutReplyError(sent, 'waiting:eric', undefined), /^card d1 was already posted to GitHub/)
 * assert.equal(sentOutReplyError(sent, 'waiting:eric', 'New question?'), null)
 * assert.equal(sentOutReplyError(sent, 'done', undefined), null)
 * ```
 */
export function sentOutReplyError(d: Json | null | undefined, status: unknown, question: unknown): string | null {
  if (!d || str(question) || str(status).toLowerCase() !== 'waiting:eric' || !sentOut(d)) return null;
  return `card ${d.id} ${sentOutReason(d)}`;
}

/**
 * A bot reply tagged waiting:eric on an answered card puts the card back on his turn (Home and In flight) at `at`: the old
 * answer moves to reopened.answer, its asks are retired (retireAnswerAsks) and updated_at / reraised_at move so an older
 * answer or claim never closes the card again. His next answer closes it as usual. Only new replies do this, never history.
 * A reply that asks a question (`question`) never reopens: the question is already his turn, and a reopen asked the same
 * thing twice on one card, where answering the question left the card open (ROWS-5016, Dec 9 2026).
 * Never reopens a superseded card or one whose text the board already sent (sentOut). Mutates `d` and board.asks; true when it reopened.
 *
 * @example
 * ```ts
 * import { reopenForEric } from './card-lifecycle.ts'
 * const d = { id: 'd1', answer: { answer: 'yes', at: '2026-12-01T00:00:00Z' } }
 * const board = { decisions: [d], asks: [{ id: 'd1:answer', item_key: 'decision:d1', at: '2026-12-01T00:00:00Z' }] }
 * assert.equal(reopenForEric(board, d, 'waiting:eric', '2026-12-02T00:00:00Z'), true)
 * assert.equal(d.answer, undefined)
 * assert.equal(d.reopened.answer.answer, 'yes')
 * assert.equal(board.asks[0].id, 'd1:answer:2026-12-01T00:00:00Z')
 * assert.equal(reopenForEric(board, d, 'waiting:eric', '2026-12-03T00:00:00Z'), false) // no answer left to reopen
 * ```
 */
export function reopenForEric(board: Json, d: Json | undefined, status: unknown, at: string, question?: unknown): boolean {
  if (!d?.answer || d.superseded_by || question || str(status).toLowerCase() !== 'waiting:eric' || sentOut(d)) return false;
  d.reopened = { at, answer: d.answer };
  delete d.answer;
  delete d.settled;
  clearNote(d);
  d.updated_at = at;
  d.reraised_at = at;
  retireAnswerAsks(board, d.id);
  return true;
}

/**
 * Does a final claim made at `claimAt` (another client already answered this card id) still close the card as it is now?
 * A re-raise replaces the card (ab stamps reraised_at = now, and only a re-raise does: updated_at also moves on an
 * answer), so a claim made on an earlier copy never closes the new one. Two clients answering the same current copy
 * still race: the later claim is at or after the stamp. Unknown times keep the claim.
 */
export function claimClosesCard(claimAt: unknown, card: Json | null | undefined): boolean {
  const t = ms(claimAt);
  const re = ms(card?.reraised_at);
  return !(Number.isFinite(t) && Number.isFinite(re) && t < re);
}

/**
 * What the owner bot is told when Eric answers a card that is already closed (answered, cleared, archived, replaced): his
 * words verbatim, and plainly that the card stays closed and this is not its answer.
 */
export const closedCardNote = (card: { id: string; title: string }, text: string): string =>
  `ANSWER ON A CLOSED CARD: Eric answered card "${card.title}" (${card.id}) after it was closed. The card stays closed and this is not stored as its answer. His words, verbatim:\n${text}`;

/** The reason the app's "Not relevant anymore" control gives `ab clear`; a clear with it is Eric's own dismissal, not a bot rewording a card. */
export const NOT_RELEVANT_REASON = 'not relevant';
