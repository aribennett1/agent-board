import type { DatabaseSync } from 'node:sqlite';
import { writeCard, type NewCard } from './card-write.ts';
import { NOTICE_TAIL } from './bot-wake.ts';
import { isPrCommentPlaceholder } from './card-lifecycle.ts';
import { cardNamesComment, cardStillOpen, commentIdOf, commentKey, liveDecisions, openOnHome, placeholderIdFor, PRC_ID } from './pr-comment-card.ts';

// GB-327 (Dec 28 2026): unresolved review threads on Eric's open PRs against the board's open cards, on every pr-watch pass, from the review
// threads that pass already read (no extra GitHub call, no LLM). Cally's (zedatrix) threads on #2361 and #2743 sat on the board only as Engineer's
// handling placeholders (statements, never on Home) after Engineer closed each wake with an `ab say`, which the uncovered-comment re-wake counts as
// proof; Bugbot's thread 4968297393 on #2446 was a "repeat" of a card closed days earlier and never got a card at all. Nothing compared the two.
// - A thread counts when it is unresolved and its LAST comment is a reviewer's: not Eric's account (aribennett1), not an ignored login, not an
//   automation bot. Bugbot counts as a reviewer. Outdated threads count too.
// - Covered when a live card naming any comment of the thread is open on Home (no statement or placeholder, no answer, not settled, superseded or
//   posted); when Eric answered such a card (live or archived) and no reviewer comment in the thread is newer than his answer; when such a card was
//   posted and no reviewer comment is newer than the post; or when a comment of it is a Bugbot repeat whose first card is open on Home.
// - Not covered: the thread's open handling placeholder (root first, then last, then any comment) is turned into an open Home card under the same id;
//   with none, a new card engineer-prc-<pr>-<root> (or the next free -2, -3 id) is written through the normal card path. Both are logged.
// - A thread whose comments are still on their way (a pr_watch_seen row pending or missing, sent within the last hour, or a wake target still
//   waiting for one of them) is left to the normal wake path this pass: a fresh comment's placeholder is Engineer's to fill first.
// - Nobody is woken here. A second pass changes nothing: the card it wrote covers the thread.

type Json = Record<string, any>;

/** How long after the thread's last send the reconcile leaves it to the wake path (the uncovered-comment re-wake runs on the same hour). */
export const THREAD_RECONCILE_GRACE_MS = 60 * 60 * 1000;

const BUGBOT = new Set(['cursor', 'cursor[bot]']);
const AUTOMATION = new Set(['linear-code', 'linear-code[bot]', 'github-actions', 'github-actions[bot]', 'dependabot', 'renovate']);

/** True when a thread comment's author is a reviewer: Bugbot counts, Eric's account, an ignored login or another automation bot does not. */
const isReviewer = (login: unknown, ignore: Set<string>): boolean => {
  const l = String(login ?? '').toLowerCase();
  if (!l || ignore.has(l)) return false;
  if (BUGBOT.has(l)) return true;
  return !AUTOMATION.has(l) && !l.endsWith('[bot]');
};

const clip = (s: unknown, n: number) => {
  const t = String(s ?? '').replace(/```/g, "'''").replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};
const ms = (t: unknown) => Date.parse(String(t ?? '')) || 0;

export type ThreadAction = { thread: string; action: 'reopened' | 'created'; card: string };
export type ThreadReconcileRef = { repo: string; number: number; link: string };

type ThreadComment = { id: string; url: string; author: string; body: string; at: number; reviewer: boolean };

/** Archived cards that name one of these comment ids (answered or posted cards leave the live board). */
function archivedNaming(db: DatabaseSync, ids: string[]): Json[] {
  const out: Json[] = [];
  try {
    const q = db.prepare('SELECT json FROM archive_cards WHERE instr(json, ?) > 0');
    for (const id of ids) for (const r of q.all(id.replace(/^r/, '')) as { json: string }[]) { try { out.push(JSON.parse(r.json)); } catch { /* skip */ } }
  } catch { /* no archive table: nothing archived */ }
  return out;
}

/** The text and fields of the open Home card for an unresolved thread (shaped to pass ab raise's review-comment card rules). */
function threadCard(id: string, ref: ThreadReconcileRef, t: { path: string | null; line: number | null; outdated: boolean }, root: ThreadComment, last: ThreadComment, quote: string | null): NewCard {
  const who = root.author.slice(0, 24);
  const where = t.path ? `${t.path.length > 80 ? `…${t.path.slice(-79)}` : t.path}${t.line ? `:${t.line}` : ''}` : `#${ref.number}`;
  const lastWho = last.author === root.author ? 'them' : last.author.slice(0, 24);
  const title = `Unresolved review thread from ${who} on #${ref.number}`;
  return {
    id, raised_by: 'Engineer', priority: 'medium', tier: 'quick', card_ref: ref.link, group: `${ref.repo}#${ref.number}`,
    title: title.length <= 60 ? title : `Unresolved review thread on #${ref.number}`,
    context: [
      `${who} opened a review thread on ${where}${t.outdated ? ' (the diff has moved on since, but the thread is still open)' : ''}. It is still unresolved on GitHub and no open card covered it, so it is back here.`,
      `The last comment in it is from ${lastWho}:`,
      `> ${quote ?? '(the comment text is on GitHub: open the thread link below)'}`,
      'Today: the thread is open on GitHub with no fix or reply after it.\nProposed: Engineer fixes it and replies on the thread, or replies without a change, after your answer.',
      `[#${ref.number}](${ref.link}) and [the thread on GitHub](${last.url})`,
      NOTICE_TAIL,
    ].join('\n\n'),
    question: `How should Engineer handle this open review thread on #${ref.number}?`,
    // No post / reply / comment words in the question or labels: this card asks how to handle the thread, it posts nothing (ab's post-approval rule).
    what_happens_after: 'Fix it: Engineer pushes a fix and replies on the thread. No code change: Engineer drafts a reply for your OK. Leave it: the card closes and comes back only if the reviewer writes again.',
    options: [{ id: 'fix', label: 'Fix it' }, { id: 'explain', label: 'No code change, explain why' }, { id: 'leave', label: 'Leave it for now' }],
  };
}

/**
 * Compares the PR's unresolved review threads (GraphQL reviewThreads, already read by this pass) with the board's open cards and puts every
 * uncovered one on Eric's Home: its handling placeholder is reopened as a question card (same id), or a new card is written when none is open.
 * `ignore` is pr-watch's ignore list (Eric's account and AB_PRWATCH_IGNORE, lower case). Returns what it changed; wakes nobody.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { reconcileThreads } from './thread-reconcile.ts'
 * const db = open(':memory:')
 * const url = 'https://github.com/ROWSHR/widgets/pull/7#discussion_r101'
 * db.prepare("INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery) VALUES ('widgets#7', 'review_comment', ?, 'zedatrix', ?, 'x', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z', 'sent')").run(url, url)
 * const data = { reviewThreads: { nodes: [{ isResolved: false, path: 'app/A.php', line: 3, comments: { nodes: [{ author: { login: 'zedatrix' }, body: 'Please guard the null case', url, createdAt: '2026-12-20T00:00:00Z' }] } }] } }
 * const ref = { repo: 'widgets', number: 7, link: 'https://github.com/ROWSHR/widgets/pull/7' }
 * const now = new Date('2026-12-28T00:00:00Z')
 * assert.deepEqual(reconcileThreads(db, ref, data, now, new Set(['aribennett1'])), [{ thread: '101', action: 'created', card: 'engineer-prc-7-101' }])
 * assert.deepEqual(reconcileThreads(db, ref, data, now, new Set(['aribennett1'])), []) // idempotent: its card covers the thread
 * ```
 */
export function reconcileThreads(db: DatabaseSync, ref: ThreadReconcileRef, data: Json, now: Date, ignore: Set<string>, opts: { graceMs?: number; log?: (line: string) => void } = {}): ThreadAction[] {
  const out: ThreadAction[] = [];
  const key = `${ref.repo}#${ref.number}`;
  const grace = opts.graceMs ?? THREAD_RECONCILE_GRACE_MS;
  const log = opts.log ?? ((l: string) => console.log(l));
  const seenRow = db.prepare("SELECT sent_at, detail FROM pr_watch_seen WHERE pr = ? AND kind = 'review_comment' AND ext_id = ?");
  const waitingTarget = db.prepare("SELECT 1 FROM wake_targets WHERE state = 'waiting' AND item_key = ? LIMIT 1");
  const threads = ((data?.reviewThreads?.nodes ?? []) as Json[]).map((t) => {
    const cs: ThreadComment[] = ((t?.comments?.nodes ?? []) as Json[]).map((c) => ({ id: commentIdOf(c?.url) ?? '', url: String(c?.url ?? ''), author: String(c?.author?.login ?? 'unknown'), body: String(c?.body ?? ''), at: ms(c?.createdAt), reviewer: isReviewer(c?.author?.login, ignore) }))
      .filter((c) => c.id);
    return { t, cs };
  }).filter(({ t, cs }) => !t?.isResolved && cs.length > 0 && cs[cs.length - 1].reviewer)
    // Oldest thread first: a first Bugbot finding is reopened before the repeats it covers are looked at.
    .sort((a, b) => a.cs[0].at - b.cs[0].at);
  for (const { t, cs } of threads) {
    const root = cs[0], last = cs[cs.length - 1];
    const reviewerAt = Math.max(...cs.filter((c) => c.reviewer).map((c) => c.at));
    // Still on its way through the wake path: leave it alone this pass.
    let busy = false, lastSent = 0;
    const repeats: string[] = [];
    for (const c of cs.filter((x) => x.reviewer)) {
      const row = seenRow.get(key, c.url) as { sent_at: string | null; detail: string | null } | undefined;
      if (!row || !row.sent_at) { busy = true; break; }
      lastSent = Math.max(lastSent, ms(row.sent_at));
      try { const r = JSON.parse(row.detail ?? '{}').repeat_of; if (typeof r === 'string') repeats.push(r); } catch { /* no detail */ }
    }
    if (busy || now.getTime() - lastSent < grace) continue;
    if (cs.some((c) => waitingTarget.get(commentKey(ref.repo, ref.number, c.id)))) continue;

    const live = liveDecisions(db);
    const names = (d: Json) => cs.some((c) => cardNamesComment(d, c.url, c.id, ref.number));
    const settledAfter = (d: Json) => (d.answer && String(d.answer.answered_by ?? '') !== 'script' && ms(d.answer.answered_at) >= reviewerAt)
      || (d.posted && ms(d.posted.at) >= reviewerAt);
    const naming = live.filter(names);
    if (naming.some((d) => openOnHome(d) || settledAfter(d))) continue;
    if (repeats.some((id) => live.some((d) => d.id === id && openOnHome(d)))) continue;
    if (archivedNaming(db, cs.map((c) => c.id)).filter(names).some(settledAfter)) continue;

    // Not covered: reopen the thread's open handling placeholder (root, then last, then any comment), else write a new card.
    const order = [root.id, last.id, ...cs.map((c) => c.id)];
    const placeholders = live.filter((d) => {
      const m = PRC_ID.exec(String(d.id ?? ''));
      return !!m && Number(m[1]) === ref.number && order.includes(m[2]) && isPrCommentPlaceholder(d) && cardStillOpen(d);
    }).sort((a, b) => order.indexOf(PRC_ID.exec(a.id)![2]) - order.indexOf(PRC_ID.exec(b.id)![2]));
    const ph = placeholders[0];
    const id = ph ? String(ph.id) : placeholderIdFor(db, ref.number, root.id);
    const shape = { path: t?.path ?? null, line: t?.line ?? t?.originalLine ?? null, outdated: !!t?.isOutdated };
    // A quoted comment that breaks a card rule (raw ticket markdown, say) is left out rather than losing the card.
    let r = writeCard(db, threadCard(id, ref, shape, root, last, clip(last.body, 300) || null), now, { replace: !!ph });
    if (!r.ok && r.reason === 'invalid') r = writeCard(db, threadCard(id, ref, shape, root, last, null), now, { replace: !!ph });
    if (!r.ok) { console.error(`pr-watch: thread reconcile ${key} thread ${root.id}: card ${id} refused (${r.reason}${'detail' in r && r.detail ? `: ${r.detail}` : ''})`); continue; }
    const action = ph ? 'reopened' : 'created';
    out.push({ thread: root.id, action, card: id });
    log(`pr-watch: thread reconcile ${key} thread ${root.id}: ${action} ${id}`);
  }
  return out;
}
