// The board posts an approved GitHub comment itself. When Eric taps Post on a github_post card (a PR comment or a reply in a review
// thread, with its text in an editable field), the server posts HIS text (what was left in the field) to GitHub as him through gh,
// and no bot is woken. Modelled on src/slack-send.ts; it shares its target/post shape so src/ui-routes.ts treats both alike.
// - Where it goes: answers_comment.url ending #discussion_r<id> is a reply in that review thread (POST pulls/{pr}/comments/{id}/replies);
//   anything else is a PR comment (POST issues/{pr}/comments). The repo and PR come from answers_comment, else the card's PR link or group.
//   With no thread in answers_comment, a prc card's thread is read off the card (destinationOf): checked against the PR's review comments first,
//   posted top-level only when GitHub confirms a top-level comment with that id on the PR, and held back to its bot when unclear (ab answers-comment).
// - Safe to repeat: a card with posted via board is never posted again; one post per card at a time (in-process lock); before every POST the
//   thread's comments are listed and an identical one by the same user is adopted instead of posting twice.
// - A reply that claims a fix ("Done", "Fixed in {commit}") must name a commit that is on the PR branch on GitHub (src/fix-claim.ts). With no commit
//   yet the Post is saved, Engineer is woken once to build it (ab fix-sha), and nothing is posted; with a commit GitHub does not have on the branch
//   yet the reply is held (card.post_hold) and the sweep posts it by itself once the commit lands.
// - Post is Eric's approval, so a GitHub error never comes back to him (src/post-retry.ts): transient errors keep the reply queued (post_hold reason retry,
//   with backoff in next_at) and the sweep retries it forever; an auth failure also leaves one deduped notice; any other 4xx goes back once to the bot
//   that wrote the card (post_hold reason returned) with post_failed in the payload. Only his own input errors (blank text, no PR) are refused (422).
// - A thread reply on Eric's own PR (author aribennett1) then resolves its review thread, unless answers_comment.resolve is false (a question to the
//   reviewer); a teammate's thread is never resolved. A failed resolve is an activity line, never a re-post (src/review-threads.ts).
// - State lives on the card, written through `ab`: posted {url, id, by, via: board, text, at} on success; post_hold while queued or handed back.
// - A thread question with post_text (a bot's ab reply --question on a PR comment item) is the same thing: his Post on it ('Answer to "<q>": Post')
//   goes through this same path under the question's id, and ab posted/post-hold/send-error/fix-sha write the question. Engineer's Post on
//   prc:rows-backend/2365:4865303493 (Dec 10 2026 4:35 PM ET) was only forwarded as a message and never posted.
// - A thumbs-up (his answer "Thumbs up only" on a github_post card with no post_text, or a note "Just thumbs up the message" listed in
//   REACTION_TAPS) is a +1 reaction on that review comment (POST pulls/comments/{id}/reactions through the same gh runner), from the 60 s sweep. It is
//   approved by his own answer (one approval per card, text 👍), adopts a +1 of his already on the comment, and resolves the thread under the same rule
//   as a reply (his own PR, resolve not false). rows-backend#2104 r4919057877 and #2328 r4918955649, Dec 14 2026 2:48 PM ET.
//   From Dec 29 2026 3 PM ET it also covers a card that has a draft reply, a custom answer that is only a thumbs-up ("Just thumbs up", 👍, +1; never
//   "thumbs up but ..."), and such an answer to a thread question on a PR comment item; that custom text is never posted as a reply
//   (engineer-prc-2745-5090556215, Dec 29 2026 3:22 PM ET).
// - An app that still showed a single-reply card as a review (its text has the word 'review') sent his tap as review.answer {card_id, action post|skip}
//   instead of decision.answered; that Post posts and that Don't post declines the same way (engineer-prc-2014-4908229021 and engineer-prc-2446-4907238272,
//   Dec 14 2026 2:01 PM ET). The sweep also finds such taps that never posted (tappedPostOf) and posts them once, approved at the tap's own time.
// - A card write (post-hold, posted, send-error) that finds the board busy is retried (src/ab-retry.ts), and the sweep posts every reply he approved at
//   least 3 minutes ago that is neither posted nor held (unpostedApprovals), restoring his answer from the approval when it was never stored
//   (GB-340: engineer-prc-2745-5090545589 lost both writes to the board lock, Dec 29 2026 3:22 PM ET, and never posted). That sweep also adopts his
//   reply posted by hand when it differs only by a longer or shorter abbreviation of the same commit sha (sameBodyModuloSha; Engineer posted it as
//   comment 5091082305 with "Fixed in e2f8c351d7." at 4:00 PM ET), and never posts into a thread he already replied in after approving with other text:
//   it writes one activity line per card saying the reply needs a look instead.

import type { DatabaseSync } from 'node:sqlite';
import { cardKindOf, countsFor, githubDraftOf, hiddenFromEric, noteOf, picksPost, threadAnswerOf, threadPostWords, threadQuestionById } from './card-lifecycle.ts';
import { itemMessageKey } from './wake-kind.ts';
import { classify, type GhRunner, normalizeBody, OWNER, realGh, sameBody } from './review-auto-post.ts';
import { cardPr, hydrateRows } from './review-rows.ts';
import { errText } from './gh.ts';
import { holdMessage, onPrBranch, resolveFix } from './fix-claim.ts';
import { threadIds } from './reply-target.ts';
import { commentIdOf, prcThreadOf } from './comment-ids.ts';
import { backoffMs, HELD_NEXT_AT, isDue, nextTryAt, postErrorKind, retryAfterHintMs } from './post-retry.ts';
import { isHeldError, writesOpenFor } from './github-writes.ts';
import { waitsOnDescription } from './github-held.ts';
import { ghAuthBlocker } from './blocker-card.ts';
import { recordActivity } from './activity.ts';
import { NOTICE_TAIL } from './notices.ts';
import { resolveNote, resolveReplyThread, type ResolveOutcome } from './review-threads.ts';
import { APPROVAL_ENFORCED_AT, approvedFor, approveMessage, changedAfterApproval, hasAnyApproval, markAttempt, type ApprovalRow } from './message-approval.ts';
import { runAbRetrying } from './ab-retry.ts';

type Json = Record<string, any>;

const THUMBS_TEXT = '👍'; // the text his approval of a reaction is recorded under (the reaction itself is GitHub's +1)
const MAX_TEXT = 65_000; // GitHub's comment limit is 65536 characters

export type PostOutcome =
  | { ok: true; id: string; url: string; text: string; adopted: boolean; duplicate: boolean; card_id: string; resolve?: ResolveOutcome }
  | { ok: true; held: 'needs_sha' | 'not_on_branch' | 'retry' | 'returned'; card_id: string }
  | { ok: false; error: string }
  | { ok: null; skipped: 'inflight' }
  /** Sweep only: Eric already replied in that thread after his approval with other text, so nothing is posted (the reply may be on GitHub already). */
  | { ok: null; skipped: 'replied_by_hand'; url: string; card_id: string };

/** A commit sha as written in a reply: 7 to 40 hex characters standing alone. */
const SHA_RUN = /\b[0-9a-f]{7,40}\b/gi;

/**
 * The same comment text, ignoring whitespace, except that a commit sha may be written as a different-length abbreviation of the same commit
 * (one a prefix of the other, both at least 7 hex characters). Engineer's hand-posted "Fixed in e2f8c351d7." is the board's "Fixed in e2f8c35."
 * (engineer-prc-2745-5090545589, comment 5091082305, Dec 29 2026 4:00 PM ET). Takes the two bodies; returns whether they are the same reply.
 *
 * @example
 * ```ts
 * import { sameBodyModuloSha } from './github-post.ts'
 * assert.equal(sameBodyModuloSha('Fixed in e2f8c351d7.\n', 'Fixed  in e2f8c35.'), true)
 * assert.equal(sameBodyModuloSha('Fixed in e2f8c351d7.', 'Fixed in e2f8c36.'), false)
 * assert.equal(sameBodyModuloSha('Fixed in e2f8c3.', 'Fixed in e2f8c35.'), false)
 * ```
 */
export function sameBodyModuloSha(a: unknown, b: unknown): boolean {
  const x = normalizeBody(a), y = normalizeBody(b);
  if (x === y) return true;
  const xs = x.match(SHA_RUN) ?? [], ys = y.match(SHA_RUN) ?? [];
  if (!xs.length || xs.length !== ys.length) return false;
  if (x.split(SHA_RUN).join('\u0000') !== y.split(SHA_RUN).join('\u0000')) return false;
  return xs.every((s, i) => { const p = s.toLowerCase(), q = ys[i].toLowerCase(); return p.startsWith(q) || q.startsWith(p); });
}

export type GithubSendDeps = {
  db: DatabaseSync;
  /** Runs `ab` (the same runner the UI routes use); posted and send-error write the card. */
  runAb: (args: string[], stdin?: string) => Promise<{ code: number | null; timedOut?: boolean }>;
  /** Waits between retries of a card write that found the board busy (src/ab-retry.ts); default 1 s, 3 s. */
  abRetryDelaysMs?: readonly number[];
  gh?: GhRunner;
  /** Hands a reply GitHub refused for good back to the bot that wrote it (the routes' forward). */
  wake?: (payload: Json) => Promise<unknown>;
  now?: () => Date;
  /** Retry a queued reply in-process once its first short backoff is up (off in tests). */
  quickRetry?: boolean;
};

class Fail extends Error {
  maybePosted: boolean;
  constructor(message: string, maybePosted = false) {
    super(message);
    this.maybePosted = maybePosted;
  }
}

const flatten = (text: string): Json[] => {
  const v = JSON.parse(text || '[]');
  return (Array.isArray(v) ? v.flat() : []).filter((x) => x && typeof x === 'object');
};

/**
 * Where the card's comment goes: repo (without owner), PR number, and the review comment it replies to (if it is a thread reply). The thread is
 * answers_comment.url's `#discussion_r<id>`, which always wins; when that URL names no comment (or there is no answers_comment), the prc card
 * (`engineer-prc-<pr>-<comment>`, `qa-prc-...`, src/comment-ids.ts prcThreadOf) names it: the comment its context presents as answered, else its
 * id. So the reply goes in that thread, never top-level (#2024 and #2903 replies posted top-level, Dec 30 2026) and never in a sibling thread the
 * id happens to name (engineer-prc-2446-5090251032 answers discussion_r5102664819). Such a guessed thread, or an answers_comment raise filled
 * the same way (no author or body, the prcThreadOf URL), is `inferred: true`: the poster checks it is a review comment before replying, and
 * posts top-level when it is a top-level comment on that PR (engineer-prc-2869-8235797648). `ambiguous` lists the comments when the card
 * presents several and none is its id: replyTo is null and the poster posts nothing. A URL naming a top-level comment or review stays top-level.
 * Message approvals (src/message-approval.ts approvedFor) match on card id and text, not on this destination, so the fallback needs no re-approval.
 *
 * @example
 * ```ts
 * import { destinationOf } from './github-post.ts'
 * const ref = 'https://github.com/ROWSHR/rows-backend/pull/2845'
 * assert.deepEqual(destinationOf({ id: 'engineer-prc-2845-5102681160', card_ref: ref }), { repo: 'rows-backend', pr: 2845, replyTo: '5102681160', inferred: true })
 * assert.deepEqual(destinationOf({ id: 'x', card_ref: ref }), { repo: 'rows-backend', pr: 2845, replyTo: null })
 * assert.deepEqual(destinationOf({ id: 'engineer-prc-2845-1', card_ref: ref, answers_comment: { pr: 2845, url: ref + '#discussion_r7' } }), { repo: 'rows-backend', pr: 2845, replyTo: '7' })
 * assert.deepEqual(destinationOf({ id: 'engineer-prc-2845-1', card_ref: ref, context: `[A](${ref}#discussion_r2):\n> a\n\n[B](${ref}#discussion_r3):\n> b` }).ambiguous, ['2', '3'])
 * ```
 */
export function destinationOf(card: Json): { repo: string; pr: number; replyTo: string | null; inferred?: true; ambiguous?: string[] } | null {
  const a = card.answers_comment ?? {};
  const where = cardPr(card);
  const repo = String(a.repo ?? '').replace(/^[^/]+\//, '') || where?.repo;
  const pr = Number.isInteger(Number(a.pr)) && Number(a.pr) > 0 ? Number(a.pr) : where?.pr;
  if (!repo || !pr) return null;
  const reply = /#discussion_r(\d+)/.exec(String(a.url ?? ''))?.[1] ?? null;
  const filled = !!reply && blank(a.author) && blank(a.body); // the shape raise's inferPrcAnswersComment writes
  const prc = !commentIdOf(a.url) || filled ? prcThreadOf(card) : null;
  if (reply) return { repo, pr, replyTo: reply, ...(filled && prc?.url === a.url ? { inferred: true as const } : {}) };
  if (!prc || prc.pr !== pr) return { repo, pr, replyTo: null };
  return prc.commentId === null ? { repo, pr, replyTo: null, ambiguous: prc.ambiguous } : { repo, pr, replyTo: prc.commentId, inferred: true };
}

const blank = (v: unknown): boolean => typeof v !== 'string' || v.trim() === '';

/** The destination a message approval is recorded under (src/message-approval.ts): the PR, and the thread when it is a reply. */
const destinationKey = (dest: { repo: string; pr: number; replyTo: string | null }): string => `github:${dest.repo}#${dest.pr}${dest.replyTo ? ':r' + dest.replyTo : ''}`;

/** The card id a Post (verb 'post') or Don't post (verb 'decline') is about: his decision.answered, or the review.answer an app sent when it showed the card as a review. */
function answeredCardId(p: Json, verb: 'post' | 'decline'): string | null {
  if (p?.event === 'decision.answered' && p.action === (verb === 'post' ? 'send' : 'decline') && typeof p.decision_id === 'string') return p.decision_id;
  if (p?.event === 'review.answer' && p.action === (verb === 'post' ? 'post' : 'skip') && typeof p.card_id === 'string') return p.card_id;
  return null;
}

/** The cards Eric said yes to posting from their recorded taps (Dec 14 2026 2:19 PM ET "yes", for his 2:01 and 2:02 PM taps, #2024's added when Engineer reported it too); another unposted tap is his call, not this list's. */
export const CATCH_UP_CARDS: ReadonlySet<string> = new Set(['engineer-prc-2014-4908229021', 'engineer-prc-2446-4907238272', 'engineer-prc-2024-4912606273-2', 'engineer-prc-2446-4907238264']);

/** His recorded tap on a github_post card that never posted: the card's last ask is a Post ("Finding #1: Post", from an app that showed it as a review) that is still current for the card. Null otherwise. */
function tappedPostOf(b: Json, d: Json): { at: string } | null {
  // A note that only re-sends the card's own reply (his 2:33 PM resend on engineer-prc-2446-4907238264) restates the Post, so it does not hide the tap.
  const draft = githubDraftOf(d);
  const resend = (a: Json) => a?.kind === 'note' && !!draft && String(a.text ?? '').trimEnd().endsWith(draft.trim());
  const mine = ((b.asks ?? []) as Json[]).filter((a) => (a?.item_key === 'decision:' + d.id || String(a?.ref ?? '').startsWith(d.id + ':')) && !resend(a)).sort((x, y) => String(x.at).localeCompare(String(y.at)));
  const last = mine[mine.length - 1];
  return last && /^Finding #\d+(?: \([^)]*\))?: Post$/.test(String(last.text)) && countsFor(last.at, d) ? { at: String(last.at) } : null;
}

/** His words that ask for a thumbs-up and nothing else ("Thumbs up only", "Just thumbs up the message", 👍). */
const THUMBS = /thumbs?[- ]?up|👍/i;

/** An option label that means thumbs up (not a skip or a don't). */
const thumbsOption = (label: unknown): boolean => THUMBS.test(String(label ?? '')) && !/skip|don.?t/i.test(String(label));

/**
 * Typed words that are a thumbs-up and nothing else: "thumbs up", "Just thumbs up", "thumbs up only", "just a thumbs up", 👍 (any skin tone), "+1", "just +1".
 * Case-insensitive; surrounding whitespace and trailing punctuation are ignored. Anything more ("thumbs up but change X", "no thumbs up") is not.
 */
const thumbsOnly = (text: unknown): boolean =>
  /^(?:(?:just|only)\s+)?(?:an?\s+)?(?:👍[\u{1F3FB}-\u{1F3FF}]?|\+1|thumbs?[- ]?up)(?:\s+only)?$/iu.test(String(text ?? '').trim().replace(/[\s.!?,;:]+$/u, ''));

/**
 * Thumbs-ups only counted from here on: a typed one (custom text, a thread answer) or an option on a card that also has a draft reply. Older such answers
 * (e.g. a Dec 16 2026 custom answer) are never newly reacted to; a no-draft card's thumbs-up option counts whenever it was given. engineer-prc-2745-5090556215
 * ("Just thumbs up", Dec 29 2026 3:22 PM ET) added no +1.
 */
const TYPED_THUMBS_FROM = Date.parse('2026-12-29T20:00:00Z');
const fromCutoff = (at: unknown): boolean => Date.parse(String(at ?? '')) >= TYPED_THUMBS_FROM;

/** Notes (not option answers) where he said just a thumbs-up: the card, and the ask (board.asks) that holds his words. Checked against that ask's text. */
export const REACTION_TAPS: readonly { card: string; ask: string }[] = [{ card: 'engineer-prc-2328-4918955649', ask: 'engineer-prc-2328-4918955649:1:note:2026-12-14T19:43:42.001Z' }];

export type Reaction = { card: Json; repo: string; pr: number; commentId: string; at: string };

/** A card's answer that is a thumbs-up: his chosen option says thumbs up, or (answer 'custom') his typed text is only a thumbs-up. */
function thumbsAnswer(d: Json): boolean {
  const a = d?.answer;
  if (!a) return false;
  if (a.answer === 'custom') return thumbsOnly(String(a.custom_text ?? '').trim() || a.answer_label);
  return thumbsOption((d.options ?? []).find((o: Json) => o?.id === a.answer || o?.label === a.answer_label)?.label);
}

/**
 * Every thumbs-up he asked for on a review comment (answers_comment.url ending #discussion_r<id>): an answered github_post card whose chosen option says thumbs up
 * or whose custom text is only a thumbs-up, a thread question on a PR comment item whose recorded answer is one, and each REACTION_TAPS note on a review finding.
 * Only a no-draft card's option counts at any time; the rest count from TYPED_THUMBS_FROM.
 */
function reactionsOf(b: Json): Reaction[] {
  const out: Reaction[] = [];
  const add = (card: Json, url: unknown, at: unknown) => {
    const commentId = /#discussion_r(\d+)/.exec(String(url ?? ''))?.[1], where = cardPr(card);
    if (commentId && where && typeof at === 'string') out.push({ card, ...where, commentId, at });
  };
  for (const d of b.decisions ?? []) {
    const a = d?.answer;
    if (!a || cardKindOf(d) !== 'github_post' || !thumbsAnswer(d)) continue;
    const always = a.answer !== 'custom' && githubDraftOf(d) === null; // today's case: a no-draft card's thumbs-up option
    if (always || fromCutoff(a.answered_at)) add(d, d.answers_comment?.url, a.answered_at);
  }
  // A thread question on a PR comment item (prc:<repo>/<pr>:<comment>) that answers a review comment: his recorded answer (ask reply_to the question) is a thumbs-up.
  for (const [key, det] of Object.entries((b.details ?? {}) as Record<string, Json>)) {
    if (!key.startsWith('prc:')) continue;
    for (const t of Array.isArray(det?.thread) ? det.thread : []) {
      const q = t?.question;
      if (!q?.id || q.superseded_by || !/#discussion_r\d+/.test(String(q.answers_comment?.url ?? ''))) continue;
      const ans = ((b.asks ?? []) as Json[]).filter((x) => x?.reply_to === q.id && typeof x.text === 'string').sort((x, y) => String(x.at).localeCompare(String(y.at))).pop();
      const words = ans ? threadPostWords(ans.text).words : '';
      const picked = (q.options ?? []).find((o: Json) => String(o?.label ?? '').trim().toLowerCase() === words.toLowerCase());
      if (ans && fromCutoff(ans.at) && (thumbsOnly(words) || thumbsOption(picked?.label))) add(questionCard(key, t, q), q.answers_comment.url, ans.at);
    }
  }
  for (const t of REACTION_TAPS) {
    const d = (b.decisions ?? []).find((x: Json) => x?.id === t.card), ask = (b.asks ?? []).find((x: Json) => x?.id === t.ask);
    const n = Number(String(ask?.ref ?? '').slice(t.card.length + 1));
    if (d && ask && THUMBS.test(String(ask.text).slice(String(ask.text).indexOf(': ') + 2))) add(d, (d.post_comments ?? []).find((f: Json, i: number) => (Number.isInteger(f.n) ? f.n : i + 1) === n)?.url, ask.at);
  }
  return out;
}

/** A thread question seen as a github_post card: its id, the bot that asked it as raised_by, and the item's PR as group (prc:<repo>/<pr>:<comment>). */
function questionCard(key: string, entry: Json, q: Json): Json {
  const pr = /^prc?:([\w.-]+)\/(\d+)/.exec(key);
  return { ...q, ...(typeof entry.bot === 'string' && !q.raised_by ? { raised_by: entry.bot } : {}), ...(pr ? { group: `pr:${pr[1]}/${pr[2]}` } : {}) };
}

/** Everything the board posts to GitHub itself: the cards, then every thread question that carries post_text. */
function postables(b: Json): Json[] {
  const qs = Object.entries((b.details ?? {}) as Record<string, Json>).flatMap(([key, det]) =>
    (Array.isArray(det?.thread) ? det.thread : []).filter((t: Json) => t?.question?.id).map((t: Json) => questionCard(key, t, t.question)));
  return [...(b.decisions ?? []), ...qs.filter((q) => githubDraftOf(q) !== null)];
}

/** A Don't post (or a decline) on the card. */
const declined = (a: Json | undefined): boolean => !!a && (a.action === 'decline' || a.answer === 'skip' || /don.?t post/i.test(String(a.answer_label ?? '')));

/** GB-340: a reply he approved (Post) that is neither posted nor held is picked up by the sweep this long after his tap, from approvals at most UNPOSTED_WINDOW_MS old. */
export const UNPOSTED_AFTER_MS = 3 * 60_000;
const UNPOSTED_WINDOW_MS = 7 * 24 * 3600_000;

/** His stored answer on a github_post card is a Post: Post to GitHub (action send), or an option that posts (post_text, or a label like "Fix and post the reply"), picked or typed as its label. Never a thumbs-up or a decline. */
function postAnswer(d: Json): boolean {
  const a = d?.answer;
  if (!a || declined(a) || thumbsAnswer(d)) return false;
  if (a.action === 'send' || a.answer === 'send') return true;
  const said = String((a.answer === 'custom' ? a.custom_text ?? a.answer_label : a.answer_label) ?? '').trim().toLowerCase();
  const opt = ((d.options ?? []) as Json[]).find((o) => (a.answer !== 'custom' && o?.id === a.answer) || String(o?.label ?? '').trim().toLowerCase() === said);
  return !!opt && (!!opt.post_text || (/\bpost\b/i.test(String(opt.label)) && !/don.?t|\bnot\b|skip/i.test(String(opt.label))));
}

/** Anything he sent on the card after `at` (a note, a decline, another answer): his later word wins over restoring an older Post. */
const saidAfter = (b: Json, d: Json, at: string): boolean =>
  ((b.asks ?? []) as Json[]).some((a) => (a?.item_key === 'decision:' + d.id || String(a?.ref ?? '').startsWith(d.id + ':') || a?.reply_to === d.id) && String(a.at) > at);

/**
 * The board's GitHub poster for github_post cards and thread questions with post_text, built on `deps` (db, ab runner, gh, wake, clock).
 * Returns { target, post, sweep, declinesQuietly }: target reads a Post payload into { cardId, text }; post(cardId, text, { wake, sweep }) posts or adopts
 * once and returns a PostOutcome (posted, held, refused, or skipped: 'inflight' for a concurrent tap, 'replied_by_hand' with the url of his own later
 * reply when the unposted-approvals sweep finds the thread already answered with other text); sweep() is the 60 s retry/catch-up pass and returns how many posted.
 * @no-example needs a board database, an ab runner and a gh runner; exercised end to end in test/github-post.test.ts
 */
export function makeGithubSend(deps: GithubSendDeps) {
  const gh = deps.gh ?? realGh;
  const inflight = new Set<string>();
  let me: string | null = null;
  const now = deps.now ?? (() => new Date());

  const board = (): Json | null => {
    const row = deps.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    try { return row ? hydrateRows(JSON.parse(row.json)) : null; } catch { return null; }
  };
  const cardOf = (id: string): Json | undefined => {
    const b = board();
    if (!b) return undefined;
    const d = (b.decisions ?? []).find((x: Json) => x?.id === id);
    if (d) return d;
    const q = threadQuestionById(b, id);
    return q ? questionCard(q.key, q.entry, q.question) : undefined;
  };
  // post-hold / posted / send-error: a busy board (lock, timeout) is retried, and a write still lost is logged loudly (GB-340).
  const writeCard = (args: string[]) => runAbRetrying(deps.runAb, args, { delays: deps.abRetryDelaysMs, db: deps.db, what: `${args[0]} on ${args[1]}`, now });

  async function whoami(): Promise<string> {
    if (!me) me = (await gh(['api', 'user', '--jq', '.login'])).trim();
    if (!me) throw new Fail('gh did not report a login');
    return me;
  }

  /** Null when the reply's commit is on the PR branch; otherwise the reply is held (and, with no commit at all, the bot is told to build one) or, on a closed PR, refused. */
  async function holdUnlessOnBranch(card: Json, dest: { repo: string; pr: number }, fx: ReturnType<typeof resolveFix>, body: string, wake: boolean): Promise<PostOutcome | null> {
    const hold = async (reason: 'needs_sha' | 'not_on_branch', sha: string | null): Promise<PostOutcome> => {
      const prior = card.post_hold;
      const same = prior && prior.reason === reason && (prior.sha ?? null) === sha && prior.text === body;
      if (!same) await writeCard(['post-hold', card.id, '--reason', reason, '--message', holdMessage(reason, sha), '--text', body, ...(sha ? ['--sha', sha] : [])]);
      // No commit yet: the bot that wrote it hears his Post once, to build and push (ab fix-sha); later sweeps wake nobody.
      if (wake && reason === 'needs_sha' && prior?.reason !== 'needs_sha') await wakeBot(card, body, {});
      return { ok: true, held: reason, card_id: card.id };
    };
    if (!fx.sha) return hold('needs_sha', null);
    const check = await onPrBranch(gh, OWNER, dest.repo, dest.pr, fx.sha);
    if (check.state === 'on_branch') return null;
    if (check.state === 'closed') {
      // Permanent, so it goes back to the bot like any other refusal; never to Eric.
      return afterGithubError(card, body, Object.assign(new Error(`HTTP 410: the PR closed before commit ${fx.sha.slice(0, 7)} reached it`), { status: 410 }));
    }
    return hold('not_on_branch', fx.sha);
  }

  /**
   * Whether comment `id` is a top-level comment on PR `pr` (GET issues/comments/{id}, read-only): 'top_level' when its issue is that PR, 'elsewhere'
   * when GitHub has no such comment (404) or it is on another issue. Any other failure throws a Fail, so the reply stays queued and is retried.
   */
  async function topLevelCommentOn(repo: string, pr: number, id: string): Promise<'top_level' | 'elsewhere'> {
    let c: Json;
    try { c = JSON.parse(await gh(['api', `repos/${OWNER}/${repo}/issues/comments/${id}`])); } catch (e) {
      if ((e as any)?.status === 404) return 'elsewhere';
      throw new Fail(`Could not check whether comment ${id} is a top-level comment on ${repo}#${pr}: ${errText(e)}`);
    }
    return new RegExp(`/issues/${pr}$`).test(String(c?.issue_url ?? '')) ? 'top_level' : 'elsewhere';
  }

  /** Holds an approved reply whose destination the card does not settle and hands it back once to the bot that wrote it; nothing is posted. */
  async function returnUnclear(card: Json, body: string, why: string): Promise<PostOutcome> {
    const fix = `ab answers-comment ${card.id} --url <the comment's URL> --bot ${typeof card.raised_by === 'string' ? card.raised_by : '<bot>'}`;
    await writeCard(['post-hold', card.id, '--reason', 'returned', '--message', `Not posted: the board can't tell which comment this answers (${why}). Name it with ${fix}.`.slice(0, 300), '--text', body]);
    if (card.post_hold?.reason !== 'returned') await wakeBot(card, body, { post_failed: { detail: 'unclear_destination', next: `Not posted because ${why}. Find the comment this reply answers and run ${fix} (a #discussion_r<id> or #issuecomment-<id> URL on the same PR). Eric's approval stays; do not re-raise or post it yourself.` } });
    return { ok: true, held: 'returned', card_id: card.id };
  }

  /** Posts the answer's text for a Post on a github_post card. Never throws. */
  async function post(cardId: string, text: string, o: { wake?: boolean; sweep?: boolean } = {}): Promise<PostOutcome> {
    if (inflight.has(cardId)) return { ok: null, skipped: 'inflight' };
    inflight.add(cardId);
    try {
      const card = cardOf(cardId);
      if (!card || githubDraftOf(card) === null) return { ok: false, error: 'This comment is no longer on the board' };
      const p = card.posted;
      if (p?.via === 'board' && p.url) return { ok: true, id: String(p.id ?? ''), url: p.url, text: p.text ?? '', adopted: false, duplicate: true, card_id: cardId };
      let queued: string | null = card.post_hold?.text ?? null;
      try {
        let dest = destinationOf(card);
        if (!dest) throw new Fail('The card does not say which PR this goes on');
        let body = text.trim();
        if (!body) throw new Fail('The comment is blank');
        if (body.length > MAX_TEXT) throw new Fail(`The comment is ${body.length} characters; GitHub takes at most ${MAX_TEXT}`);
        // The card presents several comments as the one it answers and none is its id: post nowhere, hand it back to its bot to name the thread.
        if (dest.ambiguous) return await returnUnclear(card, body, `it presents comments ${dest.ambiguous.join(', ')} as the one it answers`);
        const fx = resolveFix(body, card.fix_sha);
        if (fx.needs) {
          const held = await holdUnlessOnBranch(card, dest, fx, body, o.wake !== false);
          if (held) return held;
          body = fx.body;
        }
        queued = body;
        // Only the exact text Eric approved goes out (src/message-approval.ts): his tap recorded it; a retry of that text never asks again;
        // a text that changed since (a bot rewrote post_hold) is handed back to the bot to re-raise for his approval, and nothing is posted.
        const destination = destinationKey(dest);
        let appr = approvedFor(deps.db, cardId, body, (t) => [resolveFix(t, card.fix_sha).body]);
        const answeredAt = String(card.answer?.answered_at ?? card.send_error?.at ?? card.post_hold?.at ?? '');
        if (!appr && !hasAnyApproval(deps.db, cardId) && answeredAt && answeredAt < APPROVAL_ENFORCED_AT) appr = approveMessage(deps.db, { cardId, destination, text: body, at: answeredAt });
        if (!appr) {
          changedAfterApproval(cardId, destination, body, now().toISOString());
          await writeCard(['post-hold', card.id, '--reason', 'returned', '--message', 'The text changed after Eric approved it, so it was not posted. Re-raise the card so he approves the new text.', '--text', body]);
          if (card.post_hold?.reason !== 'returned') await wakeBot(card, body, { post_failed: { detail: 'not_approved', next: 'The text to post is not the text Eric approved. Re-raise the card with the new text so he can approve it; do not post it yourself.' } });
          return { ok: true, held: 'returned', card_id: cardId };
        }
        const base = `repos/${OWNER}/${dest.repo}`;
        const login = await whoami();
        const list = dest.replyTo ? `${base}/pulls/${dest.pr}/comments?per_page=100` : `${base}/issues/${dest.pr}/comments?per_page=100`;
        let listed = flatten(await gh(['api', '--paginate', '--slurp', list]));
        // A thread read off the card (destinationOf inferred) that is not one of the PR's review comments: a prc id also names top-level PR comments
        // (engineer-prc-2869-8235797648). Posted top-level only when GitHub confirms that comment on this PR; never to a guessed place.
        if (dest.replyTo && dest.inferred && !listed.some((x) => String(x.id) === dest!.replyTo)) {
          const where = await topLevelCommentOn(dest.repo, dest.pr, dest.replyTo);
          if (where === 'elsewhere') return await returnUnclear(card, body, `comment ${dest.replyTo} is neither a review comment nor a top-level comment on ${dest.repo}#${dest.pr}`);
          dest = { repo: dest.repo, pr: dest.pr, replyTo: null };
          listed = flatten(await gh(['api', '--paginate', '--slurp', `${base}/issues/${dest.pr}/comments?per_page=100`]));
        }
        const threads = dest.replyTo ? threadIds(listed, dest.replyTo) : [];
        const mine = listed.filter((x) => x.user?.login === login && (!dest.replyTo || threads.includes(String(x.in_reply_to_id))));
        let existing = mine.find((x) => sameBody(x.body, body));
        // The unposted-approvals sweep (GB-340) also adopts his reply posted by hand with a longer or shorter sha, and never adds a second reply of his
        // to a thread he already answered after approving: that one may be the approved reply reworded, so it is left for a look.
        if (!existing && o.sweep) {
          existing = mine.find((x) => sameBodyModuloSha(x.body, body));
          const since = Date.parse(appr.approved_at);
          const later = !existing && dest.replyTo ? mine.find((x) => !(Date.parse(String(x.created_at ?? '')) < since)) : undefined;
          if (later) return { ok: null, skipped: 'replied_by_hand', url: String(later.html_url ?? ''), card_id: cardId };
        }
        let id: string, url: string, adopted = false;
        if (existing) {
          id = String(existing.id); url = String(existing.html_url); adopted = true;
        } else {
          const to = dest.replyTo ? `${base}/pulls/${dest.pr}/comments/${dest.replyTo}/replies` : `${base}/issues/${dest.pr}/comments`;
          const res = JSON.parse(await gh(['api', '--method', 'POST', to, '--input', '-'], JSON.stringify({ body })));
          if (!res?.id || !res?.html_url) throw new Fail('GitHub accepted the comment but returned no id or url', true);
          id = String(res.id); url = String(res.html_url);
        }
        // A thread reply on Eric's own PR resolves its thread unless the card says answers_comment.resolve: false (src/review-threads.ts). It never throws:
        // the reply is on GitHub, so a failed resolve is recorded and the reply is not sent again.
        const resolved = dest.replyTo ? await resolveReplyThread(gh, { repo: dest.repo, pr: dest.pr, commentId: dest.replyTo, resolve: card.answers_comment?.resolve }) : undefined;
        const note = resolved && resolveNote(resolved, `${dest.repo}#${dest.pr}`, url);
        if (note) recordActivity(deps.db, { kind: 'thread_resolve', category: 'internal', bot: 'Grok Bot', text: `${note} ${NOTICE_TAIL}`, source: 'script', data: { link: url }, at: now().toISOString() });
        const bot = typeof card.raised_by === 'string' ? card.raised_by : null;
        const saved = await writeCard(['posted', cardId, '--url', url, '--id', id, ...(bot ? ['--bot', bot] : []), '--board', '--text', body]);
        // Not recorded: stays queued; the next try finds the comment on GitHub and records it then.
        if (!saved) throw new Fail('Posted to GitHub, but the board could not record it', true);
        markAttempt(deps.db, appr.id, { ok: true, url, at: now().toISOString() });
        return { ok: true, id, url, text: body, adopted, duplicate: false, card_id: cardId, ...(resolved ? { resolve: resolved } : {}) };
      } catch (e) {
        // His own input (blank, no PR, too long) is the only thing refused back to him; everything after his Post is the board's.
        if (e instanceof Fail && !e.maybePosted && !queued) {
          await writeCard(['send-error', cardId, '--message', e.message]);
          return { ok: false, error: e.message };
        }
        return afterGithubError(card, queued ?? text.trim(), e);
      }
    } catch (e) {
      return { ok: false, error: errText(e) };
    } finally {
      inflight.delete(cardId);
    }
  }

  /** Adds his +1 to the review comment (a +1 of his already there is adopted), then resolves the thread like a reply does. Approved by his answer; retried by the sweep up to 5 tries. Never throws. */
  async function react(r: Reaction): Promise<boolean> {
    const key = r.card.id + ':reaction';
    try {
      const appr = approvedFor(deps.db, key, THUMBS_TEXT) ?? approveMessage(deps.db, { cardId: key, destination: `github:${r.repo}#${r.pr}:r${r.commentId}:reaction`, text: THUMBS_TEXT, at: r.at });
      if (appr.status === 'delivered' || appr.attempts >= 5) return false;
      const url = `https://github.com/${OWNER}/${r.repo}/pull/${r.pr}#discussion_r${r.commentId}`;
      try {
        const path = `repos/${OWNER}/${r.repo}/pulls/comments/${r.commentId}/reactions`, login = await whoami();
        if (!flatten(await gh(['api', '--paginate', '--slurp', `${path}?per_page=100`])).some((x) => x.user?.login === login && x.content === '+1')) await gh(['api', '--method', 'POST', path, '--input', '-'], JSON.stringify({ content: '+1' }));
        const resolved = await resolveReplyThread(gh, { repo: r.repo, pr: r.pr, commentId: r.commentId, resolve: r.card.answers_comment?.resolve });
        const note = resolveNote(resolved, `${r.repo}#${r.pr}`, url);
        recordActivity(deps.db, { kind: 'reaction', category: 'internal', bot: 'Grok Bot', text: `Added his 👍 on ${r.repo}#${r.pr} (card ${r.card.id}). ${note ?? ''} ${NOTICE_TAIL}`.replace(/ {2,}/g, ' '), source: 'script', data: { link: url }, at: now().toISOString() });
        markAttempt(deps.db, appr.id, { ok: true, url, at: now().toISOString() });
        return true;
      } catch (e) {
        markAttempt(deps.db, appr.id, { ok: false, error: `${postErrorKind(e)}: ${errText(e)}`, at: now().toISOString() });
        return false;
      }
    } catch { return false; }
  }

  /** Tells the bot that wrote the card about his Post (a reply that needs its fix commit, or one GitHub refused for good). */
  async function wakeBot(card: Json, body: string, extra: Json): Promise<void> {
    try {
      await deps.wake?.({ event: 'decision.answered', decision_id: card.id, answer: 'send', answer_label: 'Post to GitHub', action: 'send', text: body, answered_at: now().toISOString(),
        ...(typeof card.raised_by === 'string' ? { to_bot: card.raised_by } : {}), ...extra });
    } catch (err) { console.error(`github-post: could not wake the bot for ${card.id}: ${errText(err)}`); }
  }

  /** A GitHub error after his Post: queue and back off (transient, auth), or hand it back to the card's bot once (permanent). Never refused to him. */
  const prKeyOf = (card: Json): string | null => { const dest = destinationOf(card); return dest ? dest.repo + '#' + dest.pr : null; };

  /** A reply saying it is "in the PR description" waits while that PR's description edit is still held (src/github-held.ts). */
  function descriptionPending(card: Json): boolean {
    const dest = destinationOf(card);
    try { return waitsOnDescription(deps.db, dest ? dest.repo + '#' + dest.pr : null, String(card.post_hold?.text ?? '')); } catch { return false; }
  }

  async function afterGithubError(card: Json, body: string, e: unknown): Promise<PostOutcome> {
    const kind = e instanceof Fail ? 'transient' : postErrorKind(e);
    try { const a = approvedFor(deps.db, card.id, body, (t) => [resolveFix(t, card.fix_sha).body]); if (a) markAttempt(deps.db, a.id, { ok: false, error: `${kind}: ${errText(e)}`, at: now().toISOString() }); } catch { /* observational */ }
    const prior = card.post_hold;
    if (kind === 'permanent') {
      const detail = classify(e).detail;
      await writeCard(['post-hold', card.id, '--reason', 'returned', '--message', 'Went back to the bot that wrote it to fix.', '--text', body]);
      if (prior?.reason !== 'returned') await wakeBot(card, body, { post_failed: { detail, next: 'GitHub refused this reply for good. Fix it (anchor, text) and re-raise the card; Eric already approved it, do not ask him again.' } });
      return { ok: true, held: 'returned', card_id: card.id };
    }
    if (kind === 'auth') {
      const dest = destinationOf(card);
      ghAuthBlocker(deps.db, dest ? `${dest.repo}#${dest.pr}` : card.id, now());
    }
    const attempt = (prior?.reason === 'retry' && Number.isInteger(prior.attempt) ? prior.attempt : 0) + 1;
    const nowMs = now().getTime();
    if (isHeldError(e)) {
      // GitHub writes are off (Eric, Dec 16 2026 1:19 PM ET): held, not failed. It stays off his Home and posts once he turns writes back on.
      await writeCard(['post-hold', card.id, '--reason', 'retry', '--message', 'Held: GitHub writes are paused. It posts by itself once they are back on.', '--text', body, '--attempt', String(prior?.attempt ?? 0), '--next', HELD_NEXT_AT]);
      return { ok: true, held: 'retry', card_id: card.id };
    }
    await writeCard(['post-hold', card.id, '--reason', 'retry', '--message', 'Queued; the board posts it by itself once GitHub answers.', '--text', body,
      '--attempt', String(attempt), '--next', nextTryAt(nowMs, attempt, e)]);
    const wait = backoffMs(attempt, retryAfterHintMs(e, nowMs));
    if (deps.quickRetry !== false && wait < 60_000) setTimeout(() => { void post(card.id, body); }, wait).unref?.();
    return { ok: true, held: 'retry', card_id: card.id };
  }

  // GB-340 safety net (engineer-prc-2745-5090545589, Dec 29 2026 3:22 PM ET): his Post was approved, but the post-hold write and the write that
  // stores his answer both hit a locked board, so the card had neither post_hold (the sweep never saw it) nor an answer (it read as waiting on him).
  const stuckLogged = new Set<string>(); // one activity line per card that cannot make progress, not one a minute
  const sweepWoke = new Set<string>(); // the sweep wakes a card's bot at most once per process, even if its hold write keeps failing
  const stuck = (d: Json, why: string) => {
    if (stuckLogged.has(d.id)) return;
    stuckLogged.add(d.id);
    console.error(`github-post: approved reply on ${d.id} is stuck: ${why}`);
    recordActivity(deps.db, { kind: 'post_stuck', category: 'internal', bot: 'Grok Bot', text: `Eric's approved reply on card ${d.id} has not posted: ${why}. The board keeps trying every minute. ${NOTICE_TAIL}`, source: 'script', at: now().toISOString() });
  };

  /**
   * Every reply he approved (message_approvals destination github, approved or failed, not delivered or superseded, UNPOSTED_AFTER_MS to 7 days old; reaction approvals are not replies)
   * whose card is on the board, not posted, not held, not declined and not re-raised since: his answer is restored from the approval when the card has
   * none (and he said nothing on it since), then it goes through post() exactly as his tap did (posted, or held for its commit with one wake).
   * A card whose stored answer is not a Post (a thumbs-up, a decline) is left alone. Idempotent: posted or held cards drop out.
   * His reply already in the thread that matches but for a sha abbreviation is adopted (recorded posted, approval delivered); any other reply of his
   * in that thread since the approval means nothing is posted and one activity line per card asks for a look.
   */
  async function unpostedApprovals(b: Json): Promise<number> {
    const t = now().getTime();
    // failed too: a GitHub error whose post-hold retry write was lost leaves the approval failed and the card with no post_hold, the same lost reply.
    const rows = deps.db.prepare("SELECT * FROM message_approvals WHERE destination = 'github' AND status IN ('approved', 'failed') AND approved_at <= ? AND approved_at >= ? AND card_id NOT LIKE '%:reaction' ORDER BY approved_at DESC")
      .all(new Date(t - UNPOSTED_AFTER_MS).toISOString(), new Date(t - UNPOSTED_WINDOW_MS).toISOString()) as ApprovalRow[];
    const seen = new Set<string>();
    let posted = 0;
    for (const row of rows) {
      if (seen.has(row.card_id)) continue;
      seen.add(row.card_id);
      const d = ((b.decisions ?? []) as Json[]).find((x) => x?.id === row.card_id);
      if (!d || githubDraftOf(d) === null || d.posted || d.post_hold || d.send_error || d.settled || d.superseded_by || hiddenFromEric(d) || noteOf(d)) continue;
      // With an answer stored, it must be a Post (storing it bumps updated_at, so the card's revision says nothing here). With none, the approval must be
      // for the card as it is now (not re-raised since) and he must have said nothing on it since.
      if (d.answer ? !postAnswer(d) : !countsFor(row.approved_at, d) || saidAfter(b, d, row.approved_at)) continue;
      if (!d.answer) {
        const payload = { event: 'decision.answered', decision_id: d.id, answer: 'send', answer_label: 'Post to GitHub', action: 'send', text: row.text, answered_at: row.approved_at };
        if (!(await runAbRetrying(deps.runAb, ['ask', '-'], { stdin: JSON.stringify(payload), delays: deps.abRetryDelaysMs, what: `restoring his answer on ${d.id}` }))) {
          stuck(d, 'his answer could not be stored on the card (ab ask failed)');
          continue;
        }
      }
      const out = await post(d.id, row.text, { wake: !sweepWoke.has(d.id), sweep: true });
      sweepWoke.add(d.id);
      if (out.ok === null && out.skipped === 'replied_by_hand') {
        if (!stuckLogged.has(d.id)) {
          stuckLogged.add(d.id);
          recordActivity(deps.db, { kind: 'post_stuck', category: 'internal', bot: 'Grok Bot', text: `Eric's approved reply on card ${d.id} was not posted: he already replied in that thread after approving it, with different text, so the approved reply may already be on GitHub and needs a look. ${NOTICE_TAIL}`, source: 'script', ...(out.url ? { data: { link: out.url } } : {}), at: now().toISOString() });
        }
        continue;
      }
      if ('url' in out) { posted++; continue; }
      if (out.ok === null) continue; // his own tap is posting it right now
      const after = cardOf(d.id);
      if (out.ok === false) stuck(d, out.error);
      else if (after && !after.posted && !after.post_hold) stuck(d, `it is ${out.held}, but the board could not record that (ab post-hold failed)`);
    }
    return posted;
  }

  return {
    /** Whether a payload is a Post on a GitHub card the board handles, and the card's id and the text to post (his submitted text, else the draft). */
    target(p: Json): { cardId: string; text: string } | null {
      // His Post on a thread question that carries post_text: the text he left in the thread's editable field goes, else the question's own text.
      if (p?.event === 'item.message' && typeof p.text === 'string') {
        const b = board();
        const hit = b ? threadAnswerOf(b, itemMessageKey(p), p.text) : null;
        if (!hit || hit.question.superseded_by || !picksPost(hit.question, hit.answer)) return null;
        const q = cardOf(hit.question.id);
        const draft = q ? githubDraftOf(q) : null;
        // The text left in the thread's Post field (threadPostWords), else the question's own text.
        return q && draft !== null ? { cardId: q.id, text: threadPostWords(hit.answer).text ?? draft } : null;
      }
      const id = answeredCardId(p, 'post');
      if (!id) return null;
      const card = cardOf(id);
      const draft = card ? githubDraftOf(card) : null;
      if (!card || draft === null) return null;
      // Typed words that only mean 👍 are the +1 reaction (the sweep's reactionsOf), never a reply posted in their place.
      if (!String(p.text ?? '').trim() && thumbsOnly(p.custom_text)) return null;
      return { cardId: card.id, text: String(p.text ?? p.custom_text ?? '').trim() || draft };
    },
    post,
    /** The 60 s sweep: posts every held reply whose commit has reached the PR branch, and retries every queued one whose backoff is up. Handed-back ones wait for their bot. */
    async sweep(): Promise<number> {
      const b = board();
      let held: Json[] = [];
      try { held = b ? postables(b).filter((d: Json) => d?.post_hold?.text && !d.posted && githubDraftOf(d) !== null && d.post_hold.reason !== 'returned' && (d.post_hold.reason !== 'retry' || isDue(now().getTime(), d.post_hold, writesOpenFor(deps.db, prKeyOf(d)))) && !descriptionPending(d)) : []; } catch { /* unreadable board: next minute */ }
      // Posts he tapped before the outbox (Dec 10 2026) that failed: send_error is only ever written by a failed Post, so it is his Post.
      // With no answer on the card his Post is recorded now (the card leaves his list) and the bot hears it once. A card someone already
      // answered by hand (engineer-prc-2374-4875894906: his answer delivered after the refused tap) is queued quietly, since its bot already has it.
      // A later Don't post wins. His edited text was never stored, so the draft is what goes; an identical comment already on GitHub is adopted.
      let stale: Json[] = [];
      try { stale = b ? (b.decisions ?? []).filter((d: Json) => d?.send_error && !d.posted && !d.post_hold && !declined(d.answer) && !hiddenFromEric(d) && githubDraftOf(d)) : []; } catch { /* next minute */ }
      const quiet = new Set<string>();
      for (const d of stale) {
        const text = githubDraftOf(d)!;
        if (d.answer) quiet.add(d.id);
        else {
          const asked = await deps.runAb(['ask', '-'], JSON.stringify({ event: 'decision.answered', decision_id: d.id, answer: 'send', answer_label: 'Post to GitHub', action: 'send', text, answered_at: String(d.send_error.at ?? now().toISOString()) })).then((r) => r.code === 0, () => false);
          if (!asked) continue;
        }
        const dest = destinationOf(d);
        if (dest && !hasAnyApproval(deps.db, d.id)) approveMessage(deps.db, { cardId: d.id, destination: destinationKey(dest), text, at: String(d.send_error.at ?? now().toISOString()) });
        held.push({ ...d, post_hold: { text } });
      }
      // His Post tapped as a review finding on a single-reply card (answeredCardId) that never posted, for the cards in CATCH_UP_CARDS: approved as of the tap, then posted like any queued reply.
      // A card with an approval already (this ran before, or the stale path above) is left alone, so this is safe to run every minute.
      try {
        for (const d of b ? (b.decisions ?? []).filter((x: Json) => CATCH_UP_CARDS.has(x?.id) && !x?.posted && !x?.post_hold && !x?.send_error && !x?.answer && githubDraftOf(x) !== null && !hasAnyApproval(deps.db, x.id)) : []) {
          const tap = tappedPostOf(b!, d), dest = destinationOf(d), text = githubDraftOf(d);
          if (!tap || !dest || !text) continue;
          approveMessage(deps.db, { cardId: d.id, destination: destinationKey(dest), text, at: tap.at });
          quiet.add(d.id);
          held.push({ ...d, post_hold: { text } });
        }
      } catch { /* next minute */ }
      let posted = 0;
      for (const r of b ? reactionsOf(b) : []) if (await react(r)) posted++;
      for (const d of held) if ('url' in (await post(d.id, d.post_hold.text, { wake: !quiet.has(d.id) }))) posted++;
      // Approved replies that never posted and were never held (GB-340): read the board again, since the loops above may have changed it.
      try { const now2 = board(); if (now2) posted += await unpostedApprovals(now2); } catch (e) { console.error(`github-post: unposted-approvals sweep failed: ${errText(e)}`); }
      return posted;
    },
    /** Don't post on such a card is only saved: nobody is woken. */
    declinesQuietly(p: Json): boolean {
      const id = answeredCardId(p, 'decline');
      return id !== null && githubDraftOf(cardOf(id) ?? {}) !== null;
    },
  };
}

export type GithubSend = ReturnType<typeof makeGithubSend>;
